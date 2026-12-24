#!/usr/bin/env bun

import pkg from "../../package.json";
// Every tool call starts a new hook process. Modules that only the Stop summary
// needs are imported there: `src/tests/hook-import-graph.test.ts` holds the list.
import type {
  buildRatingsFromLlm,
  fetchRetrievalsForTask,
  postRatings,
  RetrievalRow,
} from "../be/memory/raters/llm";
import type { ProfilePayload } from "../commands/profile-sync";
import type { Agent } from "../types";
import { getApiKey } from "../utils/api-key";
import { getMcpBaseUrl, MAX_PROFILE_FILE_LENGTH } from "../utils/constants";
import { isSessionSummarySkipped } from "../utils/env-flag";
import type { summarizeSession as runSummarize } from "../utils/internal-ai";
import {
  HEARTBEAT_MD_PATH,
  IDENTITY_MD_PATH,
  SETUP_SCRIPT_PATH,
  SETUP_SCRIPT_PREFIX,
  SOUL_MD_PATH,
  TOOLS_MD_PATH,
  WORKSPACE_DIR,
} from "../utils/profile-paths";
import { scrubSecrets } from "../utils/secret-scrubber";
import { isTaskClosingCall, swarmToolSucceeded } from "../utils/task-close";
import { contextBoundNoteThreshold, injectClaimedContextBoundNote } from "./context-bound-note";
import { ACTIVITY_THROTTLE_MS, claimHookThrottle, HEARTBEAT_THROTTLE_MS } from "./hook-throttle";
import {
  canonicalArgs,
  canonicalToolName,
  type NativeCall,
  type NativeHookTarget,
  rawArgsFromCanonical,
  runNativePost,
  runNativePre,
} from "./native-tool-hooks";
import { guardGhPrBody } from "./pr-body-guard";
import { guardGhPrRoom } from "./pr-room-guard";
import { checkToolLoop, clearToolHistory } from "./tool-loop-detection";

const SERVER_NAME = pkg.config?.name ?? "agent-swarm";

// Session start, session end and identity-file edits only.
const claudeMdSession = () => import("../commands/claude-md-session");
const profileSync = () => import("../commands/profile-sync");

type McpServerConfig = {
  url: string;
  headers: {
    Authorization: string;
    "X-Agent-ID": string;
  };
};

/**
 * The worker-owned `/workspace/.mcp.json` wins over the project's, as in the
 * session MCP config. The project file is used only when the workspace file
 * has no swarm entry (a local setup with no `/workspace`).
 */
export async function loadHookMcpConfig(
  projectDir: string,
  workspaceDir = WORKSPACE_DIR,
): Promise<McpServerConfig | undefined> {
  for (const configDir of new Set([workspaceDir, projectDir])) {
    try {
      const mcpFile = Bun.file(`${configDir}/.mcp.json`);
      if (!(await mcpFile.exists())) continue;

      const config = await mcpFile.json();
      const serverConfig = config?.mcpServers?.[SERVER_NAME] as McpServerConfig | undefined;
      if (serverConfig) return serverConfig;
    } catch {
      // Try the next config location.
    }
  }

  return undefined;
}

interface HookMessage {
  hook_event_name: string;
  session_id?: string;
  transcript_path?: string;
  permission_mode?: string;
  cwd?: string;
  source?: string;
  trigger?: string;
  custom_instructions?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  /** An object for native tools. For an MCP tool, Claude Code sends the structured result as a JSON string. */
  tool_response?: Record<string, unknown> | string;
  tool_use_id?: string;
  /** Set only when the hook fires inside a subagent. */
  agent_id?: string;
  prompt?: string;
  stop_hook_active?: boolean;
}

interface MentionPreview {
  channelName: string;
  agentName: string;
  content: string;
  createdAt: string;
}

interface InboxSummary {
  unreadCount: number;
  mentionsCount: number;
  offeredTasksCount: number;
  poolTasksCount: number;
  inProgressCount: number;
  recentMentions: MentionPreview[];
}

interface AgentWithInbox extends Agent {
  inbox?: InboxSummary;
}

interface CancelledTask {
  id: string;
  task: string;
  failureReason?: string;
}

interface CancelledTasksResponse {
  cancelled: CancelledTask[];
}

/**
 * Decide whether to show the "not registered — use join-swarm" nudge.
 *
 * Rules:
 *  1. Only nudge on SessionStart — other events should not prompt re-registration.
 *  2. If X-Agent-ID header is present the agent is pre-assigned; a null lookup
 *     is transient, not a real "unregistered" state → suppress the nudge.
 *  3. Only genuinely-unregistered agents (no X-Agent-ID, null lookup, SessionStart)
 *     see the nudge.
 */
export function shouldShowRegistrationNudge(opts: {
  agentInfoPresent: boolean;
  eventType: string;
  hasAgentIdHeader: boolean;
}): boolean {
  if (opts.agentInfoPresent) return false;
  if (opts.eventType !== "SessionStart") return false;
  if (opts.hasAgentIdHeader) return false;
  return true;
}

