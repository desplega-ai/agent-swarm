/** Per-model usage reported by a harness for session cost tracking. */
export type CostModelUsage = {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  webSearchRequests?: number;
  harnessCostUsd?: number;
};

/** Data for session cost tracking. Shared across all provider adapters. */
export interface CostData {
  /** Stable report identity and attribution captured by the worker at execution start. */
  id?: string;
  credentialKeyType?: string | null;
  credentialKeySuffix?: string | null;
  harness?: ProviderName | null;
  sessionId: string;
  taskId?: string;
  agentId: string;
  totalCostUsd: number;
  /**
   * `totalCostUsd` is what the model provider charged, not a token estimate,
   * so it wins over the pricing table (opencode on OpenRouter).
   */
  harnessCostBilled?: boolean;
  /**
   * The token counts were summed from per-message usage because the session
   * ended without its final cost report (Claude killed before its `result`
   * event). The API prices them and tags the row `costSource: 'estimated'`.
   */
  estimated?: boolean;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  /**
   * Migration 063: undefined means "the harness can't report this" (e.g. the
   * Codex SDK has no cache-write field). Zero is reserved for "really zero".
   */
  cacheWriteTokens?: number;
  /** Claude cache writes split by the TTL the harness reports. */
  cacheWrite5mTokens?: number;
  cacheWrite1hTokens?: number;
  /** Migration 063: codex reasoning_output_tokens (and similar) for reasoning models. */
  reasoningOutputTokens?: number;
  /**
   * Migration 063: claude extended-thinking tokens from the result line's
   * `usage.output_tokens_details.thinking_tokens`. Informational: they are a
   * subset of `outputTokens` and already priced there.
   */
  thinkingTokens?: number;
  /** Complete per-model usage, including sidechain/subagent tokens when available. */
  models?: CostModelUsage[];
  durationMs: number;
  /**
   * Migration 063: nullable — some adapters (claude when `num_turns` is absent)
   * can't honestly report a turn count; null is preferred over a faked 1.
   */
  numTurns: number | null;
  model: string;
  isError: boolean;
  /**
   * Phase 6 (extended migration 063): tells the API which recompute path to
   * use on `POST /api/session-costs`. After Phase 2 the recompute path runs
   * for every provider with seeded pricing rows, so every adapter should
   * populate this field.
   */
  provider?:
    | "claude"
    | "claude-managed"
    | "codex"
    | "pi"
    | "opencode"
    | "devin"
    | "acp"
    | "dsh"
    | "cursor"
    | "amp"
    | "grok"
    | "fx"
    | "antigravity"
    | "vibe";
}

import type { ProviderName, SteerMode } from "../types";
import type { RateLimitWindowTelemetry } from "../utils/error-tracker";
import type { ModelFamily } from "../utils/model-rate-limit-windows";
import type {
  ProviderAccountTelemetry,
  RateLimitReplacement,
} from "../utils/provider-account-telemetry";
import type { ReasoningEffort } from "./reasoning-effort";

/** Normalized event emitted by any provider adapter. */
export type ProviderEvent =
  | {
      type: "session_init";
      sessionId: string;
      provider?: ProviderName;
      providerMeta?: Record<string, unknown>;
      harnessVariant?: string;
      harnessVariantMeta?: Record<string, unknown>;
    }
  | {
      type: "message";
      role: "assistant" | "user";
      content: string;
      messageId?: string;
    }
  | {
      type: "tool_start";
      toolCallId: string;
      toolName: string;
      args: unknown;
      /** The harness supplies the arguments for loop detection on tool_end. */
      argsPending?: true;
    }
  | {
      type: "tool_end";
      toolCallId: string;
      toolName: string;
      result: unknown;
      /** Final arguments for a call whose tool_start marked argsPending. */
      finalArgs?: unknown;
      /** The tool call failed. Set by adapters whose harness reports it; absent means unknown. */
      isError?: boolean;
    }
  | { type: "result"; cost: CostData; output?: string; isError: boolean; errorCategory?: string }
  | { type: "error"; message: string; category?: string }
  | { type: "raw_log"; content: string }
  | { type: "raw_stderr"; content: string }
  | { type: "progress"; message: string }
  | { type: "custom"; name: string; data: unknown }
  | {
      type: "context_usage";
      contextUsedTokens: number;
      // Migration 063: nullable so adapters (e.g. devin without a context API)
      // can emit a snapshot that records cumulative tokens without faking a window.
      contextTotalTokens: number | null;
      // Migration 063: null if contextTotalTokens is missing (no divide-by-zero).
      contextPercent: number | null;
      // Migration 063: null when the adapter can't honestly report output tokens.
      outputTokens: number | null;
      /**
       * Migration 063 — the formula the adapter used to compute
       * contextUsedTokens. See `ContextFormulaSchema` in `src/types.ts` for the
       * canonical value list. Adapters should always populate this going
       * forward; it powers cross-provider apples-to-apples comparison.
       */
      contextFormula?: string;
    }
  | {
      type: "compaction";
      preCompactTokens: number;
      compactTrigger: "auto" | "manual" | "auto-inferred";
      contextTotalTokens: number;
    };

