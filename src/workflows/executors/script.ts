import { chown } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
import { isExecutorAllowedByDeployment } from "../../scripts-runtime/executors/registry";
import { MAX_SCRIPT_WALL_CLOCK_MS } from "../../scripts-runtime/executors/types";
import type { ExecutorMeta } from "../../types";
import {
  detachedProcessGroup,
  registerProcessGroup,
  terminateProcessGroup,
} from "../../utils/process-group";
import {
  buildSandboxedCommand,
  createCappedStreamState,
  DEFAULT_SANDBOX_LIMITS,
  readStreamCapped,
  resolveSandboxIdentity,
  type SandboxEnvironmentMode,
  type SandboxIdentity,
  sandboxSpawnEnv,
  snapshotCapped,
} from "../../utils/sandboxed-process";
import { EXTENSION_INLINE_SCRIPT_REFUSED, runActsAsExtension } from "../extension-inline-script";
import {
  enterCwdCommand,
  isAgentAuthoredRun,
  WORKFLOW_SCRIPT_IDENTITY_UNAVAILABLE,
  workflowScriptsUseReducedIdentity,
} from "../script-identity";
import { BaseExecutor, type ExecutorResult } from "./base";

/** Matches the inline scripts-runtime cap (src/scripts-runtime/executors/types.ts). */
const MAX_OUTPUT_BYTES = 1_048_576;

/**
 * How long to keep draining stdout/stderr AFTER the child has exited. Normally
 * both streams close immediately; the grace only matters when a killed script
 * leaked a grandchild that still holds the pipe write end, which must not hang
 * the workflow step forever.
 */
const STREAM_DRAIN_GRACE_MS = 5_000;

function unrefTimer(id: ReturnType<typeof globalThis.setTimeout>): void {
  if (typeof id === "object" && "unref" in id) (id as NodeJS.Timeout).unref();
}

/** Resolve `promise`, or fall back to `onDeadline()` if it takes longer than `ms`. */
function withDeadline<T>(promise: Promise<T>, ms: number, onDeadline: () => T): Promise<T> {
  return new Promise<T>((resolve) => {
    const id = globalThis.setTimeout(() => resolve(onDeadline()), ms);
    unrefTimer(id);
    promise.then(
      (value) => {
        globalThis.clearTimeout(id);
        resolve(value);
      },
      () => {
        globalThis.clearTimeout(id);
        resolve(onDeadline());
      },
    );
  });
}

// ─── Schemas ────────────────────────────────────────────────
const RESERVED_ENV_KEYS = new Set([
  "PATH",
  "HOME",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "PWD",
  "SHLVL",
  "OLDPWD",
  // These affect native loading or libc initialization before the wrapper's ulimit.
  "GCONV_PATH",
  "GLIBC_TUNABLES",
  "LOCPATH",
  "NLSPATH",
  "GETCONF_DIR",
  // Shell startup controls and variables Bash rewrites or owns.
  "BASH",
  "BASHOPTS",
  "BASHPID",
  "ENV",
  "SHELLOPTS",
  "IFS",
  "OPTIND",
  "OPTERR",
  "PS0",
  "PS1",
  "PS2",
  "PS3",
  "PS4",
  "PPID",
  "UID",
  "EUID",
  "LINENO",
  "RANDOM",
  "SRANDOM",
  "SECONDS",
  "EPOCHSECONDS",
  "EPOCHREALTIME",
  "HISTCMD",
  "COMP_WORDBREAKS",
  "_",
]);
const RESERVED_ENV_PREFIXES = ["LD_", "DYLD_", "BASH_"];

export const ScriptConfigSchema = z.object({
  runtime: z.enum(["bash", "ts", "python"]),
  script: z.string(),
  args: z.array(z.string()).optional(),
  env: z
    .record(
      z
        .string()
        .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "Invalid environment variable name")
        .refine(
          (key) => {
            const name = key.toUpperCase();
            return (
              !RESERVED_ENV_KEYS.has(name) &&
              !RESERVED_ENV_PREFIXES.some((prefix) => name.startsWith(prefix))
            );
          },
          {
            message: "Cannot override a reserved script environment variable",
          },
        ),
      z.string().refine((value) => !value.includes("\0"), {
        message: "Environment variable values cannot contain NUL bytes",
      }),
    )
    .optional(),
  timeout: z.number().int().min(1000).max(MAX_SCRIPT_WALL_CLOCK_MS).default(30_000),
  cwd: z.string().optional(),
});