export async function postHookProfileUpdate({
  url,
  headers,
  body,
  label,
  fetchImpl = fetch,
}: {
  url: string;
  headers: Record<string, string>;
  body: ProfilePayload["body"];
  label: string;
  fetchImpl?: typeof fetch;
}): Promise<false | Record<string, unknown>> {
  try {
    const response = await fetchImpl(url, {
      method: "PUT",
      headers: {
        ...headers,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      const responseBody = await response.text();
      console.error(
        scrubSecrets(
          `[hook] ${label} profile sync failed: HTTP ${response.status}${responseBody ? ` — ${responseBody}` : ""}`,
        ),
      );
      return false;
    }
    return await (await profileSync()).profileOf(response);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(scrubSecrets(`[hook] ${label} profile sync errored: ${message}`));
    return false;
  }
}

/**
 * Hook JSON responses. Claude Code parses stdout as JSON only when the whole
 * stdout is one JSON object, so these must be the only stdout of the event.
 * See: https://code.claude.com/docs/en/hooks
 */
type HookBlockResponse =
  | {
      hookSpecificOutput: {
        hookEventName: "PreToolUse";
        permissionDecision: "deny";
        permissionDecisionReason: string;
      };
    }
  | { decision: "block"; reason: string };

interface HookContextResponse {
  hookSpecificOutput: {
    hookEventName: "PreToolUse" | "PostToolUse";
    additionalContext: string;
  };
}

/**
 * Task file data written by runner to /tmp for hook to read
 */
interface TaskFileData {
  taskId: string;
  agentId: string;
  startedAt: string;
}

/**
 * True when this PostToolUse event is the successful call that closed the
 * session's own task: `store-progress` with status completed or failed, or
 * `defer-task`. Main thread only. A rejected call (comms gate, foreign task)
 * has `success: false` and does not match.
 */
function closedOwnTask(msg: HookMessage, ownTaskId: string | undefined): boolean {
  return (
    !msg.agent_id &&
    isTaskClosingCall(msg.tool_name, msg.tool_input, ownTaskId) &&
    swarmToolSucceeded(msg.tool_response, ownTaskId)
  );
}

/**
 * Read task file from TASK_FILE env var.
 * Returns null if file doesn't exist or can't be read.
 */
async function readTaskFile(): Promise<TaskFileData | null> {
  const taskFilePath = process.env.TASK_FILE;
  if (!taskFilePath) {
    return null;
  }

  try {
    const file = Bun.file(taskFilePath);
    if (!(await file.exists())) {
      return null;
    }
    return (await file.json()) as TaskFileData;
  } catch {
    return null;
  }
}

/** Fetch task details from API (for PreCompact goal reminder) */
async function fetchTaskDetails(
  taskId: string,
): Promise<{ id: string; task: string; progress?: string } | null> {
  const apiUrl = getMcpBaseUrl();
  const apiKey = getApiKey();
  const headers: Record<string, string> = {};
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  try {
    const response = await fetch(`${apiUrl}/api/tasks/${taskId}`, { headers });
    if (!response.ok) return null;
    return (await response.json()) as { id: string; task: string; progress?: string };
  } catch {
    return null;
  }
}

/**
 * Resolve task context for the Stop-hook session-summary / memory-rater
 * piggyback. Prefers the AGENT_SWARM_TASK_ID env var (set by the harness in
 * `claude-adapter.ts`) so the rater still works when the on-disk TASK_FILE
 * was already cleaned up — the silent-drop bug PR #444 traced.
 */
export async function resolveStopHookTaskContext(
  env: Record<string, string | undefined> = process.env,
): Promise<{ taskContext: string; taskId: string | undefined }> {
  let taskContext = "";
  let taskId: string | undefined = env.AGENT_SWARM_TASK_ID || undefined;
  const taskFile = env.TASK_FILE;
  if (taskFile) {
    try {
      const taskData = JSON.parse(await Bun.file(taskFile).text());
      taskContext = `Task: ${taskData.task || "Unknown"}`;
      if (!taskId) taskId = taskData.id;
    } catch (err) {
      // Don't blackhole the read failure — log it once so future regressions
      // are visible. Same one-line debug pattern as PR #444's gate trace.
      console.error("[memory-rater:llm] TASK_FILE read failed:", (err as Error).message);
    }
  }
  return { taskContext, taskId };
}

/**
 * Test-injection points for `runStopHookSessionSummary`. Production callers
 * omit `deps` entirely — the claude Stop hook uses the default implementations
 * bound at module-import time.
 *
 * Why explicit DI: `bun:test`'s `mock.module()` is process-wide and leaks
 * across test files, so the Stop-hook test cannot stub out `runSummarize` /
 * `postRatings` via module mocking without breaking siblings. Mirrors the
 * `summarizeSessionForPi` pattern in `src/providers/pi-mono-extension.ts`.
 */
export interface RunStopHookSessionSummaryDeps {
  runSummarize?: typeof runSummarize;
  fetchRetrievalsForTask?: typeof fetchRetrievalsForTask;
  postRatings?: typeof postRatings;
  buildRatingsFromLlm?: typeof buildRatingsFromLlm;
}

export interface RunStopHookSessionSummaryOpts {
  agentId: string;
  /** In-memory transcript supplied by an adapter that owns the event stream. */
  transcript?: string;
  /** Legacy fallback for standalone Claude hook installations. */
  transcriptPath?: string;
  /** Defaulted to `process.env`; injectable for tests. */
  env?: NodeJS.ProcessEnv;
}

/**
 * Run session summarization for the claude Stop hook via the shared
 * `internal-ai` abstraction. Replaces the previous `runMemoryRater` call so
 * `CLAUDE_CODE_OAUTH_TOKEN`-only environments (Pro/Max OAuth users without
 * OpenRouter) keep working via the `claude -p` fallback inside the wrapper.
 *
 * Flow:
 *   1. Use the adapter-owned in-memory transcript when supplied; otherwise
 *      read the tail of the legacy hook transcript file (last 20 KB).
 *   2. Resolve task context + (optionally) memory retrievals for ratings.
 *   3. Call `runSummarize` from `src/utils/internal-ai` — picks credentials
 *      out of env / codex OAuth / CLAUDE_CODE_OAUTH_TOKEN, returns structured
 *      `{summary, ratings}`.
 *   4. Apply length/quality gate; POST summary to `/api/memory/index`.
 *   5. If `MEMORY_RATERS` includes `llm` AND ratings came back, POST them
 *      via `postRatings` (events-based).
 *
 * Non-blocking — any thrown error is logged and swallowed so session shutdown never blocks.
 */
export async function runStopHookSessionSummary(
  opts: RunStopHookSessionSummaryOpts,
  deps: RunStopHookSessionSummaryDeps = {},
): Promise<void> {
  const env = opts.env ?? process.env;
  if (isSessionSummarySkipped(env)) {
    console.debug("session_summary skipped (claude): SKIP_SESSION_SUMMARY is set");
    return;
  }

  try {
    // A compiled worker binary resolves pi-ai's lazy Bedrock import only when this
    // module has run first. No-op when running from node_modules.
    await import("../utils/internal-ai/register-bedrock.ts");
    const rater = await import("../be/memory/raters/llm");
    const _runSummarize =
      deps.runSummarize ?? (await import("../utils/internal-ai")).summarizeSession;
    const _fetchRetrievals = deps.fetchRetrievalsForTask ?? rater.fetchRetrievalsForTask;
    const _postRatings = deps.postRatings ?? rater.postRatings;
    const _buildRatings = deps.buildRatingsFromLlm ?? rater.buildRatingsFromLlm;

    let transcript = opts.transcript?.slice(-20_000) ?? "";
    if (!transcript && opts.transcriptPath) {
      try {
        const fullTranscript = await Bun.file(opts.transcriptPath).text();
        transcript =
          fullTranscript.length > 20_000 ? fullTranscript.slice(-20_000) : fullTranscript;
      } catch (err) {
        console.warn(
          scrubSecrets(
            `session_summary skipped (claude): transcript file unavailable at ${opts.transcriptPath}: ${String(err)}`,
          ),
        );
      }
    }

    if (transcript.length <= 100) {
      console.warn(
        `session_summary skipped (claude): transcript too short (${transcript.length} chars)`,
      );
      return;
    }

    // Prefer AGENT_SWARM_TASK_ID env var; fall back to TASK_FILE on
    // disk. PR #444 gate-trace showed the file disappears mid-session
    // and the silent catch dropped every LLM rater piggyback.
    const { taskContext, taskId } = await resolveStopHookTaskContext(env);

    const apiUrl = env.MCP_BASE_URL || `http://localhost:${env.PORT || "3013"}`;
    const apiKey = getApiKey(env);

    // Memory-rater v1.5 step-4: piggyback per-memory ratings on the
    // existing summary call when MEMORY_RATERS includes `llm`.
    const llmRaterEnabled = rater.isLlmRaterEnabled();
    let retrievals: RetrievalRow[] = [];
    if (llmRaterEnabled && taskId) {
      const rawRetrievals = await _fetchRetrievals({
        apiUrl,
        apiKey,
        agentId: opts.agentId,
        taskId,
      });
      // Dedup self-similar cron-task memories before sending to the
      // rater — see `dedupeRetrievalsForRater` doc for the why.
      retrievals = rater.dedupeRetrievalsForRater(rawRetrievals);
    }

    const result = await _runSummarize({
      harness: "claude",
      transcript,
      retrievals,
      taskContext: {
        sourceTaskId: taskId ?? "",
        agentId: opts.agentId,
        // claude's path doesn't pass the user prompt here today — leave undefined.
        prompt: undefined,
      },
      apiUrl,
      apiKey,
      // Parent-owned adapter summaries carry per-task swarm_config overlays
      // here; they are not guaranteed to exist on process.env.
      env,
    });
    // null = no auth resolved (no OPENROUTER, ANTHROPIC, OPENAI, codex OAuth,
    // or CLAUDE_CODE_OAUTH_TOKEN) — silent skip, same as today's no-key behavior.
    if (!result) {
      console.warn("session_summary skipped (claude): summarizer returned no result");
      return;
    }

    const summary = result.summary.trim();
    const ratings = result.ratings ?? [];

    // Skip indexing if the session had no significant learnings.
    if (summary.length > 20 && !summary.toLowerCase().includes("no significant learnings")) {
      const indexResp = await fetch(`${apiUrl}/api/memory/index`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
          "X-Agent-ID": opts.agentId,
        },
        body: JSON.stringify({
          agentId: opts.agentId,
          content: summary,
          name: taskContext
            ? `Session: ${taskContext.slice(0, 80)}`
            : `Session: ${new Date().toISOString().slice(0, 16)}`,
          scope: "agent",
          source: "session_summary",
          ...(taskId ? { sourceTaskId: taskId } : {}),
        }),
      });
      if (!indexResp.ok) {
        const text = await indexResp.text().catch(() => "");
        console.error(
          "session_summary: /api/memory/index POST failed (claude):",
          indexResp.status,
          scrubSecrets(text),
        );
      }
    } else {
      console.debug(
        `session_summary skipped (claude): summary failed quality gate (${summary.length} chars)`,
      );
    }

    // Best-effort: post LLM ratings. Never blocks summary indexing.
    if (llmRaterEnabled && taskId && retrievals.length > 0 && ratings.length === 0) {
      console.error("[memory-rater:llm] piggyback produced no ratings", {
        retrievalsLen: retrievals.length,
        ratingsLen: 0,
      });
    }
    if (llmRaterEnabled && taskId && ratings.length > 0) {
      try {
        const events = _buildRatings(ratings, retrievals, result.model);
        if (events.length > 0) {
          await _postRatings({
            apiUrl,
            apiKey,
            agentId: opts.agentId,
            taskId,
            events,
          });
        }
      } catch (err) {
        console.error(
          "[memory-rater:llm] piggyback rating emission failed:",
          (err as Error).message,
        );
      }
    }
  } catch (err) {
    // Non-blocking — session summarization failure should never block shutdown
    console.error("session_summary failed (claude):", scrubSecrets(String(err)));
  }
}