/** Private copies of an agent's profile instructions; never profile sync sources. */
export interface SessionInstructionFiles {
  claudeMdPath: string;
  toolsMdPath: string;
}

/** Configuration passed to a provider adapter to create a session. */
export interface ProviderSessionConfig {
  prompt: string;
  systemPrompt: string;
  instructionFiles?: SessionInstructionFiles;
  model: string;
  role: string;
  agentId: string;
  taskId: string;
  /** Claim epoch stamped by the server when this attempt was claimed or started. */
  claimEpoch?: number;
  apiUrl: string;
  apiKey: string;
  cwd: string;
  vcsRepo?: string;
  contextKey?: string;
  /**
   * @deprecated Never set by the runner — native session resume was removed in
   * the 2026-05-28 plan. Adapters log + ignore any stray value. Follow-up
   * continuity flows through the context preamble; see
   * `src/commands/context-preamble.ts` and `src/commands/resume-session.ts`.
   */
  resumeSessionId?: string;
  iteration?: number;
  /**
   * The runner's session id, the key of the session's request composition
   * manifests. Adapters with a payload hook (pi, opencode) post theirs under it.
   */
  runnerSessionId?: string;
  logFile: string;
  /** Extra CLI args — used by Claude adapter, ignored by others. */
  additionalArgs?: string[];
  /** Resolved environment variables to pass to the spawned process. */
  env?: Record<string, string>;
  /**
   * W3C trace headers (`traceparent`, `tracestate`) naming the `worker.session`
   * span. Adapters add them to the swarm MCP server's headers so the API's
   * `POST /mcp` spans nest under the session. Empty or unset when OTel is off.
   */
  traceHeaders?: Record<string, string>;
  /**
   * Codex OAuth pool slot selected for this task. When set, the Codex adapter
   * uses this slot for token refresh write-back instead of defaulting to slot 0.
   */
  codexSlot?: number;
  /**
   * Antigravity OAuth pool slot selected for this task. When set, the
   * Antigravity adapter loads and materializes that exact slot's token file.
   */
  antigravitySlot?: number;
  /**
   * Expected 5-character key suffix of the Antigravity account selected for
   * `antigravitySlot`. Revalidated before launch so an account replacement
   * between selection and session start never attributes usage to the wrong account.
   */
  antigravityKeySuffix?: string;
  /**
   * Resolved reasoning/effort level for this session (task field, when one
   * exists, → agent-scoped `REASONING_EFFORT_OVERRIDE` → undefined). Resolved
   * independently of `model`/`modelTier` in the runner — see
   * `src/providers/reasoning-effort.ts` and
   * `thoughts/taras/plans/2026-07-01-agent-reasoning-effort-runtime-control.md`
   * (Phase 3). Adapters may ignore this until they integrate `applyReasoningEffort()`
   * (Phase 4).
   */
  reasoningEffort?: ReasoningEffort;
  /**
   * Called with the skill name when the adapter loads a skill from the prompt
   * itself: `resolveSlashSkillPrompt` inlined a leading `/name`, or pi
   * expanded `/skill:name`. No tool call happens on that path, so the runner
   * records `skill.invoke` (`via: "prompt"`) from this callback.
   */
  onPromptSkill?: (skillName: string) => void;
  /**
   * The task's effective `outputSchema`. Codex constrains each turn's final
   * message with it and re-prompts once when the session ends without a
   * matching result; other adapters ignore it.
   */
  outputSchema?: Record<string, unknown>;
  /** Caller-supplied, harness-agnostic task metadata (`task.metadata`). */
  taskMetadata?: Record<string, unknown>;
}

export type SteerDelivery = {
  mode: SteerMode;
  text: string;
  /**
   * For an adapter that holds a message before it delivers it. False: the task
   * ended and the message became a follow-up, so the model must not get it. A
   * claimed message reported `delivered: false` still becomes a follow-up. After
   * a rejection the adapter can claim again.
   */
  claim?(mode: SteerMode): Promise<boolean>;
};

export type SteerDeliveryResult =
  | { delivered: true; mode: SteerMode }
  | { delivered: false; reason: string };

