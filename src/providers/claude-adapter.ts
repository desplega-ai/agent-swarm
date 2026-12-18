import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  copyFile,
  mkdir,
  readFile,
  realpath,
  rename,
  rmdir,
  stat,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { deriveDefaultRoute, routeCredentialStatus, routeUnsetEnv } from "@desplega/model-routing";
import { type Span, trace } from "@opentelemetry/api";
import {
  contextBoundNoteMarkerPath,
  contextStatePath,
  recordContextState,
} from "../hooks/context-bound-note";
import {
  type RunStopHookSessionSummaryOpts,
  runStopHookSessionSummarySubprocess,
} from "../hooks/hook";
import { isClaudeBridgeEffective, resolveClaudeTransport } from "../utils/claude-transport";
import { getContextWindowSize } from "../utils/context-window";
import { CLAUDE_CREDENTIALS_HINT, validateClaudeCredentials } from "../utils/credentials";
import { isEnvFlagEnabled } from "../utils/env-flag";
import {
  parseStderrForErrors,
  RATE_LIMIT_WINDOWS_EVENT,
  redactRateLimitEventLine,
  SessionErrorTracker,
  trackErrorFromJson,
} from "../utils/error-tracker";
import { withFileLock } from "../utils/file-lock";
import { fetchInstalledMcpServers } from "../utils/mcp-server-fetcher";
import { swarmRuntimeInstanceId } from "../utils/multi-runtime";
import { getOpenRouterAttributionHeaders } from "../utils/openrouter-base-url";
import {
  detachedProcessGroup,
  registerProcessGroup,
  terminateProcessGroup,
} from "../utils/process-group";
import { scrubSecrets } from "../utils/secret-scrubber";
import { ClaudeBackgroundKeepalive } from "./claude-background-keepalive";
import {
  type ClaudeFlagSettings,
  claudeFlagSettings,
  claudeThinkingDisplayArgs,
  MIN_CLAUDE_THINKING_DISPLAY_VERSION,
  mergeClaudeSettingsArgs,
} from "./claude-flag-settings";
import { ClaudeUsageAccumulator, normalizeClaudeMessage } from "./claude-session-events";
import { resolveSlashSkillPrompt } from "./codex-skill-resolver";
import { buildOtelTraceparentEnv, isHarnessOtelEnabled } from "./otel-env";
import { applyReasoningEffort, type ReasoningEffort } from "./reasoning-effort";
import type {
  CostData,
  CredStatus,
  ProviderAdapter,
  ProviderEvent,
  ProviderResult,
  ProviderSession,
  ProviderSessionConfig,
  ProviderTraits,
  SteerDelivery,
  SteerDeliveryResult,
} from "./types";

/**
 * Predicate used by the worker boot loop and the credential-status endpoint.
 * The claude harness is ready when its default route (subscription, API key,
 * gateway, Foundry, Bedrock, or Vertex; see `deriveDefaultRoute`) has every
 * env var it needs. With no route at all, the two first-party credentials are
 * listed as missing.
 */
export function checkClaudeCredentials(env: Record<string, string | undefined>): CredStatus {
  const route = deriveDefaultRoute("claude", env);
  if (!route) {
    return {
      ready: false,
      missing: ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"],
      hint: CLAUDE_CREDENTIALS_HINT,
    };
  }
  const status = routeCredentialStatus(route, env);
  if (status.ready) return { ready: true, missing: [], satisfiedBy: "env" };
  return { ready: false, missing: status.missing, hint: status.hint };
}

/**
 * `env` without the credentials its claude default route does not use. On a
 * gateway or cloud route this drops `CLAUDE_CODE_OAUTH_TOKEN`: Claude Code
 * 2.1.286 sends that token as `Authorization: Bearer` to ANTHROPIC_BASE_URL
 * whenever no gateway key outranks it, and claude-bridge authenticates from it.
 *
 * Dropped keys are blanked, not deleted, so the `?? process.env` fallbacks in
 * the binary/transport resolvers cannot bring them back. On routes that leave
 * api.anthropic.com they are blanked even when `env` lacks them. Claude Code
 * treats a blank token as unset (verified on 2.1.286).
 */
export function withClaudeRouteEnv(
  env: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const route = deriveDefaultRoute("claude", env);
  if (!route) return env;
  const firstParty = route.provider === "anthropic";
  const unset = routeUnsetEnv("claude", route).filter((key) =>
    firstParty ? env[key] : env[key] !== "",
  );
  if (unset.length === 0) return env;
  const next = { ...env };
  for (const key of unset) next[key] = "";
  return next;
}

/** Task file data written to /tmp for hook to read */
interface TaskFileData {
  taskId: string;
  agentId: string;
  startedAt: string;
}

export function getTaskFilePath(key: string | number): string {
  return `/tmp/agent-swarm-task-${key}.json`;
}

async function writeTaskFile(key: string | number, data: TaskFileData): Promise<string> {
  const filePath = getTaskFilePath(key);
  await writeFile(filePath, JSON.stringify(data, null, 2));
  return filePath;
}

export async function cleanupTaskFile(key: string | number): Promise<void> {
  const taskFilePath = getTaskFilePath(key);
  for (const path of [
    taskFilePath,
    contextStatePath(taskFilePath),
    contextBoundNoteMarkerPath(taskFilePath),
  ]) {
    try {
      await unlink(path);
    } catch {
      // File might already be deleted or never created
    }
  }
}

/**
 * Parse `CLAUDE_BINARY` into argv prefix tokens.
 *
 * Accepts a single binary name (`"claude"`), an absolute path, or a
 * whitespace-separated command string. Trim + split on `/\s+/`. No shell parsing, no
 * quote handling — keep it tiny and predictable. Empty / missing → `["claude"]`.
 *
 * Exported for unit testing.
 */
export function parseClaudeBinary(raw: string | undefined): string[] {
  const trimmed = (raw ?? "claude").trim();
  if (trimmed === "") return ["claude"];
  return trimmed.split(/\s+/);
}

const MIN_CLAUDE_QUEUE_STEERING_VERSION = [2, 1, 205] as const;
const CLAUDE_VERSION_PROBE_TIMEOUT_MS = 1_000;
const CLAUDE_VERSION_PROBE_MAX_BUFFER_BYTES = 64 * 1024;

/**
 * Operator kill-switch for the stream-json invocation path.
 *
 * Queued steering on the raw CLI requires `--input-format stream-json`, which
 * replaces `-p <prompt>` with a stdin message — a change to how *every* claude
 * task is launched, not just steered ones. `CLAUDE_QUEUE_STEERING=0` forces the
 * long-standing `-p` invocation back without a code change; `=1` forces the
 * stream-json path without probing. Unset (the default) probes `--version`.
 */
export function resolveClaudeQueueSteeringOverride(
  env: Record<string, string | undefined>,
): boolean | undefined {
  const raw = env.CLAUDE_QUEUE_STEERING?.trim().toLowerCase();
  if (!raw) return undefined;
  if (["0", "false", "off", "no"].includes(raw)) return false;
  if (["1", "true", "on", "yes"].includes(raw)) return true;
  return undefined;
}

/** True when `claude --version` output reports at least `minimum`; unknown output is false. */
export function claudeVersionAtLeast(
  versionOutput: string | undefined,
  minimum: readonly number[],
): boolean {
  const match =
    versionOutput?.match(/claude(?: code)? version:\s*(\d+)\.(\d+)\.(\d+)/i) ??
    versionOutput?.match(/(\d+)\.(\d+)\.(\d+)\s*\(Claude Code\)/i);
  if (!match) return false;

  const detected = match.slice(1, 4).map(Number);
  for (let index = 0; index < minimum.length; index++) {
    const actual = detected[index] ?? 0;
    const floor = minimum[index] ?? 0;
    if (actual !== floor) return actual > floor;
  }
  return true;
}

function supportsClaudeQueueSteering(versionOutput: string | undefined): boolean {
  return claudeVersionAtLeast(versionOutput, MIN_CLAUDE_QUEUE_STEERING_VERSION);
}

function claudeUserMessage(text: string): string {
  return `${JSON.stringify({
    type: "user",
    message: { role: "user", content: text },
    parent_tool_use_id: null,
  })}\n`;
}

/**
 * Resolve the effective `CLAUDE_BINARY` for a worker (raw string, pre-parse).
 *
 * Precedence (highest first), mirroring `resolveHarnessProvider`:
 *   1. `resolvedEnv.CLAUDE_BINARY` — overlay from `swarm_config`
 *      (scoped repo > agent > global, applied by `fetchResolvedEnv` in
 *      `src/commands/runner.ts`). Lets operators flip a worker via
 *      `set-config` without a container restart.
 *   2. `fallbackEnv.CLAUDE_BINARY` — raw `process.env` (container env).
 *   3. `"claude"` — final default; no behavior change for users who don't set it.
 *
 * Returns the raw string (caller pipes through `parseClaudeBinary` for argv split).
 *
 * Exported for unit testing.
 */
