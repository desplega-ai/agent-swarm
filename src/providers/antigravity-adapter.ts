/**
 * Native Google Antigravity CLI (`agy`) provider adapter.
 *
 * Drives `agy` in headless multi-turn NDJSON mode:
 *   `agy --input-format stream-json --output-format stream-json --dangerously-skip-permissions`
 *
 * Authentication modes (in priority order):
 * 1. Google OAuth (`antigravity_oauth_<n>` pool slot, `ANTIGRAVITY_OAUTH` env
 *    JSON, or pre-seeded `~/.gemini/antigravity-cli/antigravity-oauth-token`),
 *    materialized into an isolated per-session `$HOME` with
 *    `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`.
 * 2. Gemini API key (`GEMINI_API_KEY` + optional `GOOGLE_GEMINI_BASE_URL`),
 *    configured via `<sessionHome>/.gemini/antigravity-cli/settings.json`
 *    (`{"modelProvider":"gemini"}`).
 * 3. Google Cloud Application Default Credentials (`AGY_ADC_AUTH=true`).
 */

import { existsSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  ANTIGRAVITY_MODELS,
  antigravityBaseModelId,
  normalizeAntigravityModel,
} from "@desplega/model-catalog";
import "../prompts/session-templates";
import { resolveTemplateAsync, resolveTemplateFromCode } from "../prompts/resolver";
import { normalizeAntigravityUsage } from "../utils/antigravity-rate-limits";
import {
  CONTEXT_FORMULA,
  clampContextPercent,
  computeContextUsedUnified,
  getKnownContextWindowSize,
} from "../utils/context-window";
import { parseEnvFlag } from "../utils/env-flag";
import type { RateLimitWindowTelemetry } from "../utils/error-tracker";
import { fetchInstalledMcpServers } from "../utils/mcp-server-fetcher";
import {
  detachedProcessGroup,
  registerProcessGroup,
  terminateProcessGroup,
} from "../utils/process-group";
import { registerVolatileSecret, scrubSecrets } from "../utils/secret-scrubber";
import {
  hasAntigravityOAuthPoolSlots,
  stripAntigravityOAuthPoolKeys,
} from "./antigravity-oauth/env-keys";
import { resolveAgyBinary } from "./antigravity-oauth/flow";
import { loadAntigravityOAuth } from "./antigravity-oauth/storage";
import {
  antigravityTokenFilePath,
  deriveAntigravityKeySuffix,
  materializeAntigravityTokenFile,
  parseAntigravityCredentials,
  readAntigravityTokenFile,
  registerAntigravityCredentialSecrets,
} from "./antigravity-oauth/token-file";
import type { AntigravityOAuthCredentials } from "./antigravity-oauth/types";
import { resolveSlashSkillPrompt } from "./codex-skill-resolver";
import { applyReasoningEffort, type ReasoningEffort } from "./reasoning-effort";
import type {
  CostData,
  CredCheckOptions,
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
 * Pinned `agy` CLI version installed in `Dockerfile.worker` (`ARG AGY_VERSION`).
 * Bump both together.
 */
export const AGY_PINNED_VERSION = "1.6.7";

const ANTIGRAVITY_MCP_SERVER_NAME = "agent-swarm";
const FIRST_MESSAGE_TEMPLATE = "system.agent.antigravity.first_message";
const EXIT_AFTER_STDIN_CLOSE_MS = 15_000;
const STDERR_SNIPPET_LIMIT = 4_000;

export function checkAntigravityCredentials(
  env: Record<string, string | undefined>,
  opts: CredCheckOptions = {},
): CredStatus {
  if (hasAntigravityOAuthPoolSlots(env)) {
    return { ready: true, missing: [], satisfiedBy: "env" };
  }
  if (env.ANTIGRAVITY_OAUTH?.trim()) {
    return { ready: true, missing: [], satisfiedBy: "env" };
  }
  if (env.GEMINI_API_KEY?.trim()) {
    return { ready: true, missing: [], satisfiedBy: "env" };
  }
  if (parseEnvFlag(env.AGY_ADC_AUTH, false)) {
    return { ready: true, missing: [], satisfiedBy: "env" };
  }
  const home = opts.homeDir ?? env.HOME;
  const checkExists = opts.fs?.existsSync ?? existsSync;
  if (
    home &&
    [false, true].some((unified) => checkExists(antigravityTokenFilePath(home, unified)))
  ) {
    return { ready: true, missing: [], satisfiedBy: "file" };
  }
  return {
    ready: false,
    missing: ["ANTIGRAVITY_OAUTH", "GEMINI_API_KEY"],
    hint: "Sign in with Google Antigravity in Connect > AI providers (or run `agent-swarm antigravity-login`), set GEMINI_API_KEY, or enable AGY_ADC_AUTH=true.",
  };
}

/** Compose the first user turn so the swarm system prompt rides on top of the task prompt. */
export async function composeAntigravityFirstMessage(
  systemPrompt: string,
  prompt: string,
): Promise<string> {
  if (!systemPrompt.trim()) return prompt;
  const variables = { systemPrompt, prompt };
  try {
    const result = await resolveTemplateAsync(FIRST_MESSAGE_TEMPLATE, variables);
    if (!result.skipped && result.text.trim()) return result.text;
  } catch {
    // Fall through to code default.
  }
  return resolveTemplateFromCode(FIRST_MESSAGE_TEMPLATE, variables).text;
}

/** Build `agy` CLI flags for a headless multi-turn stream-json session. */
export function buildAntigravityCliArgs(opts: {
  model?: string;
  effort?: ReasoningEffort | null;
  outputSchema?: Record<string, unknown>;
}): string[] {
  const args = [
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--dangerously-skip-permissions",
  ];
  const model = opts.model?.trim();
  if (model) {
    args.push("--model", normalizeAntigravityModel(model));
  }
  if (opts.effort && opts.effort !== "off") {
    args.push("--effort", opts.effort);
  }
  if (opts.outputSchema) {
    args.push("--json-schema", JSON.stringify(opts.outputSchema));
  }
  return args;
}

/** Build `<sessionHome>/.gemini/config/mcp_config.json` with the swarm Streamable HTTP MCP server. */
export function buildAntigravityMcpConfig(config: {
  apiUrl: string;
  apiKey: string;
  agentId: string;
  taskId?: string;
  claimEpoch?: number;
  contextKey?: string;
  traceHeaders?: Record<string, string>;
  installedServers?: Record<string, Record<string, unknown>> | null;
}): { mcpServers: Record<string, Record<string, unknown>> } {
  const baseUrl = config.apiUrl.replace(/\/$/, "");
  const headers: Record<string, string> = {
    Authorization: `Bearer ${config.apiKey}`,
    "X-Agent-ID": config.agentId,
    ...(config.taskId ? { "X-Source-Task-Id": config.taskId } : {}),
    ...(config.claimEpoch !== undefined ? { "X-Task-Claim-Epoch": String(config.claimEpoch) } : {}),
    ...(config.contextKey ? { "X-Context-Key": config.contextKey } : {}),
    ...(config.traceHeaders ?? {}),
  };
  const mcpServers: Record<string, Record<string, unknown>> = {};
  if (config.installedServers) {
    for (const [name, entry] of Object.entries(config.installedServers)) {
      if (name === ANTIGRAVITY_MCP_SERVER_NAME) continue;
      if (typeof entry.url === "string") {
        mcpServers[name] = {
          serverUrl: entry.url,
          ...(entry.headers && typeof entry.headers === "object" ? { headers: entry.headers } : {}),
          timeoutSeconds: 600,
        };
      } else if (typeof entry.command === "string") {
        mcpServers[name] = {
          command: entry.command,
          ...(Array.isArray(entry.args) ? { args: entry.args } : {}),
          ...(entry.env && typeof entry.env === "object" ? { env: entry.env } : {}),
        };
      }
    }
  }
  mcpServers[ANTIGRAVITY_MCP_SERVER_NAME] = {
    serverUrl: `${baseUrl}/mcp`,
    headers,
    timeoutSeconds: 600,
  };
  return { mcpServers };
}

export interface AgyUsage {
  input_tokens?: number;
  output_tokens?: number;
  thinking_tokens?: number;
  cache_read_tokens?: number;
  total_tokens?: number;
}

export interface AgyStreamEvent {
  event?: string;
  conversation_id?: string;
  init?: {
    model?: string;
    cwd?: string;
    tools?: string[];
    permission_mode?: string;
  };
  step_update?: {
    conversation_id?: string;
    step_index?: number;
    state?: string;
    step_type?: string;
    tool_name?: string;
    text_delta?: string;
    duration_seconds?: number;
    usage?: AgyUsage;
    tool_info?: {
      name?: string;
      parameters?: unknown;
      output?: unknown;
      error?: { type?: string; message?: string };
    };
    subagent_info?: {
      subagents?: Array<{
        type_name?: string;
        role?: string;
        conversation_id?: string;
      }>;
    };
  };
  result?: {
    conversation_id?: string;
    status?: string;
    response?: string;
    error?: string;
    duration_seconds?: number;
    num_turns?: number;
    structured_output?: unknown;
    usage?: AgyUsage;
  };
}

/** Context window for an Antigravity model id, from catalog or `ANTIGRAVITY_MODELS`. */
export function antigravityContextWindow(model: string): number | null {
  const base = antigravityBaseModelId(model).toLowerCase();
  const catalog = getKnownContextWindowSize(base);
  if (catalog) return catalog;
  const known = ANTIGRAVITY_MODELS.find((m) => m.id === base);
  return known ? known.contextWindow : null;
}

/** Map `agy` MCP tool names to the swarm's normalized `mcp__<server>__<tool>` form when applicable. */
export function normalizeAntigravityToolName(
  toolName: string | undefined,
  parameters?: unknown,
): string {
  const raw = toolName?.trim() || "tool";
  if (raw === "call_mcp_tool" && parameters && typeof parameters === "object") {
    const rec = parameters as Record<string, unknown>;
    const server =
      typeof rec.ServerName === "string"
        ? rec.ServerName
        : typeof rec.server_name === "string"
          ? rec.server_name
          : undefined;
    const name =
      typeof rec.ToolName === "string"
        ? rec.ToolName
        : typeof rec.tool_name === "string"
          ? rec.tool_name
          : undefined;
    if (server && name) return `mcp__${server}__${name}`;
  }
  return raw;
}

function isAuthErrorText(text: string): boolean {
  return /authentication required|authentication failed|not logged into antigravity|invalid_grant|unauthorized|unauthenticated|api key not valid|gemini_api_key.*not set/i.test(
    text,
  );
}

/** Stateful translator for one `agy --output-format stream-json` stream. */
export class AntigravityStreamTranslator {
  private readonly textBuffers = new Map<number, string>();
  private readonly startedTools = new Set<string>();
  private lastContextUsage: AgyUsage | undefined;
  private model: string;
  private sessionId: string | undefined;
  private readonly agentId: string;
  private readonly taskId: string | undefined;

  constructor(initialModel: string, opts?: { agentId?: string; taskId?: string }) {
    this.model = initialModel;
    this.agentId = opts?.agentId ?? "";
    this.taskId = opts?.taskId;
  }

  get currentModel(): string {
    return this.model;
  }

  /** Build a `CostData` snapshot from a terminal `result` event. */
  buildCostData(result: NonNullable<AgyStreamEvent["result"]>, startedAt: number): CostData {
    const usage = result.usage ?? {};
    // Live-verified against agy 1.5.24: `input_tokens` is disjoint from
    // `cache_read_tokens`, and `output_tokens` already includes `thinking_tokens`.
    const inputTokens = Math.max(0, Math.round(usage.input_tokens ?? 0));
    const outputTokens = Math.max(0, Math.round(usage.output_tokens ?? 0));
    const cacheReadTokens = Math.max(0, Math.round(usage.cache_read_tokens ?? 0));
    const reasoningOutputTokens = Math.max(0, Math.round(usage.thinking_tokens ?? 0));
    const durationMs =
      typeof result.duration_seconds === "number" && result.duration_seconds > 0
        ? Math.round(result.duration_seconds * 1000)
        : Math.max(0, Date.now() - startedAt);
    return {
      sessionId: result.conversation_id || this.sessionId || "antigravity",
      agentId: this.agentId,
      ...(this.taskId ? { taskId: this.taskId } : {}),
      isError: result.status !== "SUCCESS",
      totalCostUsd: 0,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      reasoningOutputTokens,
      durationMs,
      numTurns: Math.max(1, result.num_turns ?? 1),
      model: this.model,
      provider: "antigravity",
      harness: "antigravity",
    };
  }

  /** Translate one parsed NDJSON event into normalized `ProviderEvent`s. */
  translate(
    parsed: AgyStreamEvent,
    startedAt: number,
  ): {
    events: ProviderEvent[];
    sessionId?: string;
    terminalResult?: {
      isError: boolean;
      output?: string;
      errorMessage?: string;
      errorCategory?: string;
      cost: CostData;
    };
  } {
    const events: ProviderEvent[] = [];

    if (parsed.event === "init") {
      if (parsed.init?.model) this.model = parsed.init.model;
      const sessionId = parsed.conversation_id || undefined;
      if (sessionId) {
        this.sessionId = sessionId;
        events.push({
          type: "session_init",
          sessionId,
          provider: "antigravity",
          providerMeta: {
            model: this.model,
            permissionMode: parsed.init?.permission_mode,
          },
        });
      }
      return { events, sessionId };
    }

    if (parsed.event === "step_update" && parsed.step_update) {
      const step = parsed.step_update;
      const stepIndex = step.step_index ?? 0;

      if (step.step_type === "agent_response") {
        if (step.text_delta) {
          this.textBuffers.set(
            stepIndex,
            (this.textBuffers.get(stepIndex) ?? "") + step.text_delta,
          );
        }
        if (step.usage) {
          this.lastContextUsage = step.usage;
          const used = computeContextUsedUnified({
            inputTokens: Math.max(0, step.usage.input_tokens ?? 0),
            cacheReadTokens: Math.max(0, step.usage.cache_read_tokens ?? 0),
            outputTokens: Math.max(0, step.usage.output_tokens ?? 0),
          });
          if (used > 0) {
            const total = antigravityContextWindow(this.model);
            events.push({
              type: "context_usage",
              contextUsedTokens: used,
              contextTotalTokens: total,
              contextPercent: clampContextPercent(used, total),
              outputTokens: step.usage.output_tokens ?? null,
              contextFormula: CONTEXT_FORMULA,
            });
          }
        }
        if (step.state === "DONE") {
          const text = this.textBuffers.get(stepIndex)?.trim();
          this.textBuffers.delete(stepIndex);
          if (text) {
            events.push({ type: "message", role: "assistant", content: text });
          }
        }
        return { events };
      }

      if (step.step_type === "tool") {
        const toolCallId = `agy-step-${stepIndex}`;
        const params = step.tool_info?.parameters ?? {};
        const toolName = normalizeAntigravityToolName(
          step.tool_name ?? step.tool_info?.name,
          params,
        );
        if (step.state === "ACTIVE") {
          if (!this.startedTools.has(toolCallId)) {
            this.startedTools.add(toolCallId);
            events.push({ type: "tool_start", toolCallId, toolName, args: params });
          }
          return { events };
        }
        if (step.state === "DONE") {
          if (!this.startedTools.has(toolCallId)) {
            this.startedTools.add(toolCallId);
            events.push({ type: "tool_start", toolCallId, toolName, args: params });
          }
          const isError = Boolean(step.tool_info?.error);
          const resultPayload = isError ? step.tool_info?.error : step.tool_info?.output;
          events.push({
            type: "tool_end",
            toolCallId,
            toolName,
            result: resultPayload ?? "",
            isError,
          });
        }
        return { events };
      }

      if (step.subagent_info?.subagents?.length) {
        const summary = step.subagent_info.subagents
          .map((s) => s.role || s.type_name || "subagent")
          .join(", ");
        events.push({ type: "progress", message: `Subagent: ${summary}` });
      }
      return { events };
    }

    if (parsed.event === "result" && parsed.result) {
      const res = parsed.result;
      if (res.conversation_id) this.sessionId = res.conversation_id;
      const cost = this.buildCostData(res, startedAt);
      const isError = res.status !== "SUCCESS";
      const errorMessage = isError
        ? res.error || `Antigravity ended with status ${res.status}`
        : undefined;
      const errorCategory = errorMessage && isAuthErrorText(errorMessage) ? "auth" : undefined;
      const output =
        res.structured_output !== undefined ? JSON.stringify(res.structured_output) : res.response;

      if (!this.lastContextUsage && res.usage) {
        const used = computeContextUsedUnified({
          inputTokens: Math.max(0, res.usage.input_tokens ?? 0),
          cacheReadTokens: Math.max(0, res.usage.cache_read_tokens ?? 0),
          outputTokens: Math.max(0, res.usage.output_tokens ?? 0),
        });
        if (used > 0) {
          const total = antigravityContextWindow(this.model);
          events.push({
            type: "context_usage",
            contextUsedTokens: used,
            contextTotalTokens: total,
            contextPercent: clampContextPercent(used, total),
            outputTokens: res.usage.output_tokens ?? null,
            contextFormula: CONTEXT_FORMULA,
          });
        }
      }

      events.push({
        type: "result",
        cost,
        output,
        isError,
        ...(errorCategory ? { errorCategory } : {}),
      });
      return {
        events,
        sessionId: res.conversation_id || undefined,
        terminalResult: { isError, output, errorMessage, errorCategory, cost },
      };
    }

    return { events };
  }
}

interface QueuedSteer {
  delivery: SteerDelivery;
  resolve: (result: SteerDeliveryResult) => void;
}

async function linkIfExists(target: string, linkPath: string): Promise<void> {
  if (!existsSync(target)) return;
  try {
    await mkdir(dirname(linkPath), { recursive: true, mode: 0o700 });
    await symlink(target, linkPath, "dir");
  } catch {
    // Best-effort skill sharing; ignore if link already exists or unsupported.
  }
}

class AntigravitySession implements ProviderSession {
  sessionId: string | undefined;
  private listeners: ((event: ProviderEvent) => void)[] = [];
  private pendingEvents: ProviderEvent[] = [];
  private readonly startedAt = Date.now();
  private readonly translator: AntigravityStreamTranslator;
  private readonly queuedSteers: QueuedSteer[] = [];
  private proc: ReturnType<typeof Bun.spawn> | null = null;
  private completionPromise: Promise<ProviderResult>;
  private finished = false;
  private aborted = false;
  private abortReason: string | undefined;
  private inputClosed = false;
  private turnInFlight = false;
  private lastTerminal:
    | {
        isError: boolean;
        output?: string;
        errorMessage?: string;
        errorCategory?: string;
        cost: CostData;
      }
    | undefined;
  private stderrTail = "";

  constructor(
    private readonly config: ProviderSessionConfig,
    private readonly binary: string,
    private readonly sessionHome: string,
    private readonly spawnEnv: Record<string, string>,
    private readonly args: string[],
    private readonly initialPrompt: string,
    private readonly appliedEffort: ReasoningEffort | null,
  ) {
    this.translator = new AntigravityStreamTranslator(
      normalizeAntigravityModel(config.model || "gemini-4-neon"),
      { agentId: config.agentId, taskId: config.taskId },
    );
    this.completionPromise = this.run();
  }

  private emit(event: ProviderEvent): void {
    if (this.listeners.length === 0) {
      this.pendingEvents.push(event);
      return;
    }
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  onEvent(listener: (event: ProviderEvent) => void): void {
    this.listeners.push(listener);
    if (this.pendingEvents.length > 0) {
      const queued = this.pendingEvents.splice(0, this.pendingEvents.length);
      for (const event of queued) {
        listener(event);
      }
    }
  }

  private writeUserTurn(content: string): boolean {
    if (!this.proc || this.inputClosed || this.finished) return false;
    const stdin = this.proc.stdin;
    if (!stdin || typeof stdin === "number") return false;
    try {
      const payload = JSON.stringify({ event: "user", message: { content } });
      stdin.write(`${payload}\n`);
      void Promise.resolve(stdin.flush()).catch(() => {});
      this.turnInFlight = true;
      return true;
    } catch {
      this.inputClosed = true;
      return false;
    }
  }

  private closeStdin(): void {
    if (this.inputClosed) return;
    this.inputClosed = true;
    const stdin = this.proc?.stdin;
    if (stdin && typeof stdin !== "number") {
      try {
        stdin.end();
      } catch {
        // already closed
      }
    }
  }

  finishInput(): void {
    this.settleQueuedSteers("antigravity session stopped accepting input");
    this.closeStdin();
  }

  async deliverSteering(delivery: SteerDelivery): Promise<SteerDeliveryResult> {
    if (this.finished || this.aborted || this.inputClosed) {
      return { delivered: false, reason: "antigravity session has already ended" };
    }
    if (!this.turnInFlight && this.proc) {
      const ok = this.writeUserTurn(delivery.text);
      return ok
        ? { delivered: true, mode: delivery.mode }
        : { delivered: false, reason: "antigravity stdin is closed" };
    }
    return new Promise<SteerDeliveryResult>((resolve) => {
      this.queuedSteers.push({ delivery, resolve });
    });
  }

  private settleQueuedSteers(reason: string): void {
    while (this.queuedSteers.length > 0) {
      const item = this.queuedSteers.shift()!;
      item.resolve({ delivered: false, reason });
    }
  }

  async abort(reason?: string): Promise<void> {
    if (this.finished) return;
    this.aborted = true;
    this.abortReason = reason;
    this.settleQueuedSteers(reason ?? "antigravity session aborted");
    this.closeStdin();
    if (this.proc) {
      const pid = this.proc.pid;
      try {
        await terminateProcessGroup(pid);
      } catch {
        try {
          this.proc.kill("SIGKILL");
        } catch {
          // already dead
        }
      }
    }
  }

  waitForCompletion(): Promise<ProviderResult> {
    return this.completionPromise;
  }

  private async appendLogLine(line: string): Promise<void> {
    if (!this.config.logFile) return;
    try {
      await mkdir(dirname(this.config.logFile), { recursive: true });
      await appendFile(this.config.logFile, `${line}\n`, "utf8");
    } catch {
      // Non-fatal log write failure.
    }
  }

  private async run(): Promise<ProviderResult> {
    try {
      const result = await this.runAgy();
      // The stream carries no quota, so ask `agy usage` while the session HOME still holds the login.
      if (this.aborted || result.errorOrigin === "harness") return result;
      const rateLimitWindows = await readAntigravityUsage(
        this.binary,
        this.spawnEnv,
        this.config.cwd,
      );
      return rateLimitWindows ? { ...result, rateLimitWindows } : result;
    } finally {
      await rm(this.sessionHome, { recursive: true, force: true }).catch(() => {});
    }
  }

  private async runAgy(): Promise<ProviderResult> {
    let stdinCloseTimer: ReturnType<typeof setTimeout> | undefined;

    try {
      const proc = registerProcessGroup(
        Bun.spawn([this.binary, ...this.args], {
          cwd: this.config.cwd,
          env: this.spawnEnv,
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
          detached: detachedProcessGroup,
        }),
      );
      this.proc = proc;

      // Write the initial prompt turn.
      this.writeUserTurn(this.initialPrompt);

      const stderrPromise = (async () => {
        const stderr = proc.stderr;
        if (!stderr || typeof stderr === "number") return;
        const reader = stderr.getReader();
        const decoder = new TextDecoder();
        const STDERR_LINE_MAX_CHARS = 64 * 1024;
        const OVERSIZED_NOTICE = "[stderr line redacted: exceeded 64 KiB]\n";
        let pendingStderr = "";
        let droppingOversizedLine = false;
        const emitStderr = (scrubbed: string) => {
          if (!scrubbed) return;
          this.stderrTail = (this.stderrTail + scrubbed).slice(-STDERR_SNIPPET_LIMIT);
          this.emit({ type: "raw_stderr", content: scrubbed });
        };
        const drainCompleteLines = () => {
          while (pendingStderr.length > 0) {
            if (droppingOversizedLine) {
              const nl = pendingStderr.indexOf("\n");
              if (nl === -1) {
                pendingStderr = "";
                return;
              }
              pendingStderr = pendingStderr.slice(nl + 1);
              droppingOversizedLine = false;
              continue;
            }
            const nl = pendingStderr.indexOf("\n");
            if (nl !== -1) {
              const line = pendingStderr.slice(0, nl + 1);
              pendingStderr = pendingStderr.slice(nl + 1);
              if (line.length > STDERR_LINE_MAX_CHARS) {
                emitStderr(OVERSIZED_NOTICE);
              } else {
                emitStderr(scrubSecrets(line));
              }
              continue;
            }
            if (pendingStderr.length > STDERR_LINE_MAX_CHARS) {
              pendingStderr = "";
              droppingOversizedLine = true;
              emitStderr(OVERSIZED_NOTICE);
            }
            return;
          }
        };
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            pendingStderr += decoder.decode(value, { stream: true });
            drainCompleteLines();
          }
          const decodedTail = decoder.decode();
          if (decodedTail) {
            pendingStderr += decodedTail;
            drainCompleteLines();
          }
          if (!droppingOversizedLine && pendingStderr.length > 0) {
            if (pendingStderr.length > STDERR_LINE_MAX_CHARS) {
              emitStderr(OVERSIZED_NOTICE);
            } else {
              emitStderr(scrubSecrets(pendingStderr));
            }
            pendingStderr = "";
          }
        } catch {
          if (!droppingOversizedLine && pendingStderr.length > 0) {
            if (pendingStderr.length > STDERR_LINE_MAX_CHARS) {
              emitStderr(OVERSIZED_NOTICE);
            } else {
              emitStderr(scrubSecrets(pendingStderr));
            }
          }
        }
      })();

      const stdoutPromise = (async () => {
        if (!proc.stdout || typeof proc.stdout === "number") return;
        const reader = proc.stdout.getReader();
        const decoder = new TextDecoder();
        let buffer = "";

        const handleLine = async (rawLine: string) => {
          const trimmed = rawLine.trim();
          if (!trimmed) return;
          const scrubbed = scrubSecrets(trimmed);
          this.emit({ type: "raw_log", content: scrubbed });
          await this.appendLogLine(scrubbed);

          let parsed: AgyStreamEvent;
          try {
            parsed = JSON.parse(trimmed) as AgyStreamEvent;
          } catch {
            return;
          }

          const { events, sessionId, terminalResult } = this.translator.translate(
            parsed,
            this.startedAt,
          );
          if (sessionId) this.sessionId = sessionId;

          const canContinueWithSteer = Boolean(
            terminalResult &&
              !terminalResult.isError &&
              this.queuedSteers.length > 0 &&
              !this.aborted &&
              !this.inputClosed,
          );

          let deferredResultEvent: ProviderEvent | undefined;
          for (const event of events) {
            // Defer emitting `result` if a follow-up steering turn will run next.
            if (event.type === "result" && canContinueWithSteer) {
              deferredResultEvent = event;
              continue;
            }
            this.emit(event);
          }

          if (terminalResult) {
            this.turnInFlight = false;
            this.lastTerminal = terminalResult;

            if (canContinueWithSteer) {
              const next = this.queuedSteers.shift()!;
              const sent = this.writeUserTurn(next.delivery.text);
              next.resolve(
                sent
                  ? { delivered: true, mode: next.delivery.mode }
                  : { delivered: false, reason: "antigravity stdin closed before steering turn" },
              );
              if (sent) return;
              // Stdin closed before we could send the steer: fail remaining steers and emit result.
              this.settleQueuedSteers("antigravity stdin closed before steering turn");
              if (deferredResultEvent) this.emit(deferredResultEvent);
            }

            // No more turns queued: close stdin so `agy` exits cleanly.
            this.closeStdin();
            stdinCloseTimer = setTimeout(() => {
              void terminateProcessGroup(proc.pid).catch(() => {});
            }, EXIT_AFTER_STDIN_CLOSE_MS);
          }
        };

        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let idx = buffer.indexOf("\n");
            while (idx !== -1) {
              const line = buffer.slice(0, idx);
              buffer = buffer.slice(idx + 1);
              await handleLine(line);
              idx = buffer.indexOf("\n");
            }
          }
          if (buffer.trim()) {
            await handleLine(buffer);
          }
        } catch {
          // stream closed
        }
      })();

      const exitCode = await proc.exited;
      if (stdinCloseTimer) clearTimeout(stdinCloseTimer);
      await Promise.allSettled([stdoutPromise, stderrPromise]);

      this.finished = true;
      this.settleQueuedSteers("antigravity session ended");

      if (this.aborted) {
        return {
          exitCode: exitCode || 1,
          sessionId: this.sessionId,
          cost: this.lastTerminal?.cost,
          output: this.lastTerminal?.output,
          isError: true,
          failureReason: this.abortReason ?? "Antigravity session aborted",
          appliedReasoningEffort: this.appliedEffort,
        };
      }

      if (this.lastTerminal) {
        const isError = this.lastTerminal.isError || exitCode !== 0;
        const rawFailure = this.lastTerminal.errorMessage || this.stderrTail.trim();
        const isAuth = this.lastTerminal.errorCategory === "auth" || isAuthErrorText(rawFailure);
        const failureReason = isError
          ? isAuth
            ? `[auth-error] Antigravity authentication failed. Re-run agent-swarm antigravity-login or sign in from Connect > AI providers. ${scrubSecrets(rawFailure).slice(0, 300)}`
            : scrubSecrets(rawFailure || `Antigravity exited with code ${exitCode}`).slice(0, 500)
          : undefined;
        return {
          exitCode,
          sessionId: this.sessionId,
          cost: this.lastTerminal.cost,
          output: this.lastTerminal.output,
          isError,
          ...(isAuth ? { errorCategory: "auth" } : {}),
          ...(failureReason ? { failureReason } : {}),
          appliedReasoningEffort: this.appliedEffort,
        };
      }

      const rawError =
        this.stderrTail.trim() || `Antigravity exited with code ${exitCode} without a result event`;
      const isAuth = isAuthErrorText(rawError);
      const failureReason = isAuth
        ? `[auth-error] Antigravity authentication failed. Re-run agent-swarm antigravity-login or sign in from Connect > AI providers. ${scrubSecrets(rawError).slice(0, 300)}`
        : scrubSecrets(rawError).slice(0, 500);
      this.emit({ type: "error", message: failureReason, ...(isAuth ? { category: "auth" } : {}) });
      return {
        exitCode: exitCode || 1,
        sessionId: this.sessionId,
        isError: true,
        ...(isAuth ? { errorCategory: "auth" } : {}),
        failureReason,
        appliedReasoningEffort: this.appliedEffort,
      };
    } catch (error) {
      if (stdinCloseTimer) clearTimeout(stdinCloseTimer);
      this.finished = true;
      this.settleQueuedSteers("antigravity session failed to start");
      const message = scrubSecrets(error instanceof Error ? error.message : String(error));
      this.emit({ type: "error", message });
      return {
        exitCode: 1,
        sessionId: this.sessionId,
        isError: true,
        errorOrigin: "harness",
        failureReason: message,
        appliedReasoningEffort: this.appliedEffort,
      };
    } finally {
      if (this.proc) {
        await terminateProcessGroup(this.proc.pid).catch(() => {});
      }
    }
  }
}

