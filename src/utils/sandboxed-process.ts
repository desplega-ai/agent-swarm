/**
 * Shared sandbox for every code path that spawns a subprocess to run
 * user-supplied or attacker-influenceable source (inline scripts, durable
 * script workflow runs, workflow `script` nodes). One helper so the sandbox
 * posture — resource ulimits and an explicitly selected environment — is
 * enforced here instead of being re-implemented per call site. Runtime
 * credentials use stdin; workflow-authored env can use the opt-in spawn mode.
 *
 * Mirrors the ulimit values CLAUDE.md documents for the inline scripts
 * runtime (`ulimit -v 524288 -t 60 -u 32 -f 65536 -n 64`) and the
 * `harnessCommand` implementation this was extracted from
 * (src/scripts-runtime/executors/native.ts).
 */

export interface SandboxResourceLimits {
  /** RLIMIT_AS ceiling, in MB. */
  virtualMemoryMb: number;
  /** RLIMIT_CPU ceiling, in seconds. */
  cpuTimeSec: number;
  /** RLIMIT_NPROC ceiling (process/thread count). */
  maxProcs: number;
  /** RLIMIT_FSIZE ceiling, in KB. */
  maxFileKb: number;
  /** RLIMIT_NOFILE ceiling (open file descriptor count). */
  maxFdCount: number;
}

/** CLAUDE.md-documented floor: `ulimit -v 524288 -t 60 -u 32 -f 65536 -n 64`. */
export const DEFAULT_SANDBOX_LIMITS: SandboxResourceLimits = {
  virtualMemoryMb: 512,
  cpuTimeSec: 60,
  maxProcs: 32,
  maxFileKb: 65536,
  maxFdCount: 64,
};

/**
 * Bun and Node reserve several GB of virtual address space and start runtime
 * threads before user code runs. Give their process trees enough RLIMIT_AS
 * and RLIMIT_NPROC headroom to boot while retaining the stricter defaults for
 * direct non-interpreter commands.
 *
 * `ulimit -u` is `RLIMIT_NPROC`: a per-real-UID, kernel-wide count of
 * processes/threads, not a per-process-tree cap. On a host that runs many
 * sibling containers under the same UID, this value competes with a live,
 * fleet-wide number that has nothing to do with this container's own
 * concurrency — it can already be within a few hundred of the ceiling before
 * this process spawns anything. A soft limit set close to that live number
 * makes an interpreter's own thread-pool startup (which this constant exists
 * to allow) the thing that trips the cap, i.e. self-inflicted failures on top
 * of the real constraint. This value only needs to sit well above observed
 * ambient headroom (measured swinging in the high hundreds); it is not, and
 * cannot be, a fix for the shared kernel-wide limit itself — see
 * `ScriptExecutorError`'s `capacity_exceeded` classification in
 * `src/scripts-runtime/executors/types.ts` for how that residual risk is
 * handled instead.
 */
export const BUN_SANDBOX_VIRTUAL_MEMORY_MB = 4096;
export const JAVASCRIPT_RUNTIME_SANDBOX_MAX_PROCS = 4096;

const JAVASCRIPT_RUNTIMES = new Set(["bun", "bunx", "node", "nodejs", "npx"]);
const SHELL_RUNTIMES = new Set(["bash", "dash", "sh"]);

function commandBasename(command: string): string {
  return command.slice(command.lastIndexOf("/") + 1);
}