/** A running provider session. */
export interface ProviderSession {
  readonly sessionId: string | undefined;
  onEvent(listener: (event: ProviderEvent) => void): void;
  waitForCompletion(): Promise<ProviderResult>;
  abort(reason?: string): Promise<void>;
  /**
   * Optional. Stop taking input so the session ends after its current turn and
   * still emits its final report (Claude's `result` carries the cost). The
   * runner calls it when the task already turned terminal server-side, then
   * aborts once `RUNNER_TERMINAL_TASK_GRACE_MS` passes. Absent: abort at once.
   */
  finishInput?(): void;
  /** Optional. Absent means the provider cannot accept mid-run input. */
  deliverSteering?(delivery: SteerDelivery): Promise<SteerDeliveryResult>;
  /**
   * True when steering delivery happens harness-side (lifecycle hooks polling
   * the API and injecting the message themselves — codex). The runner's
   * dispatch poll must then leave `pending` rows untouched instead of
   * synthesizing an undeliverable report; the hook marks them `delivered`.
   * Rows the hook never picks up are still promoted by the terminal sweep.
   */
  readonly steeringDeliveredExternally?: boolean;
}

/** Result returned when a provider session completes. */
export interface ProviderResult {
  exitCode: number;
  sessionId?: string;
  cost?: CostData;
  output?: string;
  isError: boolean;
  errorCategory?: string;
  /**
   * `harness`: the session ended on an exception the adapter did not trace to
   * the model provider (MCP or tool transport, the harness's own IPC). Its
   * text never moves the task to a fallback profile. Unset: a provider
   * response or the adapter's own error tracking decided the failure.
   */
  errorOrigin?: "harness";
  /** Human-readable failure reason built from error tracking. */
  failureReason?: string;
  /**
   * ISO timestamp of the rate limit reset time, parsed from a structured
   * `rate_limit_event` line in the Claude CLI stream. Only set by the Claude
   * adapter when a `status: "rejected"` event is present. Already clamped to
   * [now+60s, now+7d] at the source. The runner uses this as tier-1 of the
   * three-tier cooldown resolver. A model-scoped rejection (Fable/Opus/Sonnet
   * weekly window) never sets this field — see `modelRateLimit` below.
   */
  rateLimitResetAt?: string;
  /**
   * Latest provider-emitted rate-limit window snapshots observed during the
   * session, keyed by provider window type (for Claude: five_hour, seven_day).
   * Best-effort and informational; consumers must tolerate it being absent.
   */
  rateLimitWindows?: RateLimitWindowTelemetry;
  providerAccount?: ProviderAccountTelemetry;
  rateLimitReplacements?: RateLimitReplacement[];
  /**
   * A rejected model-scoped weekly window (`seven_day_opus`, `seven_day_sonnet`,
   * `seven_day_overage_included` — the Fable window) observed in this session.
   * Set instead of `rateLimitResetAt`: a model-scoped rejection blocks only that
   * model family on this key, not the whole key. `observedAt` is when the
   * rejection event arrived; it orders the report against other workers'.
   */
  modelRateLimit?: { window: string; model: ModelFamily; resetAt: string; observedAt?: string };
  /**
   * Set when the Claude CLI sent a rejected `rate_limit_event` with
   * `errorCode: "credits_required"`: the key's seat cannot run the model. Not
   * a rate limit, so `rateLimitResetAt` is never set from that event.
   */
  creditsRequired?: { observedAt: string; overageDisabledReason?: string };
  /**
   * Reasoning/effort level the adapter actually applied (Phase 4). `null`
   * means `applyReasoningEffort()` returned `noop` (capability rejected the
   * requested level, or no level was requested but a noop was still
   * evaluated); `undefined` means the adapter doesn't report this at all.
   */
  appliedReasoningEffort?: ReasoningEffort | null;
}

/** Behavioral traits that govern prompt assembly and feature gating. */
export interface ProviderTraits {
  /** Provider can call MCP tools (store-progress, task-action, skills, slack-reply, etc.) */
  hasMcp: boolean;
  /** Provider hides MCP tools behind a native tool search. Defaults to false. */
  hasToolSearch?: boolean;
  /**
   * Provider discovers installed skills on its own — it reads the local skills
   * tree and ambient-injects each skill's name + description into the session
   * (claude, pi). When false the harness has no native skill system (codex,
   * opencode: a SKILL.md is only inlined when a turn prompt opens with
   * `/name`), so the system prompt has to enumerate the installed skills or the
   * agent never learns they exist. Defaults to true when omitted.
   */
  nativeSkillDiscovery?: boolean;
  /** Provider runs in the local Docker container with /workspace, identity files, agent-fs, etc. */
  hasLocalEnvironment: boolean;
  /** Live steering modes supported by this provider. Absent means none. */
  steerModes?: SteerMode[];
}

/** Optional result returned by `ProviderAdapter.resolveTaskMetadata`. */
export interface TaskMetadataResolution {
  /** Metadata keys recognized by this adapter. */
  handledKeys?: string[];
  /** Non-fatal error or warning messages to log before starting the session. */
  warnings?: string[];
}

