import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  McpServerConfig,
  ModelListItem,
  ModelSelection,
  Run,
  SDKAgent,
  SDKMessage,
  SDKThinkingMessage,
  SendOptions,
  TokenUsage,
} from "@cursor/sdk";
import { cursorCatalogRef } from "@desplega/model-catalog";
// Registers the code default of the first-message template.
import "../prompts/session-templates";
import { resolveTemplateAsync, resolveTemplateFromCode } from "../prompts/resolver";
import { DEFAULT_MODEL_TIER_MAP } from "../types";
import { clampContextPercent, getContextWindowSize } from "../utils/context-window";
import { parseEnvFlag } from "../utils/env-flag";
import { fetchInstalledMcpServers } from "../utils/mcp-server-fetcher";
import { swarmRuntimeInstanceId } from "../utils/multi-runtime";
import { registerVolatileSecret, scrubSecrets } from "../utils/secret-scrubber";
import { askLeftTaskRunning, isTaskClosingCall } from "../utils/task-close";
import { resolveSlashSkillPrompt } from "./codex-skill-resolver";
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

/** Pinned in package.json and Dockerfile.worker; bump all three together. */
export const CURSOR_SDK_VERSION = "1.6.1";

/** MCP server name; Cursor reports its tools as `mcp` calls with this `providerIdentifier`. */
const CURSOR_MCP_SERVER_NAME = "agent-swarm";

/**
 * Opt in to Cursor's `systemPrompt` (replaces Cursor's own prompt). Cursor
 * enables it per account; without access the run fails naming
 * `--system-prompt`, and the session falls back to the first-message path.
 */
const NATIVE_SYSTEM_PROMPT_ENV = "CURSOR_NATIVE_SYSTEM_PROMPT";

const FIRST_MESSAGE_TEMPLATE = "system.agent.cursor.first_message";

/**
 * The swarm harness a session runs for. Cursor is now Grok Build, so `grok`
 * runs a Grok Build plan through the same SDK (`grok-adapter.ts`).
 */
export interface CursorSdkHarness {
  name: "cursor" | "grok";
  keyVar: "CURSOR_API_KEY" | "GROK_BUILD_API_KEY";
}

export function checkCursorCredentials(env: Record<string, string | undefined>): CredStatus {
  return env.CURSOR_API_KEY?.trim()
    ? { ready: true, missing: [], satisfiedBy: "env" }
    : { ready: false, missing: ["CURSOR_API_KEY"], hint: "Set CURSOR_API_KEY for cursor." };
}

/**
 * Live credential check for the dashboard's Test connection: `Cursor.me()`
 * authenticates the key without running inference. A bogus key fails with
 * Cursor's own "Invalid User API Key" message.
 */