const AGY_USAGE_TIMEOUT_MS = 5000;

/**
 * Best-effort `agy usage --json` read. Any failure (spawn, exit code, bad JSON,
 * timeout) returns undefined and never fails the session.
 */
export async function readAntigravityUsage(
  binary: string,
  env: Record<string, string>,
  cwd?: string,
  timeoutMs = AGY_USAGE_TIMEOUT_MS,
): Promise<RateLimitWindowTelemetry | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const proc = Bun.spawn([binary, "usage", "--json"], {
      cwd,
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    const timeout = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => {
        proc.kill("SIGKILL");
        resolve(undefined);
      }, timeoutMs);
    });
    const read = (async () => {
      const [text, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
      return code === 0
        ? normalizeAntigravityUsage(JSON.parse(text), new Date().toISOString())
        : undefined;
    })();
    return await Promise.race([read.catch(() => undefined), timeout]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

export interface AntigravityAdapterOptions {
  /** Override `agy` executable path (tests). */
  binary?: string;
  /** Override worker `$HOME` used to discover standalone tokens/skills (tests). */
  home?: string;
}

export class AntigravityAdapter implements ProviderAdapter {
  readonly name = "antigravity";

  readonly traits: ProviderTraits = {
    hasMcp: true,
    hasToolSearch: false,
    nativeSkillDiscovery: true,
    hasLocalEnvironment: true,
    steerModes: ["queue"],
  };

  constructor(private readonly options: AntigravityAdapterOptions = {}) {}

  async createSession(config: ProviderSessionConfig): Promise<ProviderSession> {
    const env: Record<string, string | undefined> = { ...process.env, ...config.env };
    const binary = this.options.binary ?? resolveAgyBinary(env);
    if (!binary) {
      throw new Error(
        "antigravity provider: `agy` executable was not found on PATH. Use worker-full, install from https://antigravity.google/docs/getting-started, or set AGY_BINARY.",
      );
    }

    const workerHome = this.options.home ?? env.HOME;
    const sessionHome = await mkdtemp(join(tmpdir(), "swarm-agy-session-"));

    try {
      // 1. Resolve authentication (OAuth > GEMINI_API_KEY > GCP ADC).
      // When the runner already selected a specific pool slot for attribution,
      // never silently fall back to a different account or GEMINI_API_KEY if
      // that slot was deleted or is unreachable.
      let oauthCreds: AntigravityOAuthCredentials | null = null;

      if (config.antigravitySlot !== undefined) {
        if (!config.apiUrl || !config.apiKey) {
          throw new Error(
            `Antigravity OAuth slot ${config.antigravitySlot} requires API credentials to load from the config store.`,
          );
        }
        oauthCreds = await loadAntigravityOAuth(
          config.apiUrl,
          config.apiKey,
          config.antigravitySlot,
        );
        if (!oauthCreds) {
          throw new Error(
            `Antigravity OAuth slot ${config.antigravitySlot} is no longer available in the config store.`,
          );
        }
        if (config.antigravityKeySuffix) {
          const loadedSuffix = deriveAntigravityKeySuffix(oauthCreds, config.antigravitySlot);
          if (loadedSuffix !== config.antigravityKeySuffix) {
            throw new Error(
              `Antigravity OAuth slot ${config.antigravitySlot} account changed before session start (expected ${config.antigravityKeySuffix}, found ${loadedSuffix}).`,
            );
          }
        }
      } else {
        if (env.ANTIGRAVITY_OAUTH?.trim()) {
          oauthCreds = parseAntigravityCredentials(env.ANTIGRAVITY_OAUTH);
        }
        if (!oauthCreds && workerHome) {
          oauthCreds = await readAntigravityTokenFile(workerHome);
        }
      }

      const geminiApiKey = env.GEMINI_API_KEY?.trim();
      const adcEnabled = parseEnvFlag(env.AGY_ADC_AUTH, false);

      if (oauthCreds) {
        registerAntigravityCredentialSecrets(oauthCreds);
        const tokenPath = await materializeAntigravityTokenFile(sessionHome, oauthCreds);
        if (oauthCreds.auth_method === "gcp") {
          const gcp = {
            project: oauthCreds.gcp?.project ?? oauthCreds.project_id,
            location: oauthCreds.gcp?.location ?? oauthCreds.region ?? oauthCreds.location,
          };
          await Bun.write(
            join(dirname(tokenPath), "settings.json"),
            `${JSON.stringify({ gcp }, null, 2)}\n`,
          );
        }
      } else if (geminiApiKey) {
        registerVolatileSecret(geminiApiKey, "GEMINI_API_KEY");
        const cliDir = join(sessionHome, ".gemini", "antigravity-cli");
        await mkdir(cliDir, { recursive: true, mode: 0o700 });
        await Bun.write(
          join(cliDir, "settings.json"),
          `${JSON.stringify({ modelProvider: "gemini" }, null, 2)}\n`,
        );
      } else if (!adcEnabled) {
        throw new Error(
          "Antigravity requires Google OAuth (Connect > AI providers or `agent-swarm antigravity-login`), GEMINI_API_KEY, or AGY_ADC_AUTH=true.",
        );
      }

      // 2. Write per-session MCP configuration pointing at the swarm API and installed servers.
      const configDir = join(sessionHome, ".gemini", "config");
      await mkdir(configDir, { recursive: true, mode: 0o700 });
      const installedServers =
        config.apiUrl && config.apiKey && config.agentId
          ? await fetchInstalledMcpServers(config.apiUrl, config.apiKey, config.agentId, "claude")
          : null;
      const mcpConfig = buildAntigravityMcpConfig({
        apiUrl: config.apiUrl,
        apiKey: config.apiKey,
        agentId: config.agentId,
        taskId: config.taskId,
        claimEpoch: config.claimEpoch,
        contextKey: config.contextKey,
        traceHeaders: config.traceHeaders,
        installedServers,
      });
      await Bun.write(
        join(configDir, "mcp_config.json"),
        `${JSON.stringify(mcpConfig, null, 2)}\n`,
      );

      // 3. Link worker's git config, global skills (and gcloud ADC dir when enabled) into the isolated HOME.
      if (workerHome) {
        // The entrypoint writes the credential helpers and commit identity here. A link, not
        // GIT_CONFIG_GLOBAL: that variable would follow any child that sets its own HOME.
        await linkIfExists(join(workerHome, ".gitconfig"), join(sessionHome, ".gitconfig"));
        await linkIfExists(
          join(workerHome, ".gemini", "config", "skills"),
          join(sessionHome, ".gemini", "config", "skills"),
        );
        await linkIfExists(
          join(workerHome, ".gemini", "antigravity-cli", "skills"),
          join(sessionHome, ".gemini", "antigravity-cli", "skills"),
        );
        if (adcEnabled) {
          await linkIfExists(
            join(workerHome, ".config", "gcloud"),
            join(sessionHome, ".config", "gcloud"),
          );
        }
      }

      // 4. Resolve slash skill prompts and compose first message with system prompt.
      const skillsDir = join(sessionHome, ".gemini", "config", "skills");
      const resolvedPrompt = await resolveSlashSkillPrompt(config.prompt, {
        providerLabel: "antigravity",
        skillsDir,
        onInline: config.onPromptSkill,
      });
      const firstMessage = await composeAntigravityFirstMessage(
        config.systemPrompt,
        resolvedPrompt,
      );

      // 5. Compute CLI args with normalized model & reasoning effort.
      const model = normalizeAntigravityModel(config.model || "gemini-4-neon");
      const applied = applyReasoningEffort("antigravity", model, config.reasoningEffort);
      const effort = applied.kind === "antigravity-effort" ? applied.reasoningEffort : null;
      const args = buildAntigravityCliArgs({
        model,
        effort,
        outputSchema: config.outputSchema,
      });

      // 6. Build sanitized child environment.
      const stripped = stripAntigravityOAuthPoolKeys(env);
      const spawnEnv: Record<string, string> = {};
      for (const [k, v] of Object.entries(stripped)) {
        if (v === undefined) continue;
        // Strip raw OAuth JSON blobs from child env.
        if (k === "ANTIGRAVITY_OAUTH") continue;
        // When OAuth wins, strip ambient GEMINI_API_KEY so `agy` stays on the Google account.
        if (oauthCreds && k === "GEMINI_API_KEY") continue;
        spawnEnv[k] = v;
      }
      spawnEnv.HOME = sessionHome;
      spawnEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "1";
      spawnEnv.AGY_CLI_DISABLE_AUTO_UPDATE = "1";

      return new AntigravitySession(
        config,
        binary,
        sessionHome,
        spawnEnv,
        args,
        firstMessage,
        effort,
      );
    } catch (error) {
      await rm(sessionHome, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  }

  async canResume(_sessionId: string): Promise<boolean> {
    return false;
  }

  formatCommand(commandName: string): string {
    return `/${commandName}`;
  }
}