/** Main contract for a harness provider adapter. */
export interface ProviderAdapter {
  readonly name: string;
  readonly traits: ProviderTraits;
  createSession(config: ProviderSessionConfig): Promise<ProviderSession>;
  /** Whether runner prompt preparation should skip checkout-supplied instructions for this task. */
  skipsRepositoryInstructions?(metadata: ProviderSessionConfig["taskMetadata"]): boolean;
  /**
   * Optional. Validate or interpret `task.metadata` before `createSession`.
   * Adapters that omit this method ignore task metadata; the runner logs an
   * error and fails safe when unsupported harness hints are present.
   */
  resolveTaskMetadata?(
    metadata: Record<string, unknown>,
    config: ProviderSessionConfig,
  ): Promise<TaskMetadataResolution | undefined> | TaskMetadataResolution | undefined;
  canResume(sessionId: string): Promise<boolean>;
  formatCommand(commandName: string): string;
}

/**
 * Status returned by per-adapter `checkCredentials(env, opts)` predicates.
 *
 * `ready=false` means the worker should park in the credential-wait loop
 * (Phase 2). `missing` lists env-var names (or absolute file paths) the
 * adapter would accept; the dashboard surfaces this list as the "blocked
 * on …" hint.
 *
 * `satisfiedBy`:
 * - `'env'` — env-var(s) directly satisfy the adapter
 * - `'file'` — an existing on-disk auth.json was found
 * - `'side-effect-pending'` — env-vars are present but a follow-up step
 *   (e.g. `codex login --with-api-key`) still needs to run before the
 *   adapter can use them. Workers should treat this as "ready" for the
 *   purposes of the boot loop — the side-effect is the entrypoint's job.
 * - `'sdk-delegated'` — the harness's underlying SDK owns credential
 *   resolution at runtime (e.g. AWS SDK default chain for pi-mono +
 *   `MODEL_OVERRIDE=amazon-bedrock/...`); agent-swarm does no presence check
 *   and any error surfaces from the first inference call.
 */
export interface CredStatus {
  ready: boolean;
  missing: string[];
  satisfiedBy?: "env" | "file" | "side-effect-pending" | "sdk-delegated";
  hint?: string;
  /**
   * Pi-mono Bedrock mode only: usable model list = harness-drivable ∩
   * AWS-invocable (on-demand/ACTIVE foundation models ∪ inference profiles),
   * region-scoped. Empty when enumeration failed (ready===false), when
   * `AWS_REGION` is unset, or when the intersection is empty. Undefined when not
   * in Bedrock mode.
   */
  bedrockModels?: Array<{ id: string; name: string }>;
  /**
   * Pi-mono Bedrock mode only: AWS region the enumeration ran against. An empty
   * string signals Bedrock mode with `AWS_REGION` unset (no region fabricated).
   */
  bedrockRegion?: string;
  /** Pi-mono only: the `opencode-go` model ids pi-ai resolves. Undefined for other harnesses. */
  opencodeGoModels?: string[];
}

/**
 * Options threaded into `checkCredentials` for testability — the codex and
 * pi/opencode predicates probe the filesystem for `~/.codex/auth.json`,
 * `~/.pi/agent/auth.json`, `~/.local/share/opencode/auth.json`. Tests inject
 * a fake `fs` + `homeDir` to exercise the file-vs-env branches deterministically.
 *
 * `bedrockProbe` is an injectable for the Bedrock SDK enumeration path in
 * `checkPiMonoCredentials`. In production it is left undefined and the function
 * dynamically imports `@aws-sdk/client-bedrock` to run real
 * `ListFoundationModels` + `ListInferenceProfiles` calls. Tests inject a stub
 * to avoid hitting AWS.
 */
export interface CredCheckOptions {
  homeDir?: string;
  /** Extra Claude CLI arguments of this worker; some of them rule out the SDK transport. */
  claudeArgs?: string[];
  fs?: { existsSync(p: string): boolean };
  /**
   * Injectable for the Bedrock SDK enumeration. When provided, called instead
   * of the real `@aws-sdk/client-bedrock` `ListFoundationModels` +
   * `ListInferenceProfiles` calls. Should throw on auth/access failure (with an
   * AWS SDK-shaped error message) or resolve with the intersected
   * (harness-drivable ∩ AWS-invocable) model list on success.
   *
   * Return type is `Array<{id,name}> | undefined` for backward compatibility:
   * existing test stubs that return void (`async () => {}`) are still valid
   * (void is assignable to undefined in TypeScript's structural typing);
   * new tests that need to exercise the model list inject stubs that return
   * an array. Production code always returns the model list.
   */
  bedrockProbe?: () => Promise<Array<{ id: string; name: string }> | undefined>;
}