export function resolveClaudeBinary(
  resolvedEnv: Record<string, string | undefined>,
  fallbackEnv: Record<string, string | undefined> = process.env,
): string {
  const candidate = resolvedEnv.CLAUDE_BINARY?.trim() || fallbackEnv.CLAUDE_BINARY?.trim();
  return candidate || "claude";
}

const CLAUDE_BRIDGE_BINARY = "claude-bridge";
const CLAUDE_BRIDGE_LOCAL_AUTH_ARG = "--desplega-local-auth";
const LEGACY_CLAUDE_BRIDGE_COMPAT_BINARY = "shan" + "non";
const CLAUDE_BRIDGE_LOCAL_AUTH_ENV_VARS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_CUSTOM_HEADERS",
  "ANTHROPIC_MODEL",
] as const;

/**
 * Parse a boolean env toggle. Only true/1 enable and false/0 disable; unset
 * and invalid values are treated as disabled.
 *
 * Exported for unit testing.
 */
export function parseClaudeBridgeEnabled(raw: string | undefined): boolean {
  const normalized = raw?.trim().toLowerCase();
  return normalized === "true" || normalized === "1";
}

/**
 * Resolve the reloadable claude-bridge toggle from the same resolved-env
 * overlay used for `CLAUDE_BINARY`.
 *
 * Exported for unit testing.
 */
export function resolveClaudeBridgeEnabled(
  resolvedEnv: Record<string, string | undefined>,
  fallbackEnv: Record<string, string | undefined> = process.env,
): boolean {
  const candidate =
    resolvedEnv.SWARM_USE_CLAUDE_BRIDGE?.trim() || fallbackEnv.SWARM_USE_CLAUDE_BRIDGE?.trim();
  return parseClaudeBridgeEnabled(candidate);
}

/**
 * Resolve the claude binary argv, gating claude-bridge on an OAuth token.
 *
 * claude-bridge exists to keep subscription/OAuth billing correct by driving
 * the real interactive Claude TUI in tmux. It authenticates the child claude
 * from `CLAUDE_CODE_OAUTH_TOKEN` only — it deliberately strips `ANTHROPIC_*`
 * from the launched process — so it cannot run on an Anthropic API key. And
 * API-key billing is identical headless vs interactive, so there's no reason to
 * pay the bridge's complexity/footguns when only an API key is available.
 *
 * Therefore: only route through claude-bridge when an OAuth token is present.
 * If the bridge is requested (`SWARM_USE_CLAUDE_BRIDGE`) but no OAuth token is
 * set, fall back to stock `claude`, which Claude Code authenticates fine from
 * the API key. `bridgeRequestedWithoutOAuth` lets the caller log why.
 *
 * Exported for unit testing.
 */
export function resolveClaudeBinaryArgv(
  resolvedEnv: Record<string, string | undefined>,
  fallbackEnv: Record<string, string | undefined> = process.env,
): {
  raw: string;
  argv: string[];
  useClaudeBridge: boolean;
  bridgeRequestedWithoutOAuth: boolean;
} {
  const bridgeRequested = resolveClaudeBridgeEnabled(resolvedEnv, fallbackEnv);
  const hasOAuthToken = Boolean(
    (resolvedEnv.CLAUDE_CODE_OAUTH_TOKEN ?? fallbackEnv.CLAUDE_CODE_OAUTH_TOKEN)?.trim(),
  );
  const useClaudeBridge = bridgeRequested && hasOAuthToken;
  const raw = useClaudeBridge
    ? CLAUDE_BRIDGE_BINARY
    : resolveClaudeBinary(resolvedEnv, fallbackEnv);
  return {
    raw,
    argv: parseClaudeBinary(raw),
    useClaudeBridge,
    bridgeRequestedWithoutOAuth: bridgeRequested && !hasOAuthToken,
  };
}

function isLegacyClaudeBridgeCompatBinary(raw: string): boolean {
  return raw.toLowerCase().includes(LEGACY_CLAUDE_BRIDGE_COMPAT_BINARY);
}

function withClaudeBridgeAuthArgs(
  argv: readonly string[],
  sourceEnv: Record<string, string | undefined>,
): string[] {
  if (sourceEnv.CLAUDE_CODE_OAUTH_TOKEN) {
    return [...argv];
  }

  if (CLAUDE_BRIDGE_LOCAL_AUTH_ENV_VARS.some((name) => sourceEnv[name])) {
    return [...argv, CLAUDE_BRIDGE_LOCAL_AUTH_ARG];
  }

  return [...argv];
}

const execFileAsync = promisify(execFile);

/**
 * Pre-seed `~/.claude.json` so Claude Code treats `dirs` as trusted. Untrusted
 * workspaces make headless `claude -p` ignore `permissions.allow` from
 * `.claude/settings.json`, and block the interactive trust dialog in tmux.
 *
 * Read-merge-write: sets `projects[dir].hasTrustDialogAccepted`, keeps every
 * other key, skips the write when nothing changes, and renames a temp file into
 * place (mode preserved). A malformed file is backed up, not clobbered. The
 * whole cycle runs under the `~/.claude.json.lock` mkdir lock Claude Code uses.
 *
 * Exported for unit testing.
 */
export async function preseedClaudeTrustDialog(
  dirs: string[],
  // Prefer `$HOME` over `homedir()`: Bun's `os.homedir()` ignores HOME mutations.
  homeDir: string = process.env.HOME ?? homedir(),
): Promise<void> {
  const claudeJsonPath = join(homeDir, ".claude.json");
  const seed = async () => {
    // A foreign writer (Claude Code itself) can still take over our mkdir lock,
    // so confirm the write landed and redo it if an overwrite dropped our entries.
    for (let attempt = 1; ; attempt++) {
      await withClaudeJsonLock(claudeJsonPath, () => seedTrustLocked(claudeJsonPath, dirs));
      if (await trustPersisted(claudeJsonPath, dirs)) return;
      if (attempt >= CLAUDE_JSON_ATTEMPTS) {
        throw new Error(
          `trust entries for ${dirs.join(", ")} did not persist in ${claudeJsonPath}`,
        );
      }
    }
  };
  // Writers in this swarm exclude each other with a kernel flock, which a
  // suspended or slow holder keeps and a dead one releases. No staleness
  // threshold, so no second writer can enter a transaction that is still running.
  const locked = await withFileLock(`${claudeJsonPath}.swarm-lock`, seed, {
    waitMs: CLAUDE_JSON_LOCK_TIMEOUT_MS,
  });
  if (locked.acquired) return;
  if (locked.reason === "busy") {
    throw new Error(`timed out waiting for ${claudeJsonPath}.swarm-lock`);
  }
  // Fail closed: the mkdir lock is lease-based, so without the flock a paused
  // writer can resume after a takeover and commit an older snapshot over a newer one.
  throw new Error(
    locked.reason === "unsupported"
      ? `flock unavailable; not seeding trust in ${claudeJsonPath}`
      : `cannot open ${claudeJsonPath}.swarm-lock: ${locked.error}`,
  );
}

// Claude Code's own writer (proper-lockfile) takes `mkdir <file>.lock` and
// treats a lock whose mtime is older than 10s as stale. We follow that protocol
// so Claude Code and we exclude each other; our own writers are already
// serialized by the flock above, so stale takeover only ever races Claude Code.
const CLAUDE_JSON_LOCK_STALE_MS = 10_000;
const CLAUDE_JSON_LOCK_RENEW_MS = 3_000;
const CLAUDE_JSON_LOCK_TIMEOUT_MS = 15_000;
const CLAUDE_JSON_ATTEMPTS = 5;

async function withClaudeJsonLock<T>(claudeJsonPath: string, fn: () => Promise<T>): Promise<T> {
  const lockPath = `${claudeJsonPath}.lock`;
  const ino = await acquireClaudeJsonLock(lockPath, Date.now() + CLAUDE_JSON_LOCK_TIMEOUT_MS);
  // Touch and remove the lock only while it is still the directory we created.
  const ifOwned = async (act: () => Promise<unknown>) => {
    const current = await stat(lockPath).catch(() => null);
    if (current?.ino === ino) await act().catch(() => {});
  };
  const renew = setInterval(
    () =>
      void ifOwned(() => {
        const now = new Date();
        return utimes(lockPath, now, now);
      }),
    CLAUDE_JSON_LOCK_RENEW_MS,
  );
  renew.unref?.();
  try {
    return await fn();
  } finally {
    clearInterval(renew);
    await ifOwned(() => rmdir(lockPath));
  }
}