const ScriptOutputSchema = z.object({
  exitCode: z.number(),
  stdout: z.string(),
  stderr: z.string(),
});

// ─── Executor ───────────────────────────────────────────────

const DEFAULT_TIMEOUT = 30_000;

export const WORKFLOW_SCRIPT_NATIVE_REFUSED =
  'Workflow script nodes run as a native subprocess, which is not permitted when deployment SCRIPT_EXECUTOR="quickjs"';

/**
 * The process of one `script` node. Without `runAs`, `cwd` is the directory of the process and its
 * TMPDIR, as the workflow wrote it. With `runAs`, HOME and TMPDIR are the scoped directory, which
 * that user owns, and the user enters `cwd` itself.
 */
export function buildScriptNodeSpawn(
  cmd: readonly string[],
  options: {
    cwd?: string;
    scopedTmpdir?: string;
    configEnv?: Record<string, string>;
    runAs?: SandboxIdentity;
  },
): { command: string[]; cwd: string | undefined; env: Readonly<Record<string, string>> } {
  const { cwd, scopedTmpdir, configEnv, runAs } = options;
  const workdir = runAs ? scopedTmpdir : (cwd ?? scopedTmpdir);
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    // The dropped identity cannot use the API's HOME.
    HOME: (runAs && scopedTmpdir) || (process.env.HOME ?? "/tmp"),
    LANG: process.env.LANG ?? "C.UTF-8",
    LC_ALL: process.env.LC_ALL ?? "C.UTF-8",
    TMPDIR: workdir ?? process.env.TMPDIR ?? "/tmp",
    ...configEnv,
  };
  const launch: SandboxEnvironmentMode = configEnv
    ? { kind: "spawn", env }
    : { kind: "inline", env: sandboxSpawnEnv(env) };
  return {
    command: buildSandboxedCommand(
      runAs && cwd ? enterCwdCommand(resolve(cwd), cmd) : cmd,
      env,
      DEFAULT_SANDBOX_LIMITS,
      launch.kind,
      runAs,
    ),
    cwd: workdir,
    env: launch.env,
  };
}

export class ScriptExecutor extends BaseExecutor<
  typeof ScriptConfigSchema,
  typeof ScriptOutputSchema