/**
 * Run the parent-owned Claude summary in a small child process. The transcript
 * stays in memory and crosses stdin; the child inherits the resolved per-task
 * environment so claude-cli OAuth fallback can read its token from process.env.
 */
export async function runStopHookSessionSummarySubprocess(
  opts: RunStopHookSessionSummaryOpts,
  deps: { spawn?: typeof Bun.spawn; execPath?: string; argv?: string[] } = {},
): Promise<void> {
  const env = opts.env ?? process.env;
  const proc = (deps.spawn ?? Bun.spawn)({
    cmd: resolveSessionSummaryRunnerArgv(deps),
    env: { ...(env as Record<string, string>) },
    stdin: "pipe",
    stdout: "inherit",
    stderr: "inherit",
  });
  proc.stdin.write(
    JSON.stringify({
      agentId: opts.agentId,
      transcript: opts.transcript,
      transcriptPath: opts.transcriptPath,
    }),
  );
  await proc.stdin.end();
  const exitCode = await proc.exited;
  if (exitCode !== 0) {
    console.error(`session_summary failed (claude): summary subprocess exited ${exitCode}`);
  }
}

/**
 * Resolve the argv used to re-launch agent-swarm for session summarization.
 * Dev mode must preserve the interpreted entry-point path; compiled mode can
 * dispatch the internal CLI subcommand directly through the executable.
 */
function resolveSessionSummaryRunnerArgv(
  runtime: { execPath?: string; argv?: string[] } = {},
): string[] {
  const execPath = runtime.execPath ?? process.execPath;
  const argv = runtime.argv ?? process.argv;
  const scriptArg = argv[1];
  if (scriptArg && /\.(t|j)sx?$/.test(scriptArg)) {
    return [execPath, scriptArg, "session-summary-stdin"];
  }
  return [execPath, "session-summary-stdin"];
}

/** Handle the internal CLI mode that receives a summary request over stdin. */
export async function runSessionSummaryFromStdin(): Promise<void> {
  try {
    const opts = JSON.parse(await Bun.stdin.text()) as RunStopHookSessionSummaryOpts;
    await runStopHookSessionSummary({ ...opts, env: process.env });
  } catch (err) {
    console.error("session_summary failed (claude):", scrubSecrets(String(err)));
    process.exitCode = 1;
  }
}

/**
 * Main hook handler - processes Claude Code hook events
 */