async function acquireClaudeJsonLock(lockPath: string, deadline: number): Promise<number> {
  for (;;) {
    try {
      await mkdir(lockPath);
      return (await stat(lockPath)).ino;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST" && code !== "ENOENT") throw err; // ENOENT: removed under us
    }
    const seen = await stat(lockPath).catch(() => null);
    if (!seen) continue; // lock vanished; retry the mkdir
    if (Date.now() - seen.mtimeMs > CLAUDE_JSON_LOCK_STALE_MS) {
      // rmdir only removes an empty directory; re-check identity right before so
      // a lock that changed hands since we looked is left alone.
      const again = await stat(lockPath).catch(() => null);
      if (again?.ino === seen.ino && again.mtimeMs === seen.mtimeMs) {
        await rmdir(lockPath).catch(() => {});
      }
      continue;
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${lockPath}`);
    await new Promise((r) => setTimeout(r, 20 + Math.random() * 30));
  }
}

async function trustPersisted(claudeJsonPath: string, dirs: string[]): Promise<boolean> {
  try {
    const parsed = JSON.parse(await readFile(claudeJsonPath, "utf-8"));
    const projects = (parsed?.projects ?? {}) as Record<string, Record<string, unknown>>;
    return dirs.every((d) => projects[d]?.hasTrustDialogAccepted === true);
  } catch {
    return false;
  }
}

async function seedTrustLocked(claudeJsonPath: string, dirs: string[]): Promise<void> {
  let data: Record<string, unknown> = {};
  let mode: number | undefined;
  try {
    mode = (await stat(claudeJsonPath)).mode & 0o777;
    const parsed = JSON.parse(await readFile(claudeJsonPath, "utf-8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("not a JSON object");
    }
    data = parsed as Record<string, unknown>;
  } catch (err) {
    if (mode !== undefined) {
      const backup = `${claudeJsonPath}.malformed-${Date.now()}`;
      await copyFile(claudeJsonPath, backup);
      console.warn(
        scrubSecrets(
          `\x1b[33m[claude]\x1b[0m ${claudeJsonPath} is unreadable (${err}); backed up to ${backup}`,
        ),
      );
    }
  }

  const projects = (data.projects ?? {}) as Record<string, Record<string, unknown>>;
  let changed = false;
  for (const dir of dirs) {
    const existing = projects[dir] ?? {};
    if (existing.hasTrustDialogAccepted === true) continue;
    projects[dir] = {
      ...existing,
      hasTrustDialogAccepted: true,
      hasCompletedProjectOnboarding: true,
    };
    changed = true;
  }
  if (!changed) return;
  data.projects = projects;

  const tmp = `${claudeJsonPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: mode ?? 0o600, flag: "wx" });
    await rename(tmp, claudeJsonPath);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
  console.log(
    scrubSecrets(
      `\x1b[2m[claude]\x1b[0m Pre-seeded trust for ${dirs.join(", ")} in ${claudeJsonPath}`,
    ),
  );
}

/**
 * Directories Claude Code keys trust by for `cwd`: its real path, plus the main
 * checkout when `cwd` is a git worktree. Non-repo cwds yield just the real path.
 */
export async function resolveClaudeTrustDirs(cwd: string): Promise<string[]> {
  const dirs = [await realpath(cwd).catch(() => cwd)];
  try {
    // The first `worktree` entry is the primary checkout; a bare repo is marked
    // `bare` and has no checkout. Metadata parents (`dirname(--git-common-dir)`)
    // are not trusted: with --separate-git-dir they are unrelated paths.
    const { stdout } = await execFileAsync("git", ["-C", cwd, "worktree", "list", "--porcelain"]);
    const first = stdout.split("\n\n")[0]?.split("\n") ?? [];
    const path = first.find((l) => l.startsWith("worktree "))?.slice("worktree ".length);
    if (path && !first.includes("bare")) {
      let main = path;
      // With --separate-git-dir the entry is the git dir; the checkout is `core.worktree`.
      const configured = await execFileAsync("git", [
        "--git-dir",
        path,
        "config",
        "--get",
        "core.worktree",
      ]).then(
        (r) => r.stdout.trim(),
        () => "",
      );
      if (configured) main = resolve(path, configured);
      main = await realpath(main);
      // A real checkout has a `.git` file or directory at its root.
      if (
        await stat(join(main, ".git")).then(
          () => true,
          () => false,
        )
      ) {
        if (!dirs.includes(main)) dirs.push(main);
      }
    }
  } catch {
    // git missing or cwd is not a repo
  }
  return dirs;
}

/**
 * Merge a base MCP config (typically read from `.mcp.json`) with freshly-resolved
 * installed servers from the API, and inject the per-task `X-Source-Task-Id` header
 * into the `agent-swarm` entry.
 *
 * Precedence: installed servers from the API WIN over entries already in `.mcp.json`.
 * This guards against stale credentials from a `.mcp.json` that was written once at
 * container startup and never refreshed (see issue #369). The per-session fetch
 * carries current OAuth tokens / rotated secrets / up-to-date installs.
 *
 * Exported for unit testing.
 */
export function mergeMcpConfig(
  baseConfig: { mcpServers?: Record<string, unknown> } | null,
  installedServers: Record<string, Record<string, unknown>> | null,
  taskId: string,
  contextKey?: string,
  runtimeInstanceId?: string,
  traceHeaders?: Record<string, string>,
  claimEpoch?: number,
): { mcpServers: Record<string, unknown> } {
  const config: { mcpServers: Record<string, unknown> } = {
    mcpServers: { ...(baseConfig?.mcpServers ?? {}) },
  };

  // Installed servers from the API always win — fresh credentials replace stale ones.
  if (installedServers) {
    for (const [name, serverConfig] of Object.entries(installedServers)) {
      config.mcpServers[name] = serverConfig;
    }
  }

  // Find the agent-swarm server entry (could be named "agent-swarm" or similar)
  const serverKey = Object.keys(config.mcpServers).find(
    (k) =>
      k === "agent-swarm" ||
      ((config.mcpServers[k] as Record<string, unknown>)?.headers &&
        ((config.mcpServers[k] as Record<string, Record<string, unknown>>).headers?.[
          "X-Agent-ID"
        ] as unknown)),
  );
  if (serverKey) {
    const server = config.mcpServers[serverKey] as Record<string, unknown>;
    if (!server.headers) server.headers = {};
    (server.headers as Record<string, string>)["X-Source-Task-Id"] = taskId;
    if (claimEpoch !== undefined) {
      (server.headers as Record<string, string>)["X-Task-Claim-Epoch"] = String(claimEpoch);
    }
    if (contextKey) {
      (server.headers as Record<string, string>)["X-Context-Key"] = contextKey;
    }
    if (runtimeInstanceId) {
      (server.headers as Record<string, string>)["X-Runtime-Instance-ID"] = runtimeInstanceId;
    }
    Object.assign(server.headers as Record<string, string>, traceHeaders);
  }

  // Third-party servers stay behind tool search, even tools their authors mark
  // to load upfront: each upfront schema rides in every API call. An explicit
  // alwaysLoad wins, also from the .mcp.json entry that a refreshed server
  // replaces. Every swarm server keeps its own per-tool preloads.
  const baseServers = (baseConfig?.mcpServers ?? {}) as Record<string, unknown>;
  for (const [name, entry] of Object.entries(config.mcpServers)) {
    if (!entry || typeof entry !== "object" || "alwaysLoad" in entry) continue;
    const headers = (entry as { headers?: Record<string, unknown> }).headers;
    if (name === serverKey || name === "agent-swarm" || headers?.["X-Agent-ID"]) continue;
    const basePin = (baseServers[name] as { alwaysLoad?: unknown } | undefined)?.alwaysLoad;
    config.mcpServers[name] = {
      ...entry,
      alwaysLoad: typeof basePin === "boolean" ? basePin : false,
    };
  }

  return config;
}

/**
 * Create a per-session MCP config file with X-Source-Task-Id header injected
 * and installed MCP servers merged in. Each session gets its own copy at
 * `/tmp/mcp-<taskId>.json`, passed to Claude via `--mcp-config`, so the shared
 * `.mcp.json` is never modified. Returns the path, or null if there's nothing
 * to write.
 *
 * Exported for unit testing.
 */
export async function createSessionMcpConfig(
  cwd: string,
  taskId: string,
  installedServers?: Record<string, Record<string, unknown>> | null,
  contextKey?: string,
  traceHeaders?: Record<string, string>,
  claimEpoch?: number,
): Promise<string | null> {
  // Collect every .mcp.json from cwd up to filesystem root. Stopping at the first
  // match silently drops the swarm-managed /workspace/.mcp.json when the cloned
  // repo ships its own .mcp.json (e.g. Datadog) — so we merge all layers, with
  // rootmost winning on key conflicts.
  const mcpJsonPaths: string[] = [];
  let searchDir = cwd;
  while (true) {
    const candidate = join(searchDir, ".mcp.json");
    if (await Bun.file(candidate).exists()) {
      mcpJsonPaths.push(candidate);
    }
    const parent = dirname(searchDir);
    if (parent === searchDir) break;
    searchDir = parent;
  }

  if (mcpJsonPaths.length === 0 && !installedServers) return null;

  // Merge deepest → rootmost so rootmost (swarm) overrides cwd-ward layers.
  const mergedServers: Record<string, unknown> = {};
  for (const path of mcpJsonPaths) {
    try {
      const layer = (await Bun.file(path).json()) as { mcpServers?: Record<string, unknown> };
      if (layer?.mcpServers) Object.assign(mergedServers, layer.mcpServers);
    } catch (err) {
      console.warn(`\x1b[33m[claude]\x1b[0m Skipping malformed ${path}: ${err}`);
    }
  }

  if (Object.keys(mergedServers).length === 0 && !installedServers) return null;

  try {
    const config = mergeMcpConfig(
      { mcpServers: mergedServers },
      installedServers ?? null,
      taskId,
      contextKey,
      swarmRuntimeInstanceId(),
      traceHeaders,
      claimEpoch,
    );
    const sessionConfigPath =
      claimEpoch !== undefined
        ? `/tmp/mcp-${taskId}-${claimEpoch}.json`
        : `/tmp/mcp-${taskId}.json`;
    await writeFile(sessionConfigPath, JSON.stringify(config, null, 2));
    return sessionConfigPath;
  } catch (err) {
    console.warn(`\x1b[33m[claude]\x1b[0m Failed to create session MCP config: ${err}`);
    return null;
  }
}

/**
 * Build the OpenTelemetry env additions for a spawned Claude Code subprocess.
 *
 * Gated behind `SWARM_ENABLE_HARNESS_OTEL` (or the deprecated
 * `SWARM_ENABLE_CLAUDE_CODE_OTEL` alias), read per-spawn from the resolved
 * swarm-config env (`config.env`), so flipping the config takes effect on the
 * next session without a container restart. When the gate is off this returns
 * `{}` and spawn behavior is unchanged.
 *
 * When on:
 *  - Injects a W3C `TRACEPARENT` (+ `TRACESTATE` when non-empty) derived from
 *    the active worker span (see `buildOtelTraceparentEnv`). Claude Code reads
 *    `TRACEPARENT` in `-p` mode and parents its `claude_code.interaction` span
 *    to it instead of starting a fresh root — so claude's spans nest inside
 *    our `worker.session` trace.
 *  - Pins privacy-safe defaults (prompt / tool-detail / tool-content logging
 *    off, account UUID off). These are Claude-Code-specific. `scrubSecrets`
 *    does NOT run on Claude Code's exported OTEL payloads, so these stay off.
 *    Idempotent: a value already present in the resolved env (operator
 *    override) is left untouched.
 *
 * This does NOT set `CLAUDE_CODE_ENABLE_TELEMETRY` or the `OTEL_*` exporters —
 * those stay operator-controlled via swarm config, independent of this gate.
 */
export function buildClaudeCodeOtelEnv(
  sourceEnv: Record<string, string | undefined>,
  activeSpan: Span | undefined = trace.getActiveSpan(),
): Record<string, string> {
  if (!isHarnessOtelEnabled(sourceEnv)) {
    return {};
  }

  const otelEnv: Record<string, string> = {};

  const privacyDefaults: Record<string, string> = {
    OTEL_LOG_USER_PROMPTS: "0",
    OTEL_LOG_TOOL_DETAILS: "0",
    OTEL_LOG_TOOL_CONTENT: "0",
    OTEL_METRICS_INCLUDE_ACCOUNT_UUID: "false",
  };
  for (const [key, value] of Object.entries(privacyDefaults)) {
    if (sourceEnv[key] === undefined) {
      otelEnv[key] = value;
    }
  }

  Object.assign(otelEnv, buildOtelTraceparentEnv(sourceEnv, activeSpan));

  return otelEnv;
}

/**
 * Claude Code runtime defaults for ephemeral swarm harness sessions.
 *
 * These are plain subprocess env vars, not prompt content. They are injected
 * after the resolved swarm config so the worker enforces the memory/privacy
 * guardrails consistently per spawn. Statsig/DNT opt-out is intentionally
 * separate from our Claude Code OTel export path, which is controlled by
 * buildClaudeCodeOtelEnv.
 */
function buildClaudeCodeRuntimeEnv(
  _sourceEnv: Record<string, string | undefined>,
): Record<string, string> {
  return {
    ENABLE_TOOL_SEARCH: "true",
    CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING: "1",
    // No CLAUDE_CODE_SKIP_PROMPT_HISTORY: it stops the session transcript the
    // runner reads observedModel/observedReasoningEffort from. The runner
    // deletes that transcript when the session ends.
    CLAUDE_CODE_DISABLE_ATTACHMENTS: "1",
    DISABLE_TELEMETRY: "1",
    DO_NOT_TRACK: "1",
    DISABLE_FEEDBACK_COMMAND: "1",
    DISABLE_BUG_COMMAND: "1",
  };
}

/**
 * `ANTHROPIC_CUSTOM_HEADERS` ("Name: value" per line) with OpenRouter app
 * attribution appended, when `ANTHROPIC_BASE_URL` points at openrouter.ai.
 * The operator's lines are kept in order (they may carry gateway
 * credentials); only lines naming one of our headers are replaced. Returns
 * `{}` when nothing changes, so the inherited value stays byte-identical.
 *
 * Exported for unit testing.
 */
export function claudeOpenRouterAttributionEnv(env: Record<string, string | undefined>): {
  ANTHROPIC_CUSTOM_HEADERS?: string;
} {
  const headers = getOpenRouterAttributionHeaders(env.ANTHROPIC_BASE_URL ?? "", env);
  const names = new Set(Object.keys(headers).map((name) => name.toLowerCase()));
  if (names.size === 0) return {};
  const kept = (env.ANTHROPIC_CUSTOM_HEADERS ?? "").split("\n").filter((line) => {
    const colon = line.indexOf(":");
    const name = colon === -1 ? "" : line.slice(0, colon).trim().toLowerCase();
    return line.trim() !== "" && !names.has(name);
  });
  const ours = Object.entries(headers).map(([name, value]) => `${name}: ${value}`);
  return { ANTHROPIC_CUSTOM_HEADERS: [...kept, ...ours].join("\n") };
}

/**
 * Opt-in (`CLAUDE_PROMPT_CACHE_TTL_DYNAMIC`): ask the API which main-thread
 * prompt cache TTL fits a session that starts now. Claude Code reads the TTL
 * at session start only. An explicit TTL in the env beats the rule, and a
 * failed call changes nothing: the session keeps `ENABLE_PROMPT_CACHING_1H`.
 */
export async function resolveDynamicPromptCacheTtl(
  config: Pick<ProviderSessionConfig, "apiUrl" | "apiKey" | "agentId" | "taskId">,
  env: Record<string, string | undefined>,
): Promise<"5m" | "1h" | undefined> {
  if (!isEnvFlagEnabled("CLAUDE_PROMPT_CACHE_TTL_DYNAMIC", false, env)) return undefined;
  if (env.CLAUDE_CODE_PROMPT_CACHE_TTL || env.FORCE_PROMPT_CACHING_5M) return undefined;
  try {
    const response = await fetch(
      `${config.apiUrl}/api/agents/${encodeURIComponent(config.agentId)}/prompt-cache-ttl?taskId=${encodeURIComponent(config.taskId)}`,
      {
        headers: { Authorization: `Bearer ${config.apiKey}`, "X-Agent-ID": config.agentId },
        signal: AbortSignal.timeout(5_000),
      },
    );
    if (!response.ok) return undefined;
    const { ttl } = (await response.json()) as { ttl?: unknown };
    return ttl === "5m" || ttl === "1h" ? ttl : undefined;
  } catch {
    return undefined;
  }
}

export function buildClaudeSessionEnvironment(
  config: ProviderSessionConfig,
  model: string,
  taskFilePath: string,
): { env: Record<string, string>; appliedReasoningEffort: ReasoningEffort | null } {
  const sourceEnv = { ...withClaudeRouteEnv(config.env || process.env) };
  // Summaries run in the adapter process. Do not bypass Claude's OAuth filtering for hooks.
  delete sourceEnv.AGENT_SWARM_CLAUDE_OAUTH_TOKEN;
  const reasoningApplication = applyReasoningEffort("claude", model, config.reasoningEffort);
  return {
    env: {
      ENABLE_PROMPT_CACHING_1H: "1",
      // Sub-agent calls run in short bursts, so the cheaper 5m write pays off; env or swarm_config wins.
      CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: "5m",
      ...sourceEnv,
      ...claudeOpenRouterAttributionEnv(sourceEnv),
      ...buildClaudeCodeRuntimeEnv(sourceEnv),
      ...buildClaudeCodeOtelEnv(sourceEnv),
      ...(reasoningApplication.kind === "claude-env" ? reasoningApplication.env : {}),
      TASK_FILE: taskFilePath,
      AGENT_SWARM_TASK_ID: config.taskId,
      AGENT_SWARM_AGENT_ID: config.agentId,
      AGENT_SWARM_ADAPTER_SESSION_SUMMARY: "1",
    } as Record<string, string>,
    appliedReasoningEffort:
      reasoningApplication.kind === "claude-env" ? (config.reasoningEffort ?? null) : null,
  };
}

export async function runClaudeSessionSummary(
  config: ProviderSessionConfig,
  transcript: readonly string[],
  runSummary: (opts: RunStopHookSessionSummaryOpts) => Promise<void>,
): Promise<void> {
  const text = transcript.join("\n");
  if (text.length <= 100) {
    console.warn(`session_summary skipped (claude): transcript too short (${text.length} chars)`);
    return;
  }
  try {
    await runSummary({
      agentId: config.agentId,
      transcript: text,
      env: {
        ...withClaudeRouteEnv({ ...process.env, ...config.env }),
        AGENT_SWARM_TASK_ID: config.taskId,
        MCP_BASE_URL: config.apiUrl,
        AGENT_SWARM_API_KEY: config.apiKey,
      },
    });
  } catch (error) {
    console.error("session_summary failed (claude):", scrubSecrets(String(error)));
  }
}

/**
 * Resolve the path at which the per-task system prompt is staged on disk.
 *
 * Pushing the prompt as `--append-system-prompt <value>` makes the entire
 * prompt one argv element. Linux's per-arg limit is `MAX_ARG_STRLEN = 131072`
 * bytes — and the system prompt (CLAUDE.md + TOOLS.md + identity files +
 * repo CLAUDE.md) routinely runs 50–80 KB. A few growth nudges push us
 * across the cliff and `posix_spawn` returns E2BIG, killing the worker
 * (Picateclas attempts 4-6, 2026-05-28).
 *
 * `claude --append-system-prompt-file <path>` reads the prompt from disk,
 * so the argv stays bounded by the filename length and the system prompt
 * size is decoupled from the kernel's argv ceiling.
 *
 * Exported for unit testing.
 */
export function getSystemPromptFilePath(taskId: string): string {
  // The taskId is a UUID; safe to embed in a /tmp filename. Mirrors the
  // existing /tmp/agent-swarm-task-${pid}.json + /tmp/mcp-${taskId}.json
  // convention so a janitor sweeping /tmp can find all session-scoped state
  // under the same prefix.
  return `/tmp/agent-swarm-system-prompt-${taskId}.txt`;
}

/**
 * Inline the runner's leading `/<skill>` command before the prompt reaches
 * Claude Code.
 *
 * Claude Code expands `/<skill> <args>` into `<command-args>{args}</command-args>`
 * plus the skill text, and appends `ARGUMENTS: {args}` when the skill has no
 * `$ARGUMENTS` placeholder (a `$ARGUMENTS` placeholder only moves the second
 * copy). The runner puts the whole task body — task text, context preamble,
 * memories — in those args, so every task's first message carried it twice.
 * Inlining the SKILL.md ourselves, with the resolver codex/opencode/dsh already
 * use, keeps the skill text and sends the body once.
 *
 * Commands with no SKILL.md under `<home>/.claude/skills` pass through for
 * Claude Code to expand natively. Exported for unit testing.
 */
export async function resolveClaudePrompt(
  prompt: string,
  home: string,
  onInline?: (skillName: string) => void,
): Promise<string> {
  const resolved = await resolveSlashSkillPrompt(prompt, {
    providerLabel: "claude",
    skillsDir: join(home, ".claude", "skills"),
    // Native expansion drops frontmatter too. It also matters for argv: the
    // `-p` path passes the prompt as a positional, and a leading `---` is
    // parsed as an unknown option.
    stripFrontmatter: true,
    emit: (event) => {
      if (event.type === "raw_stderr") console.warn(event.content.trimEnd());
    },
    // Fires before the leading-dash fallback below; that fallback still loads
    // the same skill through Claude Code's native expansion.
    onInline,
  });
  // Any other leading dash would hit the same argv parse error; keep the
  // native (duplicated but working) form instead.
  return resolved.startsWith("-") ? prompt : resolved;
}

class ClaudeSession implements ProviderSession {
  private proc: ReturnType<typeof Bun.spawn>;
  private stdinWriter:
    | {
        write(value: string): unknown;
        flush?(): unknown;
        end(): unknown;
      }
    | undefined;
  private listeners: Array<(event: ProviderEvent) => void> = [];
  private eventQueue: ProviderEvent[] = [];
  private _sessionId: string | undefined;
  private completionPromise: Promise<ProviderResult>;
  private errorTracker = new SessionErrorTracker();
  private taskFileKey: string;
  private contextWindowSize: number;
  /** Path to the system-prompt temp file when one was staged for this session. */
  private systemPromptFile: string | null;
  /** Reasoning/effort level actually applied (Phase 4) — null when `applyReasoningEffort()` returned noop. */
  private appliedReasoningEffort: ReasoningEffort | null;
  /** Last non-empty assistant text seen; surfaced as ProviderResult.output — same pattern as pi-mono/claude-managed. */
  private lastAssistantText = "";
  /** Last value written to the context state file read by the context-bound note hook. */
  private lastContextTokens: number | undefined;
  /** Per-session stream-json transcript used by the parent-owned session summarizer. */
  private transcript: string[];
  /** Keeps the session heartbeat fresh while Claude idles on background tasks. */
  private backgroundKeepalive: ClaudeBackgroundKeepalive;
  /** Per-message usage, the cost fallback for a session killed before its result. */
  private usage = new ClaudeUsageAccumulator();
  private readonly startedAt = Date.now();
  readonly deliverSteering?: (delivery: SteerDelivery) => Promise<SteerDeliveryResult>;

  constructor(
    private config: ProviderSessionConfig,
    private model: string,
    taskFilePath: string,
    taskFileKey: string,
    private sessionMcpConfig: string | null = null,
    private claudeBinaryArgv: readonly string[] = ["claude"],
    systemPromptFile: string | null = null,
    private harnessVariant?: string,
    private harnessVariantMeta?: Record<string, unknown>,
    private readonly queueSteeringSupported = false,
    private readonly runSessionSummary: (
      opts: RunStopHookSessionSummaryOpts,
    ) => Promise<void> = runStopHookSessionSummarySubprocess,
    /** Validated session settings; `createSession` already merged caller `--settings` into them. */
    private readonly flagSettings: ClaudeFlagSettings = claudeFlagSettings(),
  ) {
    this.taskFileKey = taskFileKey;
    this.contextWindowSize = getContextWindowSize(model);
    this.systemPromptFile = systemPromptFile;
    this.transcript = [`User: ${scrubSecrets(config.prompt)}`];
    this.backgroundKeepalive = new ClaudeBackgroundKeepalive(config);
    const cmd = this.buildCommand();

    console.log(
      `\x1b[2m[${config.role}]\x1b[0m \x1b[36m▸\x1b[0m Spawning Claude (model: ${model}) for task ${config.taskId.slice(0, 8)}`,
    );

    const sessionEnvironment = buildClaudeSessionEnvironment(config, model, taskFilePath);
    this.appliedReasoningEffort = sessionEnvironment.appliedReasoningEffort;
    this.proc = registerProcessGroup(
      Bun.spawn(cmd, {
        cwd: this.config.cwd,
        detached: detachedProcessGroup,
        env: sessionEnvironment.env,
        // Only pipe stdin on the stream-json path; on the `-p` path the child
        // has never had a stdin pipe and must not start waiting for one.
        ...(this.queueSteeringSupported ? { stdin: "pipe" as const } : {}),
        stdout: "pipe",
        stderr: "pipe",
      }),
    );

    if (this.queueSteeringSupported) {
      const stdin = this.proc.stdin;
      if (stdin && typeof stdin !== "number") {
        this.stdinWriter = stdin as {
          write(value: string): unknown;
          flush?(): unknown;
          end(): unknown;
        };
        void this.writeUserMessage(this.config.prompt).catch((err) => {
          console.warn(
            `\x1b[33m[claude]\x1b[0m Failed to write initial prompt to Claude stdin: ${scrubSecrets(String(err))}`,
          );
          this.closeStdin();
          try {
            void terminateProcessGroup(this.proc.pid);
          } catch {
            // The subprocess may already have exited after the broken pipe.
          }
        });
      } else {
        console.warn(
          "\x1b[33m[claude]\x1b[0m Claude stdin was not piped; terminating the session to avoid waiting without a prompt.",
        );
        try {
          void terminateProcessGroup(this.proc.pid);
        } catch {
          // The subprocess may already have exited.
        }
      }
    }

    if (this.queueSteeringSupported && this.stdinWriter) {
      this.deliverSteering = async ({
        mode,
        text,
      }: SteerDelivery): Promise<SteerDeliveryResult> => {
        if (mode === "steer") {
          console.warn(
            "[claude-adapter] Interrupt requested; raw Claude CLI supports queued steering only, so the message will run at the next turn boundary.",
          );
        }

        if (!this.stdinWriter) {
          return { delivered: false, reason: "Claude stdin is closed" };
        }

        try {
          this.transcript.push(`User: ${scrubSecrets(text)}`);
          await this.writeUserMessage(text);
          // Interrupt is SDK-only; raw CLI stream-json queues. Always report queue.
          return { delivered: true, mode: "queue" };
        } catch (err) {
          this.closeStdin();
          return {
            delivered: false,
            reason: `Claude stdin write failed: ${String(err)}`,
          };
        }
      };
    }

    this.completionPromise = this.processStreams();
  }

  private async writeUserMessage(text: string): Promise<void> {
    const writer = this.stdinWriter;
    if (!writer) throw new Error("Claude stdin is closed");

    await writer.write(claudeUserMessage(text));
    await writer.flush?.();
  }

  private buildCommand(): string[] {
    const cmd = [
      ...this.claudeBinaryArgv,
      "--model",
      this.model,
      "--verbose",
      "--output-format",
      "stream-json",
      "--dangerously-skip-permissions",
      "--allow-dangerously-skip-permissions",
      "--permission-mode",
      "bypassPermissions",
      // Skip both on-disk copies of claudeMd; the system prompt already carries it.
      // createSession merged caller `--settings` into these, so this is the only one.
      "--settings",
      JSON.stringify(this.flagSettings),
    ];

    // Queued steering needs `--input-format stream-json`, which is mutually
    // exclusive with `-p <prompt>` — the prompt then arrives as the first
    // stdin message instead. Only take that path when the CLI is new enough
    // to honor it; otherwise keep the long-standing `-p` invocation so an
    // older worker image behaves exactly as it did before steering existed.
    if (this.queueSteeringSupported) {
      cmd.push("--input-format", "stream-json");
    } else {
      cmd.push("-p", this.config.prompt);
    }

    if (this.config.additionalArgs?.length) {
      cmd.push(...this.config.additionalArgs);
    }

    // System prompt is staged on disk and read via the file-flag — see
    // `getSystemPromptFilePath` for the rationale (argv E2BIG hardening,
    // Picateclas spawn-OOM, 2026-05-28). The legacy inline form is kept as
    // a fallback for the (unlikely) case where the file couldn't be staged.
    if (this.systemPromptFile) {
      cmd.push("--append-system-prompt-file", this.systemPromptFile);
    } else if (this.config.systemPrompt) {
      cmd.push("--append-system-prompt", this.config.systemPrompt);
    }

    // Use per-session MCP config to avoid race conditions with concurrent sessions
    if (this.sessionMcpConfig) {
      cmd.push("--mcp-config", this.sessionMcpConfig, "--strict-mcp-config");
    }

    return cmd;
  }

  private emit(event: ProviderEvent): void {
    if (this.listeners.length > 0) {
      for (const listener of this.listeners) {
        listener(event);
      }
    } else {
      this.eventQueue.push(event);
    }
  }

  private closeStdin(): void {
    const writer = this.stdinWriter;
    this.stdinWriter = undefined;
    if (!writer) return;

    try {
      const result = writer.end();
      void Promise.resolve(result).catch(() => {});
    } catch {
      // Best-effort cleanup: a completed child commonly closes the pipe first.
    }
  }

  private async processStreams(): Promise<ProviderResult> {
    const logFileHandle = Bun.file(this.config.logFile).writer();
    let stderrOutput = "";
    let stdoutChunks = 0;
    let stderrChunks = 0;
    let lastCost: CostData | undefined;
    let partialLine = "";

    const stdoutPromise = (async () => {
      const stdout = this.proc.stdout as ReadableStream<Uint8Array> | null;
      if (!stdout) return;

      for await (const chunk of stdout) {
        stdoutChunks++;
        const text = new TextDecoder().decode(chunk);

        const combined = partialLine + text;
        const parts = combined.split("\n");
        partialLine = parts.pop() || "";

        for (const line of parts) {
          // Scrub and redact before every log-egress point: file write,
          // listener emit, and downstream pretty-print / session-logs push
          // (all consume event.content). The file is written per complete
          // line so a rate_limit_event is redacted as a whole JSON object.
          logFileHandle.write(`${scrubSecrets(redactRateLimitEventLine(line))}\n`);
          const trimmed = line.trim();
          if (!trimmed) continue;

          this.emit({ type: "raw_log", content: scrubSecrets(redactRateLimitEventLine(trimmed)) });
          this.processJsonLine(trimmed, (cost) => {
            lastCost = cost;
          });
        }
      }

      // Handle remaining partial line
      if (partialLine) logFileHandle.write(scrubSecrets(redactRateLimitEventLine(partialLine)));
      if (partialLine.trim()) {
        this.emit({
          type: "raw_log",
          content: scrubSecrets(redactRateLimitEventLine(partialLine.trim())),
        });
        this.processJsonLine(partialLine.trim(), (cost) => {
          lastCost = cost;
        });
        partialLine = "";
      }
    })();

    const stderrPromise = (async () => {
      const stderr = this.proc.stderr as ReadableStream<Uint8Array> | null;
      if (!stderr) return;

      for await (const chunk of stderr) {
        stderrChunks++;
        const text = new TextDecoder().decode(chunk);
        stderrOutput += text;
        parseStderrForErrors(text, this.errorTracker);
        const scrubbedText = scrubSecrets(text);
        logFileHandle.write(
          `${JSON.stringify({ type: "stderr", content: scrubbedText, timestamp: new Date().toISOString() })}\n`,
        );
        this.emit({ type: "raw_stderr", content: scrubbedText });
      }
    })();

    try {
      await Promise.all([stdoutPromise, stderrPromise]);
    } finally {
      this.backgroundKeepalive.stop();
      this.closeStdin();
    }
    await logFileHandle.end();
    const exitCode = await this.proc.exited;
    await terminateProcessGroup(this.proc.pid);

    await runClaudeSessionSummary(this.config, this.transcript, this.runSessionSummary);

    // Cleanup task file, per-session MCP config, and per-task system prompt
    await cleanupTaskFile(this.taskFileKey);
    if (this.sessionMcpConfig) {
      try {
        await unlink(this.sessionMcpConfig);
      } catch {
        // ignore — temp file may already be gone
      }
    }
    if (this.systemPromptFile) {
      try {
        await unlink(this.systemPromptFile);
      } catch {
        // ignore — temp file may already be gone
      }
    }

    if (exitCode !== 0 && stderrOutput) {
      console.error(
        `\x1b[31m[${this.config.role}] Full stderr for task ${this.config.taskId.slice(0, 8)}:\x1b[0m\n${scrubSecrets(stderrOutput)}`,
      );
    }

    if (stdoutChunks === 0 && stderrChunks === 0) {
      console.warn(
        `\x1b[33m[${this.config.role}] WARNING: No output from Claude for task ${this.config.taskId.slice(0, 8)} - check auth/startup\x1b[0m`,
      );
    }

    // A session killed before its `result` event (its task turned terminal
    // and the grace ran out) still bills its tokens: report them as estimated.
    lastCost ??= this.usage.toCost(
      { taskId: this.config.taskId, agentId: this.config.agentId, model: this.model },
      { durationMs: Date.now() - this.startedAt, isError: (exitCode ?? 1) !== 0 },
    );

    let failureReason: string | undefined;
    if (exitCode !== 0 && this.errorTracker.hasErrors()) {
      failureReason = this.errorTracker.buildFailureReason(exitCode ?? 1);
    }

    return {
      exitCode: exitCode ?? 1,
      sessionId: this._sessionId,
      cost: lastCost,
      output: this.lastAssistantText || undefined,
      isError: (exitCode ?? 1) !== 0,
      failureReason,
      rateLimitResetAt: this.errorTracker.getRateLimitResetAt(),
      rateLimitWindows: this.errorTracker.getRateLimitWindows(),
      modelRateLimit: this.errorTracker.getModelRateLimit(),
      creditsRequired: this.errorTracker.getCreditsRequired(),
      appliedReasoningEffort: this.appliedReasoningEffort,
    };
  }

  private processJsonLine(trimmed: string, setCost: (cost: CostData) => void): void {
    try {
      const json = JSON.parse(trimmed);

      this.backgroundKeepalive.observe(json);
      this.usage.observe(json, this.model);
      // In stream-json input mode Claude waits for EOF even after emitting a
      // successful result. End stdin at that turn boundary so normal tasks can
      // exit; steering messages written during the turn are already buffered
      // ahead of the EOF and are still processed as subsequent turns. While a
      // background task is live, keep stdin open for its notification turn.
      if (
        json.type === "result" &&
        !this.backgroundKeepalive.holdInputForBackgroundWork(() => this.closeStdin())
      ) {
        this.closeStdin();
      }

      const normalized = normalizeClaudeMessage(json, {
        taskId: this.config.taskId,
        agentId: this.config.agentId,
        model: this.model,
        contextWindowSize: this.contextWindowSize,
        harnessVariant: this.harnessVariant,
        harnessVariantMeta: this.harnessVariantMeta,
        transport: "cli",
      });
      if (normalized.sessionId) this._sessionId = normalized.sessionId;
      if (normalized.model) this.model = normalized.model;
      if (normalized.contextWindowSize) this.contextWindowSize = normalized.contextWindowSize;
      if (normalized.cost) setCost(normalized.cost);
      if (normalized.assistantText) this.lastAssistantText = normalized.assistantText;
      if (
        normalized.requestContextTokens !== undefined &&
        normalized.requestContextTokens !== this.lastContextTokens
      ) {
        this.lastContextTokens = normalized.requestContextTokens;
        recordContextState(
          getTaskFilePath(this.taskFileKey),
          normalized.requestContextTokens,
          this.model,
        );
      }
      this.transcript.push(...normalized.transcriptEntries);
      for (const event of normalized.events) this.emit(event);

      trackErrorFromJson(json, this.errorTracker);
      if (json.type === "rate_limit_event") {
        const windows = this.errorTracker.getRateLimitWindows();
        if (windows) this.emit({ type: "custom", name: RATE_LIMIT_WINDOWS_EVENT, data: windows });
      }
    } catch {
      // Not JSON — ignore
    }
  }

  get sessionId(): string | undefined {
    return this._sessionId;
  }

  onEvent(listener: (event: ProviderEvent) => void): void {
    this.listeners.push(listener);
    // Flush queued events
    for (const event of this.eventQueue) {
      listener(event);
    }
    this.eventQueue = [];
  }

  async waitForCompletion(): Promise<ProviderResult> {
    return this.completionPromise;
  }

  /**
   * End input so Claude exits after its current turn and emits its `result`
   * (the cost report). Used when the task already turned terminal server-side.
   */
  finishInput(): void {
    this.backgroundKeepalive.stop();
    this.closeStdin();
  }

  async abort(): Promise<void> {
    this.closeStdin();
    try {
      await terminateProcessGroup(this.proc.pid);
    } catch {
      // The subprocess may already have exited.
    }
  }
}

export class ClaudeAdapter implements ProviderAdapter {
  readonly name = "claude";
  readonly traits: ProviderTraits = {
    hasMcp: true,
    hasToolSearch: true,
    // Claude Code reads ~/.claude/skills itself and advertises every skill's
    // name + description natively.
    nativeSkillDiscovery: true,
    hasLocalEnvironment: true,
    deliversTaskEnv: true,
    steerModes: ["queue"],
  };

  constructor(
    private readonly runSessionSummary: (
      opts: RunStopHookSessionSummaryOpts,
    ) => Promise<void> = runStopHookSessionSummarySubprocess,
  ) {}

  async createSession(config: ProviderSessionConfig): Promise<ProviderSession> {
    // Native resume is deprecated. Follow-up continuity is delivered via the
    // context preamble (see src/commands/context-preamble.ts). Any stray
    // resumeSessionId is logged and ignored — we always spawn a fresh session.
    if (config.resumeSessionId) {
      console.warn(
        "[claude-adapter] resumeSessionId ignored — native resume is disabled by deprecation plan",
      );
    }

    const model = config.model || "opus";

    const cacheTtl = await resolveDynamicPromptCacheTtl(config, config.env || process.env);
    if (cacheTtl) {
      console.log(`\x1b[2m[claude]\x1b[0m Prompt cache TTL for this session: ${cacheTtl}`);
    }
    const sourceEnv = withClaudeRouteEnv(config.env || process.env);
    const sessionConfig: ProviderSessionConfig = {
      ...config,
      ...(cacheTtl
        ? {
            env: {
              ...(config.env || process.env),
              CLAUDE_CODE_PROMPT_CACHE_TTL: cacheTtl,
            } as Record<string, string>,
          }
        : {}),
      prompt: await resolveClaudePrompt(
        config.prompt,
        process.env.HOME ?? homedir(),
        config.onPromptSkill,
      ),
    };
    const transport = resolveClaudeTransport(sourceEnv);
    const credType = validateClaudeCredentials(sourceEnv);
    console.log(`\x1b[2m[claude]\x1b[0m Using credential: ${credType}`);

    // Resolve the argv prefix. Same flags (`-p`, `--model`, ...) work across
    // alternates; only argv[0..n] changes. Prefer SWARM_USE_CLAUDE_BRIDGE=true
    // for the Desplega-owned bridge. CLAUDE_BINARY remains as the low-level
    // override for custom binaries and the legacy third-party bridge path.
    //
    // `config.env` carries the swarm_config overlay (resolved repo > agent > global
    // by `fetchResolvedEnv` in src/commands/runner.ts), so operators can flip
    // a worker's binary via `set-config CLAUDE_BINARY=...` without a restart.
    // Falls back to process.env, then "claude". See `resolveClaudeBinary` above.
    //
    // See `docs-site/.../claude-bridge-experimental.mdx` for the user-facing guide
    // and `runbooks/harness-providers.md` for engineering notes.
    const {
      raw: claudeBinaryRaw,
      argv: claudeBinaryArgv,
      useClaudeBridge,
      bridgeRequestedWithoutOAuth,
    } = resolveClaudeBinaryArgv(sourceEnv);
    if (transport === "sdk" && isClaudeBridgeEffective(sourceEnv)) {
      throw new Error(
        "CLAUDE_TRANSPORT=sdk cannot run with an effective Claude Bridge configuration. Select CLI transport or disable the bridge.",
      );
    }
    const claudeSdk = transport === "sdk" ? await import("./claude-sdk-session") : undefined;
    claudeSdk?.validateClaudeSdkAdditionalArgs([
      ...claudeBinaryArgv.slice(1),
      ...(config.additionalArgs ?? []),
    ]);
    if (bridgeRequestedWithoutOAuth) {
      console.warn(
        `\x1b[33m[claude]\x1b[0m SWARM_USE_CLAUDE_BRIDGE is set but no CLAUDE_CODE_OAUTH_TOKEN is present — falling back to stock 'claude'. claude-bridge requires a subscription/OAuth token (it forwards only the OAuth token to claude and strips ANTHROPIC_*); API-key billing is identical headless vs interactive, so the bridge isn't needed.`,
      );
    }
    const isLegacyBridgeCompat = isLegacyClaudeBridgeCompatBinary(claudeBinaryRaw);
    const [claudeExecutable = "claude", ...claudePrefixArgs] = useClaudeBridge
      ? withClaudeBridgeAuthArgs(claudeBinaryArgv, sourceEnv)
      : claudeBinaryArgv;
    // Validate and merge caller `--settings` (CLAUDE_BINARY prefix and
    // additionalArgs) once, before any log, write, or Claude spawn. An unusable
    // value throws here, so nothing below runs. Every spawn (the version probe
    // and the session) then gets the stripped argv plus this one settings value.
    const {
      argLists: [prefixArgs = [], additionalArgs = []],
      settings: flagSettings,
    } = mergeClaudeSettingsArgs([claudePrefixArgs, config.additionalArgs ?? []], config.cwd);
    const effectiveClaudeBinaryArgv = [claudeExecutable, ...prefixArgs];
    sessionConfig.additionalArgs = additionalArgs;
    const flagSettingsArgs = ["--settings", JSON.stringify(flagSettings)];
    const isInteractiveTmuxClaude = isLegacyBridgeCompat || useClaudeBridge;
    const configuredClaudeBinaryRaw = resolveClaudeBinary(sourceEnv);
    if (isLegacyClaudeBridgeCompatBinary(configuredClaudeBinaryRaw)) {
      console.warn(
        `\x1b[33m[claude]\x1b[0m CLAUDE_BINARY=${LEGACY_CLAUDE_BRIDGE_COMPAT_BINARY} is deprecated; set SWARM_USE_CLAUDE_BRIDGE=true to use @desplega.ai/claude-bridge.`,
      );
    }

    // Caller settings are already stripped from this argv; never log their contents.
    console.log(
      `\x1b[2m[${config.role}]\x1b[0m Resolved claude binary: ${effectiveClaudeBinaryArgv.join(" ")} (useClaudeBridge: ${useClaudeBridge}, legacyBridgeCompat: ${isLegacyBridgeCompat})`,
    );

    // Fail fast: claude-bridge and its legacy compatibility path both shell
    // out to tmux. If it's
    // missing, surface a clear error here rather than letting startup fail
    // opaquely.
    if (isInteractiveTmuxClaude && !Bun.which("tmux")) {
      const label = useClaudeBridge
        ? "SWARM_USE_CLAUDE_BRIDGE=true"
        : `CLAUDE_BINARY=${LEGACY_CLAUDE_BRIDGE_COMPAT_BINARY}`;
      throw new Error(
        `${label} requires 'tmux' on PATH (install via apt/brew). See runbooks/harness-providers.md.`,
      );
    }

    // Untrusted workspaces make Claude ignore `.claude/settings.json` permissions
    // (headless) or block on the trust dialog (tmux), so seed trust for every session.
    if (isEnvFlagEnabled("CLAUDE_TRUST_PRESEED", true, sourceEnv)) {
      try {
        // Seed the ~/.claude.json the CLI reads: its HOME comes from the session env.
        await preseedClaudeTrustDialog(
          await resolveClaudeTrustDirs(config.cwd),
          sourceEnv.HOME || undefined,
        );
      } catch (err) {
        console.warn(
          `\x1b[33m[claude]\x1b[0m ${scrubSecrets(`Failed to pre-seed trust for ${config.cwd}: ${err}`)}`,
        );
      }
    }

    const taskFileKey = `${process.pid}-${config.taskId}`;
    const taskFilePath = await writeTaskFile(taskFileKey, {
      taskId: config.taskId,
      agentId: config.agentId,
      startedAt: new Date().toISOString(),
    });

    console.log(`\x1b[2m[${config.role}]\x1b[0m Task file written: ${taskFilePath}`);

    // Fetch installed MCP servers from API for this agent
    const installedServers =
      config.apiUrl && config.apiKey && config.agentId
        ? await fetchInstalledMcpServers(config.apiUrl, config.apiKey, config.agentId, "claude")
        : null;
    if (installedServers) {
      console.log(
        `\x1b[2m[${config.role}]\x1b[0m Merging ${Object.keys(installedServers).length} installed MCP server(s) into session config`,
      );
    }

    // Create per-session MCP config with X-Source-Task-Id + X-Context-Key headers + installed servers (no shared-file race condition)
    const sessionMcpConfig = await createSessionMcpConfig(
      config.cwd,
      config.taskId,
      installedServers,
      config.contextKey,
      config.traceHeaders,
      config.claimEpoch,
    );

    // Stage the system prompt on disk so it can be passed as a file path
    // instead of one giant argv element. This is the structural fix for
    // posix_spawn E2BIG once the prompt grows past MAX_ARG_STRLEN (131,072
    // bytes) — see `getSystemPromptFilePath` and PR description for the
    // Picateclas spawn-OOM saga. Soft-fail (`systemPromptFile = null`) makes
    // the session fall back to the inline `--append-system-prompt` argv;
    // good enough since `BOOTSTRAP_TOTAL_MAX_CHARS` (now 120,000) already
    // caps the worst-case argv element below the kernel limit even without
    // the file path.
    let systemPromptFile: string | null = null;
    if (config.systemPrompt) {
      const candidate = getSystemPromptFilePath(config.taskId);
      try {
        await writeFile(candidate, config.systemPrompt);
        systemPromptFile = candidate;
      } catch (err) {
        console.warn(
          `\x1b[33m[claude]\x1b[0m Failed to stage system prompt to ${candidate} (${err}); falling back to --append-system-prompt argv. Argv may approach MAX_ARG_STRLEN if the prompt is large.`,
        );
      }
    }

    const harnessVariant = useClaudeBridge ? "bridge" : "stock";
    let harnessVariantMeta: Record<string, unknown> | undefined;
    const queueSteeringOverride = resolveClaudeQueueSteeringOverride(sourceEnv);
    let harnessVersion: string | undefined;
    try {
      const probe = registerProcessGroup(
        Bun.spawn([...effectiveClaudeBinaryArgv, ...flagSettingsArgs, "--version"], {
          detached: detachedProcessGroup,
          env: sourceEnv,
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
          timeout: CLAUDE_VERSION_PROBE_TIMEOUT_MS,
          killSignal: "SIGKILL",
          maxBuffer: CLAUDE_VERSION_PROBE_MAX_BUFFER_BYTES,
        }),
      );
      const exitCode = await probe.exited.finally(() => terminateProcessGroup(probe.pid));
      const [stdout, stderr] = await Promise.all([
        new Response(probe.stdout).text(),
        new Response(probe.stderr).text(),
      ]);
      if (exitCode === 0) {
        const trimmed = `${stdout}\n${stderr}`.trim();
        if (trimmed) {
          harnessVersion = trimmed;
          harnessVariantMeta = { version: trimmed };
        }
      }
    } catch {
      // Harness version detection is best-effort; unknown disables steering.
    }

    // Bridge/tmux wrappers are excluded: they interpose on the CLI's argv and
    // stdio, and prompt-over-stdin has only been verified against the stock
    // binary. A wrapper keeps today's `-p` invocation and simply can't steer.
    const queueSteeringSupported =
      queueSteeringOverride ??
      (transport === "sdk" ||
        (!isInteractiveTmuxClaude && supportsClaudeQueueSteering(harnessVersion)));
    // Print and SDK sessions ignore the showThinkingSummaries setting, so ask
    // for summaries with the flag. Skipped for bridge/tmux wrappers (they are
    // interactive and read the setting) and for CLIs too old or unknown to
    // accept it, which would refuse to start on an unknown option.
    if (
      !isInteractiveTmuxClaude &&
      claudeVersionAtLeast(harnessVersion, MIN_CLAUDE_THINKING_DISPLAY_VERSION)
    ) {
      sessionConfig.additionalArgs = [
        ...additionalArgs,
        ...claudeThinkingDisplayArgs(flagSettings, [...prefixArgs, ...additionalArgs]),
      ];
    }
    if (!queueSteeringSupported && queueSteeringOverride === undefined) {
      console.warn(
        `\x1b[33m[claude]\x1b[0m Queued steering requires Claude Code >= ${MIN_CLAUDE_QUEUE_STEERING_VERSION.join(".")}; detected ${harnessVersion ?? "an unknown version"}. Steering messages will be promoted to follow-up tasks.`,
      );
    }

    if (transport === "sdk") {
      return claudeSdk!.createClaudeSdkSession({
        config: sessionConfig,
        model,
        taskFilePath,
        taskFileKey,
        sessionMcpConfig,
        claudeBinaryArgv: effectiveClaudeBinaryArgv,
        settings: flagSettings,
        systemPromptFile,
        harnessVariant,
        harnessVariantMeta,
        queueSteeringSupported,
        runSessionSummary: this.runSessionSummary,
      });
    }

    return new ClaudeSession(
      sessionConfig,
      model,
      taskFilePath,
      taskFileKey,
      sessionMcpConfig,
      effectiveClaudeBinaryArgv,
      systemPromptFile,
      harnessVariant,
      harnessVariantMeta,
      queueSteeringSupported,
      this.runSessionSummary,
      flagSettings,
    );
  }

  async canResume(_sessionId: string): Promise<boolean> {
    return true;
  }

  formatCommand(commandName: string): string {
    return `/${commandName}`;
  }
}