> {
  readonly type = "script";
  readonly mode = "instant" as const;
  readonly configSchema = ScriptConfigSchema;
  readonly outputSchema = ScriptOutputSchema;

  protected async execute(
    config: z.infer<typeof ScriptConfigSchema>,
    _context: Readonly<Record<string, unknown>>,
    meta: ExecutorMeta,
  ): Promise<ExecutorResult<z.infer<typeof ScriptOutputSchema>>> {
    const timeoutMs = config.timeout ?? DEFAULT_TIMEOUT;

    // A run that acts as an extension never runs code from its definition as a server process.
    // Install and activation refuse the node; this covers a version stored before that check.
    if (await runActsAsExtension(meta.runId)) {
      return {
        status: "failed",
        error: EXTENSION_INLINE_SCRIPT_REFUSED,
        output: { exitCode: -1, stdout: "", stderr: EXTENSION_INLINE_SCRIPT_REFUSED },
        retryable: false,
      };
    }

    // Same deployment ceiling as inline and durable script runs; checked per run because the setting can change after the workflow was saved.
    if (!isExecutorAllowedByDeployment("native")) {
      return {
        status: "failed",
        error: WORKFLOW_SCRIPT_NATIVE_REFUSED,
        output: { exitCode: -1, stdout: "", stderr: WORKFLOW_SCRIPT_NATIVE_REFUSED },
      };
    }

    // Same identity as the native script executor: nobody:nogroup on a root API.
    const dropPrivileges = workflowScriptsUseReducedIdentity();
    const runAs = dropPrivileges ? resolveSandboxIdentity() : undefined;
    if (dropPrivileges && !runAs && (await isAgentAuthoredRun(meta.runId))) {
      return {
        status: "failed",
        error: WORKFLOW_SCRIPT_IDENTITY_UNAVAILABLE,
        output: { exitCode: -1, stdout: "", stderr: WORKFLOW_SCRIPT_IDENTITY_UNAVAILABLE },
        retryable: false,
      };
    }

    try {
      // The timeout lives INSIDE runScript so it can actually SIGKILL the child.
      // Racing the timeout against the spawn promise out here (the previous
      // shape) only abandoned the promise: a sleeping script kept running past
      // the deadline — the CPU ulimit does not bound sleep — and its scoped
      // tmpdir was deleted out from under a live process.
      const result = await this.runScript(config, timeoutMs, runAs);

      // Non-zero exit code is a hard failure — mark the step failed so the
      // workflow engine stops the branch and operators can see what went wrong.
      if (result.exitCode !== 0) {
        return {
          status: "failed",
          error: result.stderr || `Script exited with code ${result.exitCode}`,
          output: result as z.infer<typeof ScriptOutputSchema>,
        };
      }

      // If stdout is valid JSON object, merge parsed fields into output
      // so downstream nodes can access them via {{myScript.field}} interpolation
      // (mirrors how agent-task nodes parse JSON in resume.ts)
      let output: Record<string, unknown> = result;
      if (result.stdout) {
        try {
          const parsed = JSON.parse(result.stdout);
          if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
            output = { ...result, ...parsed };
          }
        } catch {
          // Not valid JSON — keep raw {exitCode, stdout, stderr}
        }
      }

      return {
        status: "success",
        output: output as z.infer<typeof ScriptOutputSchema>,
        nextPort: "success",
      };
    } catch (err) {
      // Populate a structured output payload so the failure surfaces in
      // get-workflow-run instead of leaving `output: null` and forcing operators
      // to dig through logs. Mirrors the non-zero-exit path above and the
      // litmus-gate `mustPass: false` mirror-into-output convention.
      const message = err instanceof Error ? err.message : String(err);
      const isTimeout = message.startsWith("Script timed out after");
      return {
        status: "failed",
        error: `Script execution error: ${message}`,
        output: {
          exitCode: -1,
          stdout: "",
          stderr: isTimeout ? message : `Script execution error: ${message}`,
        } as z.infer<typeof ScriptOutputSchema>,
      };
    }
  }

  private async runScript(
    config: z.infer<typeof ScriptConfigSchema>,
    timeoutMs: number,
    runAs?: SandboxIdentity,
  ): Promise<{
    exitCode: number;
    stdout: string;
    stderr: string;
  }> {
    const { runtime, script, args = [], cwd } = config;
    let cmd: string[];

    switch (runtime) {
      case "bash":
        // bash stops option parsing after the `-c script` pair — the next
        // argument always binds positionally to $0 (confirmed empirically:
        // `bash -c '...' --eval=x` never executes `x`), so no `--` is needed
        // here and adding one would shift $0 into args[0], breaking existing
        // workflows that rely on that binding.
        cmd = ["bash", "-c", script, ...args];
        break;
      case "ts":
        // `bun -e` keeps parsing recognized flags (e.g. `--eval=`, `--preload=`)
        // out of trailing argv and RUNS them — confirmed empirically that an
        // interpolated arg literally named `--eval=<code>` executes as a second
        // script. `--` forces Bun to stop flag parsing and treat everything
        // after it as positional data, with no change to `Bun.argv` indexing
        // (verified: `Bun.argv` is identical with and without `--`).
        cmd = ["bun", "-e", script, "--", ...args];
        break;
      case "python":
        // python3 also stops option parsing after `-c script` (confirmed
        // empirically: trailing args, including another `-c`, land verbatim
        // in sys.argv and are never executed), so no `--` is needed.
        cmd = ["python3", "-c", script, ...args];
        break;
    }

    // Workflow-authored scripts run with attacker-influenceable data available
    // via {{...}} interpolation into args/env (trigger/webhook payloads etc).
    // Source interpolation is restricted to the engine's trusted-source
    // allowlist. Loader/shell env names are rejected by config validation before
    // spawn. Use ulimits + an explicit env (never the server's full process.env,
    // which carries operator secrets) + a scoped tmpdir
    // when the workflow author didn't pin an explicit `cwd`, or when the script
    // runs as another user, which needs a directory it can write.
    const scopedTmpdir =
      cwd && !runAs
        ? undefined
        : `${process.env.TMPDIR ?? "/tmp"}/workflow-script-${crypto.randomUUID()}`;

    try {
      if (scopedTmpdir) {
        await Bun.$`mkdir -p ${scopedTmpdir}`;
        if (runAs) await chown(scopedTmpdir, runAs.uid, runAs.gid);
      }
      const spawn = buildScriptNodeSpawn(cmd, { cwd, scopedTmpdir, configEnv: config.env, runAs });
      const proc = registerProcessGroup(
        Bun.spawn(spawn.command, {
          stdout: "pipe",
          stderr: "pipe",
          cwd: spawn.cwd,
          detached: detachedProcessGroup,
          env: spawn.env,
        }),
      );

      // Drain both pipes concurrently with the wait — a script producing more
      // than a pipe buffer of output would otherwise block forever on write.
      // Each gets its own progress state so the STREAM_DRAIN_GRACE_MS
      // deadline below can snapshot whatever was captured so far instead of
      // discarding it — see withDeadline usage.
      const stdoutState = createCappedStreamState();
      const stderrState = createCappedStreamState();
      const stdoutPromise = readStreamCapped(proc.stdout, MAX_OUTPUT_BYTES, stdoutState);
      const stderrPromise = readStreamCapped(proc.stderr, MAX_OUTPUT_BYTES, stderrState);

      let timedOut = false;
      const killTimer = globalThis.setTimeout(() => {
        timedOut = true;
        // The shared teardown escalates to SIGKILL if the shell traps SIGTERM.
        try {
          void terminateProcessGroup(proc.pid);
        } catch {
          // Already reaped — nothing to kill.
        }
      }, timeoutMs);
      unrefTimer(killTimer);

      let exitCode: number;
      try {
        exitCode = await proc.exited;
        await terminateProcessGroup(proc.pid);
      } finally {
        globalThis.clearTimeout(killTimer);
      }

      if (timedOut) {
        // The child is dead and its output is discarded on timeout, so don't
        // block on pipes a leaked grandchild may still hold open.
        stdoutPromise.catch(() => {});
        stderrPromise.catch(() => {});
        throw new Error(`Script timed out after ${timeoutMs}ms`);
      }

      // The child exited on its own; bound the remaining drain so a leaked
      // grandchild holding the pipe write end can't stall the step forever.
      // On deadline, snapshot whatever each stream captured before giving up
      // — the read promise may still be pending (a leaked descendant can
      // hold the pipe open indefinitely), but the bytes already read are
      // real output and must not be thrown away.
      const [stdout, stderr] = await Promise.all([
        withDeadline(stdoutPromise, STREAM_DRAIN_GRACE_MS, () => snapshotCapped(stdoutState)),
        withDeadline(stderrPromise, STREAM_DRAIN_GRACE_MS, () => snapshotCapped(stderrState)),
      ]);

      // A `truncated` stream (whether from hitting MAX_OUTPUT_BYTES or from
      // the drain deadline above) gets an explicit marker rather than being
      // presented as complete — silently truncating a script's real stdout
      // (e.g. mid-JSON) would otherwise look like a clean, complete result to
      // downstream workflow nodes.
      return {
        exitCode,
        stdout: (stdout.truncated ? `${stdout.text}\n…[stdout truncated]` : stdout.text).trimEnd(),
        stderr: (stderr.truncated ? `${stderr.text}\n…[stderr truncated]` : stderr.text).trimEnd(),
      };
    } finally {
      // Reached only after `await proc.exited` above, so the scoped dir is never
      // deleted while a live child is still using it as its cwd/TMPDIR.
      if (scopedTmpdir) await Bun.$`rm -rf ${scopedTmpdir}`.catch(() => {});
    }
  }
}