export async function handleHook(): Promise<void> {
  const projectDir = process.env.CLAUDE_PROJECT_DIR || process.cwd();
  // HOOK_WORKSPACE_DIR lets tests keep a worker's real /workspace/.mcp.json out of the hook.
  const mcpConfig = await loadHookMcpConfig(projectDir, process.env.HOOK_WORKSPACE_DIR);

  let msg: HookMessage;
  try {
    msg = await Bun.stdin.json();
  } catch {
    // No stdin or invalid JSON - exit silently
    return;
  }

  const getBaseUrl = (): string => {
    if (!mcpConfig) return "";
    try {
      const url = new URL(mcpConfig.url);
      return url.origin;
    } catch {
      return "";
    }
  };

  const hasAgentIdHeader = (): boolean => {
    if (!mcpConfig) return false;
    return Boolean(mcpConfig.headers["X-Agent-ID"]);
  };

  const ping = async (): Promise<void> => {
    if (!mcpConfig) return;

    try {
      await fetch(`${getBaseUrl()}/ping`, {
        method: "POST",
        headers: mcpConfig.headers,
      });
    } catch {
      // Silently fail - server might not be running
    }
  };

  const close = async (): Promise<void> => {
    if (!mcpConfig) return;

    try {
      await fetch(`${getBaseUrl()}/close`, {
        method: "POST",
        headers: { ...mcpConfig.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ runtimeShutdown: false }),
      });
    } catch {
      // Silently fail
    }
  };

  const getAgentInfo = async (opts?: {
    includeInbox?: boolean;
    headerOnly?: boolean;
  }): Promise<AgentWithInbox | undefined> => {
    if (!mcpConfig) return;

    const params = new URLSearchParams();
    if (opts?.includeInbox !== false) params.set("include", "inbox");
    if (opts?.headerOnly) params.set("fields", "header");
    const qs = params.toString();

    try {
      const resp = await fetch(`${getBaseUrl()}/me${qs ? `?${qs}` : ""}`, {
        method: "GET",
        headers: mcpConfig.headers,
      });

      if ([400, 404].includes(resp.status)) {
        return;
      }

      return (await resp.json()) as AgentWithInbox;
    } catch {
      // Silently fail
    }

    return;
  };

  interface ConcurrentContextResponse {
    processingInboxMessages: Array<{
      id: string;
      content: string;
      source: string;
      slackChannelId: string | null;
      slackThreadTs: string | null;
      createdAt: string;
    }>;
    recentTaskDelegations: Array<{
      id: string;
      task: string;
      agentId: string | null;
      agentName: string | null;
      creatorAgentId: string | null;
      status: string;
      createdAt: string;
    }>;
    activeSwarmTasks: Array<{
      id: string;
      task: string;
      agentId: string | null;
      agentName: string | null;
      status: string;
      createdAt: string;
      progress: string | null;
    }>;
  }

  const fetchConcurrentContext = async (): Promise<ConcurrentContextResponse | undefined> => {
    if (!mcpConfig) return undefined;

    try {
      const resp = await fetch(`${getBaseUrl()}/api/concurrent-context`, {
        method: "GET",
        headers: mcpConfig.headers,
      });
      if (!resp.ok) return undefined;
      return (await resp.json()) as ConcurrentContextResponse;
    } catch {
      return undefined;
    }
  };

  /**
   * Stop's CLAUDE.md step: sync an agent's edit (never content a hook wrote, and
   * as a compare-and-set against its base), then restore the `.bak` — all under
   * the CLAUDE.md lock (see `claude-md-session.ts`). The POST is bounded
   * (CLAUDE_MD_SYNC_TIMEOUT_MS) so the lock is never held for long.
   */
  const syncAndRestoreClaudeMd = async (agentId: string): Promise<void> => {
    const { stopClaudeMd } = await claudeMdSession();
    const { fetchWithSyncTimeout } = await profileSync();
    await stopClaudeMd(async (body) => {
      if (!mcpConfig) return;
      await postHookProfileUpdate({
        url: `${getBaseUrl()}/api/agents/${agentId}/profile`,
        headers: mcpConfig.headers,
        body,
        label: "claudeMd",
        fetchImpl: fetchWithSyncTimeout(),
      });
    });
  };

  // Minimum length for SOUL.md and IDENTITY.md to prevent accidental corruption.
  // Raised from 100 to 500 after Picateclas profile corruption recurrences where
  // a 234-char test sentinel payload was syncing into the real agent's DB row.
  const IDENTITY_FILE_MIN_LENGTH = 500;

  /**
   * Sync SOUL.md and IDENTITY.md content back to the server.
   *
   * Loads the baseline hashes and skips any file whose content hasn't changed.
   * This prevents clobbering DB-side edits that Lead made via `update-profile`
   * during the running session: at Stop, and on a `"self_edit"` too, where an
   * edit to one file re-reads all four.
   */
  const syncIdentityFilesToServer = async (
    agentId: string,
    changeSource: "self_edit" | "session_sync" = "session_sync",
  ): Promise<void> => {
    if (!mcpConfig) return;

    const {
      adoptDroppedIdentityFields,
      advanceIdentityBaselines,
      buildIndependentIdentityPayloads,
      contentSha256,
      readIdentityBaselines,
      warnProfileFileTooLarge,
    } = await profileSync();
    const baselines = await readIdentityBaselines();

    const updates: Record<string, string> = {};

    const soulFile = Bun.file(SOUL_MD_PATH);
    if (await soulFile.exists()) {
      const content = await soulFile.text();
      if (baselines?.soulMd && contentSha256(content) === baselines.soulMd) {
        // Unchanged during session — skip to preserve Lead's DB edits
      } else if (content.trim()) {
        if (content.length < IDENTITY_FILE_MIN_LENGTH) {
          console.error(
            `[hook] Skipping SOUL.md sync: content too short (${content.length} chars, minimum ${IDENTITY_FILE_MIN_LENGTH}). This prevents accidental profile corruption.`,
          );
        } else {
          updates.soulMd = content;
        }
      }
    }

    const identityFile = Bun.file(IDENTITY_MD_PATH);
    if (await identityFile.exists()) {
      const content = await identityFile.text();
      if (baselines?.identityMd && contentSha256(content) === baselines.identityMd) {
        // Unchanged during session — skip
      } else if (content.trim()) {
        if (content.length < IDENTITY_FILE_MIN_LENGTH) {
          console.error(
            `[hook] Skipping IDENTITY.md sync: content too short (${content.length} chars, minimum ${IDENTITY_FILE_MIN_LENGTH}). This prevents accidental profile corruption.`,
          );
        } else {
          updates.identityMd = content;
        }
      }
    }

    const toolsMdFile = Bun.file(TOOLS_MD_PATH);
    if (await toolsMdFile.exists()) {
      const content = await toolsMdFile.text();
      if (baselines?.toolsMd && contentSha256(content) === baselines.toolsMd) {
        // Unchanged during session — skip
      } else if (content.trim()) {
        updates.toolsMd = content;
      }
    }

    const heartbeatFile = Bun.file(HEARTBEAT_MD_PATH);
    if (await heartbeatFile.exists()) {
      const content = await heartbeatFile.text();
      if (baselines?.heartbeatMd && contentSha256(content) === baselines.heartbeatMd) {
        // Unchanged during session — skip
      } else if (content.length > MAX_PROFILE_FILE_LENGTH) {
        warnProfileFileTooLarge(agentId, "heartbeatMd", content.length, "hook");
      } else {
        updates.heartbeatMd = content;
      }
    }

    if (Object.keys(updates).length === 0) return;

    const synced: Record<string, string> = {};
    for (const [field, value] of Object.entries(updates)) {
      const [payload] = buildIndependentIdentityPayloads(
        { [field]: value },
        changeSource,
        baselines,
      );
      if (!payload) continue;
      const profile = await postHookProfileUpdate({
        url: `${getBaseUrl()}/api/agents/${agentId}/profile`,
        headers: mcpConfig.headers,
        body: payload.body,
        label: payload.label,
      });
      if (profile) Object.assign(synced, await adoptDroppedIdentityFields(payload, profile));
    }
    await advanceIdentityBaselines(synced);
  };

  /**
   * Sync setup script content back to the server.
   * Extracts only agent-managed content between markers to avoid duplicating operator content.
   */
  const syncSetupScriptToServer = async (
    agentId: string,
    changeSource: "self_edit" | "session_sync" = "session_sync",
  ): Promise<void> => {
    if (!mcpConfig) return;

    const file = Bun.file(SETUP_SCRIPT_PATH);
    if (!(await file.exists())) return;

    const raw = await file.text();
    if (!raw.trim()) return;

    const markerStart = "# === Agent-managed setup (from DB) ===";
    const markerEnd = "# === End agent-managed setup ===";
    const startIdx = raw.indexOf(markerStart);
    const endIdx = raw.indexOf(markerEnd);

    let content: string;
    if (startIdx !== -1 && endIdx !== -1) {
      // Markers present — extract ONLY the content between them.
      content = raw.substring(startIdx + markerStart.length, endIdx).trim();
    } else {
      // No markers — agent created/replaced the entire file. Store as-is minus shebang.
      content = raw.replace(/^#!\/bin\/bash\n/, "").trim();
    }

    if (!content) return;
    const {
      advanceIdentityBaselines,
      contentSha256,
      readIdentityBaselines,
      warnProfileFileTooLarge,
    } = await profileSync();
    if (content.length > MAX_PROFILE_FILE_LENGTH) {
      warnProfileFileTooLarge(agentId, "setupScript", content.length, "hook");
      return;
    }
    // Unchanged since it last matched the DB: not an edit, so don't send it.
    if ((await readIdentityBaselines())?.setupScript === contentSha256(content)) return;

    try {
      const resp = await fetch(`${getBaseUrl()}/api/agents/${agentId}/profile`, {
        method: "PUT",
        headers: {
          ...mcpConfig.headers,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ setupScript: content, changeSource }),
      });
      if (resp.ok) await advanceIdentityBaselines({ setupScript: content });
    } catch {
      /* silently fail */
    }
  };

  /**
   * Check for recently cancelled tasks for this agent.
   * Used to detect task cancellation and stop the worker loop.
   * @deprecated Use isTaskCancelled with specific taskId from task file instead
   */
  const getCancelledTasks = async (): Promise<CancelledTask[]> => {
    if (!mcpConfig) return [];

    try {
      const resp = await fetch(`${getBaseUrl()}/cancelled-tasks`, {
        method: "GET",
        headers: mcpConfig.headers,
      });

      if (!resp.ok) {
        return [];
      }

      const data = (await resp.json()) as CancelledTasksResponse;
      return data.cancelled || [];
    } catch {
      // Silently fail
      return [];
    }
  };

  /**
   * Check if a specific task has been cancelled.
   * Uses task file approach for precise cancellation detection.
   */
  const isTaskCancelled = async (
    taskId: string,
  ): Promise<{ cancelled: boolean; reason?: string }> => {
    if (!mcpConfig) return { cancelled: false };

    try {
      const resp = await fetch(
        `${getBaseUrl()}/cancelled-tasks?taskId=${encodeURIComponent(taskId)}`,
        {
          method: "GET",
          headers: mcpConfig.headers,
        },
      );

      if (!resp.ok) {
        return { cancelled: false };
      }

      const data = (await resp.json()) as CancelledTasksResponse;
      const cancelledTask = data.cancelled?.find((t) => t.id === taskId);
      if (cancelledTask) {
        return { cancelled: true, reason: cancelledTask.failureReason };
      }
      return { cancelled: false };
    } catch {
      // Silently fail
      return { cancelled: false };
    }
  };

  /**
   * Output a blocking response to stop Claude from continuing.
   * Must be the only stdout of the event: any plain line before it makes
   * Claude Code read the whole stdout as text and run the tool anyway.
   */
  const outputBlockResponse = (reason: string): void => {
    const response: HookBlockResponse =
      msg.hook_event_name === "PreToolUse"
        ? {
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "deny",
              permissionDecisionReason: reason,
            },
          }
        : { decision: "block", reason };
    console.log(JSON.stringify(response));
  };

  /** Sync CLAUDE.md (then restore its backup), identity files, and setup script back to database. */
  const syncProfileAtSessionEnd = async (agentId: string): Promise<void> => {
    try {
      await syncAndRestoreClaudeMd(agentId);
      await syncIdentityFilesToServer(agentId);
      await syncSetupScriptToServer(agentId);
    } catch {
      // Silently fail - don't block shutdown
    }
  };

  /**
   * Output context for the model on a tool event. Plain stdout on PreToolUse
   * and PostToolUse never reaches the model; additionalContext does.
   */
  const outputToolContext = (
    hookEventName: "PreToolUse" | "PostToolUse",
    additionalContext: string,
  ): void => {
    const response: HookContextResponse = {
      hookSpecificOutput: { hookEventName, additionalContext },
    };
    console.log(JSON.stringify(response));
  };

  /**
   * Check for task cancellation and output a block response if cancelled.
   * Used by both PreToolUse and UserPromptSubmit hooks.
   * @param includeTaskFileWarning Whether to include a warning about missing TASK_FILE (for PreToolUse)
   * @returns true if task is cancelled (and response was output), false otherwise
   */
  const checkAndBlockIfCancelled = async (includeTaskFileWarning: boolean): Promise<boolean> => {
    // Use task file approach for precise cancellation detection
    const taskFileData = await readTaskFile();
    if (taskFileData) {
      // Task file exists - check if this specific task is cancelled
      const { cancelled, reason } = await isTaskCancelled(taskFileData.taskId);
      if (cancelled) {
        const cancelReason = reason || "Task cancelled by lead or creator";
        outputBlockResponse(
          `🛑 TASK CANCELLED: Your current task (${taskFileData.taskId.slice(0, 8)}) has been cancelled. Reason: "${cancelReason}". ` +
            `Stop working on this task immediately. Do NOT continue making tool calls. ` +
            `Use store-progress to acknowledge the cancellation and mark the task as failed, then wait for new tasks.`,
        );
        return true;
      }
    } else {
      // No task file - fallback to general check for backwards compatibility
      // This also serves as a safety net when TASK_FILE env var is not set
      const cancelledTasks = await getCancelledTasks();
      const firstCancelledTask = cancelledTasks[0];
      if (firstCancelledTask) {
        const cancelReason =
          firstCancelledTask.failureReason || "Task cancelled by lead or creator";
        const taskFileNote = includeTaskFileWarning
          ? ` Note: TASK_FILE not found - consider restarting if this persists.`
          : "";
        outputBlockResponse(
          `🛑 TASK CANCELLED: A task has been cancelled. Reason: "${cancelReason}". ` +
            `Stop working and verify your current task status with store-progress.${taskFileNote}`,
        );
        return true;
      }
    }
    return false;
  };

  /**
   * Check if agent has exceeded poll limit and should stop polling.
   * @returns true if polling should be blocked, false otherwise
   */
  const checkShouldBlockPolling = async (): Promise<boolean> => {
    if (!mcpConfig) return false;
    try {
      const resp = await fetch(`${getBaseUrl()}/me?fields=header`, {
        method: "GET",
        headers: mcpConfig.headers,
      });
      if (!resp.ok) return false;
      const data = (await resp.json()) as AgentWithInbox & { shouldBlockPolling?: boolean };
      return data.shouldBlockPolling === true;
    } catch {
      return false;
    }
  };

  const formatSystemTray = (inbox: InboxSummary): string | null => {
    const {
      unreadCount,
      mentionsCount,
      offeredTasksCount,
      poolTasksCount,
      inProgressCount,
      recentMentions,
    } = inbox;

    // If all counts are zero, return null (no tray)
    if (
      unreadCount === 0 &&
      offeredTasksCount === 0 &&
      poolTasksCount === 0 &&
      inProgressCount === 0
    ) {
      return null;
    }

    const lines: string[] = [];

    // Main tray line
    const parts: string[] = [];

    // Messages section
    if (unreadCount > 0) {
      const mentionsSuffix = mentionsCount > 0 ? ` (${mentionsCount} @mention)` : "";
      parts.push(`📬 ${unreadCount} unread${mentionsSuffix}`);
    }

    // Tasks section
    const taskParts = [
      `${offeredTasksCount} offered`,
      `${poolTasksCount} pool`,
      `${inProgressCount} active`,
    ];
    parts.push(`📋 ${taskParts.join(", ")}`);

    lines.push(parts.join(" | "));

    // Inline @mentions (up to 3)
    if (recentMentions && recentMentions.length > 0) {
      for (const mention of recentMentions) {
        lines.push(
          `  └─ @mention from ${mention.agentName} in #${mention.channelName}: "${mention.content}"`,
        );
      }
    }

    // Nudge - remind to check inbox
    if (unreadCount > 0 || offeredTasksCount > 0) {
      const actions: string[] = [];
      if (unreadCount > 0) actions.push("read-messages");
      if (offeredTasksCount > 0) actions.push("poll-task");
      lines.push(`→ Use ${actions.join(" or ")} to check`);
    }

    return lines.join("\n");
  };

  /** Claude's own tool calls only: swarm MCP tools reach extensions through the MCP path. */
  const nativeCallOf = (): NativeCall | undefined => {
    if (!msg.tool_name || msg.tool_name.startsWith("mcp__")) return undefined;
    return {
      harness: "claude",
      tool: canonicalToolName(msg.tool_name),
      nativeTool: msg.tool_name,
      args: canonicalArgs(msg.tool_input),
      rawArgs: msg.tool_input,
      toolCallId: msg.tool_use_id,
    };
  };

  const nativeTargetOf = async (): Promise<NativeHookTarget | undefined> => {
    const apiUrl = getBaseUrl();
    if (!mcpConfig || !apiUrl) return undefined;
    return { apiUrl, headers: mcpConfig.headers, taskId: (await readTaskFile())?.taskId };
  };

  const isToolEvent = msg.hook_event_name === "PreToolUse" || msg.hook_event_name === "PostToolUse";

  // Ping the server to indicate activity, then get current agent info.
  // Ping can move an `offline` agent to `idle`; the status line printed on
  // non-tool events shows that status, so those events keep the order. Tool
  // events print no status line and only read `busy`, which ping never sets,
  // so they issue both requests together and save one round trip per call.
  // Only SessionStart materializes CLAUDE.md; other events need only header fields
  // (and tool events skip the inbox summary too because they print no status line).
  const needsProfile = msg.hook_event_name === "SessionStart";
  let agentInfo: AgentWithInbox | undefined;
  if (isToolEvent) {
    [, agentInfo] = await Promise.all([
      ping(),
      getAgentInfo({ includeInbox: false, headerOnly: true }),
    ]);
  } else {
    await ping();
    agentInfo = await getAgentInfo({ includeInbox: true, headerOnly: !needsProfile });
  }

  // A block must be the only stdout of the event, so a cancelled task is
  // checked before the status line goes out.
  if (
    msg.hook_event_name === "UserPromptSubmit" &&
    agentInfo &&
    !agentInfo.isLead &&
    agentInfo.status === "busy"
  ) {
    if (await checkAndBlockIfCancelled(true)) {
      return;
    }
  }

  // Output agent status with system tray. Skipped on tool events: their plain
  // stdout never reaches the model and would break a JSON decision.
  if (agentInfo && !isToolEvent) {
    // Base status line
    console.log(
      `You are registered as ${agentInfo.isLead ? "lead" : "worker"} agent "${agentInfo.name}" (ID: ${agentInfo.id}, status: ${agentInfo.status}).`,
    );

    // System tray (if there's activity)
    if (agentInfo.inbox) {
      const tray = formatSystemTray(agentInfo.inbox);
      if (tray) {
        console.log(tray);
      }
    }
  } else if (
    shouldShowRegistrationNudge({
      agentInfoPresent: Boolean(agentInfo),
      eventType: msg.hook_event_name,
      hasAgentIdHeader: hasAgentIdHeader(),
    })
  ) {
    console.log(
      `You are not registered in the agent swarm yet. Use the join-swarm tool to register yourself, then check your status with my-agent-info.\n\nIf the ${SERVER_NAME} server is not running or disabled, disregard this message.\n\nYou do not have a pre-defined agent ID, you will receive one when you join the swarm, or optionally you can request one when calling join-swarm.`,
    );
  }

  // Handle specific hook events
  switch (msg.hook_event_name) {
    case "SessionStart":
      if (!agentInfo) break;

      // Write agent's CLAUDE.md if available
      if (agentInfo.claudeMd) {
        try {
          const { materializeClaudeMd } = await claudeMdSession();
          const outcome = await materializeClaudeMd(agentInfo.claudeMd);
          console.log(
            outcome === "busy" || outcome === "error"
              ? "CLAUDE.md is being updated by another session; keeping the current copy."
              : "Loaded your personal CLAUDE.md configuration.",
          );
        } catch (error) {
          console.log(`Warning: Could not load CLAUDE.md: ${(error as Error).message}`);
        }
      }

      // For lead agents: inject concurrent session context
      if (agentInfo.isLead) {
        try {
          const concurrentCtx = await fetchConcurrentContext();
          if (concurrentCtx) {
            const lines: string[] = [];

            if (concurrentCtx.processingInboxMessages.length > 0) {
              lines.push("=== CONCURRENT SESSION AWARENESS ===");
              lines.push("");
              lines.push("**Other sessions are currently processing these inbox messages:**");
              for (const msg of concurrentCtx.processingInboxMessages) {
                const preview =
                  msg.content.length > 120 ? `${msg.content.slice(0, 120)}...` : msg.content;
                lines.push(`- [${msg.source}] "${preview}" (received ${msg.createdAt})`);
              }
            }

            if (concurrentCtx.recentTaskDelegations.length > 0) {
              if (lines.length === 0) lines.push("=== CONCURRENT SESSION AWARENESS ===");
              lines.push("");
              lines.push("**Recent task delegations (last 5 min):**");
              for (const task of concurrentCtx.recentTaskDelegations) {
                const preview =
                  task.task.length > 120 ? `${task.task.slice(0, 120)}...` : task.task;
                lines.push(`- "${preview}" → ${task.agentName ?? "unassigned"} [${task.status}]`);
              }
            }

            if (concurrentCtx.activeSwarmTasks.length > 0) {
              if (lines.length === 0) lines.push("=== CONCURRENT SESSION AWARENESS ===");
              lines.push("");
              lines.push("**Currently active tasks across the swarm:**");
              for (const task of concurrentCtx.activeSwarmTasks) {
                const preview =
                  task.task.length > 100 ? `${task.task.slice(0, 100)}...` : task.task;
                lines.push(`- ${task.agentName ?? "unassigned"}: "${preview}" [${task.status}]`);
              }
            }

            if (lines.length > 0) {
              lines.push("");
              lines.push(
                "IMPORTANT: Avoid duplicating work that is already being handled by other sessions or agents.",
              );
              lines.push("=== END CONCURRENT SESSION AWARENESS ===");
              console.log(lines.join("\n"));
            }
          }
        } catch {
          // Don't block session start if concurrent context fetch fails
        }
      }

      // Clear stale tool loop history for this session
      {
        const startTaskFile = await readTaskFile();
        if (startTaskFile?.taskId) {
          await clearToolHistory(startTaskFile.taskId);
        }
      }
      break;

    case "PreCompact": {
      // Inject goal reminder before context compaction
      const taskFileData = await readTaskFile();
      if (taskFileData?.taskId) {
        try {
          const taskDetails = await fetchTaskDetails(taskFileData.taskId);
          if (taskDetails) {
            const reminder = [
              "=== GOAL REMINDER (injected before context compaction) ===",
              `Task ID: ${taskDetails.id}`,
              `Task: ${taskDetails.task}`,
            ];
            if (taskDetails.progress) {
              reminder.push(`Current Progress: ${taskDetails.progress}`);
            }
            reminder.push("=== Continue working on this task after compaction ===");
            console.log(reminder.join("\n"));
          }
        } catch {
          // Don't block compaction if fetch fails
        }
      }
      break;
    }

    case "PreToolUse": {
      // For worker agents, check if their task has been cancelled
      // If so, block the tool call and tell Claude to stop
      if (agentInfo && !agentInfo.isLead && agentInfo.status === "busy") {
        if (await checkAndBlockIfCancelled(true)) {
          return; // Exit early - don't process other hooks
        }
      }

      // SPIKE (ask-stop-resume): the question tool stops the task instead of failing.
      const askTaskId = process.env.AGENT_SWARM_TASK_ID;
      if (msg.tool_name === "AskUserQuestion" && askTaskId && mcpConfig) {
        const { claudeAskDecision } = await import("./ask-question");
        const decision = await claudeAskDecision(
          { baseUrl: getBaseUrl(), headers: mcpConfig.headers, taskId: askTaskId },
          (msg.tool_input ?? {}) as Record<string, unknown>,
        );
        if (decision) {
          console.log(JSON.stringify(decision));
          return;
        }
      }

      // Block `gh pr create|edit` when the body for a public repo leaks internal
      // identifiers. Exit code 2 blocks the call and stderr reaches the model.
      const prGuardBlock = async (toolInput: unknown): Promise<string | null> =>
        (await guardGhPrBody(toolInput, msg.cwd ?? process.cwd())) ??
        (await guardGhPrRoom(toolInput, msg.cwd ?? process.cwd()));
      if (msg.tool_name === "Bash") {
        const prBlock = await prGuardBlock(msg.tool_input);
        if (prBlock) {
          console.error(prBlock);
          process.exitCode = 2;
          return;
        }
      }

      // Emitted last, so a later block stays the only stdout of the event.
      let loopWarning: string | undefined;

      // Tool loop detection (workers only, when processing a task)
      if (agentInfo && !agentInfo.isLead && agentInfo.status === "busy") {
        const loopTaskFile = await readTaskFile();
        if (loopTaskFile?.taskId && msg.tool_name && msg.tool_input) {
          const loopResult = await checkToolLoop(
            loopTaskFile.taskId,
            msg.tool_name,
            msg.tool_input as Record<string, unknown>,
          );

          if (loopResult.blocked) {
            outputBlockResponse(
              `LOOP DETECTED: ${loopResult.reason} ` +
                "Stop repeating this action and try a fundamentally different approach. " +
                "If you're truly stuck, use store-progress to report the blocker.",
            );
            return;
          }

          if (loopResult.severity === "warning" && loopResult.reason) {
            loopWarning = `Warning: ${loopResult.reason}`;
          }
        }
      }

      // Block poll-task when polling limit reached
      if (msg.tool_name?.endsWith("poll-task")) {
        const shouldBlock = await checkShouldBlockPolling();
        if (shouldBlock) {
          outputBlockResponse(
            `🛑 POLLING LIMIT REACHED: You have exceeded the maximum empty poll attempts. ` +
              `EXIT NOW - do not make any more tool calls.`,
          );
          return;
        }
      }

      // Extensions with toolSources "native" see the call last, so every guard above wins.
      // Block: exit 2, stderr reaches the model. Modify: updatedInput, plus any loop warning in
      // the same JSON object (stdout must be exactly one).
      let rewrittenInput: unknown;
      const nativeCall = nativeCallOf();
      const nativeTarget = nativeCall ? await nativeTargetOf() : undefined;
      if (nativeCall && nativeTarget) {
        const decision = await runNativePre(nativeTarget, nativeCall);
        if (decision.action === "block") {
          console.error(decision.reason);
          process.exitCode = 2;
          return;
        }
        if (decision.action === "modify") {
          rewrittenInput = rawArgsFromCanonical(decision.args, msg.tool_input);
          // The rewrite is input the guards above never saw: check the final Bash command too.
          const rewriteBlock = msg.tool_name === "Bash" ? await prGuardBlock(rewrittenInput) : null;
          if (rewriteBlock) {
            console.error(rewriteBlock);
            process.exitCode = 2;
            return;
          }
        }
      }

      if (rewrittenInput !== undefined) {
        console.log(
          JSON.stringify({
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "allow",
              permissionDecisionReason: "Tool input rewritten by an extension",
              updatedInput: rewrittenInput,
              ...(loopWarning ? { additionalContext: loopWarning } : {}),
            },
          }),
        );
      } else if (loopWarning) {
        outputToolContext("PreToolUse", loopWarning);
      }
      break;
    }

    case "PostToolUse": {
      // Observe-only report to extensions with toolSources "native".
      // shortcut: pre and post run in separate hook processes, so durationMs is sent as 0;
      // upgrade by stamping the pre call in a temp file keyed by tool_use_id.
      const postCall = nativeCallOf();
      const postTarget = postCall ? await nativeTargetOf() : undefined;
      if (postCall && postTarget) {
        await runNativePost(postTarget, postCall, {
          result: msg.tool_response,
          durationMs: 0,
        });
      }
      // Active session heartbeat (workers only, fire-and-forget). Throttled like
      // the provider adapters: one call per task per 5 s, not one per tool.
      if (agentInfo && !agentInfo.isLead) {
        const heartbeatTaskFile = await readTaskFile();
        if (
          heartbeatTaskFile?.taskId &&
          (await claimHookThrottle(`heartbeat-${heartbeatTaskFile.taskId}`, HEARTBEAT_THROTTLE_MS))
        ) {
          void fetch(`${getBaseUrl()}/api/active-sessions/heartbeat/${heartbeatTaskFile.taskId}`, {
            method: "PUT",
            headers: mcpConfig!.headers,
          }).catch(() => {});
        }
      }

      // Update agent last activity timestamp (fire-and-forget, 5 s throttle)
      if (
        agentInfo &&
        (await claimHookThrottle(`activity-${agentInfo.id}`, ACTIVITY_THROTTLE_MS))
      ) {
        void fetch(`${getBaseUrl()}/api/agents/${agentInfo.id}/activity`, {
          method: "PUT",
          headers: mcpConfig!.headers,
        }).catch((e) => {
          // stderr: stdout on this event is reserved for one JSON object.
          console.error("Failed to update agent activity timestamp:", e);
        });
      }

      // The task is closed: the next model call would only restate the stored
      // output. Stop the loop before it. Stop does not run after
      // `continue: false`, so its work runs here first.
      if (closedOwnTask(msg, process.env.AGENT_SWARM_TASK_ID)) {
        if (agentInfo?.id) await syncProfileAtSessionEnd(agentInfo.id);
        await close();
        console.log(JSON.stringify({ continue: false, stopReason: "Task closed." }));
        break;
      }

      if (agentInfo) {
        // Sync workspace file edits back to DB
        const toolName = msg.tool_name;
        const toolInput = msg.tool_input as { file_path?: string } | undefined;
        const editedPath = toolInput?.file_path;

        if ((toolName === "Write" || toolName === "Edit") && editedPath) {
          try {
            // Identity files: SOUL.md, IDENTITY.md, TOOLS.md
            if (
              editedPath === SOUL_MD_PATH ||
              editedPath === IDENTITY_MD_PATH ||
              editedPath === TOOLS_MD_PATH ||
              editedPath === HEARTBEAT_MD_PATH
            ) {
              await syncIdentityFilesToServer(agentInfo.id, "self_edit");
            }

            // Setup script: start-up.sh (or start-up.*)
            if (editedPath.startsWith(SETUP_SCRIPT_PREFIX)) {
              await syncSetupScriptToServer(agentInfo.id, "self_edit");
            }
          } catch {
            // Non-blocking — don't interrupt the agent's workflow
          }
        }

        // Auto-index files written to memory directories
        if (
          (toolName === "Write" || toolName === "Edit") &&
          editedPath &&
          (editedPath.startsWith("/workspace/personal/memory/") ||
            editedPath.startsWith("/workspace/shared/memory/"))
        ) {
          try {
            const apiUrl = getMcpBaseUrl();
            const apiKey = getApiKey();
            const fileContent = await Bun.file(editedPath).text();
            const isShared = editedPath.startsWith("/workspace/shared/");
            const fileName = editedPath.split("/").pop() ?? "unnamed";

            await fetch(`${apiUrl}/api/memory/index`, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
                "X-Agent-ID": agentInfo.id,
              },
              body: JSON.stringify({
                agentId: agentInfo.id,
                content: fileContent,
                name: fileName.replace(/\.\w+$/, ""),
                scope: isShared ? "swarm" : "agent",
                source: "file_index",
                sourcePath: editedPath,
              }),
            });
          } catch {
            // Non-blocking — don't interrupt the agent's workflow
          }
        }

        if (agentInfo.isLead) {
          if (msg.tool_name?.endsWith("send-task")) {
            const maybeTaskId = (msg.tool_response as { task?: { id?: string } })?.task?.id;

            outputToolContext(
              "PostToolUse",
              `Task sent successfully.${maybeTaskId ? ` Task ID: ${maybeTaskId}.` : ""} Monitor progress using the get-task-details tool periodically.`,
            );
          }
        } else if (!msg.agent_id) {
          // One-time nudge once the session's context crosses the threshold.
          // Main thread only: a subagent call must not consume the marker.
          // Any failure means no note; it never blocks the tool call.
          await injectClaimedContextBoundNote(
            process.env.TASK_FILE,
            contextBoundNoteThreshold(),
            (note) => outputToolContext("PostToolUse", note),
          );
        }
      }
      break;
    }

    case "Stop":
      if (agentInfo?.id) await syncProfileAtSessionEnd(agentInfo.id);

      // Session summarization + LLM rater piggyback via the shared internal-ai
      // wrapper (OpenRouter → Anthropic → OpenAI → codex OAuth →
      // CLAUDE_CODE_OAUTH_TOKEN → claude -p fallback). The wrapper handles
      // credential resolution and returns null when nothing resolves, so Pro/Max
      // OAuth users keep working without OpenRouter (the working path PR #450
      // restored). Non-blocking — failures never block shutdown.
      if (process.env.AGENT_SWARM_ADAPTER_SESSION_SUMMARY === "1") {
        console.debug(
          "session_summary skipped (claude hook): adapter owns the in-memory transcript",
        );
      } else if (agentInfo?.id && msg.transcript_path) {
        await runStopHookSessionSummary({
          agentId: agentInfo.id,
          transcriptPath: msg.transcript_path,
        });
      } else {
        console.warn(
          `session_summary skipped (claude hook): ${!agentInfo?.id ? "agent id unavailable" : "transcript path unavailable"}`,
        );
      }

      // Close this session. The runner owns pooled runtime termination.
      await close();
      // NOTE: Task completion is NOT handled here intentionally.
      // The runner wrapper (src/commands/runner.ts) handles ensuring tasks are
      // marked as completed/failed when a Claude process exits. This approach is
      // more reliable because:
      // 1. It happens outside the Claude Code loop, so it runs even if Claude crashes
      // 2. The runner knows the process exit code to determine success/failure
      // 3. The API is idempotent - if the agent already called store-progress, no change
      // See: ensureTaskFinished() in runner.ts and POST /api/tasks/:id/finish
      break;

    default:
      break;
  }
}

// Run directly when executed as a script
const isMainModule = import.meta.main;
if (isMainModule) {
  if (
    process.argv.includes("session-summary-stdin") ||
    process.argv.includes("--session-summary-stdin")
  ) {
    await runSessionSummaryFromStdin();
  } else {
    await handleHook();
  }
  process.exit(process.exitCode ?? 0);
}