export async function liveTestCursorKey(
  apiKey: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const { Cursor } = await import("@cursor/sdk");
  try {
    await Cursor.me({ apiKey });
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      error: scrubSecrets(`Cursor rejected CURSOR_API_KEY: ${errorMessage(error)}`),
    };
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const MODEL_LIST_TTL_MS = 10 * 60_000;
let modelListCache: { key: string; at: number; models: ModelListItem[] } | undefined;

/** `Cursor.models.list()`, cached per key for ten minutes. Account-specific, so never static. */
async function listCursorModels(apiKey: string): Promise<ModelListItem[]> {
  if (modelListCache?.key === apiKey && Date.now() - modelListCache.at < MODEL_LIST_TTL_MS) {
    return modelListCache.models;
  }
  const { Cursor } = await import("@cursor/sdk");
  const models = await Cursor.models.list({ apiKey });
  modelListCache = { key: apiKey, at: Date.now(), models };
  return models;
}

/** Effort parameter ids Cursor models use, most specific first. */
const EFFORT_PARAM_IDS = ["reasoning_effort", "reasoning", "effort"];

/** Cursor's spellings of each normalized level, in preference order. */
const EFFORT_VALUE_ALIASES: Record<ReasoningEffort, string[]> = {
  off: ["none"],
  low: ["low"],
  medium: ["medium"],
  high: ["high"],
  xhigh: ["xhigh", "extra-high"],
  max: ["max"],
};

/**
 * The model selection for `modelId` with `effort` written into the model's
 * own parameter. Pure: `models` is the live `Cursor.models.list()`. Returns
 * the applied level, or null when the model takes no such value (`off` maps
 * to `thinking=false` on models that have a thinking toggle but no `none`).
 */
export function cursorModelSelection(
  modelId: string,
  effort: ReasoningEffort | undefined,
  models: readonly ModelListItem[],
): { selection: ModelSelection; appliedEffort: ReasoningEffort | null } {
  const item = models.find((m) => m.id === modelId || m.aliases?.includes(modelId));
  const selection: ModelSelection = { id: item?.id ?? modelId };
  if (!effort || !item) return { selection, appliedEffort: null };
  const param = item.parameters?.find((p) => EFFORT_PARAM_IDS.includes(p.id));
  const value = param?.values
    .map((v) => v.value)
    .find((v) => EFFORT_VALUE_ALIASES[effort].includes(v));
  if (param && value) {
    selection.params = [{ id: param.id, value }];
    return { selection, appliedEffort: effort };
  }
  const thinking = item.parameters?.find((p) => p.id === "thinking");
  if (effort === "off" && thinking?.values.some((v) => v.value === "false")) {
    selection.params = [{ id: "thinking", value: "false" }];
    return { selection, appliedEffort: effort };
  }
  return { selection, appliedEffort: null };
}

/**
 * Writes the parameters a Grok Build plan run would leave unset: Fast off, the
 * shortest context, and the account default for the rest. Some plans reject a
 * run with an unset parameter, and the account defaults (Fast, 500k context)
 * cost up to three times as much of the plan's weekly pool.
 */
export function withGrokPlanParams(
  selection: ModelSelection,
  models: readonly ModelListItem[],
): ModelSelection {
  const item = models.find((m) => m.id === selection.id);
  const defaults = item?.variants?.find((v) => v.isDefault)?.params ?? [];
  const unset = (item?.parameters ?? []).flatMap(({ id, values }) => {
    if (selection.params?.some((p) => p.id === id)) return [];
    const value =
      id === "fast"
        ? "false"
        : id === "context"
          ? values[0]?.value
          : defaults.find((p) => p.id === id)?.value;
    return value ? [{ id, value }] : [];
  });
  const params = [...(selection.params ?? []), ...unset];
  return params.length > 0 ? { ...selection, params } : selection;
}

/** Grok Build serves its Grok models with 256k, not the xAI API's 500k (docs, 2026-12-22). */
const GROK_PLAN_CONTEXT_WINDOW = 256_000;

/** Context window for a Cursor model id, from the vendor's catalog row. */
function contextWindowFor(model: string, harness: CursorSdkHarness["name"]): number | null {
  if (harness === "grok" && model.startsWith("grok-")) return GROK_PLAN_CONTEXT_WINDOW;
  const { providerId, modelId } = cursorCatalogRef(model);
  return providerId === "cursor" ? null : getContextWindowSize(`${providerId}/${modelId}`);
}

/**
 * Cursor's `inputTokens` includes cache reads and writes. CostData counts
 * fresh input separately from both cache counters, so subtract both.
 */
function uncachedInput(usage: TokenUsage): number {
  return Math.max(0, usage.inputTokens - usage.cacheReadTokens - usage.cacheWriteTokens);
}

/** Folds one SDK message into the swarm's normalized events. Pure. */
export function translateCursorMessage(message: SDKMessage): ProviderEvent[] {
  switch (message.type) {
    case "assistant": {
      const text = message.message.content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("");
      return text ? [{ type: "message", role: "assistant", content: text }] : [];
    }
    case "tool_call": {
      const toolName = cursorToolName(message.name, message.args);
      if (message.status === "running") {
        return [
          { type: "tool_start", toolCallId: message.call_id, toolName, args: message.args ?? {} },
        ];
      }
      return [
        {
          type: "tool_end",
          toolCallId: message.call_id,
          toolName,
          result: message.status === "error" ? { error: message.result } : message.result,
          isError: message.status === "error",
        },
      ];
    }
    case "thinking":
      return [{ type: "custom", name: "cursor_thinking", data: { text: message.text } }];
    case "task":
      return message.text ? [{ type: "progress", message: message.text }] : [];
    default:
      return [];
  }
}

/**
 * Cursor reports every MCP call as tool `mcp` with the server and tool in its
 * args. The runner labels swarm tools by their `mcp__<server>__<tool>` name,
 * as for the claude harness.
 */
function cursorToolName(name: string, args: unknown): string {
  if (name !== "mcp" || !args || typeof args !== "object") return name;
  const { providerIdentifier, toolName } = args as {
    providerIdentifier?: unknown;
    toolName?: unknown;
  };
  if (typeof toolName !== "string" || !toolName) return name;
  return `mcp__${typeof providerIdentifier === "string" && providerIdentifier ? providerIdentifier : CURSOR_MCP_SERVER_NAME}__${toolName}`;
}

type DeltaUpdate = Parameters<NonNullable<SendOptions["onDelta"]>>[0]["update"];

/**
 * True for a finished tool call that closed `taskId` on the swarm's own MCP
 * server. The SDK drops `structuredContent`, so `isError` is the only success
 * flag left; the server sets it on every refused call.
 */
function closedOwnTask(update: DeltaUpdate, taskId: string): boolean {
  if (update.type !== "tool-call-completed" || update.toolCall.type !== "mcp") return false;
  const { args, result } = update.toolCall;
  return (
    cursorToolName("mcp", args).startsWith(`mcp__${CURSOR_MCP_SERVER_NAME}__`) &&
    isTaskClosingCall(args.toolName, args.args, taskId) &&
    !askLeftTaskRunning(args.toolName, result) &&
    result?.status === "success" &&
    !result.value.isError
  );
}

/** What the adapter resolved before the first send. */
interface CursorRunInfo {
  harness: CursorSdkHarness["name"];
  model: ModelSelection;
  appliedEffort: ReasoningEffort | null;
  taskId: string;
  agentId: string;
  /** Recreates the agent without `systemPrompt` (the first-message fallback). */
  recreateWithoutSystemPrompt?: () => Promise<SDKAgent>;
  systemPrompt: string;
}

/** The first-message path: Cursor keeps its own system prompt, the swarm's rides on top. */
export async function composeFirstMessage(systemPrompt: string, prompt: string): Promise<string> {
  if (!systemPrompt.trim()) return prompt;
  const variables = { systemPrompt, prompt };
  try {
    const result = await resolveTemplateAsync(FIRST_MESSAGE_TEMPLATE, variables);
    if (!result.skipped && result.text.trim()) return result.text;
  } catch {
    // Fall through to the code default.
  }
  // A skipped, blank, or failing override must not drop the system prompt.
  return resolveTemplateFromCode(FIRST_MESSAGE_TEMPLATE, variables).text;
}

/** Cursor's error when the account has no access to `systemPrompt`. */
function isSystemPromptUnavailable(message: string | undefined): boolean {
  return Boolean(message?.includes("--system-prompt"));
}

/**
 * A message waiting for the next run. `settle` resolves its
 * `deliverSteering()` call: delivered once Cursor accepts the run carrying
 * it, undeliverable when the session ends first.
 */
interface QueuedDelivery {
  text: string;
  settle: (result: SteerDeliveryResult) => void;
}

/** A 429 always reads as a rate limit, whatever its text says, so the runner benches the key. */
function failureText(error: unknown): string {
  const text = scrubSecrets(errorMessage(error));
  return (error as Error)?.name === "RateLimitError" ? `[rate-limit] ${text}` : text;
}

/**
 * A session whose agent Cursor refused to create (bad key, no plan, rate
 * limit). It settles like a failed run instead of throwing, so the runner's
 * completion path benches the key and requests the profile fallback.
 */
function refusedSession(failureReason: string): ProviderSession {
  return {
    sessionId: undefined,
    onEvent: (listener) => listener({ type: "error", message: failureReason }),
    waitForCompletion: async () => ({ exitCode: 1, isError: true, failureReason }),
    abort: async () => {},
  };
}

class CursorSession implements ProviderSession {
  sessionId: string | undefined;
  private listeners: ((event: ProviderEvent) => void)[] = [];
  private pending: ProviderEvent[] = [];
  private readonly startedAt = Date.now();
  private readonly contextWindow: number | null;
  private currentRun: Run | undefined;
  private queue: QueuedDelivery[] = [];
  private ended = false;
  private aborted = false;
  /** The session's own task is closed: the run is cancelled and no other one starts. */
  private taskClosed = false;
  private usage: TokenUsage | undefined;
  private runs = 0;
  private output: string | undefined;
  private failure: string | undefined;
  private assistantText = "";
  private thought: SDKThinkingMessage | undefined;
  private completion: Promise<ProviderResult>;
  private readonly queueNotSent: string;

  constructor(
    private agent: SDKAgent,
    firstMessage: string,
    private readonly info: CursorRunInfo,
    private readonly directory: string,
  ) {
    this.contextWindow = contextWindowFor(info.model.id, info.harness);
    this.queueNotSent = `${info.harness} session ended before the queued message was sent`;
    this.announce(info.recreateWithoutSystemPrompt ? "native" : "first-message");
    this.completion = this.run(firstMessage);
  }

  /** Reports the agent in use: its session id and how the swarm prompt reaches it. */
  private announce(systemPrompt: "native" | "first-message"): void {
    this.sessionId = this.agent.agentId;
    this.emit({ type: "session_init", sessionId: this.agent.agentId, provider: this.info.harness });
    this.emit({
      type: "raw_log",
      content: JSON.stringify({
        type: "model",
        provider: this.info.harness,
        model: this.info.model,
        systemPrompt,
      }),
    });
  }

  onEvent(listener: (event: ProviderEvent) => void): void {
    this.listeners.push(listener);
    for (const event of this.pending.splice(0)) listener(event);
  }

  private emit(event: ProviderEvent): void {
    if (this.listeners.length === 0) this.pending.push(event);
    else for (const listener of this.listeners) listener(event);
  }

  /** Cursor streams assistant text in small chunks; emit one message per text run. */
  private flushText(): void {
    if (!this.assistantText) return;
    this.emit({ type: "message", role: "assistant", content: this.assistantText });
    this.assistantText = "";
  }

  /**
   * Cursor streams a thought in small chunks and closes it with an empty one
   * that carries its duration. Log one line per thought: the server counts
   * each line as one reasoning block (`extractReasoning`).
   */
  private handle(message: SDKMessage): void {
    if (message.type !== "thinking") {
      this.flushThought();
      this.record(message);
      return;
    }
    this.thought = { ...message, text: `${this.thought?.text ?? ""}${message.text}` };
    if (message.thinking_duration_ms !== undefined) this.flushThought();
  }

  private flushThought(): void {
    const thought = this.thought;
    this.thought = undefined;
    if (thought) this.record(thought);
  }

  private record(message: SDKMessage): void {
    this.emit({ type: "raw_log", content: scrubSecrets(JSON.stringify(message)) });
    if (message.type === "status" && message.status === "ERROR" && message.message) {
      this.failure = scrubSecrets(message.message);
    }
    for (const event of translateCursorMessage(message)) {
      if (event.type === "message") {
        this.assistantText += event.content;
        continue;
      }
      this.flushText();
      this.emit(event);
    }
  }

  /**
   * Cursor reports usage once per run, summed over every model call in it,
   * so the per-call average stands in for the context in use. Prompts grow
   * within a run, so it under-reads the last call; tagged `peak-proxy` rather
   * than the exact unified formula.
   */
  private recordRun(usage: TokenUsage, calls: number): void {
    const used = Math.round(
      (usage.inputTokens + usage.cacheWriteTokens + usage.outputTokens) / calls,
    );
    if (used <= 0) return;
    this.emit({
      type: "context_usage",
      contextUsedTokens: used,
      contextTotalTokens: this.contextWindow,
      contextPercent: clampContextPercent(used, this.contextWindow),
      outputTokens: Math.round(usage.outputTokens / calls),
      contextFormula: "peak-proxy",
    });
  }

  private addUsage(usage: TokenUsage | undefined): void {
    if (!usage) return;
    const prev = this.usage;
    this.usage = prev
      ? {
          inputTokens: prev.inputTokens + usage.inputTokens,
          outputTokens: prev.outputTokens + usage.outputTokens,
          cacheReadTokens: prev.cacheReadTokens + usage.cacheReadTokens,
          cacheWriteTokens: prev.cacheWriteTokens + usage.cacheWriteTokens,
          totalTokens: prev.totalTokens + usage.totalTokens,
          reasoningTokens: (prev.reasoningTokens ?? 0) + (usage.reasoningTokens ?? 0),
        }
      : { ...usage };
  }

  private buildCost(isError: boolean): CostData | undefined {
    if (!this.sessionId || !this.usage) return undefined;
    return {
      sessionId: this.sessionId,
      taskId: this.info.taskId,
      agentId: this.info.agentId,
      // Cursor bills the vendor's API rates, and `agent.getUsage()` (billed
      // cents) is not available for local agents, so the API prices the
      // tokens from the cursor pricing rows.
      totalCostUsd: 0,
      inputTokens: uncachedInput(this.usage),
      outputTokens: this.usage.outputTokens,
      cacheReadTokens: this.usage.cacheReadTokens,
      cacheWriteTokens: this.usage.cacheWriteTokens,
      reasoningOutputTokens: this.usage.reasoningTokens || undefined,
      durationMs: Date.now() - this.startedAt,
      numTurns: this.runs,
      model: this.info.model.id,
      isError,
      provider: this.info.harness,
    };
  }

  /**
   * Sends one message as a run and drains it. Returns the run's terminal
   * status. `onAccepted` fires once Cursor has accepted the run and the
   * session is still live. An abort before or during `send()` cancels the
   * run instead of streaming it, since `abort()` had no run to cancel yet.
   */
  private async sendAndDrain(
    text: string,
    onAccepted?: () => void,
  ): Promise<"finished" | "error" | "cancelled"> {
    if (this.aborted) return "cancelled";
    let toolRounds = 0;
    const run = await this.agent.send(text, {
      // One `tool-requests-listed` per model call that asked for tools.
      onDelta: ({ update }) => {
        if (update.type === "tool-requests-listed") toolRounds += 1;
        if (closedOwnTask(update, this.info.taskId)) this.taskClosed = true;
        // The next model call would only restate the stored output. A cancel at
        // the tool result would lose the tokens of the call that made it: they
        // arrive here, after its tools and before the next call.
        if (update.type === "model-call-completed" && this.taskClosed) {
          this.currentRun?.cancel().catch(() => {});
        }
      },
    });
    this.currentRun = run;
    this.runs += 1;
    if (this.aborted) {
      await run.cancel().catch(() => {});
      const result = await run.wait().catch(() => undefined);
      this.addUsage(result?.usage);
      return "cancelled";
    }
    onAccepted?.();
    for await (const message of run.stream()) {
      // The adapter's own stop is not an error row in Sessions.
      if (message.type === "status" && message.status === "CANCELLED" && this.taskClosed) continue;
      this.handle(message);
    }
    this.flushThought();
    this.flushText();
    const result = await run.wait();
    this.addUsage(result.usage);
    const stopped = result.status === "cancelled" && this.taskClosed && !this.aborted;
    // A finished run's last model call is its reply; a stopped run has none.
    if (result.usage) this.recordRun(result.usage, stopped ? toolRounds : toolRounds + 1);
    if (stopped) {
      // The SDK sends no `usage` message for a cancelled run: log the end a finished run has.
      const ids = { agent_id: run.agentId, run_id: run.id };
      if (result.usage) this.handle({ type: "usage", ...ids, usage: result.usage });
      this.handle({ type: "status", ...ids, status: "FINISHED" });
      return "finished";
    }
    if (result.result) this.output = result.result;
    if (result.status === "error") {
      this.failure = scrubSecrets(
        result.error?.message ?? this.failure ?? `${this.info.harness} run failed`,
      );
    }
    return result.status;
  }

  private async run(firstMessage: string): Promise<ProviderResult> {
    try {
      let status = await this.sendAndDrain(firstMessage);
      if (
        status === "error" &&
        this.runs === 1 &&
        !this.aborted &&
        isSystemPromptUnavailable(this.failure)
      ) {
        // The account has no `systemPrompt` access: rebuild the agent without
        // it and carry the swarm prompt in the first message instead.
        const recreate = this.info.recreateWithoutSystemPrompt;
        if (recreate) {
          this.emit({
            type: "progress",
            message: "Cursor systemPrompt unavailable for this account; using the first message",
          });
          this.agent.close();
          this.agent = await recreate();
          this.announce("first-message");
          this.failure = undefined;
          this.output = undefined;
          this.runs = 0;
          status = await this.sendAndDrain(
            await composeFirstMessage(this.info.systemPrompt, firstMessage),
          );
        }
      }
      while (status === "finished" && !this.aborted && !this.taskClosed) {
        const next = this.queue.shift();
        if (next === undefined) break;
        try {
          status = await this.sendAndDrain(next.text, () =>
            next.settle({ delivered: true, mode: "queue" }),
          );
        } finally {
          next.settle({ delivered: false, reason: this.queueNotSent });
        }
      }
      this.ended = true;
      const isError = this.aborted || status !== "finished";
      const failureReason = isError
        ? this.aborted || status === "cancelled"
          ? `${this.info.harness} session aborted`
          : this.failure || `${this.info.harness} run ended with status ${status}`
        : undefined;
      if (failureReason) this.emit({ type: "error", message: failureReason });
      const cost = this.buildCost(isError);
      if (cost) this.emit({ type: "result", cost, output: this.output, isError });
      return {
        exitCode: isError ? 1 : 0,
        sessionId: this.sessionId,
        cost,
        output: this.output,
        isError,
        failureReason,
        appliedReasoningEffort: this.info.appliedEffort,
      };
    } catch (error) {
      this.ended = true;
      this.flushThought();
      const failureReason = failureText(error);
      this.emit({ type: "error", message: failureReason });
      return {
        exitCode: 1,
        sessionId: this.sessionId,
        cost: this.buildCost(true),
        isError: true,
        failureReason,
        appliedReasoningEffort: this.info.appliedEffort,
      };
    } finally {
      this.ended = true;
      this.settleQueued(this.queueNotSent);
      this.agent.close();
      await rm(this.directory, { recursive: true, force: true });
    }
  }

  /** Reports every unsent queued message undeliverable, so the server promotes it to a follow-up. */
  private settleQueued(reason: string): void {
    for (const item of this.queue.splice(0)) item.settle({ delivered: false, reason });
  }

  waitForCompletion(): Promise<ProviderResult> {
    return this.completion;
  }

  async abort(): Promise<void> {
    this.aborted = true;
    this.settleQueued(`${this.info.harness} session aborted before the queued message was sent`);
    const run = this.currentRun;
    if (run && run.status === "running") await run.cancel().catch(() => {});
  }

  async deliverSteering({ mode, text }: SteerDelivery): Promise<SteerDeliveryResult> {
    if (this.ended || this.aborted || this.taskClosed) {
      return { delivered: false, reason: `${this.info.harness} session already completed` };
    }
    const run = this.currentRun;
    if (mode === "steer" && run?.steer && run.status === "running") {
      try {
        const outcome = await run.steer(text);
        // The SDK also acks a message that a stopped run took but never read.
        if (outcome === "complete_delivered" && !this.taskClosed) {
          return { delivered: true, mode: "steer" };
        }
      } catch (error) {
        return { delivered: false, reason: scrubSecrets(errorMessage(error)) };
      }
      // `revert_to_followup`: the run could not take it mid-turn.
    }
    if (this.ended || this.aborted || this.taskClosed) {
      return { delivered: false, reason: `${this.info.harness} session already completed` };
    }
    // Resolves when the next run carrying `text` is accepted, or as
    // undeliverable if the session ends first.
    return new Promise((resolve) => {
      let settled = false;
      this.queue.push({
        text,
        settle: (result) => {
          if (settled) return;
          settled = true;
          resolve(result);
        },
      });
    });
  }
}

export class CursorAdapter implements ProviderAdapter {
  readonly name: string;
  readonly traits: ProviderTraits = {
    hasMcp: true,
    hasToolSearch: false,
    // The SDK reads workspace skills itself, but not the swarm's skills
    // tree, so the system prompt lists them (as for codex and dsh).
    nativeSkillDiscovery: false,
    hasLocalEnvironment: true,
    steerModes: ["steer", "queue"],
  };

  constructor(
    private readonly harness: CursorSdkHarness = { name: "cursor", keyVar: "CURSOR_API_KEY" },
  ) {
    this.name = harness.name;
  }

  async createSession(config: ProviderSessionConfig): Promise<ProviderSession> {
    const { name, keyVar } = this.harness;
    const env = { ...process.env, ...config.env };
    const apiKey = env[keyVar]?.trim();
    if (!apiKey) throw new Error(`${name} requires ${keyVar}`);
    registerVolatileSecret(apiKey, keyVar);
    const { Agent, JsonlLocalAgentStore } = await import("@cursor/sdk");

    const modelId = config.model || DEFAULT_MODEL_TIER_MAP.cursor.regular;
    const effort = applyReasoningEffort(name, modelId, config.reasoningEffort);
    const requested =
      effort.kind === "cursor-effort" || effort.kind === "grok-effort"
        ? effort.reasoningEffort
        : undefined;
    let models: ModelListItem[] = [];
    try {
      models = await listCursorModels(apiKey);
    } catch {
      // The model list only resolves aliases and effort; the run reports a bad key.
    }
    const { selection: base, appliedEffort } = cursorModelSelection(modelId, requested, models);
    const selection = name === "grok" ? withGrokPlanParams(base, models) : base;

    const prompt = await resolveSlashSkillPrompt(config.prompt, {
      providerLabel: name,
      skillsDir: join(env.HOME ?? "/home/worker", ".agents", "skills"),
      onInline: config.onPromptSkill,
    });
    const runtimeInstanceId = swarmRuntimeInstanceId();
    const swarmMcp: McpServerConfig = {
      type: "http",
      url: `${config.apiUrl}/mcp`,
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        "X-Agent-ID": config.agentId,
        "X-Source-Task-Id": config.taskId,
        ...(config.claimEpoch !== undefined
          ? { "X-Task-Claim-Epoch": String(config.claimEpoch) }
          : {}),
        ...(config.contextKey ? { "X-Context-Key": config.contextKey } : {}),
        ...(runtimeInstanceId ? { "X-Runtime-Instance-ID": runtimeInstanceId } : {}),
        ...config.traceHeaders,
      },
    };
    // The grok CLI route passes the agent's installed servers too. The "claude"
    // format is the SDK's own shape. `cursor` never passed them and is unchanged.
    const installed =
      name === "grok"
        ? ((await fetchInstalledMcpServers(config.apiUrl, config.apiKey, config.agentId)) as Record<
            string,
            McpServerConfig
          > | null)
        : null;
    // Per-session JSONL store: no conversation state outlives the task.
    const directory = await mkdtemp(join(tmpdir(), `swarm-${name}-`));
    const nativeSystemPrompt = parseEnvFlag(env[NATIVE_SYSTEM_PROMPT_ENV], false);
    const create = (withSystemPrompt: boolean) =>
      Agent.create({
        apiKey,
        model: selection,
        name: `swarm-${config.taskId}`,
        mcpServers: { ...installed, [CURSOR_MCP_SERVER_NAME]: swarmMcp },
        ...(withSystemPrompt && config.systemPrompt ? { systemPrompt: config.systemPrompt } : {}),
        local: {
          cwd: config.cwd,
          store: new JsonlLocalAgentStore(directory),
          // The worker container is the sandbox, as for codex and dsh.
          sandboxOptions: { enabled: false },
        },
      });
    try {
      const agent = await create(nativeSystemPrompt);
      return new CursorSession(
        agent,
        nativeSystemPrompt ? prompt : await composeFirstMessage(config.systemPrompt, prompt),
        {
          harness: name,
          model: selection,
          appliedEffort,
          taskId: config.taskId,
          agentId: config.agentId,
          systemPrompt: config.systemPrompt,
          recreateWithoutSystemPrompt: nativeSystemPrompt ? () => create(false) : undefined,
        },
        directory,
      );
    } catch (error) {
      await rm(directory, { recursive: true, force: true });
      return refusedSession(`${name} agent create failed: ${failureText(error)}`);
    }
  }

  async canResume(_sessionId: string): Promise<boolean> {
    return false;
  }

  formatCommand(commandName: string): string {
    return `/${commandName}`;
  }
}