function usesInterpreterSandboxProfile(innerCommand: readonly string[]): boolean {
  const runtime = commandBasename(innerCommand[0] ?? "");
  // A shell can invoke another interpreter through arbitrary valid shell
  // grammar (substitutions, functions, variables, heredocs, and more). Treat
  // the shell itself as the runtime boundary instead of letting untrusted
  // source text select its own resource profile through brittle parsing.
  return JAVASCRIPT_RUNTIMES.has(runtime) || SHELL_RUNTIMES.has(runtime);
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * Bun runtime flag: the child exits when its parent dies and SIGKILLs every
 * descendant when it exits. Closes the process-tree gap the ulimits alone
 * leave open (a harness that forks and is then killed on timeout used to
 * leave its grandchildren running). Bun ignores flags it does not know, so
 * older runtimes degrade to the previous behavior.
 */
export const BUN_NO_ORPHANS_FLAG = "--no-orphans";

function withBunNoOrphans(innerCommand: readonly string[]): string[] {
  if (commandBasename(innerCommand[0] ?? "") !== "bun") return [...innerCommand];
  if (innerCommand.includes(BUN_NO_ORPHANS_FLAG)) return [...innerCommand];
  return [innerCommand[0] as string, BUN_NO_ORPHANS_FLAG, ...innerCommand.slice(1)];
}

/**
 * Wrap `innerCommand` in a shell prelude that applies the resource
 * ulimits above, then `exec`s into the requested command. Inline mode supplies
 * the clean env through env -i as before. Spawn mode leaves delivery to the
 * caller's Bun.spawn `env` option and never embeds env values in argv.
 * Every spawn-user-code path must uphold two invariants:
 *
 *  1. Resource limits actually apply to the child (and everything it forks).
 *  2. The child never inherits the parent process's full `process.env` —
 *     callers must pass every env var the child legitimately needs
 *     (PATH/HOME/etc.) explicitly. Runtime credentials still travel over stdin,
 *     not env. Workflow-authored variables are also passed explicitly through
 *     Bun.spawn, which avoids argv exposure but not environ access.
 *
 * Always uses Bash for the prelude, regardless of what `innerCommand` runs:
 * Ubuntu's (and Debian's) `/bin/sh` is dash, whose `ulimit` does not implement
 * `-u` (RLIMIT_NPROC) — it silently no-ops behind this module's
 * `2>/dev/null || true`, so any non-JS/non-shell inner command (e.g.
 * `python3`) would otherwise render a `ulimit -u` that is never enforced
 * (issue #1394). Every target that runs this (worker-slim, worker-full, the
 * API image, macOS dev) ships bash, so this has no availability fallback to
 * degrade to. The interpreter resource floor (`applyInterpreterFloor`) stays
 * keyed on the inner command, independently of the shell choice. No-ops
 * (returns `innerCommand` unchanged) on win32, where `ulimit` does not exist —
 * matches the existing native.ts behavior. For inline mode, sandboxSpawnEnv
 * passes only PATH on POSIX and the full env on win32. Spawn mode requires the
 * full explicit environment on every platform.
 */
export type SandboxEnvironmentMode = {
  kind: "inline" | "spawn";
  env: Readonly<Record<string, string>>;
};

/** Identity a sandboxed child switches to before exec'ing the inner command. */
export interface SandboxIdentity {
  uid: number;
  gid: number;
}

/** `nobody:nogroup`: owns nothing the API process writes. */
export const UNPRIVILEGED_SANDBOX_IDENTITY: SandboxIdentity = { uid: 65534, gid: 65534 };

let warnedMissingSetpriv = false;

/**
 * Identity the native script child should run as. An API running as root
 * hands the child `nobody:nogroup` through `setpriv`, so script code cannot
 * read root-owned 0600 files (the secrets key) or inspect the API process.
 * A non-root API has no identity to drop to and keeps today's behavior.
 */
export function resolveSandboxIdentity(
  euid: number | undefined = process.geteuid?.(),
  hasSetpriv: () => boolean = () => Bun.which("setpriv") !== null,
): SandboxIdentity | undefined {
  if (process.platform === "win32" || euid !== 0) return undefined;
  if (!hasSetpriv()) {
    // Every shipped image has util-linux; keep scripts working elsewhere, loudly.
    if (!warnedMissingSetpriv) {
      warnedMissingSetpriv = true;
      console.warn(
        "[scripts] running as root without setpriv: native script children keep the API's UID",
      );
    }
    return undefined;
  }
  return UNPRIVILEGED_SANDBOX_IDENTITY;
}

function setprivPrefix(runAs: SandboxIdentity | undefined): string {
  if (!runAs) return "";
  return `setpriv --reuid=${runAs.uid} --regid=${runAs.gid} --clear-groups --no-new-privs `;
}

function buildSandboxedCommandCore(
  innerCommand: readonly string[],
  limits: SandboxResourceLimits,
  profile: { useBashShell: boolean; applyInterpreterFloor: boolean },
  environment: SandboxEnvironmentMode,
  runAs?: SandboxIdentity,
): string[] {
  if (process.platform === "win32") return [...innerCommand];

  const { useBashShell, applyInterpreterFloor } = profile;
  const virtualMemoryMb = applyInterpreterFloor
    ? Math.max(limits.virtualMemoryMb, BUN_SANDBOX_VIRTUAL_MEMORY_MB)
    : limits.virtualMemoryMb;
  // RLIMIT_NPROC counts every process of the UID, and all scripts share the reduced user.
  const maxProcs =
    applyInterpreterFloor || runAs
      ? Math.max(limits.maxProcs, JAVASCRIPT_RUNTIME_SANDBOX_MAX_PROCS)
      : limits.maxProcs;

  const ulimits = [
    `ulimit -v ${Math.floor(virtualMemoryMb * 1024)} 2>/dev/null || true`,
    `ulimit -t ${limits.cpuTimeSec} 2>/dev/null || true`,
    `ulimit -u ${maxProcs} 2>/dev/null || true`,
    `ulimit -f ${limits.maxFileKb} 2>/dev/null || true`,
    `ulimit -n ${limits.maxFdCount} 2>/dev/null || true`,
    // Disable core dumps: a crash (e.g. SIGABRT/SIGSEGV) in the sandboxed
    // process otherwise writes a core file containing the child's full
    // address space — which can hold the decrypted stdin config payload
    // (bearer token, egress secrets) — to disk. Also avoids multi-hundred-MB
    // core writes stalling the parent's wait() on slow/contended CI storage,
    // which manifested as a spurious ~10s hang on a deterministic
    // process.abort() test that runs in well under 1s locally.
    "ulimit -c 0 2>/dev/null || true",
  ].join("; ");

  const envAssignments =
    environment.kind === "inline"
      ? Object.entries(environment.env)
          .map(([key, value]) => `${key}=${shellQuote(value)}`)
          .join(" ")
      : "";
  const quotedInner = withBunNoOrphans(innerCommand).map(shellQuote).join(" ");
  // After the ulimits: they are set as the caller and survive the UID switch.
  const dropPrivileges = setprivPrefix(runAs);

  if (environment.kind === "spawn") {
    // -p ignores BASH_ENV and imported shell options/functions before ulimit.
    // --noprofile/--norc alone do not disable BASH_ENV in a noninteractive shell.
    return [
      "bash",
      "--noprofile",
      "--norc",
      "-p",
      "-c",
      `${ulimits}; exec ${dropPrivileges}env -u PWD -u SHLVL ${quotedInner}`,
    ];
  }

  return [
    useBashShell ? "bash" : "sh",
    ...(useBashShell ? ["--noprofile", "--norc", "-p"] : []),
    "-c",
    `${ulimits}; exec ${dropPrivileges}env -i ${envAssignments} ${quotedInner}`,
  ];
}

export function buildSandboxedCommand(
  innerCommand: readonly string[],
  env: Readonly<Record<string, string>>,
  limits: SandboxResourceLimits = DEFAULT_SANDBOX_LIMITS,
  environmentKind: SandboxEnvironmentMode["kind"] = "inline",
  runAs?: SandboxIdentity,
): string[] {
  return buildSandboxedCommandCore(
    innerCommand,
    limits,
    {
      useBashShell: true,
      applyInterpreterFloor: usesInterpreterSandboxProfile(innerCommand),
    },
    { kind: environmentKind, env },
    runAs,
  );
}

/**
 * TEST-ONLY escape hatch — never call this from production code.
 *
 * `buildSandboxedCommand` now always renders the prelude through bash (issue
 * #1394), so shell choice alone is no longer the obstacle. The obstacle is
 * the interpreter floor: `applyInterpreterFloor` is still keyed off the same
 * `usesInterpreterSandboxProfile` detection, and a regression test for
 * "`ulimit -u` actually contains a runaway process tree" necessarily runs its
 * fork-bomb-shaped probe script via a shell inner command (`["bash", "-c",
 * script]`) — there is no way to execute shell script text without going
 * through bash/sh as the inner command's runtime. That inner command is
 * itself recognized as a shell runtime, so the public API always floors
 * `maxProcs` to `JAVASCRIPT_RUNTIME_SANDBOX_MAX_PROCS` (4096) for it. So
 * through the public API there is no way to combine "the ulimit mechanism is
 * actually constraining the process tree" with "the ceiling is the caller's
 * own small value, small enough for a test to hit in a few seconds" — one or
 * the other is always true, never both.
 *
 * This bypasses only the floor (bash was already unconditional, so this only
 * disables `applyInterpreterFloor`, without raising `limits.maxProcs`),
 * purely so a regression test can prove the underlying ulimit mechanism
 * actually contains a runaway process tree (DES issue #1332) instead of
 * asserting on behavior that would pass identically whether or not the limit
 * did anything.
 */
export function buildSandboxedCommandForNprocEnforcementTest(
  innerCommand: readonly string[],
  env: Readonly<Record<string, string>>,
  limits: SandboxResourceLimits = DEFAULT_SANDBOX_LIMITS,
): string[] {
  return buildSandboxedCommandCore(
    innerCommand,
    limits,
    {
      useBashShell: true,
      applyInterpreterFloor: false,
    },
    { kind: "inline", env },
  );
}

/**
 * The env object callers should pass to `Bun.spawn`'s own `env` option,
 * alongside the inline-mode command from `buildSandboxedCommand`.
 * On POSIX the wrapper's env -i sets the full env; on win32 there is no wrapper.
 * Spawn mode must instead pass the full explicit env directly to Bun.spawn.
 */
export function sandboxSpawnEnv(env: Readonly<Record<string, string>>): Record<string, string> {
  return process.platform === "win32" ? { ...env } : { PATH: env.PATH ?? "" };
}

export type CappedText = { text: string; truncated: boolean };

/**
 * Mutable progress state for `readStreamCapped`, owned by the caller. Lets a
 * caller that races the read against a deadline (see
 * `src/workflows/executors/script.ts`) snapshot whatever has been read so
 * far via `snapshotCapped` even while the read promise is still pending —
 * e.g. because a leaked grandchild still holds the pipe's write end open.
 */
export interface CappedStreamState {
  chunks: Uint8Array[];
  total: number;
  truncated: boolean;
}

export function createCappedStreamState(): CappedStreamState {
  return { chunks: [], total: 0, truncated: false };
}

/** Snapshot whatever `readStreamCapped` has accumulated into `state` so far. */
export function snapshotCapped(state: CappedStreamState): CappedText {
  return { text: new TextDecoder().decode(Buffer.concat(state.chunks)), truncated: true };
}

/**
 * Read a stream up to `maxBytes`, discarding (but noting) any overflow.
 * Prevents an unsandboxed-output path from letting a spawned child OOM the
 * parent by writing unbounded stdout/stderr.
 *
 * Accepts an optional caller-owned `state` so the caller can snapshot
 * partial progress (via `snapshotCapped`) before this promise resolves.
 */
export async function readStreamCapped(
  stream: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  state: CappedStreamState = createCappedStreamState(),
): Promise<CappedText> {
  if (!stream) return { text: "", truncated: false };
  const reader = stream.getReader();

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;

    const remaining = maxBytes - state.total;
    if (remaining > 0) {
      const accepted = value.byteLength > remaining ? value.slice(0, remaining) : value;
      state.chunks.push(accepted);
      state.total += accepted.byteLength;
    }
    if (value.byteLength > remaining) state.truncated = true;
  }

  return {
    text: new TextDecoder().decode(Buffer.concat(state.chunks)),
    truncated: state.truncated,
  };
}
