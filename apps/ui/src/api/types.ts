import { REASONING_EFFORT_LEVELS, type ReasoningEffortLevel } from "@desplega/model-catalog";
import type { TaskCitation } from "../../../../src/utils/task-citations";
import type { TaskUiSpec } from "../../../../src/utils/task-ui-spec";
import type { AcquisitionSource, TeamSize, UseCase, UserFunction } from "../lib/company-profile";
// Backend types (mirrored from agent-swarm backend)
export type AgentStatus = "idle" | "busy" | "offline" | "waiting_for_credentials";
export type AgentTaskStatus =
  | "draft"
  | "backlog"
  | "unassigned"
  | "offered"
  | "reviewing"
  | "pending"
  | "in_progress"
  | "paused"
  | "completed"
  | "failed"
  | "cancelled"
  | "superseded"
  | "skipped";
export type AgentTaskSource =
  | "mcp"
  | "slack"
  | "api"
  | "ui"
  | "github"
  | "gitlab"
  | "bitbucket"
  | "agentmail"
  | "system"
  | "schedule"
  | "workflow"
  | "linear"
  | "jira"
  | "comb"
  | "chat";
export type RoutingReason = "skill" | "continuity" | "overflow" | "human_pinned" | "reroute_fault";
export type ModelTier = "smol" | "regular" | "smart" | "ultra";
/** Mirrors `ModelSource` in `src/be/model-tier-resolution.ts` (backend). */
export type ModelSource =
  | "model"
  | "worker-env"
  | "tier-config"
  | "tier-default"
  | "fallback:cli-unsupported"
  | "fallback:cli-unsupported:model"
  | "profile:task"
  | "profile:agent-default"
  | "profile:group"
  | "profile:tier-alias";
/**
 * One row of `GET /api/model-profiles`: a named harness, model and effort.
 * Not the agent's role profile (`useUpdateAgentProfile`).
 */
export interface ModelProfile {
  id: string;
  name: string;
  harness: ProviderName;
  model: string;
  effort: ReasoningEffortLevel | null;
  allowCustomModel: boolean;
  description: string | null;
  /** `tier:<tier>` (boot seed), `agent-config`, or null. */
  seededFrom: string | null;
  /** Pooled-key allowlist: credential var → allowed key suffixes. Null uses the whole pool. */
  credentials: Record<string, string[]> | null;
  /** Same-harness profiles a task hops to, in order, on a provider error. Unset on older APIs. */
  fallbacks?: string[];
  createdAt: string;
  lastUpdatedAt: string;
  /** Seed status. Null for a custom profile; unset on older APIs. */
  seed?: ModelProfileSeed | null;
}

export type RuntimeProviderKind = "static" | "docker" | "e2b" | "boxd" | "kosa8" | "k8s";
/** The columns a tier seed writes. A PATCH with them resets the profile. */
export interface ModelProfileSeedDefaults {
  model: string;
  effort: null;
  allowCustomModel: boolean;
  description: string;
  fallbacks: string[];
  credentials: null;
}

/**
 * `default`: every column is the seed's. `refresh-pending`: only the model
 * differs, and the next boot moves it. `edited`: the boot refresh leaves it.
 */
export type ModelProfileSeedState = "default" | "refresh-pending" | "edited";

export interface ModelProfileSeed {
  source: "tier" | "agent-config";
  tier?: ModelTier;
  state?: ModelProfileSeedState;
  defaults?: ModelProfileSeedDefaults;
}

/** `POST /api/model-profiles`. Name and harness are fixed after create. */
export interface ModelProfileCreateInput {
  name: string;
  harness: ProviderName;
  model: string;
  effort?: ReasoningEffortLevel | null;
  allowCustomModel?: boolean;
  description?: string | null;
  fallbacks?: string[];
}

/** `PATCH /api/model-profiles/{name}`. An omitted field keeps its value. */
export interface ModelProfileUpdateInput {
  model?: string;
  effort?: ReasoningEffortLevel | null;
  allowCustomModel?: boolean;
  description?: string | null;
  fallbacks?: string[];
  /** Only a reset sends it (null: the whole pool); the dialog never edits the allowlist. */
  credentials?: null;
}

/**
 * One row of `GET /api/model-groups`: a named, ordered list of profiles that
 * may span harnesses. Not `ModelGroup`, which names a model picker section.
 */
export interface SwarmModelGroup {
  id: string;
  name: string;
  description: string | null;
  /** `tier:<tier>` for a boot seed, null otherwise. */
  seededFrom: string | null;
  /** Profile names, first preferred. */
  members: string[];
  createdAt: string;
  lastUpdatedAt: string;
  /** Seed status. Null for a custom group; unset on older APIs. */
  seed?: {
    source: "tier";
    tier: ModelTier;
    state: "default" | "edited";
    defaults: { description: string; members: string[] };
  } | null;
}
/** One check's verdict: only `fail` blocks; `unverified` means nothing to judge yet. */
export type ModelProfileCheckState = "pass" | "warn" | "fail" | "unverified";
export interface ModelProfileCheckRow {
  check: "harness" | "model" | "harness-credentials" | "credential-allowlist";
  state: ModelProfileCheckState;
  detail?: string;
}
/** `GET /api/agents/{id}/profile-check`: whether an agent can run a model profile. */
export interface ModelProfileCheckResult {
  agentId: string;
  /** False when the primary profile (`profiles[0]`) has a `fail` row. */
  ok: boolean;
  profiles: Array<{ name: string; ok: boolean; checks: ModelProfileCheckRow[] }>;
}
/** One row of `GET /api/models-catalog/tiers`: what a tier resolves to for a provider. */
export interface ModelTierPreview {
  provider: string;
  tier: ModelTier;
  /** swarm_config / env key that overrides the tier globally. */
  key: string;
  /** The built-in default for the tier. */
  defaultValue: string;
  /** The stored `key` value, or null when unset. */
  configured: string | null;
  /** Layer that wins today. */
  source: "tier-config" | "tier-default";
  /** Concrete model that layer resolves to now (`latest:` aliases resolved). */
  resolvedModel: string | null;
  alias: string | null;
}
/** The effort enum, one definition shared with the API (`@desplega/model-catalog`). */
export { REASONING_EFFORT_LEVELS };
export type { ReasoningEffortLevel };

export type AcpTarget = "opencode" | "gemini" | "copilot" | "qwen" | "kiro" | "goose" | "custom";

export type ClaudeTransport = "cli" | "sdk";

export interface ClaudeRuntimeConfig {
  /** `null` clears the agent override. Omission leaves it unchanged. */
  transport?: ClaudeTransport | null;
}

export interface AgentRuntimeResponse {
  claude: {
    /** The agent-scoped override. `null` means inherit. */
    transport: ClaudeTransport | null;
    effectiveTransport: ClaudeTransport;
    inheritedTransport: ClaudeTransport;
    bridgeEffective: boolean;
  };
}

export interface AcpRuntimeConfig {
  target: AcpTarget;
  command?: string | null;
  args?: string[];
  envKeys?: string[];
  modelEnvKey?: string | null;
  options?: Record<string, string | boolean>;
}

export type AcpSessionConfigOption =
  | {
      type: "select";
      id: string;
      name: string;
      description?: string | null;
      category?: string | null;
      currentValue: string;
      options: Array<
        | { value: string; name: string; description?: string | null }
        | {
            group: string;
            name: string;
            options: Array<{ value: string; name: string; description?: string | null }>;
          }
      >;
    }
  | {
      type: "boolean";
      id: string;
      name: string;
      description?: string | null;
      category?: string | null;
      currentValue: boolean;
    };

export interface AgentAcpStatus {
  target: AcpTarget;
  configOptions: AcpSessionConfigOption[];
  reportedAt: number;
}

/** The lucide branch of `MediaIcon`. Server validates shape only; the UI owns
 * the icon catalog + fallback. */
export interface AgentAvatarLucide {
  type: "lucide";
  /** Kebab-case lucide icon name, e.g. "rocket". Must exist in AVATAR_ICON_CATALOG to render. */
  icon: string;
  /** `#RRGGBB`. Omitted = use the deterministic color derivation. */
  color?: string;
}
/** Mirrors `MediaIconSchema` (backend `src/types.ts`): a lucide glyph, an https
 * image link, or an image file in agent-fs. With neither `orgId` nor `driveId`,
 * an agent-fs icon lives on the swarm drive. */
export type MediaIcon =
  | AgentAvatarLucide
  | { type: "url"; url: string }
  // Both drive IDs or neither (neither = the swarm drive), as the API enforces.
  | { type: "agent-fs"; path: string; orgId?: never; driveId?: never }
  | { type: "agent-fs"; path: string; orgId: string; driveId: string };

/** Mirrors `AgentAvatarSchema`: an agent's avatar takes the same shapes as an app icon. */
export type AgentAvatar = MediaIcon;

/** Mirrors `AppIconSchema`: an app's dashboard icon. */
export type AppIcon = MediaIcon;

/** Mirrors `AgentSlackIconSchema` (backend `src/types.ts`): the agent's Slack persona icon. */
export type AgentSlackIcon =
  | { type: "emoji"; emoji: string }
  | { type: "url"; url: string }
  | { type: "app" };

export interface Agent {
  id: string;
  name: string;
  isLead: boolean;
  status: AgentStatus;
  description?: string;
  role?: string;
  capabilities?: string[];
  /** Custom avatar. Null/missing = fall back to the deterministic hash-derived icon/color. */
  avatar?: AgentAvatar | null;
  /** Slack persona icon. Null/missing = :crown: for the lead, a hashed emoji for workers. */
  slackIcon?: AgentSlackIcon | null;
  claudeMd?: string;
  soulMd?: string;
  identityMd?: string;
  toolsMd?: string;
  setupScript?: string;
  heartbeatMd?: string;
  maxTasks?: number;
  capacity?: {
    current: number;
    max: number;
    available: number;
  };
  /** Env-var names the worker is blocked on when status is `waiting_for_credentials`. */
  credentialMissing?: string[] | null;
  provider?: string;
  /**
   * Phase 1.5: canonical harness provider the worker reported at registration
   * time (or `null`/missing for legacy rows from before migration 054).
   */
  harnessProvider?: ProviderName | null;
  /**
   * Migration 055: worker-self-reported credential snapshot. Null when the
   * worker hasn't booted yet, or `CRED_CHECK_DISABLE=1` opted it out.
   */
  credStatus?: AgentCredStatus | null;
  /**
   * Effective `CLAUDE_TRANSPORT` (global → agent precedence) for Claude
   * agents. Absent for other harnesses. Reflects the next session, not
   * necessarily the last one that ran.
   */
  claudeTransport?: ClaudeTransport;
  /** Last heartbeat or activity (ISO). "Alive" in `/status` = within 5 min and not offline. */
  lastActivityAt?: string;
  /** Which credential the worker registered with. Only on a read with `include=credential`. */
  workerCredential?: WorkerCredential;
  /** Runtime pool this agent is bound to. Absent on APIs without runtime pools. */
  runtimePoolId?: string | null;
  /** Offline, but its runtime pool starts a runtime when a task is sent. Absent otherwise. */
  onDemand?: boolean;
  createdAt: string;
  lastUpdatedAt: string;
}

export type RuntimeInstanceStatus = "active" | "offline";

// ── Runtime pools (mirror RuntimePoolSchema / RuntimeControllerSchema in src/types.ts) ──

export type RuntimeProviderKind = "static" | "docker" | "e2b" | "boxd" | "k8s";
export type RuntimeDeliveryMode = "poll" | "push";
export type RuntimePoolLifecycle = "idle" | "per-task";

export interface RuntimeResources {
  cpu?: number;
  memoryMb?: number;
}

export interface RuntimeController {
  id: string;
  name: string;
  kind: RuntimeProviderKind;
  placement: "builtin" | "remote";
  config: Record<string, string>;
  /** Names of the stored secret keys. The API never returns secret values. */
  secretConfigKeys: string[];
  secretConfigError?: boolean;
  status: "online" | "offline" | "unknown";
  lastSeenAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  createdBy: string | null;
  updatedBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface WorkerCredential {
  /** `unknown`: the worker has not registered since the API records it. */
  kind: "shared_key" | "worker_token" | "runtime_token" | "unknown";
  registeredAt: string | null;
}

/** An agent's own token, created or rotated. The plaintext is returned once and never stored. */
export interface WorkerToken {
  plaintext: string;
  /** Rotate only: when the previous token stops. */
  previousExpiresAt?: string;
}

/** `POST /api/runtime-controllers/{id}/token`. The plaintext is returned once and never stored. */
export interface RuntimeControllerToken {
  tokenId: string;
  plaintext: string;
  expiresAt: string;
}

export interface RuntimeControllerInput {
  name?: string;
  kind?: RuntimeProviderKind;
  placement?: "builtin" | "remote";
  config?: Record<string, string>;
  /** Write-only. A `null` value deletes that key on update. */
  secretConfig?: Record<string, string | null>;
}

/** Persistent `/workspace/personal` per agent and slot. `sizeGb` sizes new k8s claims only. */
export interface RuntimePoolWorkspace {
  sizeGb?: number;
}

export interface RuntimePoolInput {
  name: string;
  kind: RuntimeProviderKind;
  placements: [string];
  image: string | null;
  lifecycle: RuntimePoolLifecycle;
  idleMinutes: number | null;
  slotsPerRuntime: number;
  maxRuntimes: number | null;
  minRuntimes: number;
  delivery: RuntimeDeliveryMode | null;
  env: Record<string, string>;
  resources: RuntimeResources | null;
  /** Omitted on update keeps the stored value. Absent from an API without the field. */
  workspace?: RuntimePoolWorkspace | null;
  ttlSec: number | null;
  enabled: boolean;
}

export interface RuntimePool extends RuntimePoolInput {
  id: string;
  resolvedImage: string | null;
  consecutiveFailures: number;
  circuitOpenUntil: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  createdBy: string | null;
  updatedBy: string | null;
  createdAt: string;
  updatedAt: string;
}

/** One runtime row from `GET /api/runtime-pools/{id}/runtimes` (RuntimeInstanceSchema). */
export interface RuntimePoolRuntime {
  id: string;
  agentId: string;
  status: "active" | "offline" | "provisioning";
  poolId?: string | null;
  controllerId?: string | null;
  externalHandle?: Record<string, unknown> | null;
  provisionAttempts?: number;
  provisionError?: string | null;
  provisionRequestedAt?: string | null;
  draining?: boolean;
  idleSince?: string | null;
  leaseExpiresAt?: string | null;
  taskId?: string | null;
  reportedSlots: number;
  credentialReady?: boolean | null;
  metadata: Record<string, unknown> | null;
  lastSeenAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface RuntimePoolCreateAgentInput {
  name: string;
  isLead?: boolean;
  harnessProvider?: ProviderName;
  maxTasks?: number;
  templateId?: string;
}

export interface RuntimeInstance {
  id: string;
  agentId: string;
  status: RuntimeInstanceStatus;
  reportedSlots: number;
  credentialReady?: boolean | null;
  lastSeenAt: string;
  createdAt: string;
  updatedAt: string;
  isLive: boolean;
}

export interface AgentRuntimeInstancesResponse {
  runtimeInstances: RuntimeInstance[];
  staleThresholdMinutes: number;
}

export interface AgentCredStatusKeyResult {
  keyType: string;
  index: number;
  suffix: string;
  ok: boolean;
  error?: string;
  httpStatus?: number;
  latency_ms: number;
}

export interface AgentCredStatusLiveTest {
  ok: boolean;
  error?: string | null;
  latency_ms: number;
  testedAt: number;
  warning?: string;
  keys?: AgentCredStatusKeyResult[];
}

export interface AgentBedrockStatusModel {
  id: string;
  name: string;
}

export interface AgentBedrockStatus {
  region: string;
  probedAt: number;
  ready: boolean;
  models: AgentBedrockStatusModel[];
  error?: string;
}

export interface AgentOpencodeGoStatus {
  probedAt: number;
  models: string[];
}

export interface AgentCredStatus {
  ready: boolean;
  missing: string[];
  satisfiedBy?: "env" | "file" | "side-effect-pending" | null;
  hint?: string | null;
  liveTest?: AgentCredStatusLiveTest | null;
  latestModel?: AgentLatestModel | null;
  reportedAt: number;
  reportKind?: "boot" | "post_task";
  /** Pi-mono Bedrock enumeration block. Null when not in Bedrock mode. */
  bedrock?: AgentBedrockStatus | null;
  /** Pi-mono only: the `opencode-go` model ids the worker resolves. */
  opencodeGo?: AgentOpencodeGoStatus | null;
  /** Provider-qualified models reported by the Pi worker. */
  piModelIds?: string[];
  /** ACP session options most recently advertised by the target. */
  acp?: AgentAcpStatus | null;
}

export interface AgentLatestModel {
  model: string;
  source: "task" | "agent_config" | "adapter_default" | "custom";
  taskId?: string | null;
  harnessProvider?: ProviderName | null;
  reportedAt: number;
  /** Level the adapter actually applied (or resolved pre-adapter for the initial report). Absent when unset (harness-native default). */
  reasoningEffort?: ReasoningEffortLevel;
}

/** Why a provider session ended in a way another profile may survive. */
export type ProviderErrorClass =
  | "rate_limit"
  | "model_window"
  | "seat"
  | "credits"
  | "overloaded"
  | "server_error"
  | "auth"
  | "pool_empty";

/** One same-agent fallback hop: the work left `from` on `errorClass` and resumed on `profile`. */
export interface FallbackHop {
  from: string;
  profile: string;
  errorClass: ProviderErrorClass;
  at: string;
  skipped?: { profile: string; reason: string }[];
}

/** Mirrors `DeferredWaitSchema` in `src/types.ts`. */
export type DeferredWait =
  | { kind: "event"; source: string; event: string; repo?: string; number?: number }
  | { kind: "tasks" };

export interface AgentTask {
  id: string;
  key: string;
  agentId: string | null;
  creatorAgentId?: string;
  task: string;
  title?: string;
  status: AgentTaskStatus;
  source: AgentTaskSource;
  routingReason?: RoutingReason;
  routingSource?: "declared" | "engine_default";
  /** Set by `defer-task`: the task ended waiting on something else. */
  deferredAt?: string;
  /** The deferral's wake-up ceiling (ISO); the awaited event can resume it sooner. */
  deferredUntil?: string;
  /**
   * What the deferral waits on, from the wait it booked (`GET /api/sessions/:rootTaskId`).
   * Absent for time-only deferrals and on older servers.
   */
  deferredWait?: DeferredWait;
  routingNote?: string;
  taskType?: string;
  tags: string[];
  priority: number;
  dependsOn: string[];
  offeredTo?: string;
  offeredAt?: string;
  acceptedAt?: string;
  rejectionReason?: string;
  slackChannelId?: string;
  slackThreadTs?: string;
  slackUserId?: string;
  createdAt: string;
  lastUpdatedAt: string;
  finishedAt?: string;
  /** Why a terminal task ended, e.g. `failed` + `agent` vs `failed` + `error`. Absent on older rows. */
  statusKind?: string;
  failureReason?: string;
  output?: string;
  progress?: string;
  model?: string;
  /** Latest named model reported by a harness session, on task-list rows. */
  runModel?: string;
  modelTier?: ModelTier;
  /** Concrete model the server resolved when a worker claimed the task. */
  resolvedModel?: string;
  /** Which layer chose `resolvedModel`. */
  modelSource?: ModelSource;
  /** The `latest:` alias `resolvedModel` came from, when any. */
  modelAlias?: string;
  /** Model profile the creator asked for. */
  profile?: string;
  /** Model group the creator asked for, resolved per agent at claim. */
  modelGroup?: string;
  /** Model profile the server applied at claim (the ask, the agent default, or a tier alias). */
  resolvedProfile?: string;
  /** Provider-error fallback hops the work took, oldest first. */
  fallbackHops?: FallbackHop[];
  /** Effort the task asked for; usually unset, the agent's setting applies. */
  effort?: ReasoningEffortLevel;
  /** Effort the session ran at (task effort, else the agent's setting). */
  resolvedEffort?: ReasoningEffortLevel;
  scheduleId?: string;
  parentTaskId?: string;
  /** The task whose session dispatched this one (send-task). Unset on older rows. */
  dispatchedByTaskId?: string;
  dir?: string;
  claudeSessionId?: string;
  workflowRunId?: string;
  workflowRunStepId?: string;
  vcsProvider?: string;
  vcsRepo?: string;
  vcsUrl?: string;
  vcsNumber?: number;
  vcsEventType?: string;
  vcsAuthor?: string;
  credentialKeySuffix?: string;
  credentialKeyType?: string;
  swarmVersion?: string;
  provider?: ProviderName;
  providerMeta?:
    | DevinProviderMeta
    | ClaudeProviderMeta
    | OpencodeProviderMeta
    | Record<string, never>;
  harnessVariant?: string;
  harnessVariantMeta?: { version?: string; failureArtifact?: string };
  peakContextPercent?: number;
  peakContextTokens?: number;
  contextWindowSize?: number;
  /** Sum of recorded session costs for this task. Missing when no cost rows exist. */
  totalCostUsd?: number;
  /** Phase 1 (≥1.76.0): canonical user who requested this task. */
  requestedByUserId?: string;
  /** Phase 1 (≥1.76.0): cross-ingress context key for the conversation/thread. */
  contextKey?: string;
  /** Pointer-based artifacts attached to the task, when included by the API response. */
  attachments?: TaskAttachment[];
  /** Steering messages attached to the task, when batched on `GET /api/sessions/:rootTaskId`. */
  steeringMessages?: SteeringMessage[];
  citations?: TaskCitation[];
  uiSpec?: TaskUiSpec | null;
  /** Caller-supplied JSON object, set at task creation. Absent when the caller sent none. */
  metadata?: Record<string, unknown>;
  /**
   * Steering (≥1.122.1), derived server-side: true when the assigned agent is
   * the Lead. Only present on task *read* responses (`GET /api/tasks/:id`,
   * `GET /api/sessions/:rootTaskId`) — absent on list rows and optimistic rows.
   */
  isLeadTask?: boolean;
  /**
   * Steering (≥1.122.1), derived server-side from `PROVIDER_STEER_CAPABILITIES`:
   * the modes the target harness can actually honor. Empty array = the harness
   * has no live-injection path at all (codex), so any steer becomes a
   * follow-up task. Same presence caveat as `isLeadTask`.
   */
  supportedSteerModes?: SteerMode[];
}

/** Mirrors `ProviderNameSchema` in `src/types.ts`. The single list runtime provider checks derive from. */
export const PROVIDER_NAMES = [
  "claude",
  "codex",
  "pi",
  "devin",
  "claude-managed",
  "opencode",
  "acp",
  "dsh",
  "amp",
  "cursor",
  "grok",
  "fx",
  "antigravity",
  "vibe",
] as const;
export type ProviderName = (typeof PROVIDER_NAMES)[number];
export function isProviderName(value: string | null | undefined): value is ProviderName {
  return (PROVIDER_NAMES as readonly (string | null | undefined)[]).includes(value);
}
export type DevinProviderMeta = {
  sessionUrl: string;
  maxAcuLimit?: number;
  acuCostUsd?: number;
};
/** Persisted by the worker at session init (`providerMeta.transport`). */
export type ClaudeProviderMeta = {
  transport?: ClaudeTransport;
};
/** Persisted by the worker at session init: the native agent OpenCode ran, when the task named one. */
export type OpencodeProviderMeta = {
  nativeAgent?: string;
};

// ============================================================================
// Task steering (≥1.122.1) — mirrors the `Steering*` block in `src/types.ts`.
// ============================================================================

/** `"queue"` lands at the next turn boundary; `"steer"` interrupts the turn. */
export type SteerMode = "steer" | "queue";

export type SteeringStatus = "pending" | "delivered" | "handled" | "promoted" | "cancelled";

export type SteeringSource = "ui" | "mcp" | "script" | "slack" | "api" | "chat" | "app-page";

/** What the server actually did with the request (the degradation ladder). */
export type SteerOutcome = "steered" | "queued" | "promoted";

export interface SteeringMessage {
  id: string;
  taskId: string;
  body: string;
  mode: SteerMode;
  status: SteeringStatus;
  /** Mode the worker actually delivered in — may differ from `mode` after a degrade. */
  deliveredMode?: SteerMode;
  source: SteeringSource;
  senderLabel?: string;
  createdByKind: "user" | "agent" | "system";
  createdByUserId?: string;
  createdByAgentId?: string;
  /** Set when the message became a follow-up task instead of being delivered. */
  promotedTaskId?: string;
  /**
   * Optional short note the agent leaves when it acknowledges the message,
   * describing how the steering was incorporated. Only meaningful alongside
   * `status: "handled"`; surfaced in the HANDLED chip's tooltip.
   */
  handledNote?: string;
  createdAt: string;
  deliveredAt?: string;
  handledAt?: string;
  /** Files sent with the message: task attachments of `taskId` (each names its own task). */
  attachments?: {
    id: string;
    taskId: string;
    name: string;
    mimeType?: string;
    sizeBytes?: number;
  }[];
}

export interface SteeringMessagesResponse {
  messages: SteeringMessage[];
}

/** Response body of `POST /api/tasks/:id/steer`. */
export interface SteerResult {
  outcome: SteerOutcome;
  steeringMessageId?: string;
  promotedTaskId?: string;
  effectiveMode: SteerMode;
  /** Present when the requested mode was downgraded (e.g. `steer` → `queue` on claude). */
  degradedFrom?: SteerMode;
}

export interface AgentWithTasks extends Agent {
  tasks: AgentTask[];
}

/**
 * Identity (Phase 2 ≥1.76.0). Mirrors `UserSchema` in `src/types.ts` —
 * canonical row from the new `users` table. Phase 064: identity columns
 * normalized into `user_external_ids`; surfaced here via `identities[]`.
 *
 * Step-9 (≥1.80.0): server-side `composeUser` decorates every list/detail
 * response with `identities`, `tokens`, and `recentEvents` (limit configurable
 * via `?recentEvents=N`). All three are present on every wire row produced by
 * `/api/users*`.
 */
export interface UserIdentity {
  kind: string;
  externalId: string;
}

export interface User {
  id: string;
  name: string;
  email?: string;
  /** Free-text profile Title. It grants nothing. From API 2.16.5; read it with `userTitle()`. */
  title?: string;
  /** Deprecated alias of `title`, and the only copy on APIs before 2.16.5. */
  role?: string;
  notes?: string;
  emailAliases: string[];
  preferredChannel: string;
  timezone?: string;
  // Phase 064: list of platform identities composed from `user_external_ids`.
  identities?: UserIdentity[];
  // Phase 064: token summaries (no plaintext, just preview suffix).
  tokens?: UserToken[];
  // Phase 064: the last N identity events (server caps the limit).
  recentEvents?: IdentityEvent[];
  // Phase 064: NULL/undefined = unlimited.
  dailyBudgetUsd?: number | null;
  status: "invited" | "active" | "suspended";
  /** Set while a merge job still moves this user into another one; the row disappears when it is done. */
  mergedIntoUserId?: string | null;
  metadata?: Record<string, unknown>;
  /** Custom avatar, same shapes as an agent's. Null/missing = initials. */
  avatar?: MediaIcon | null;
  /** RBAC role names. Only on `GET /api/users`, from API 2.16.4. */
  roles?: string[];
  createdAt: string;
  lastUpdatedAt: string;
}

export interface UsersResponse {
  users: User[];
}

export interface UserResponse {
  user: User;
}

/**
 * GET /api/whoami (DES-771) — the principal behind the configured bearer.
 * `kind: "user"` means the key is a user-bound `aswt_` token and every write
 * is server-attributed to `user` regardless of what the client claims.
 */
export interface WhoamiResponse {
  kind: "operator" | "user";
  user: User | null;
  /** The caller's RBAC grants. Absent on APIs older than 2.6.1. */
  grants?: WhoamiGrants;
  /**
   * Whether the caller may use the "All users" read scope. On the operator
   * key it answers for the picked user (`X-Swarm-User-Id`). Absent on older APIs.
   */
  sessionReadAll?: boolean;
}

/** RBAC grants from whoami. `grantsAll` is also true when RBAC is off. */
export interface WhoamiGrants {
  grantsAll: boolean;
  verbs: string[];
  /** Role names, e.g. `["requester"]`. */
  roles: string[];
  /** Dashboard pages the role lists (`src/rbac/sections.ts`). Absent on older APIs. */
  sections?: string[];
}

export interface MintTokenResponse {
  plaintext: string;
  token: UserToken;
  user: User;
}

export interface ConnectorCodeResponse {
  code: string;
  expiresAt: string;
  connectUrl: string;
}

/** `POST /api/invites` body. */
export interface CreateInviteInput {
  email: string;
  name?: string;
  /** A main role by name. APIs before 2.16.4 accept admin, requester and viewer only. */
  role: string;
}

/** `POST /api/invites` 201. `inviteUrl` carries the one-time code: never log it. */
export interface CreateInviteResponse {
  user: User | null;
  inviteUrl: string;
  /** Absent on older APIs. */
  appUrl?: string;
  expiresAt: string;
  /** `local` when teammates' browsers likely cannot reach the API URL. */
  apiReachable: "public" | "local";
}

/** `POST /api/invites/exchange` 200. */
export interface InviteExchangeResponse {
  token: string;
  userId: string;
}

export type RbacLevel = "none" | "view" | "manage";

/**
 * One role of `GET /api/rbac/roles`. An API older than `RBAC_ROLES_MIN_VERSION`
 * omits `sections`, `areas` and `holders`: read them only behind `useRolesGate`,
 * on a response that carries the area catalog.
 */
export interface RbacRole {
  id: string;
  name: string;
  description: string | null;
  isBuiltin: boolean;
  grantsAll: boolean;
  primary: boolean;
  createdAt: string;
  verbs: string[];
  /** Dashboard page ids the role shows. */
  sections: string[];
  /** Level per area id. Custom roles only. */
  areas?: Record<string, RbacLevel>;
  /** How many people hold the role. */
  holders: number;
}

/** One product area a custom role can grant a level on. */
export interface RbacArea {
  id: string;
  label: string;
  /** Dashboard page ids. */
  pages: string[];
  levels: RbacLevel[];
  /** The label of the view level, when it is not "View". */
  viewLabel?: string;
}

export interface RbacRolesResponse {
  roles: RbacRole[];
  areas: RbacArea[];
  /** The role of people created outside invites. `effective` is what they get. */
  defaultRole: { configured: string; effective: string; source: "config" | "env" | "builtin" };
}

/** Body of `POST /api/rbac/roles`. The name cannot change later. */
export interface RbacRoleCreateInput {
  name: string;
  description: string | null;
  areas: Record<string, RbacLevel>;
  sections: string[];
}

/**
 * Body of `PATCH /api/rbac/roles/{id}`. `areas` replaces every level. Without
 * `areas` and `sections` the stored access stays as it is.
 */
export type RbacRoleInput = Partial<Omit<RbacRoleCreateInput, "name">> & {
  /** The access the editor started from. Other stored access fails with `role_changed`. */
  expected?: Pick<RbacRoleCreateInput, "areas" | "sections">;
};

/** `GET` and `PUT /api/users/{id}/roles`. */
export interface UserRbacRoles {
  userId: string;
  roles: RbacRole[];
}

export interface McpUserConfigResponse {
  mcpBaseUrl: string;
  mcpUserUrl: string;
}

/** `GET /api/integrations/chat/status`. Never carries secret values. */
export interface ChatSdkAdapterStatus {
  name: "telegram" | "slack" | "discord" | "teams" | "rocketchat";
  configured: boolean;
  /** False when the entry carries `enabled: false`: configured and kept, not started. */
  enabled: boolean;
  /** `incomplete`: saved with a missing field or an unresolvable `$config`; `error` names it. */
  health: "ok" | "error" | "disabled" | "incomplete";
  /** `configured && enabled && health === "ok"`. Absent from APIs before Connect › Channels. */
  connected?: boolean;
  error?: string;
  webhookUrl: string;
  mode?: string;
  gateway?: { state: "running" | "backoff" | "stopped"; since: string; restarts: number };
  /** Discord only, while the Gateway runs: the servers the bot was invited to. */
  guilds?: { count: number; names: string[] };
}

export interface ChatSdkStatusResponse {
  enabled: boolean;
  slackClash: boolean;
  /** Config problem that keeps every adapter from starting. */
  error?: string;
  adapters: ChatSdkAdapterStatus[];
}

/** `POST /api/integrations/chat/telegram/register-webhook`. */
export interface ChatSdkTelegramWebhookResponse {
  webhookUrl: string;
  webhookInfo: {
    url: string;
    pending_update_count?: number;
    last_error_date?: number;
    last_error_message?: string;
    [key: string]: unknown;
  };
}

export interface CreateUserInput {
  name: string;
  email?: string;
  role?: string;
  notes?: string;
  emailAliases?: string[];
  preferredChannel?: string;
  timezone?: string;
  identities?: UserIdentity[];
  dailyBudgetUsd?: number | null;
  status?: "invited" | "active" | "suspended";
  metadata?: Record<string, unknown>;
}

/**
 * Structured communication preferences stored under `users.metadata.comms`.
 * Mirrors `UserCommsPrefsSchema` in the API's `src/types.ts`. All fields are
 * free-form strings that agents read to adapt their replies to this person.
 */
export interface UserCommsPrefs {
  tone?: string;
  language?: string;
  verbosity?: string;
}

/**
 * PATCH /api/users/:id body. Every field is optional (server requires
 * at least one). Passing `identities` replaces the user's identity set.
 * `comms` is merged into `metadata.comms` server-side (siblings survive);
 * `null` clears it.
 */
export interface UpdateUserInput {
  name?: string;
  email?: string;
  /** APIs before 2.16.5 drop it: send `role` there (`TITLE_MIN_VERSION`). */
  title?: string;
  role?: string;
  notes?: string;
  emailAliases?: string[];
  preferredChannel?: string;
  timezone?: string;
  identities?: UserIdentity[];
  dailyBudgetUsd?: number | null;
  status?: "invited" | "active" | "suspended";
  metadata?: Record<string, unknown> | null;
  comms?: UserCommsPrefs | null;
  /** `null` resets to initials. */
  avatar?: MediaIcon | null;
}

/**
 * Identity event types — mirrors `IdentityEventTypeSchema` in `src/types.ts`
 * and the CHECK constraint on `user_identity_events.eventType` in migration 064.
 */
export type IdentityEventType =
  | "auto_merge"
  | "manual_merge"
  | "identity_added"
  | "identity_removed"
  | "email_added"
  | "email_removed"
  | "token_minted"
  | "token_revoked"
  | "budget_changed"
  | "status_changed"
  | "profile_changed";

/**
 * Server-decoded identity event (`src/be/users.ts: rowToEvent`). The
 * `before`/`after` columns are JSON-parsed server-side so the UI doesn't
 * have to repeat the parse. `eventType` is loosened to `string` on the wire
 * (the server stores raw strings) but the UI narrows to `IdentityEventType`
 * for rendering.
 */
export interface IdentityEvent {
  id: string;
  userId: string;
  eventType: IdentityEventType | string;
  actor: string;
  before: unknown | null;
  after: unknown | null;
  createdAt: string;
}

export interface IdentityEventsResponse {
  events: IdentityEvent[];
}

export interface IdentitiesResponse {
  identities: UserIdentity[];
}

/**
 * Read shape for a user-owned MCP token (Phase 064 schema, endpoints ship
 * with the future MCP-token plan). `tokenPreview` is the last 4 chars of
 * the plaintext for UI display ("…ax7b").
 */
export interface UserToken {
  id: string;
  userId: string;
  label: string | null;
  tokenPreview: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

/**
 * Unmapped identity entry surfaced by `GET /api/users/unmapped`. Composed
 * server-side by collapsing the two-key-per-identity kv shape
 * (`<externalId>:meta` + `<externalId>:count`) into a single row.
 */
export interface UnmappedIdentity {
  kind: string;
  externalId: string;
  lastSeenAt: string | null;
  count: number;
  sampleEventType: string | null;
  sampleContext: unknown | null;
  /** Set only on rows from the dismissed view. */
  dismissedAt?: string;
  dismissedBy?: string;
}

export type UnmappedIdentityRef = Pick<UnmappedIdentity, "kind" | "externalId">;

export interface UnmappedResponse {
  unmapped: UnmappedIdentity[];
}

/**
 * Resolve body — either link to an existing user (`userId`) OR create a
 * new one inline (`name` + `email`). Mirrors the `z.union` in
 * `src/http/users.ts: resolveUnmapped`.
 */
export type ResolveUnmappedInput = { userId: string } | { name: string; email: string };

export interface MergeUsersInput {
  sourceUserId: string;
}

export type UserMergeJobStatus = "pending" | "running" | "done" | "failed";

/**
 * Background merge queued by `POST /api/users/{id}/merge` (202). The route
 * moves identities and aliases at once; the job rewrites attribution in
 * batches and deletes the source. `progress` counts rewritten rows per step,
 * keyed like `phase` (`workflow-context`, `<table>.<column>`, `delete-user`).
 * A failed attempt keeps the job `pending` with `error` set and `nextAttemptAt`
 * in the future until the attempt cap, then the job is `failed`.
 */
export interface UserMergeJob {
  id: string;
  sourceUserId: string;
  targetUserId: string;
  status: UserMergeJobStatus;
  phase: string | null;
  progress: Record<string, number>;
  error: string | null;
  attempts: number;
  nextAttemptAt: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface UserMergeJobResponse {
  job: UserMergeJob;
}

/**
 * Sessions surface (Phase 4 ≥1.76.0). Mirrors `SessionListItem` from
 * `src/be/db.ts:8816-8821` — root task plus chain-wide summary used by the
 * `/sessions` sidebar.
 */
export interface SessionListItem {
  root: AgentTask;
  chainTaskCount: number;
  lastActivityAt: string;
  latestStatus: AgentTaskStatus;
  /** The viewer's read state (sessions v2 servers). Omitted for callers that act for no user. */
  readState?: SessionReadState;
  /** The Later wake time, when `readState` is `later`. */
  snoozeUntil?: string | null;
  /** Unread with a failed latest status, or a pending approval in the chain. */
  needsYou?: boolean;
  /** The root key without its `<kind>:<id>/` leaf (`shared/northwind/pricing/`). */
  groupKey?: string;
  /** The root has an active share. */
  shared?: boolean;
  /** Up to 8 people: the requester, then chain requesters, then share users. */
  people?: SessionPerson[];
  /** Everyone counted, also past the 8 in `people`. */
  peopleCount?: number;
  /** The newest chain output, cut to 200 characters. */
  preview?: string | null;
  /** Active shares with their access level. `userId` null means everyone on the swarm. */
  shares?: SessionShareSummary[];
}

export interface SessionShareSummary {
  userId: string | null;
  name: string | null;
  access: "read" | "write";
}

/** A session's read state for the viewer (`inbox_item_state`, the D5 rule on the server). */
export type SessionReadState = "unread" | "read" | "later" | "done";

export interface SessionPerson {
  id: string;
  name: string;
}

/** `triage` filter on `GET /api/sessions`. Inbox excludes Later and Done. */
export type SessionTriageFilter = "inbox" | "working" | "later" | "done" | "unread";

/** `status` filter on `GET /api/sessions`. `needs` is "Needs you". */
export type SessionStatusFilter = "running" | "failed" | "needs";

/** Counts for one sidebar section or group (`GET /api/session-tree`). */
export interface SessionSectionCounts {
  total: number;
  unread: number;
  running: number;
  needsYou: number;
}

/** One group (an asset key prefix) with its own counts. The client nests groups by `/`. */
export interface SessionTreeGroup extends SessionSectionCounts {
  key: string;
  lastActivityAt: string;
}

/** `GET /api/session-tree`: every visible group plus the section counts. */
export interface SessionTreeResponse {
  labels?: Record<string, string>;
  groups: SessionTreeGroup[];
  inbox: SessionSectionCounts;
  /** Inbox sessions with a task running and nothing to answer. Missing on servers before Working. */
  working?: SessionSectionCounts;
  later: SessionSectionCounts;
  done: SessionSectionCounts;
  noGroup: SessionSectionCounts;
  /** Each root source in this view with its session count, hidden sources included. */
  sources?: { source: string; total: number }[];
}

/** A pending approval request in a session chain (`GET /api/sessions/:rootTaskId`). */
export interface SessionApproval {
  id: string;
  status: "pending";
  sourceTaskId: string;
  title: string;
}

/** A session a move did not touch, and why. */
export interface SessionMoveSkip {
  rootTaskId: string;
  reason: string;
}

/** `POST /api/session-moves`. */
export interface SessionMoveResult {
  moved: string[];
  skipped: SessionMoveSkip[];
}

/** `POST /api/session-moves/prefix`. Repeat the call while `remaining > 0`. */
export interface SessionPrefixMoveResult extends SessionMoveResult {
  remaining: number;
}

/**
 * Inbox-state (Phase 6 ≥1.76.0). Mirrors `InboxItemTypeSchema` /
 * `InboxItemStatusSchema` / `InboxItemStateSchema` in `src/types.ts:252-276`.
 *
 * One row per (userId, itemType, itemId) tuple; the dashboard inbox joins
 * server source data (approvals, agents, tasks, sessions, templates) against
 * these rows to filter out items the user has dismissed/snoozed/done.
 */
export type InboxItemType =
  | "approval"
  | "credential_missing"
  | "broken_task"
  | "to_read"
  | "to_start_template"
  | "notification"
  | "workflow_run"
  | "workflow";

/** Something the inbox names: a pull request, a file, a session, an app and so on. */
export interface InboxThing {
  kind: string;
  ref: string;
  title: string | null;
  url: string | null;
  state: string | null;
}

/** One thing of `GET /api/inbox` that waits for the person. */
export interface InboxItem {
  /** `<kind>:<id>` of the newest need, for example `approval:<id>`. */
  id: string;
  seeds: string[];
  lane: "blocking" | "problem" | "review" | "outside" | null;
  /** The provider of `main`, for example `github` or `file`. Without one: a task source, `workflow` or `swarm`. */
  source: string;
  title: string;
  why: string | null;
  /** What the `[citation:N]` markers in `why` cite. An older API server does not send it. */
  citations?: TaskCitation[];
  /** What a finished result needs from the person. Left out when the API server does not know it. */
  ask?: { needs: boolean; text: string | null };
  agent: { id: string; name: string } | null;
  /**
   * Who started it: a workflow, another tool of the person, or an agent in the name of the person.
   * An older API server does not send this field, nor the next four.
   */
  asker?: { kind: "workflow" | "tool" | "agent"; id: string | null; name: string | null } | null;
  /** The one pull request or issue that the text of a question names. */
  about?: InboxThing | null;
  /** The start of the first question. */
  question?: string | null;
  /** The answers to pick from, when one pick answers all of it. */
  choice?: {
    questionId: string;
    type: "single-select" | "boolean" | "approval";
    /** Empty for `boolean` and `approval`. */
    options: { value: string; label: string }[];
  } | null;
  /** When the question ends without an answer. */
  endsAt?: string | null;
  /** When the need started, or the last activity of a session or an agent. */
  at: string;
  main: InboxThing | null;
  approval: { id: string; workflowRunId: string | null } | null;
  /** The failed task of a session, when this person may start it again. */
  failedTaskId: string | null;
  sessionCount: number;
  marks: { itemType: InboxItemType; itemId: string }[];
  snoozeUntil: string | null;
  closedReason: "merged" | "closed" | null;
  /** How it left the inbox. Only in the history. */
  ended?: {
    how:
      | "done"
      | "answered"
      | "discarded"
      | "withdrawn"
      | "expired"
      | "merged"
      | "closed"
      | "quiet";
    at: string;
    /** "You" is the person of the request. */
    by: string | null;
    /** The label of the picked answer, or the text. */
    answer: string | null;
    /** A newer run of the workflow did the work of this failure. An older server does not send it. */
    repaired?: boolean;
  };
}

export type InboxVerb =
  | "started"
  | "wrote"
  | "restarted"
  | "finished"
  | "failed"
  | "cancelled"
  | "asked"
  | "answered"
  | "timed-out"
  | "made"
  | "changed"
  | "deleted"
  | "opened"
  | "ready"
  | "reopened"
  | "closed"
  | "merged"
  | "commented"
  | "resolved"
  | "approved"
  | "changes-requested"
  | "checks-passed"
  | "checks-failed";

export interface InboxEvent {
  id: string;
  at: string;
  /** The swarm asked for it later: the time can be too late. */
  approximate: boolean;
  source: string;
  /** "You" is the person of the request. */
  who: string | null;
  verb: InboxVerb;
  thing: InboxThing;
  tone: "good" | "bad" | null;
  detail: string | null;
}

/** An item with its story (`GET /api/inbox/items/{kind}/{id}`). */
export interface InboxStory extends InboxItem {
  /** The newest 100, the oldest first. */
  events: InboxEvent[];
  eventsTruncated: boolean;
  things: InboxThing[];
  /** The newest sessions about the main thing, the last active one first. */
  sessions: { rootId: string; title: string; status: AgentTaskStatus; at: string }[];
  /** What comes after the answer. */
  next: string[];
}

export type InboxShelf = "queue" | "working" | "later" | "closed";
/**
 * A tab of the list. Done is the history, or the shelf Closed of an older API server. The muted
 * questions have no tab: they are one line at the end of the queue.
 */
export type InboxTab = Exclude<InboxShelf, "closed"> | "muted" | "done";

export interface InboxResponse {
  items: InboxItem[];
  counts: Record<InboxShelf, number>;
  /** More things wait than the response counts or lists. */
  truncated: boolean;
  /** The same for the queue alone. An older API server does not send it, nor `muted`. */
  queueTruncated?: boolean;
  /** The workflows that this person muted. */
  muted?: { id: string; name: string | null }[];
}

/** One page of `GET /api/inbox/history`, the last one that left first. */
export interface InboxHistoryResponse {
  items: InboxItem[];
  /** Null at the end. A page can be short or empty before that. */
  nextCursor: string | null;
  /** Unread work on something that closed can be missing. */
  truncated: boolean;
}

export type InboxItemStatus = "open" | "snoozed" | "dismissed" | "done";

export interface InboxItemState {
  id: string;
  userId: string;
  itemType: InboxItemType;
  itemId: string;
  status: InboxItemStatus;
  snoozeUntil?: string;
  dismissedAt?: string;
  doneAt?: string;
  /** First-viewed timestamp, set once on first notification panel open. */
  readAt?: string;
  /** Read cursor: the activity time the user last read up to. Clients may move it back. */
  lastReadAt?: string;
  createdAt: string;
  lastUpdatedAt: string;
}

export interface InboxStateResponse {
  items: InboxItemState[];
}

export interface InboxStateUpsertResponse {
  item: InboxItemState;
}

export type FavoriteItemType =
  | "page"
  | "workflow"
  | "schedule"
  | "agent-fs-path"
  | "key"
  | "session"
  | "hidden-key"
  | "app";

export interface UserFavorite {
  id: string;
  userId?: string;
  itemType: FavoriteItemType;
  itemId: string;
  createdAt: string;
  lastUpdatedAt: string;
  createdBy?: string;
  updatedBy?: string;
}

export interface FavoritesResponse {
  favorites: UserFavorite[];
  favoriteIds: string[];
}

export interface FavoriteSetResponse {
  favorite: boolean;
  itemType: FavoriteItemType;
  itemId: string;
  row?: UserFavorite | null;
}

/** Post-onboarding checklist. Mirrors `ChecklistItemSchema` in `src/types.ts`. */
export type ChecklistScope = "swarm" | "user";
export type ChecklistKind = "channel" | "tool" | "use_case" | "custom";
export type ChecklistStatus = "open" | "done" | "removed";
export type ChecklistAction = "remove" | "restore" | "done" | "reorder";

export interface ChecklistItem {
  id: string;
  scope: ChecklistScope;
  userId: string | null;
  kind: ChecklistKind;
  label: string;
  href: string | null;
  meta: Record<string, unknown> | null;
  sortOrder: number;
  status: ChecklistStatus;
  statusChangedAt: string | null;
  statusChangedBy: string | null;
  statusChangedByName: string | null;
  statusReason: string | null;
  nudgedAt: string | null;
  nudgedTaskId: string | null;
  /** Null for custom items: they have no signal. */
  signal: boolean | null;
  /** `status === "done"` or the signal is true. */
  done: boolean;
  editable: boolean;
  createdAt: string;
  lastUpdatedAt: string;
}

export interface ChecklistResponse {
  items: ChecklistItem[];
  canEditSwarm: boolean;
}

export interface ChecklistAddRequest {
  kind: ChecklistKind;
  label: string;
  scope: ChecklistScope;
  href?: string;
  meta?: Record<string, unknown>;
}

export interface ChecklistUpdateRequest {
  action: ChecklistAction;
  reason?: string;
  sortOrder?: number;
}

/**
 * Task templates (Phase 6 ≥1.76.0). Mirrors `TaskTemplateSchema` in
 * `src/types.ts:289-300`. Powers the "To start" inbox bucket.
 */
export type TaskTemplateKind = "task" | "workflow" | "schedule";

export interface TaskTemplate {
  id: string;
  title: string;
  description: string;
  prompt: string;
  kind: TaskTemplateKind;
  payload: Record<string, unknown>;
  category?: string;
  tags: string[];
  createdAt: string;
}

export interface TaskTemplatesResponse {
  templates: TaskTemplate[];
}

/**
 * Bulk credential-status row from `GET /api/agents/credential-status`. Mirrors
 * the handler shape at `src/http/agents.ts:466-477`. Used by the Blocking
 * inbox bucket to surface agents stuck on missing creds.
 */
export interface CredentialMissingAgent {
  agentId: string;
  name: string;
  status: AgentStatus;
  /** Top-level missing[] (older worker fallback). */
  missing: string[];
  provider: string | null;
  harnessProvider: ProviderName | null;
  /** Migration 055 worker self-report; richer per-harness snapshot. */
  credStatus: AgentCredStatus | null;
  lastCheckedAt: string;
}

export interface CredentialMissingAgentsResponse {
  agents: CredentialMissingAgent[];
}

export interface SessionsListResponse {
  sessions: SessionListItem[];
  /** Every session that matches the filters, for paging. */
  total: number;
  /** The page size the server used (it clamps `limit` to 200). */
  limit: number;
  offset: number;
}

/**
 * `GET /api/tasks/{id}/lineage`: the tree a task belongs to, as slim task rows
 * linked by `parentTaskId`. Root first; always holds the path root → task.
 */
export interface TaskLineageResponse {
  rootTaskId: string;
  tasks: AgentTask[];
  /** A server cap (depth, nodes or ancestors) cut the walk. */
  truncated: boolean;
}

/**
 * Full chain payload from `GET /api/sessions/:rootTaskId`. The chain is
 * already ordered by `createdAt` server-side (via the recursive CTE) so the
 * UI can DFS from `root` without resorting.
 */
export interface SessionDetailResponse {
  root: AgentTask;
  chain: AgentTask[];
  /**
   * The caller's access to this session (session sharing). Older servers omit
   * it: treat a missing value as full access, never as read-only.
   */
  access?: SessionAccess;
  /** The root's requester. Null for Slack/schedule sessions; omitted by older servers. */
  owner?: SessionOwner | null;
  /**
   * The root's group with the list's rule: a source thread with two or more
   * roots is its own group. Omitted by older servers (use `detailGroupKey`).
   */
  groupKey?: string;
  /** Pending approval requests in the chain. Missing means none. */
  approvals?: SessionApproval[];
  /** The viewer's read state (the list's rule). Omitted with no picked user. */
  readState?: SessionReadState;
  /** Newest chain activity: the read cursor that "mark read" writes. With `readState`. */
  lastActivityAt?: string;
  /** Active shares for owners, batched on `GET /api/sessions/:rootTaskId`. */
  shares?: SessionShares;
  /** `view=core`: the tasks carry no extras yet (`SessionExtrasResponse`). Older servers ignore the view. */
  extrasOmitted?: true;
}

/** `GET /api/sessions/:rootTaskId/extras`: what `view=core` leaves out, by task id. */
export interface SessionExtrasResponse {
  tasks: Record<
    string,
    Required<Pick<AgentTask, "citations" | "uiSpec" | "attachments" | "steeringMessages">>
  >;
}

/** What the caller may do in a session: `owner` and `write` can post, `read` can only view. */
export type SessionAccess = "owner" | "write" | "read";

export interface SessionOwner {
  id: string;
  name: string;
}

/** General access for a session: nobody beyond the people added, or everyone. */
export type SessionEveryoneAccess = "none" | "read" | "write";

export type SessionShareAccess = "read" | "write";

export interface SessionUserShare {
  userId: string;
  access: SessionShareAccess;
  createdAt?: string;
}

/** Active shares of a session (`GET`/`PUT /api/sessions/:rootTaskId/shares`). */
export interface SessionShares {
  everyone: SessionEveryoneAccess;
  users: SessionUserShare[];
}

/** Desired share state for `PUT /api/sessions/:rootTaskId/shares`. Omitted users are revoked. */
export interface SessionSharesInput {
  everyone: SessionEveryoneAccess;
  users: { userId: string; access: SessionShareAccess }[];
}

export type AgentLogEventType =
  | "agent_joined"
  | "agent_status_change"
  | "agent_left"
  | "task_created"
  | "task_status_change"
  | "task_progress"
  | "task_offered"
  | "task_accepted"
  | "task_rejected"
  | "task_claimed"
  | "task_released"
  | "channel_message";

export interface AgentLog {
  id: string;
  eventType: AgentLogEventType;
  agentId?: string;
  taskId?: string;
  oldValue?: string;
  newValue?: string;
  metadata?: string;
  createdAt: string;
}

export interface SessionLog {
  id: string;
  taskId?: string;
  sessionId: string;
  iteration: number;
  cli: string;
  content: string;
  lineNumber: number;
  createdAt: string;
}

export interface SessionLogsResponse {
  logs: SessionLog[];
}

export interface DashboardStats {
  agents: {
    total: number;
    idle: number;
    busy: number;
    offline: number;
  };
  tasks: {
    total: number;
    pending: number;
    in_progress: number;
    paused: number;
    completed: number;
    failed: number;
  };
  /**
   * Steering feature flag (≥1.122.1) — served on the authenticated stats
   * payload, deliberately NOT on the unauthenticated /health endpoint.
   * Optional for compatibility with older API servers.
   */
  steeringEnabled?: boolean;
  /** Dev deployments can bypass UI version checks. Absent on older APIs. */
  devMode?: boolean;
}

export type TaskStatus = AgentTaskStatus;
export type Stats = DashboardStats;

export interface AgentsResponse {
  agents: Agent[] | AgentWithTasks[];
}

export interface TasksResponse {
  tasks: AgentTask[];
  /** Present only when the request set `includeTotal`. */
  total?: number;
}

export interface LogsResponse {
  logs: AgentLog[];
}

/**
 * Mirrors `TaskAttachmentKindSchema` in `src/types.ts` and the CHECK
 * constraint on `task_attachments.kind` (migration 072).
 */
export type TaskAttachmentKind = "agent-fs" | "url" | "shared-fs" | "page";

/**
 * Pointer-based artifact attached to a task via `store-progress.attachments`.
 * Mirrors `TaskAttachmentSchema` in `src/types.ts`.
 */
export interface TaskAttachment {
  id: string;
  taskId: string;
  agentId: string | null;
  name: string;
  kind: TaskAttachmentKind;
  url?: string;
  path?: string;
  pageId?: string;
  providerId?: string;
  providerKey?: string;
  capabilities?: Record<string, unknown>;
  /** agent-fs only — paired with `driveId` to build a public live-host URL. */
  orgId?: string;
  /** agent-fs only — paired with `orgId` to build a public live-host URL. */
  driveId?: string;
  mimeType?: string;
  sizeBytes?: number;
  sha256?: string;
  intent?: string;
  description?: string;
  isPrimary: boolean;
  createdAt: string;
}

export interface TaskWithLogs extends AgentTask {
  logs: AgentLog[];
  /**
   * Pointer-based artifacts attached via `store-progress`. Always present
   * (empty array when none); ordered by `createdAt`.
   */
  attachments?: TaskAttachment[];
}

export type ServiceStatus = "starting" | "healthy" | "unhealthy" | "stopped";

/**
 * Phase 2 + Phase 12b: tells the UI where `totalCostUsd` came from so we can
 * render a badge. See `SessionCostSourceSchema` in `src/types.ts`.
 *  - 'harness'        — value reported by the harness as-is.
 *  - 'pricing-table'  — value recomputed by the API from `pricing` rows.
 *  - 'unpriced'       — recompute attempted but no matching pricing rows.
 *  - 'estimated'      — fallback token counts priced at an assumed model.
 */
export type SessionCostSource = "harness" | "pricing-table" | "unpriced" | "estimated";

export interface SessionCostModelBreakdown {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  webSearchRequests?: number | null;
  costUsd?: number | null;
  harnessCostUsd?: number | null;
}

export interface SessionCost {
  id: string;
  sessionId: string;
  taskId?: string;
  agentId: string;
  credentialKeyType?: string | null;
  credentialKeySuffix?: string | null;
  harness?: string | null;
  totalCostUsd: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number | null;
  // Migration 063 nullable — adapters that can't honestly report this
  // (e.g. Codex SDK) leave it null instead of mixing fake-0 with real-0.
  cacheWriteTokens: number | null;
  reasoningOutputTokens: number;
  thinkingTokens: number;
  durationMs: number;
  // Migration 063 nullable — adapters that don't surface numTurns.
  numTurns: number | null;
  model: string;
  isError: boolean;
  // Phase 12b: surfaced on each row for the UI badge.
  costSource: SessionCostSource;
  kind?: "harness" | "system-one";
  harnessCostUsd?: number | null;
  cacheWrite5mTokens?: number | null;
  cacheWrite1hTokens?: number | null;
  modelBreakdown?: SessionCostModelBreakdown[] | null;
  createdAt: string;
}

export interface SessionCostsResponse {
  costs: SessionCost[];
}

export interface UsageSummaryTotals {
  totalCostUsd: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheReadTokens: number;
  totalCacheWriteTokens: number;
  totalDurationMs: number;
  totalSessions: number;
  avgCostPerSession: number;
  /**
   * Cost of tasks with a human requester, over `attributableCostUsd` (not
   * `totalCostUsd` — that denominator includes structurally-human-free work
   * that could never have scored). Older API servers omit all three fields.
   */
  attributedCostUsd?: number;
  /** Corrected coverage denominator: `totalCostUsd` minus `excludedCostUsd`. */
  attributableCostUsd?: number;
  /** Cost of heartbeat/boot-triage/scheduled work and self-maintenance follow-ups. */
  excludedCostUsd?: number;
  /** Distinct tasks behind `excludedCostUsd` — name the exclusion, don't just show a percentage. */
  excludedTaskCount?: number;
  /** API-priced cost of sessions on subscription credentials (Claude OAuth, Codex OAuth). Older API servers omit it. */
  subscriptionCostUsd?: number;
  /** Cost whose credential and billing type are unknown. */
  credentialUnattributedCostUsd?: number;
  credentialUnattributedSessions?: number;
}

/**
 * One row of `AttributionByPersonResponse`. `firstPassYield` is always `null`
 * today — see `getAttributionByPerson` in `src/be/db.ts` for why it's not a
 * computed proxy.
 */
export interface AttributionByPersonRow {
  userId: string;
  problemsInitiated: number;
  problemsShipped: number;
  agentsReached: number;
  reposReached: number;
  surfacesReached: number;
  firstPassYield: null;
}

export interface AttributionByPersonResponse {
  rows: AttributionByPersonRow[];
}

export interface UsageSummaryDailyRow {
  date: string;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  sessions: number;
  /** Part of `costUsd` on subscription credentials. Older API servers omit it. */
  subscriptionCostUsd?: number;
  /** Cost whose credential and billing type are unknown. */
  credentialUnattributedCostUsd?: number;
  credentialUnattributedSessions?: number;
}

/** Spend per credential in the window (`groupBy=both` only). */
export interface UsageSummaryByCredentialRow {
  /** `null` when the task recorded no credential. */
  keyType: string | null;
  keySuffix: string | null;
  /** Label set on the API Keys page. */
  name: string | null;
  /** Billed as a flat subscription (Claude OAuth, Codex OAuth) rather than per token. */
  subscription: boolean;
  /** Plan id from `GET /api/keys/plans`, or null when unknown. */
  plan: string | null;
  /** `estimated` = Claude plan guessed from rate-limit utilization. The server applies the precedence. */
  planSource: "detected" | "manual" | "estimated" | null;
  /** API-priced cost of the sessions. */
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  sessions: number;
  firstSessionAt: string;
  lastSessionAt: string;
}

export interface SubscriptionPlan {
  id: string;
  label: string;
  keyType: string;
  /** Monthly list price in USD. */
  monthlyUsd: number;
}

export interface SubscriptionPlansResponse {
  /** Date the list prices were checked. */
  checkedAt: string;
  plans: SubscriptionPlan[];
}

export interface UsageSummaryByAgentRow {
  agentId: string;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  sessions: number;
  durationMs: number;
}

export interface UsageSummaryByUserRow {
  /** `null` = no human requester (heartbeat, boot triage, other autonomous work). */
  userId: string | null;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  tasks: number;
  durationMs: number;
}

export interface UsageSummaryResponse {
  totals: UsageSummaryTotals;
  daily: UsageSummaryDailyRow[];
  byAgent: UsageSummaryByAgentRow[];
  byUser?: UsageSummaryByUserRow[];
  /** Spend per credential (`groupBy=both` only). Older API servers omit it. */
  byCredential?: UsageSummaryByCredentialRow[];
}

export interface DashboardCostResponse {
  costToday: number;
  costMtd: number;
}

export interface UsageStats {
  totalCostUsd: number;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  sessionCount: number;
  totalDurationMs: number;
  avgCostPerSession: number;
}

export interface DailyUsage {
  date: string;
  costUsd: number;
  tokens: number;
  sessions: number;
}

export interface AgentUsageSummary {
  agentId: string;
  agentName?: string;
  monthlyCostUsd: number;
  monthlyTokens: number;
  sessionCount: number;
}

export type ScheduledTaskTargetType = "agent-task" | "workflow" | "script";
export type AutomationIntegrationId =
  | "slack"
  | "github"
  | "linear"
  | "jira"
  | "gsc"
  | "agentmail"
  | "agentfs";

export interface ScheduledTask {
  /** The extension that owns it. Absent when no extension owns it, or on an older API. */
  managedBy?: ManagedBy;
  id: string;
  key: string;
  name: string;
  description?: string;
  cronExpression?: string;
  intervalMs?: number;
  taskTemplate?: string;
  taskType?: string;
  tags: string[];
  priority: number;
  targetAgentId?: string;
  enabled: boolean;
  lastRunAt?: string;
  nextRunAt?: string;
  consecutiveErrors?: number;
  lastErrorAt?: string;
  lastErrorMessage?: string;
  createdByAgentId?: string;
  timezone: string;
  model?: string;
  modelTier?: ModelTier;
  /** Model profile name; exclusive with `model`, `modelTier` and `modelGroup`. */
  profile?: string | null;
  /** Model group name; exclusive with `model`, `modelTier` and `profile`. */
  modelGroup?: string | null;
  scheduleType?: "recurring" | "one_time";
  targetType?: ScheduledTaskTargetType;
  workflowId?: string;
  scriptName?: string;
  scriptArgs?: Record<string, unknown>;
  /** Setup values injected into the automation template at run time. */
  params?: Record<string, unknown>;
  /** Parameter names which must be set before the automation can run. */
  requiredParams?: string[];
  /** Integrations that must be verified before the automation can run. */
  requires?: AutomationIntegrationId[];
  createdAt: string;
  lastUpdatedAt: string;
  favorite?: boolean;
}

/**
 * `/api/scheduled-tasks?fields=slim` list row: the full `taskTemplate` is
 * swapped for a bounded `taskTemplatePreview`. Read the template from
 * `GET /api/schedules/{id}`.
 */
export type ScheduledTaskSummary = Omit<ScheduledTask, "taskTemplate"> & {
  taskTemplatePreview?: string;
};

export interface ScheduledTasksResponse {
  scheduledTasks: ScheduledTaskSummary[];
}

export type SwarmConfigScope = "global" | "agent" | "repo";

export interface SwarmConfig {
  id: string;
  scope: SwarmConfigScope;
  scopeId: string | null;
  key: string;
  value: string;
  isSecret: boolean;
  envPath: string | null;
  description: string | null;
  createdAt: string;
  lastUpdatedAt: string;
  // True when the row's value is stored as ciphertext server-side. Plaintext
  // rows return encrypted=false. Mirrors SwarmConfigSchema in src/types.ts.
  encrypted: boolean;
  // Whether workers export this row into agent process env.
  exportToEnv: boolean;
}

export interface SwarmConfigsResponse {
  configs: SwarmConfig[];
}

export interface RepoGuidelines {
  prChecks: string[];
  mergeChecks: string[];
  allowMerge: boolean;
  review: string[];
}

export interface RepoHooks {
  enabled: boolean;
}

export interface SwarmRepo {
  id: string;
  url: string;
  name: string;
  clonePath: string;
  defaultBranch: string;
  autoClone: boolean;
  hooks: RepoHooks;
  guidelines: RepoGuidelines | null;
  createdAt: string;
  lastUpdatedAt: string;
}

export interface SwarmReposResponse {
  repos: SwarmRepo[];
}

// Workflow types

/** Node types are open strings — new executor types can be added via the registry */
export type WorkflowNodeType = string;

export interface RetryPolicy {
  maxRetries: number;
  strategy: "exponential" | "static" | "linear";
  baseDelayMs: number;
  maxDelayMs: number;
}

export interface StepValidationConfig {
  executor: string;
  config: Record<string, unknown>;
  mustPass: boolean;
  retry?: RetryPolicy;
}

export interface WorkflowNode {
  id: string;
  type: WorkflowNodeType;
  label?: string;
  config: Record<string, unknown>;
  next?: string | string[] | Record<string, string>;
  validation?: StepValidationConfig;
  retry?: RetryPolicy;
  inputs?: Record<string, string>;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
}

export interface WorkflowEdge {
  id: string;
  source: string;
  sourcePort: string;
  target: string;
}

/** Definition stores only nodes. Edges are auto-generated by the API. */
export interface WorkflowDefinition {
  nodes: WorkflowNode[];
  /** Auto-generated edges returned by GET /api/workflows/:id */
  edges: WorkflowEdge[];
  onNodeFailure?: "fail" | "continue";
}

export type WebhookVerification =
  | {
      format: "hmac-sha256";
      header?: string;
    }
  | {
      format: "hmac-sha1";
      header?: string;
    }
  | {
      format: "timestamped-hmac-sha256";
      header: string;
      timestampKey?: string;
      signatureKey?: string;
      toleranceSeconds?: number;
    }
  | {
      format: "token-equality";
      header: string;
    }
  | {
      format: "standard-webhooks";
      toleranceSeconds?: number;
    };

export interface TriggerConfig {
  type: "webhook" | "schedule";
  hmacSecret?: string;
  hmacHeader?: string;
  verification?: WebhookVerification;
  scheduleId?: string;
}

export interface CooldownConfig {
  hours?: number;
  minutes?: number;
  seconds?: number;
}

export interface Workflow {
  /** The extension that owns it. Absent when no extension owns it, or on an older API. */
  managedBy?: ManagedBy;
  id: string;
  key: string;
  name: string;
  description?: string;
  enabled: boolean;
  definition: WorkflowDefinition;
  triggers: TriggerConfig[];
  cooldown?: CooldownConfig;
  input?: Record<string, string>;
  triggerSchema?: Record<string, unknown>;
  dir?: string;
  vcsRepo?: string;
  createdByAgentId?: string;
  createdAt: string;
  lastUpdatedAt: string;
  favorite?: boolean;
  /** Setup values injected into the workflow at trigger time. */
  params?: Record<string, unknown>;
  /** Parameter names which must be set before the workflow can run. */
  requiredParams?: string[];
  /** Integrations that must be verified before the workflow can run. */
  requires?: AutomationIntegrationId[];
}

export type WorkflowRunStatus = "running" | "waiting" | "completed" | "failed" | "skipped";

export interface WorkflowRun {
  id: string;
  workflowId: string;
  status: WorkflowRunStatus;
  triggerData?: unknown;
  context?: Record<string, unknown>;
  error?: string;
  startedAt: string;
  lastUpdatedAt: string;
  finishedAt?: string;
  /** The `sub-workflow` step that started this run. Unset on a top-level run. */
  parentStepId?: string;
  /** The schedule that triggered this run. */
  scheduleId?: string;
}

/** The run and `sub-workflow` step that started a child run. */
export interface WorkflowRunParent {
  runId: string;
  workflowId: string;
  stepId: string;
  nodeId: string;
}

export type WorkflowRunStepStatus =
  | "pending"
  | "running"
  | "waiting"
  | "completed"
  | "failed"
  | "cancelled"
  | "skipped";

export interface WorkflowRunStep {
  id: string;
  runId: string;
  nodeId: string;
  nodeType: string;
  status: WorkflowRunStepStatus;
  input?: unknown;
  output?: unknown;
  error?: string;
  retryCount?: number;
  maxRetries?: number;
  nextRetryAt?: string;
  idempotencyKey?: string;
  diagnostics?: string;
  nextPort?: string;
  startedAt: string;
  finishedAt?: string;
}

export interface WorkflowRunWithSteps extends WorkflowRun {
  steps: WorkflowRunStep[];
  parent?: WorkflowRunParent;
}

export interface WorkflowVersion {
  id: string;
  workflowId: string;
  version: number;
  snapshot: {
    name: string;
    description?: string;
    definition: WorkflowDefinition;
    triggers: TriggerConfig[];
    cooldown?: CooldownConfig;
    input?: Record<string, string>;
    triggerSchema?: Record<string, unknown>;
    dir?: string;
    vcsRepo?: string;
    enabled: boolean;
  };
  changedByAgentId?: string;
  createdAt: string;
}

/**
 * Slim `/api/workflows` list row. The heavy `definition` (full DAG) and
 * trigger config are dropped — the list only needs `nodeCount`. Fetch the full
 * `Workflow` via `GET /api/workflows/{id}` (or `?fields=full` on the list).
 */
export type WorkflowSummary = Omit<
  Workflow,
  "definition" | "triggers" | "cooldown" | "input" | "triggerSchema"
> & { nodeCount: number };

export interface WorkflowsResponse {
  workflows: WorkflowSummary[];
}

/** List row of a run: no `context`, which `GET /api/workflow-runs/{id}` serves. */
export type WorkflowRunSummary = Omit<WorkflowRun, "context">;

/** Step of `GET /api/workflow-runs/{id}?fields=slim`: no `input`, the context snapshot. */
export type WorkflowRunStepSlim = Omit<WorkflowRunStep, "input">;

/** `GET /api/workflow-runs/{id}?fields=slim`: the run without `context`, steps without `input`. */
export interface WorkflowRunSlimWithSteps extends WorkflowRunSummary {
  steps: WorkflowRunStepSlim[];
  parent?: WorkflowRunParent;
}

/** One page of `GET /api/workflows/{id}/runs`, newest first. */
export interface WorkflowRunsPage {
  runs: WorkflowRunSummary[];
  page: {
    limit: number;
    offset: number;
    total: number;
    hasMore: boolean;
    nextOffset?: number;
  };
}

export type ScriptRunStatus =
  | "running"
  | "paused"
  | "completed"
  | "failed"
  | "cancelled"
  | "aborted_limit";

// `workflow` = durable background run (has a journal). `inline` = synchronous one-off run.
export type ScriptRunKind = "workflow" | "inline";

export interface ScriptRun {
  id: string;
  agentId: string;
  scriptName?: string;
  source: string;
  args?: unknown;
  kind: ScriptRunKind;
  status: ScriptRunStatus;
  pid?: number;
  startedAt: string;
  finishedAt?: string;
  output?: unknown;
  error?: string;
  lastHeartbeatAt?: string;
  idempotencyKey?: string;
  requestedByUserId?: string;
  /** Set on a durable object call: the class script, the object id and the method. */
  objectScriptId?: string;
  objectId?: string;
  objectMethod?: string;
  /** Set on a workflow swarm-script step's row: its run and step (output stays on the step). */
  workflowRunId?: string;
  sourceStepId?: string;
  /** Set when this script run was triggered by a schedule. */
  scheduleId?: string;
}

export type ScriptRunListItem = Omit<ScriptRun, "source" | "args" | "output">;

export type ScriptRunJournalStepType = "swarm-script" | "raw-llm" | "agent-task" | string;

export interface ScriptRunJournalEntry {
  id: string;
  runId: string;
  stepKey: string;
  stepType: ScriptRunJournalStepType;
  config: Record<string, unknown>;
  status: "completed" | "failed";
  result?: unknown;
  error?: string;
  startedAt: string;
  completedAt?: string;
  /**
   * Real wall-clock duration of the step in milliseconds, measured in the
   * subprocess around the step's execution. Absent on runs recorded before
   * per-step timing was added (the waterfall falls back to sequence mode).
   */
  durationMs?: number;
}

export interface ScriptRunsResponse {
  runs: ScriptRunListItem[];
  total: number;
}

export interface ScriptRunWithJournal {
  run: ScriptRun;
  journal: ScriptRunJournalEntry[];
}

// Saved scripts catalog (`scripts` table — mirrors ScriptListItem/ScriptDetail in src/types.ts)

export type ScriptScope = "global" | "agent";

export type ScriptFsMode = "none" | "workspace-rw";

/** Lean projection served by `GET /api/scripts` — omits `source` and raw JSON blobs. */
export interface ScriptListItem {
  /** The extension that owns it. Absent when no extension owns it, or on an older API. */
  managedBy?: ManagedBy;
  id: string;
  name: string;
  scope: ScriptScope;
  scopeId: string | null;
  description: string;
  intent: string;
  version: number;
  isScratch: boolean;
  typeChecked: boolean;
  fsMode: ScriptFsMode;
  createdByAgentId: string | null;
  createdAt: string;
  updatedAt: string;
  /** `durable` for a DurableObject class script. */
  kind?: "function" | "durable";
}

/** Full record served by `GET /api/scripts/{id}` — includes `source` plus parsed `signature`/`argsJsonSchema`. */
export interface ScriptDetail extends ScriptListItem {
  source: string;
  signatureJson: string;
  contentHash: string;
  signature: unknown;
  argsJsonSchema: unknown;
}

/** One durable object, read from the KV namespace `durable:<scriptId>` (key `state/<id>`). */
export interface DurableObjectEntry {
  id: string;
  codeVersion: number | null;
  stateVersion: number | null;
  /** Secrets are scrubbed by the KV read. */
  state: unknown;
  updatedAt: number;
  /** Idle TTL expiry (epoch ms), or null when the object never expires. */
  expiresAt: number | null;
  /** A call holds the object's lease right now. */
  busy: boolean;
}

/** Row served by `GET /api/scripts/{id}/versions` — mirrors ScriptVersionRecord in src/types.ts. */
export interface ScriptVersion {
  id: string;
  scriptId: string;
  version: number;
  source: string;
  description: string;
  intent: string;
  signatureJson: string;
  contentHash: string;
  changedByAgentId: string | null;
  changedAt: string;
  changeReason: string | null;
}

/** `GET /api/scripts/type-defs` — SDK + stdlib .d.ts (incl. generated connection + per-app types) for the Monaco editor. */
export interface ScriptTypeDefs {
  sdkTypes: string;
  stdlibTypes: string;
}

export interface ScriptsResponse {
  scripts: ScriptListItem[];
}

// Extensions (`extensions` table — mirrors Extension/ExtensionVersion/ExtensionRun in src/types.ts)

/** The asset kinds an extension manages. Mirrors `ExtensionAssetKindSchema` in src/types.ts. */
export type ExtensionAssetKind = "script" | "schedule" | "workflow" | "skill" | "page" | "app";

/**
 * The extension that owns an asset. Mirrors `ManagedBySchema` in src/types.ts.
 * `managed`: the extension owns the package fields and upgrades update them.
 * `replaced`: the asset was detached, edited or renamed. It is the user's, and
 * upgrades skip it.
 */
export interface ManagedBy {
  extensionId: string;
  extensionName: string;
  state: "managed" | "replaced";
}

/**
 * The kinds in an extension's asset list. An agent profile has no page and no edit form of its
 * own here, so it is not an `ExtensionAssetKind`.
 */
export type ExtensionLiveAssetKind = ExtensionAssetKind | "agent-profile";

/** One live asset of an extension, from `GET /api/extensions/{id}`. */
export interface ExtensionLiveAsset {
  kind: ExtensionLiveAssetKind;
  id: string;
  name: string;
  state: "managed" | "replaced";
}

/** `POST /api/assets/{kind}/{id}/detach`. `detached` is false when it was detached already. */
export interface AssetDetachResult {
  kind: ExtensionAssetKind;
  id: string;
  name: string;
  detached: boolean;
  managedBy: ManagedBy;
}

export type ExtensionRuntime = "api" | "worker";

export type ExtensionStatus = "disabled" | "enabled" | "error" | "auto-disabled";

/** A global script a bundle ships — mirrors `ExtensionScriptAssetSchema` in src/types.ts. */
export interface ExtensionScriptAsset {
  /** Global script name; starts with `<extension name>-`. */
  name: string;
  /** Bundle path of the script source. */
  file: string;
  description: string;
  intent?: string;
}

/** A schedule a bundle ships — mirrors `ExtensionScheduleAssetSchema` in src/types.ts. */
export interface ExtensionScheduleAsset {
  /** Schedule name; starts with `<extension name>-`. */
  name: string;
  description?: string;
  /** Name of a script declared in `assets.scripts`. */
  script: string;
  cronExpression?: string;
  intervalMs?: number;
  timezone?: string;
  args?: Record<string, unknown>;
}

/** Bundle manifest — mirrors `ExtensionManifestSchema` in src/types.ts. */
export interface ExtensionManifest {
  $schema?: string;
  name: string;
  description: string;
  version: string;
  runtime: ExtensionRuntime;
  assets: {
    /** Absent when the bundle ships only assets. */
    hooks?: string;
    scripts?: ExtensionScriptAsset[];
    schedules?: ExtensionScheduleAsset[];
    /** Each skill ships as a directory holding SKILL.md and optional files/. */
    skills?: Array<{ dir: string }>;
    /** Each workflow ships as a YAML or JSON file. */
    workflows?: Array<{ file: string }>;
  };
  homepage?: string;
  author?: string;
}

/** What the first enable of an extension does once: at least one of the two. */
export interface ExtensionSetup {
  /** A script of the extension. It runs first, as the extension. */
  script?: { name: string };
  /** The prompt text of the Lead's task. Null when the server could not read it. */
  task?: string | null;
}

/** Row served by `GET /api/extensions/catalog` — a predefined bundle from `templates/extensions/`. */
export interface ExtensionCatalogItem {
  name: string;
  description: string;
  /** Semver of the catalog manifest. */
  version: string;
  /** `manifest.yaml`, `manifest.yml`, or `manifest.json`. */
  manifestFile: string;
  /** Declared asset counts by kind (`scripts`, `schedules`, `skills`, `workflows`); hooks are not counted. */
  assets: Record<string, number>;
  /** README markdown, when the template ships one. */
  readme: string | null;
  installed: { id: string; version: number; enabled: boolean } | null;
  /** Null when the extension has no setup. Absent on an older API. */
  setup?: ExtensionSetup | null;
}

/** The listing of a registry extension: the fields of `ResolvedExtensionListing` that the UI reads. */
export interface ExtensionRegistryListing {
  title: string;
  category?: string;
  tags?: string[];
  highlights?: string[];
  /** A URL, or a path inside the extension, which the dashboard cannot load. */
  icon?: string;
  /** 16:9. A URL or a path, as `icon`. */
  cover?: string;
  enableWarning?: string;
  publisher: string;
  /** The registry vouches for the publisher. */
  verified: boolean;
  /** `kind` is an open string: `secret`, `integration` or `subscription` today. */
  needs: { kind: string; label: string; note?: string; integration?: string; keys?: string[] }[];
  settings?: {
    key: string;
    hint: string;
    type: "text" | "number" | "boolean";
    required?: boolean;
    placeholder?: string;
    default?: string | number | boolean;
    advanced?: boolean;
  }[];
  hooks?: { event: string; summary?: string }[];
  events: string[];
  /** A small graph of the extension at work. The marketplace draws version 1. */
  example?: { version: number; nodes?: unknown[]; edges?: unknown[] };
  /** Empty also when the registry could not read the operations from the code. */
  operations: string[];
  /** `kind` is an open string: `hooks`, `script`, `agent-profile` and so on. */
  assets: { kind: string; name: string; description: string }[];
  contentHash: string;
}

/** Row served by `GET /api/extensions/registry`: an extension of the remote registry. */
export interface ExtensionRegistryItem {
  name: string;
  description: string;
  version: string;
  listing: ExtensionRegistryListing;
}

/** `GET /api/extensions/registry`. It answers 200 also when the registry is down or off. */
export interface ExtensionRegistryList {
  status: "ok" | "unavailable" | "disabled";
  message: string | null;
  extensions: ExtensionRegistryItem[];
}

/** The manifest and the files of one extension version. */
export interface ExtensionContent {
  manifest: ExtensionManifest;
  files: Record<string, string>;
}

/** `GET /api/extensions/registry/{name}`. */
export interface ExtensionRegistryDetail extends ExtensionRegistryItem {
  manifest: ExtensionManifest;
  readme: string | null;
  /** Null when the extension has no setup. Absent on an older API. */
  setup?: ExtensionSetup | null;
}

export interface Extension {
  id: string;
  name: string;
  description: string;
  runtime: ExtensionRuntime;
  manifestJson: string;
  contentHash: string;
  version: number;
  activeVersion: number;
  enabled: boolean;
  priority: number;
  /** Scrubbed server-side on every read path — never round-trip it back into a PATCH. */
  configJson: string;
  status: ExtensionStatus;
  consecutiveFailures: number;
  lastError: string | null;
  agentId: string | null;
  createdByAgentId: string | null;
  createdAt: string;
  updatedAt: string;
  /**
   * `principal`: it runs as the extension itself, with the runtime grants of
   * its active version. `legacy`: it acts through its `ext:<name>` agent.
   * Absent on an older API.
   */
  identityMode?: ExtensionIdentityMode;
  /** The state of `setup.script`. Null before its first run, absent on an older API. */
  setupScript?: { status: "running" | "completed" | "failed"; error?: string } | null;
  /**
   * Where the installation came from: `catalog`, `inline`, `builtin`, `registry`
   * (the remote extension registry), or `legacy` (installed before migration 467).
   * Absent on an older API.
   */
  source?: ExtensionSource;
}

export type ExtensionIdentityMode = "legacy" | "principal";
export type ExtensionSource = "legacy" | "builtin" | "catalog" | "inline" | "registry";

/** Row served by `GET /api/extensions/{id}/versions`. */
export interface ExtensionVersion {
  id: string;
  extensionId: string;
  version: number;
  manifestJson: string;
  filesJson: string;
  contentHash: string;
  changedByAgentId: string | null;
  changedAt: string;
  changeReason: string | null;
  /** How the installation runs once this version is active. Absent on an older API. */
  identityMode?: ExtensionIdentityMode;
}

/** What one stored version's code uses and is granted (`ExtensionVersionRuntimeOperations`). */
export interface ExtensionVersionRuntimeOperations {
  version: number;
  contentHash: string;
  /** Grantable operations that the code names (a scan of its source). */
  used: string[];
  /** Operations granted to this version and content hash. */
  granted: string[];
  /** Used operations without a grant. */
  ungranted: string[];
  /** Operations the code names that no grant allows. */
  unsupported: string[];
  /** Calls that the scan cannot match to a grant, in words. Absent on an older API. */
  unmapped?: string[];
}

/** `GET`/`PUT /api/extensions/{id}/runtime-grants`. */
export interface ExtensionRuntimeGrants {
  extensionId: string;
  activeVersion: number;
  activeContentHash: string | null;
  operations: string[];
  grantedBy: string | null;
  grantedAt: string | null;
  staged?: { version: number; contentHash: string; operations: string[] } | null;
}

/**
 * `PATCH /api/extensions/{id}/runtime-grants` body: operations to add to and remove from the
 * grants of one stored version. A grant that it does not name stays as it is.
 */
export interface ExtensionRuntimeGrantsChange {
  version: number;
  contentHash: string;
  add?: string[];
  remove?: string[];
}

export type ExtensionRunAction =
  | "continue"
  | "modify"
  | "block"
  | "error"
  | "timeout"
  | "load-error";

/** Row served by `GET /api/extensions/{id}/runs`. */
export interface ExtensionRun {
  id: string;
  extensionId: string;
  version: number;
  event: string;
  action: ExtensionRunAction;
  durationMs: number | null;
  message: string | null;
  agentId: string | null;
  subject: string | null;
  createdAt: string;
}

/** `GET /api/extensions/{id}` — the stored record plus its parsed manifest and files. */
export interface ExtensionBundle {
  extension: Extension;
  manifest: ExtensionManifest;
  files: Record<string, string>;
  /** The live assets it tracks. Absent on an older API. */
  assets?: ExtensionLiveAsset[];
  /** What the active and a staged version use and are granted. Absent on an older API. */
  runtimeOperations?: {
    active: ExtensionVersionRuntimeOperations | null;
    staged: ExtensionVersionRuntimeOperations | null;
  };
  /** What is left for the next enable of the active version. Null when nothing is. Absent on an older API. */
  setup?: ExtensionSetup | null;
  /** Where the setup stands. Null without one, absent on an older API. */
  setupState?: ExtensionSetupState | null;
}

export interface ExtensionSetupState {
  /** The task of the setup that still runs, else the one that finished last. */
  task: { id: string; status: string } | null;
  /** The approval request that waits, else the newest one. */
  approval: { id: string; title: string; status: string } | null;
  canRunAgain: boolean;
}

/** What to install: a catalog name, or the registry content that the admin saw. */
export type ExtensionInstallSource =
  | { template: string; registry?: undefined }
  | { registry: { name: string; version: string; contentHash: string }; template?: undefined };

/**
 * `POST /api/extensions/install` body as the dashboard sends it.
 * The API also takes an inline `manifest` + `files` bundle when
 * `EXTENSION_ALLOW_INLINE_INSTALL` is on; the dashboard does not send one.
 */
export type ExtensionInstallInput = ExtensionInstallSource & {
  priority?: number;
  config?: Record<string, unknown>;
};

/** Global assets the install reconciled, by name. */
export interface ExtensionInstallAssets {
  created: string[];
  updated: string[];
  skipped: string[];
}

export interface ExtensionInstallResult {
  extension: Extension;
  manifest: ExtensionManifest;
  /** True when the template matched the stored content, so no new version was staged. */
  contentDeduped: boolean;
  assets?: ExtensionInstallAssets;
  /** What the newest stored version uses and is granted. Absent on an older API. */
  runtimeOperations?: ExtensionVersionRuntimeOperations | null;
  /**
   * The operations that this install granted, sorted. Install is consent: a caller who may
   * grant, or catalog content of this image, grants what the code uses. Absent on an older API.
   */
  autoGranted?: string[];
  /** The operations that the upgrade kept without new consent, sorted. Absent on an older API. */
  carriedGrants?: string[];
  /** The operations that keep the installed version staged. Absent on an older API. */
  waitingOperations?: string[];
  /** Why the install did not add or keep grants that it could otherwise, or null. */
  autoGrantSkipped?: string | null;
}

/** `POST /api/extensions/{id}/activate-version` response. */
export interface ExtensionActivateResult {
  extension: Extension;
  /** What the activated version uses and is granted. Absent on an older API. */
  runtimeOperations?: ExtensionVersionRuntimeOperations | null;
  /** The operations that this activation granted, sorted. Absent on an older API. */
  autoGranted?: string[];
  /** The operations that the upgrade kept without new consent, sorted. Absent on an older API. */
  carriedGrants?: string[];
  /** Why the activation did not add or keep grants that it could otherwise, or null. */
  autoGrantSkipped?: string | null;
}

/** `DELETE /api/extensions/{id}` response. */
export interface ExtensionDeleteResult {
  deleted: true;
  assets?: { deleted: string[]; detached: string[] };
}

export interface ExtensionPatchInput {
  priority?: number;
  config?: Record<string, unknown>;
  description?: string;
}

// Script connections (`ctx.api.<slug>` / `ctx.mcp.<slug>`)
export type ScriptConnectionKind = "openapi" | "graphql" | "mcp";
export type ScriptConnectionScope = "global" | "agent" | "repo";
export type OAuthBindingTokenStatus = "ok" | "expiring" | "refresh-failed" | "revoked" | "missing";
export type CredentialAuthKind = "config" | "oauth";

// Embedded connection auth (step-7). A connection carries a single inline auth
// intent that the server resolves into an auto-managed credential binding.
export type ConnectionAuthType = "none" | "bearer" | "header" | "query" | "oauth";

export type ConnectionAuthInput =
  | { type: "none" }
  | { type: "bearer"; secret?: string; configKey?: string; template?: string; hosts?: string[] }
  | {
      type: "header";
      headerName: string;
      secret?: string;
      configKey?: string;
      template?: string;
      hosts?: string[];
    }
  | {
      type: "query";
      paramName: string;
      secret?: string;
      configKey?: string;
      template?: string;
      hosts?: string[];
    }
  | {
      type: "oauth";
      authorizationId: string;
      configKey?: string;
      template?: string;
      hosts?: string[];
    };

// Write-only summary of a connection's embedded auth (never returns the secret).
export interface ConnectionAuthSummary {
  type: ConnectionAuthType;
  configKey?: string;
  authorizationId?: string;
  paramName?: string;
  status?: OAuthBindingTokenStatus;
}

export interface ScriptCredentialBinding {
  id: string;
  configKey: string;
  allowedHosts: string[];
  headerTemplate?: string;
  queryTemplate?: string;
  scope: ScriptConnectionScope;
  scopeId: string | null;
  active: boolean;
  authKind: CredentialAuthKind;
  /** OAuth authorization the binding resolves its token from (authKind==="oauth"). */
  oauthAuthorizationId?: string;
  source?: "default" | "user" | "migration";
  tokenStatus?: OAuthBindingTokenStatus;
  createdAt: string;
  updatedAt: string;
  createdBy: string | null;
  updatedBy: string | null;
}

export interface ScriptConnectionCredentialSummary {
  id: string;
  configKey: string;
  authKind: CredentialAuthKind;
  oauthProvider?: string;
  tokenStatus?: OAuthBindingTokenStatus;
}

export interface ScriptConnection {
  id: string;
  slug: string;
  displayName: string | null;
  kind: ScriptConnectionKind;
  scope: ScriptConnectionScope;
  scopeId: string | null;
  baseUrl: string | null;
  allowedHosts: string[];
  credentialBindingId: string | null;
  credentialBinding: ScriptConnectionCredentialSummary | null;
  /**
   * Embedded connection auth summary (step-7), present on list + detail.
   * `status` mirrors the binding token status; broken states raise the
   * dependent-connection warning badge.
   */
  auth?: ConnectionAuthSummary | null;
  openapiSpecSourceKind: "url" | "inline" | "agent_fs" | null;
  openapiSpecSource: string | null;
  openapiSpecEtag: string | null;
  openapiSpecFetchedAt: string | null;
  mcpServerId: string | null;
  generatedAt: string | null;
  generationError: string | null;
  operationCount: number;
  toolCount: number;
  enabled: boolean;
  version: number;
  createdAt: string;
  updatedAt: string;
  createdBy: string | null;
  updatedBy: string | null;
}

export interface ScriptConnectionOperationParameter {
  name: string;
  in: string;
  required: boolean;
  schema?: unknown;
}

export interface ScriptConnectionOperation {
  name: string;
  method: string;
  path: string;
  parameters?: ScriptConnectionOperationParameter[];
  hasBody?: boolean;
  successStatus?: string;
  requestBodySchema?: unknown;
  responseSchema?: unknown;
}

export interface ScriptConnectionTool {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

export interface ScriptConnectionDetail extends ScriptConnection {
  operations: ScriptConnectionOperation[];
  tools: ScriptConnectionTool[];
  graphql: boolean;
  generatedTypes: string;
  specSummary?: { title?: string; version?: string; pathCount: number };
  specPreview?: { json: string; truncated: boolean };
}

export interface ScriptConnectionsResponse {
  connections: ScriptConnection[];
}

export interface ScriptConnectionDetailResponse {
  connection: ScriptConnectionDetail;
}

export type UpsertScriptConnectionInput =
  | {
      id?: string;
      kind: "openapi";
      slug: string;
      displayName?: string;
      scope?: ScriptConnectionScope;
      scopeId?: string | null;
      // Optional: the server extracts spec-declared server URLs (step-3), so
      // spec-backed connections may leave this empty.
      baseUrl?: string;
      allowedHosts?: string[];
      credentialBindingId?: string | null;
      // Embedded auth (step-7). Supersedes the legacy flat credential fields.
      auth?: ConnectionAuthInput;
      configKey?: string;
      headerTemplate?: string;
      queryTemplate?: string;
      authKind?: CredentialAuthKind;
      oauthProvider?: string;
      openapiSpecUrl?: string;
      openapiSpecJson?: string;
      // Vendored blessed spec source (step-2).
      specSource?: { kind: "vendored"; slug: string };
      enabled?: boolean;
    }
  | {
      id?: string;
      kind: "graphql";
      slug: string;
      displayName?: string;
      scope?: ScriptConnectionScope;
      scopeId?: string | null;
      baseUrl: string;
      allowedHosts: string[];
      credentialBindingId?: string | null;
      auth?: ConnectionAuthInput;
      configKey?: string;
      headerTemplate?: string;
      queryTemplate?: string;
      authKind?: CredentialAuthKind;
      oauthProvider?: string;
      enabled?: boolean;
    }
  | {
      id?: string;
      kind: "mcp";
      slug: string;
      displayName?: string;
      scope?: ScriptConnectionScope;
      scopeId?: string | null;
      mcpServerId: string;
      enabled?: boolean;
    };

export interface UpsertCredentialBindingInput {
  id?: string;
  configKey: string;
  allowedHosts: string[];
  headerTemplate?: string;
  queryTemplate?: string;
  scope?: ScriptConnectionScope;
  scopeId?: string | null;
  active?: boolean;
  authKind?: CredentialAuthKind;
  /** Selected OAuth authorization id (required when authKind==="oauth"). */
  oauthAuthorizationId?: string;
}

/** Lifecycle status of a single labeled authorization (mirrors the API). */
export type OAuthAuthorizationStatus = "active" | "refresh-failed" | "expired" | "revoked";

/** Provenance of an OAuth app row. */
export type OAuthAppSource = "manual" | "dcr" | "curated-prefill";

/**
 * A single labeled authorization under an OAuth app (never carries token
 * material — mirrors the server's `sanitizeAuthorization`).
 */
export interface OAuthAuthorization {
  id: string;
  label: string;
  accountEmail: string | null;
  status: OAuthAuthorizationStatus;
  expiresAt: string | null;
  scope: string | null;
  hasRefreshToken: boolean;
  lastErrorMessage: string | null;
  lastRefreshedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Alias kept for call sites written against the single-flow dialog work. */
export type OAuthAuthorizationSummary = OAuthAuthorization;

export interface OAuthAppSummary {
  id: string;
  provider: string;
  clientId: string;
  authorizeUrl: string;
  tokenUrl: string;
  redirectUri: string;
  scopes: string[];
  extraParams?: Record<string, string>;
  tokenAuthStyle: "body" | "basic";
  tokenBodyFormat: "form" | "json";
  source: OAuthAppSource;
  /** Legacy default-authorization token status (kept for back-compat). */
  tokenStatus: OAuthBindingTokenStatus;
  expiresAt?: string | null;
  lastRefreshedAt?: string | null;
  /** N labeled authorizations under this app (empty until first authorize). */
  authorizations: OAuthAuthorization[];
  createdAt: string;
  updatedAt: string;
}

export interface UpsertOAuthAppInput {
  /** Target an exact existing app on edit (avoids mutating a same-provider row). */
  id?: string;
  /** When set, the server hydrates endpoints/quirks from the curated preset. */
  presetId?: string;
  provider?: string;
  clientId: string;
  clientSecret?: string;
  authorizeUrl?: string;
  tokenUrl?: string;
  userinfoUrl?: string;
  revocationUrl?: string;
  scopes?: string[];
  scopeSeparator?: string;
  extraParams?: Record<string, string>;
  tokenAuthStyle?: "body" | "basic";
  tokenBodyFormat?: "form" | "json";
  requiresRefreshTokenRotation?: boolean;
}

// Curated OAuth preset surfaced by GET /api/oauth-presets (step-6). No secrets.
export interface OAuthPreset {
  id: string;
  displayName: string;
  provider: string;
  authorizeUrl: string;
  tokenUrl: string;
  revocationUrl?: string;
  userinfoUrl?: string;
  scopes: string[];
  scopeSeparator?: string;
  tokenAuthStyle?: "body" | "basic";
  tokenBodyFormat?: "form" | "json";
  requiresRefreshTokenRotation?: boolean;
  extraParams?: Record<string, string>;
  setupHints: string[];
  /** Left out of the "add" pickers (Linear, Jira: use their integration page). */
  hiddenInCatalog?: boolean;
}

export interface UpsertOAuthAppResult {
  oauthApp: OAuthAppSummary;
  redirectUri: string;
  setupHints?: string[];
}

/** Result of building an authorization URL for a labeled authorization. */
export interface OAuthAuthorizeUrlResult {
  authorizeUrl: string;
  state: string;
  label: string;
  redirectUri: string;
}

export interface OAuthAppDiscoveryResult {
  authorizeUrl: string;
  tokenUrl: string;
  scopes: string[];
  sourceUrl: string;
}

export interface IntegrationsCatalogEntry {
  id: string;
  kind: ScriptConnectionKind;
  slug: string;
  name: string;
  description: string;
  url: string;
  icon: string | null;
  domain: string;
  categories: string[];
  /** Upstream catalog feeds; "apis-guru" marks bulk-imported entries, "blessed" curated ones. */
  feeds?: string[];
  /** Blessed entries reference an in-repo vendored OpenAPI spec (step-2). */
  vendoredSlug?: string;
  /** Blessed entries may suggest a curated OAuth preset for the auth flow (step-6). */
  presetId?: string;
}

export interface IntegrationsCatalogResponse {
  entries: IntegrationsCatalogEntry[];
  cachedAt: string;
}

// Trimmed integrations.sh per-domain surface details, proxied by
// GET /api/integrations-catalog/{domain}/surface.
export interface IntegrationsSurfaceMechanics {
  in: string;
  headerName: string | null;
  scheme: string | null;
}

export interface IntegrationsSurfaceEntry {
  type: string;
  name: string;
  url: string | null;
  docs: string | null;
  /** OpenAPI spec URL advertised by http surfaces (may be YAML). */
  spec: string | null;
  auth: {
    required: boolean;
    credentialIds: string[];
    mechanics: IntegrationsSurfaceMechanics | null;
  };
}

export interface IntegrationsSurfaceCredential {
  type: string;
  label: string;
  generateUrl: string | null;
  setup: string | null;
}

export interface IntegrationsSurfaceResponse {
  domain: string;
  summary: string;
  surfaces: IntegrationsSurfaceEntry[];
  credentials: Record<string, IntegrationsSurfaceCredential>;
}

export interface ScriptRunInlineResult {
  result?: unknown;
  autoSaved?: { slug: string; reason: string };
  kvSaved?: { namespace: string; key: string };
  truncated?: boolean;
  durationMs?: number;
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  error?: string;
  runtimeError?: { name?: string; message?: string; stack?: string };
}

// External script APIs (POST /api/x/script/<id>) — mirrors ScriptApiRecord in src/types.ts.

export type ScriptApiAuthMode = "none" | "bearer";

export interface ScriptApiRecord {
  id: string;
  scriptId: string;
  agentId: string;
  authMode: ScriptApiAuthMode;
  enabled: boolean;
  label: string | null;
  callCount: number;
  lastUsedAt: string | null;
  createdAt: string;
}

/** Returned by create / rotate — includes the plaintext bearer token (`null` for `none`). */
export interface ScriptApiWithSecret extends ScriptApiRecord {
  token: string | null;
}

// Prompt Templates

export interface PromptTemplate {
  id: string;
  eventType: string;
  scope: "global" | "agent" | "repo";
  scopeId: string | null;
  state: "enabled" | "default_prompt_fallback" | "skip_event";
  body: string;
  isDefault: boolean;
  defaultDrifted: boolean;
  version: number;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PromptTemplateHistory {
  id: string;
  templateId: string;
  version: number;
  body: string;
  state: string;
  changedBy: string | null;
  changedAt: string;
  changeReason: string | null;
}

export interface EventDefinition {
  eventType: string;
  header: string;
  defaultBody: string;
  variables: { name: string; description: string; example?: string }[];
  category: "event" | "system" | "common" | "task_lifecycle" | "session";
}

export interface UpsertPromptTemplateInput {
  eventType: string;
  scope?: "global" | "agent" | "repo";
  scopeId?: string;
  state?: "enabled" | "default_prompt_fallback" | "skip_event";
  body: string;
  changedBy?: string;
  changeReason?: string;
}

export interface PreviewResponse {
  rendered: string;
  unresolved: string[];
}

export interface RenderResponse {
  text: string;
  skipped: boolean;
  unresolved: string[];
  templateId?: string;
  scope?: string;
}

// Approval Requests

export type ApprovalRequestStatus = "pending" | "approved" | "rejected" | "timeout" | "cancelled";

/** Settings of a `config` question: one swarm config key a person sets. */
export interface ApprovalConfigSettings {
  key: string;
  scope: "global" | "agent" | "repo";
  scopeId?: string;
  /** Resolved at creation; an existing secret row is always secret. */
  isSecret?: boolean;
  helpUrl?: string;
  options?: Array<{ value: string; label: string; description?: string }>;
  defaultValue?: string;
}

/** Live state of a config question's key, read when the request is fetched. */
export interface ApprovalConfigState {
  exists: boolean;
  isSecret: boolean;
  updatedAt: string | null;
  /** Present only for non-secret keys. */
  value?: string;
}

/** What the dashboard sends for a config question. */
export type ApprovalConfigAnswer =
  | { action: "set"; value: string }
  | { action: "keep" }
  | { action: "skip" };

/** What the server stores for a config question. Never holds a secret value. */
export interface ApprovalConfigResult {
  key: string;
  scope: "global" | "agent" | "repo";
  scopeId: string | null;
  isSecret: boolean;
  status: "set" | "kept" | "skipped";
  updatedAt: string | null;
  value?: string;
}

export interface ApprovalQuestion {
  id: string;
  type: "approval" | "text" | "single-select" | "multi-select" | "boolean" | "config";
  label: string;
  description?: string;
  required?: boolean;
  placeholder?: string;
  multiline?: boolean;
  /** Text questions: the input's native `maxLength`. UI-only, the server schema has no such field. */
  maxLength?: number;
  options?: Array<{ value: string; label: string; description?: string }>;
  minSelections?: number;
  maxSelections?: number;
  /** Select questions: also offer "Other" with a free-text answer, stored as the typed string. */
  allowOther?: boolean;
  defaultValue?: boolean;
  config?: ApprovalConfigSettings;
}

/** One accepted answer. The server takes `responder` from the credential, never from the body. */
export interface ApprovalVote {
  /** A user id, or `operator` for the shared key. */
  responder: string;
  approved: boolean;
  responses: Record<string, unknown>;
  /** The `respondedBy` the client sent. Unverified; display only. */
  claimedRespondedBy?: string;
  respondedAt: string;
}

export interface ApprovalProgress {
  /** Approvals that count toward the policy so far. */
  approved: number;
  /** Approvals the policy needs before the request resolves. */
  required: number;
}

export interface ApprovalRequest {
  id: string;
  title: string;
  questions: ApprovalQuestion[];
  approvers: {
    users?: string[];
    roles?: string[];
    policy: "any" | "all" | { min: number };
  };
  status: ApprovalRequestStatus;
  responses: Record<string, unknown> | null;
  /** Every accepted answer, in order. `all` / `{ min: N }` requests collect several before resolving. */
  approvals?: ApprovalVote[] | null;
  /** Quorum progress while pending; null once resolved. */
  approvalProgress?: ApprovalProgress | null;
  /** Live state per config question id (single-request reads only). */
  configState?: Record<string, ApprovalConfigState>;
  /** Pending only: the viewer may answer. Absent when a single-request read did not check it. */
  viewerCanRespond?: boolean;
  /** From the credential: a user id, `operator` for the shared key, or an agent id for a cancellation. */
  resolvedBy: string | null;
  resolvedAt: string | null;
  resolutionReason: string | null;
  workflowRunId: string | null;
  workflowRunStepId: string | null;
  sourceTaskId: string | null;
  timeoutSeconds: number | null;
  expiresAt: string | null;
  notificationChannels: Array<{ channel: string; target: string }> | null;
  createdAt: string;
  updatedAt: string;
}

export interface ApprovalRequestsResponse {
  approvalRequests: ApprovalRequest[];
}

/**
 * `/api/approval-requests?fields=slim` list row: question bodies, answers,
 * approvers and notification targets are dropped; `questionCount` is added.
 * Read the full request from `GET /api/approval-requests/{id}`.
 */
export type ApprovalRequestSummary = Omit<
  ApprovalRequest,
  | "questions"
  | "approvers"
  | "responses"
  | "approvals"
  | "resolutionReason"
  | "notificationChannels"
> & {
  questionCount: number;
};

export interface ApprovalRequestSummariesResponse {
  approvalRequests: ApprovalRequestSummary[];
}

// Skills
export type SkillType = "remote" | "personal";
export type SkillScope = "global" | "swarm" | "agent";

export interface Skill {
  /** The extension that owns it. Absent when no extension owns it, or on an older API. */
  managedBy?: ManagedBy;
  id: string;
  name: string;
  description: string;
  content: string;
  type: SkillType;
  scope: SkillScope;
  ownerAgentId: string | null;
  sourceUrl: string | null;
  sourceRepo: string | null;
  sourcePath: string | null;
  sourceBranch: string;
  sourceHash: string | null;
  isComplex: boolean;
  allowedTools: string | null;
  model: string | null;
  effort: string | null;
  context: string | null;
  agent: string | null;
  disableModelInvocation: boolean;
  userInvocable: boolean;
  version: number;
  isEnabled: boolean;
  systemDefault: boolean;
  /** All-time loads, at most one per runner session. */
  invocationCount: number;
  lastInvokedAt: string | null;
  createdAt: string;
  lastUpdatedAt: string;
  lastFetchedAt: string | null;
}

export interface AgentSkill extends Skill {
  isActive: boolean;
  installedAt: string;
}

export interface SkillsResponse {
  skills: Skill[];
  total: number;
}

export interface AgentSkillsResponse {
  skills: AgentSkill[];
  total: number;
}

/** Manifest entry for a bundled skill file — everything but the content. */
export interface SkillFileManifestEntry {
  id: string;
  skillId: string;
  path: string;
  mimeType: string;
  isBinary: boolean;
  size: number | null;
  createdAt: string;
  lastUpdatedAt: string;
}

export interface SkillFile extends SkillFileManifestEntry {
  content: string;
}

export interface SkillFilesResponse {
  files: SkillFileManifestEntry[];
  total: number;
}

// Skill usage (GET /api/skills/usage, GET /api/skills/:id/usage)
export type SkillUsageWindow = "7d" | "30d" | "all";

export interface SkillUsageDailyRow {
  /** The viewer's local day (`YYYY-MM-DD`). */
  date: string;
  invocations: number;
  skills: number;
  tasks: number;
}

export interface SkillUsageCountRow {
  key: string;
  invocations: number;
}

export interface SkillUsageBySkillRow {
  /** Null for a name that matches no skill row (a harness-native skill). */
  skillId: string | null;
  skillName: string;
  invocations: number;
  agents: number;
  tokens: number;
  lastInvokedAt: string;
}

export interface SkillUsageAgentRow {
  agentId: string;
  agentName: string;
  isLead: boolean;
  installed: number;
  installedUsed: number;
  skillsUsed: number;
  invocations: number;
  lastInvokedAt: string | null;
}

export interface SkillUsageUnusedRow {
  id: string;
  name: string;
  scope: string;
  type: string;
  systemDefault: boolean;
  installedEverywhere: boolean;
  installedAgents: number;
  invocationCount: number;
  lastInvokedAt: string | null;
}

export interface SkillUsageSummary {
  window: SkillUsageWindow;
  since: string | null;
  trackingSince: string | null;
  generatedAt: string;
  totals: {
    invocations: number;
    distinctSkills: number;
    distinctAgents: number;
    distinctTasks: number;
    unresolved: number;
    tokens: number;
  };
  taskAdoption: { tasks: number; tasksWithSkill: number; since: string | null };
  daily: SkillUsageDailyRow[];
  byHarness: SkillUsageCountRow[];
  bySkill: SkillUsageBySkillRow[];
  agents: SkillUsageAgentRow[];
  unused: SkillUsageUnusedRow[];
}

export interface SkillUsageRecentRow {
  id: string;
  agentId: string | null;
  agentName: string | null;
  taskId: string | null;
  taskTitle: string | null;
  harness: string | null;
  via: string | null;
  skillVersion: number | null;
  tokenCount: number | null;
  createdAt: string;
}

export interface SkillUsageDetail {
  skillId: string;
  window: SkillUsageWindow;
  since: string | null;
  generatedAt: string;
  totals: { invocations: number; distinctAgents: number; distinctTasks: number; tokens: number };
  daily: SkillUsageDailyRow[];
  byAgent: {
    agentId: string;
    agentName: string | null;
    invocations: number;
    lastInvokedAt: string;
  }[];
  byHarness: SkillUsageCountRow[];
  byVia: SkillUsageCountRow[];
  recent: SkillUsageRecentRow[];
}

// MCP Servers
export type McpServerTransport = "stdio" | "http" | "sse";
export type McpServerScope = "global" | "swarm" | "agent";
export type McpAuthMethod = "static" | "oauth" | "auto";

export interface McpServer {
  id: string;
  name: string;
  description: string | null;
  scope: McpServerScope;
  ownerAgentId: string | null;
  transport: McpServerTransport;
  command: string | null;
  args: string | null;
  url: string | null;
  headers: string | null;
  envConfigKeys: string | null;
  headerConfigKeys: string | null;
  authMethod: McpAuthMethod;
  isEnabled: boolean;
  version: number;
  createdAt: string;
  lastUpdatedAt: string;
  /** Agents with an active install. Set by the list route only. */
  installCount?: number;
}

export type McpOAuthStatus = "connected" | "expired" | "error" | "revoked";
export type McpOAuthClientSource = "dcr" | "manual" | "preregistered";

export interface McpOAuthTokenStatus {
  id: string;
  status: McpOAuthStatus;
  tokenType: string;
  expiresAt: string | null;
  scope: string | null;
  lastErrorMessage: string | null;
  lastRefreshedAt: string | null;
  authorizationServerIssuer: string;
  resourceUrl: string;
  clientSource: McpOAuthClientSource;
  hasRefreshToken: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface McpOAuthStatusResponse {
  mcpServerId: string;
  authMethod: McpAuthMethod;
  connected: boolean;
  token: McpOAuthTokenStatus | null;
}

export interface McpOAuthMetadataResponse {
  requiresOAuth: boolean;
  resourceUrl?: string;
  authorizationServerIssuer?: string;
  authorizeUrl?: string;
  tokenUrl?: string;
  revocationUrl?: string | null;
  registrationEndpoint?: string | null;
  /** Requested when Connect names no scopes. */
  scopes?: string[];
  /** Everything the resource and its authorization server advertise. */
  availableScopes?: string[];
  dcrSupported?: boolean;
  bearerMethodsSupported?: string[] | null;
}

export interface McpServerWithInstallInfo extends McpServer {
  isActive: boolean;
  installedAt: string;
}

export interface McpServersResponse {
  servers: McpServer[];
  total: number;
}

export interface AgentMcpServersResponse {
  servers: McpServerWithInstallInfo[];
  total: number;
}

// Context Usage
export type ContextSnapshotEventType = "progress" | "compaction" | "completion";

/**
 * Phase 12b — adapter-supplied tag describing which formula produced
 * `contextUsedTokens`. Lets the UI render the right label next to a
 * percent gauge and avoid apples-to-oranges comparisons across providers.
 */
export type ContextFormula =
  | "input-cache-output"
  | "input-cache-no-output"
  | "input-output-no-cache"
  | "peak-proxy"
  | "pi-delegated"
  | "harness-reported"
  | "unknown";

export interface ContextSnapshot {
  id: string;
  taskId: string;
  agentId: string;
  sessionId: string;
  contextUsedTokens?: number;
  contextTotalTokens?: number;
  contextPercent?: number;
  eventType: ContextSnapshotEventType;
  // Migration 063 added 'auto-inferred' (e.g. claude-managed when the SDK
  // doesn't expose pre-compact counts and we use a proxy).
  compactTrigger?: "auto" | "manual" | "auto-inferred";
  preCompactTokens?: number;
  cumulativeInputTokens: number;
  cumulativeOutputTokens: number;
  // Phase 12b — surface to the UI.
  contextFormula?: ContextFormula;
  createdAt: string;
}

export interface ContextSummary {
  compactionCount: number;
  peakContextPercent: number | null;
  // Migration 063: renamed from totalContextTokensUsed; monotonic max across snapshots.
  peakContextTokens: number | null;
  contextWindowSize: number | null;
  snapshotCount: number;
}

export interface TaskContextResponse {
  snapshots: ContextSnapshot[];
  summary: ContextSummary;
}

// API Key Status
export type ApiKeyStatusType = "available" | "rate_limited";

/**
 * One provider quota window. `utilization` is a fraction and can exceed 1.
 * `resetsAt` is in epoch seconds. `lastSeenAt` is when the utilization arrived;
 * `fieldObservedAt` dates the metadata facts that can be older.
 */
export interface RateLimitWindow {
  status: string;
  utilization?: number;
  resetsAt?: number;
  isUsingOverage?: boolean;
  surpassedThreshold?: number;
  lastSeenAt: string;
  fieldObservedAt?: Partial<
    Record<"durationMins" | "resetsAt" | "label" | "normalModelSlug", string>
  >;
  durationMins?: number;
  source?: "claude" | "codex" | "antigravity" | "grok" | "mistral";
  limitId?: string;
  label?: string;
  /** Display metadata only: it does not prove which models the quota charges. */
  normalModelSlug?: string;
  overageStatus?: string;
  overageDisabledReason?: string;
}

/** Facts per provider limit. Each field carries its own time in `fieldObservedAt`. */
export interface ProviderLimitTelemetry {
  observedAt: string;
  fieldObservedAt?: Partial<
    Record<
      | "planRaw"
      | "label"
      | "normalModelSlug"
      | "credits"
      | "spend"
      | "spendControlReached"
      | "reachedType",
      string
    >
  >;
  /** Explicit removals of a Codex slot. An older window for that slot no longer applies. */
  windowRemovedAt?: { primary?: string; secondary?: string };
  planRaw?: string | null;
  label?: string | null;
  normalModelSlug?: string | null;
  /** `balance` keeps the provider's unit. Null means not reported, never zero. */
  credits?: { hasCredits: boolean; unlimited: boolean; balance?: string | null } | null;
  /** Raw provider units with no verified currency. */
  spend?: { limit: string; used: string; remainingPercent: number; resetsAt: number } | null;
  spendControlReached?: boolean | null;
  reachedType?: string | null;
}

export interface ProviderAccountTelemetry {
  source: "codex" | "claude";
  /** The latest report. Not the age of every retained fact. */
  observedAt: string;
  fieldObservedAt?: Partial<Record<"ordinaryUsageAllowed" | "resetCreditsAvailable", string>>;
  ordinaryUsageAllowed?: boolean | null;
  resetCreditsAvailable?: number | null;
  limits?: Record<string, ProviderLimitTelemetry>;
}

/** A Swarm-observed counter. A non-null value can sum only part of the sessions. */
export interface WindowUsageCounter {
  value: number | null;
  measuredSessions: number;
  missingSessions: number;
}

export type WindowUsageUnavailableReason =
  | "missing_reset"
  | "unknown_duration"
  | "unknown_model_scope"
  | "window_not_started";

/** `GET /api/keys/window-usage`: Swarm runs inside one current provider window. */
export interface KeyWindowUsage {
  statusId: string;
  keyType: string;
  keySuffix: string;
  scope: string;
  scopeId: string | null;
  windowKey: string;
  durationMins: number | null;
  startsAt: string | null;
  endsAt: string | null;
  dataThrough: string;
  observedAt: string;
  observationAgeMs: number;
  modelScope: { kind: "account" | "family" | "unknown"; model: string | null };
  unavailableReason: WindowUsageUnavailableReason | null;
  usage: {
    sessions: number;
    errorSessions: number;
    completedTasks: number;
    tokens: {
      uncachedInput: WindowUsageCounter;
      output: WindowUsageCounter;
      cacheRead: WindowUsageCounter;
      cacheWrite: WindowUsageCounter;
      reasoning: WindowUsageCounter;
      thinking: WindowUsageCounter;
    };
    modelUnattributedSessions: number;
    /** Swarm-wide reports without a credential in this interval. Not this key's missing usage. */
    swarmUnattributedSessions: number;
  } | null;
}

export interface KeyWindowUsageResponse {
  success: true;
  asOf: string;
  accounting: "session_cost_receipt_time";
  windows: KeyWindowUsage[];
}

export interface ApiKeyStatus {
  id: string;
  keyType: string;
  keySuffix: string;
  keyIndex: number;
  scope: string;
  scopeId: string;
  status: ApiKeyStatusType;
  rateLimitedUntil: string | null;
  lastUsedAt: string | null;
  lastRateLimitAt: string | null;
  totalUsageCount: number;
  rateLimitCount: number;
  /** Auto-derived harness provider (claude/pi/codex). */
  provider: string;
  /** Optional human-friendly label set from the dashboard. */
  name: string | null;
  /** Subscription plan id (see `GET /api/keys/plans`), when known. */
  plan: string | null;
  planSource: "manual" | "detected" | "estimated" | null;
  detectedPlanRaw?: string | null;
  /** The provider rejected this key in a worker live test (`HTTP 401`), until it passes or leaves the pool. */
  lastValidationError?: string | null;
  lastValidationFailedAt?: string | null;
  rateLimitWindows: Record<string, RateLimitWindow>;
  /** Account facts from the provider (credits, spend control). Older API servers omit it. */
  providerAccount?: ProviderAccountTelemetry | null;
  /** Derived, readable view of any rejected model-scoped window (Fable/Opus/Sonnet) on this key. */
  modelLimits: Array<{
    model: string;
    window: string;
    resetsAt: number;
    resetsAtIso: string;
    active: boolean;
  }>;
  createdAt: string;
  updatedAt: string;
}

export interface ApiKeyStatusResponse {
  success: boolean;
  keys: ApiKeyStatus[];
}

export interface KeyCostSummary {
  keyType: string;
  keySuffix: string;
  totalCost: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  taskCount: number;
}

export interface KeyCostResponse {
  success: boolean;
  costs: KeyCostSummary[];
}

// Debug / DB Explorer
export interface DbQueryRequest {
  sql: string;
  params?: unknown[];
}

/** SQL dialect of the API's storage engine. */
export type DbQueryDialect = "sqlite" | "postgres";

export interface DbQueryResponse {
  columns: string[];
  rows: unknown[][];
  elapsed: number;
  total: number;
  /** Absent on an API from before the Postgres engine (SQLite only). */
  dialect?: DbQueryDialect;
}

// Budgets & Pricing — see src/types.ts in the API repo for the source of truth.
export type BudgetScope = "global" | "agent" | "user";

export interface Budget {
  scope: BudgetScope;
  scopeId: string;
  dailyBudgetUsd: number;
  createdAt: number;
  lastUpdatedAt: number;
}

export interface BudgetsResponse {
  budgets: Budget[];
}

export type BudgetRefusalCause = "agent" | "global";

export interface BudgetRefusalNotification {
  taskId: string;
  date: string;
  agentId: string;
  cause: BudgetRefusalCause;
  agentSpendUsd?: number | null;
  agentBudgetUsd?: number | null;
  globalSpendUsd?: number | null;
  globalBudgetUsd?: number | null;
  followUpTaskId?: string | null;
  createdAt: number;
}

export interface BudgetRefusalsResponse {
  refusals: BudgetRefusalNotification[];
}

export type PricingProvider = "claude" | "codex" | "pi";
export type PricingTokenClass = "input" | "cached_input" | "output";

export interface PricingRow {
  provider: PricingProvider;
  model: string;
  tokenClass: PricingTokenClass;
  effectiveFrom: number;
  pricePerMillionUsd: number;
  createdAt: number;
  lastUpdatedAt: number;
}

export interface PricingResponse {
  rows: PricingRow[];
}

// ============================================================================
// Memory
// ============================================================================

export type MemoryScope = "agent" | "swarm";
export type MemoryScopeFilter = MemoryScope | "all";
export type MemorySource = "manual" | "file_index" | "session_summary" | "task_completion";

export interface MemoryListRequest {
  query?: string;
  agentId?: string;
  scope?: MemoryScopeFilter;
  source?: MemorySource;
  sourcePath?: string;
  limit?: number;
  offset?: number;
}

export interface MemoryEntry {
  id: string;
  name: string;
  content: string;
  agentId: string | null;
  scope: MemoryScope;
  source: MemorySource;
  similarity?: number;
  createdAt: string;
  accessedAt: string;
  accessCount: number;
  expiresAt: string | null;
  embeddingModel: string | null;
  sourceTaskId: string | null;
  sourcePath: string | null;
  chunkIndex: number;
  totalChunks: number;
  tags: string[];
  /** Absent on API servers older than the memory browser. */
  key?: string | null;
  updatedAt?: string | null;
  /** Usefulness posterior mean alpha / (alpha + beta); 0.5 = no signal yet. */
  rating?: number;
}

/** One keyed memory from `GET /api/memory/keys`, aggregated over its chunk rows. */
export interface MemoryKeySummary {
  key: string;
  scope: MemoryScope;
  agentId: string | null;
  memoryId: string;
  name: string;
  source: MemorySource;
  chunkRows: number;
  totalChunks: number;
  complete: boolean;
  chars: number;
  estTokens: number;
  accessCount: number;
  lastAccessedAt: string | null;
  rating: number;
  alpha: number;
  beta: number;
  usefulRatings: number;
  notUsefulRatings: number;
  createdAt: string;
  updatedAt: string;
}

export interface MemoryKeysResponse {
  prefix: string;
  keys: MemoryKeySummary[];
  truncated: boolean;
}

export interface MemoryChunk {
  id: string;
  agentId: string | null;
  scope: MemoryScope;
  key: string | null;
  name: string;
  content: string;
  source: MemorySource;
  sourceTaskId: string | null;
  sourcePath: string | null;
  chunkIndex: number;
  totalChunks: number;
  tags: string[];
  createdAt: string;
  updatedAt: string | null;
  accessedAt: string;
  expiresAt: string | null;
  accessCount: number;
  embeddingModel: string | null;
  rating: number;
  alpha: number;
  beta: number;
  version: number;
  estTokens: number;
}

/** `GET /api/memory/chunks`: every chunk row of one memory, in chunkIndex order. */
export interface MemoryChunksResponse {
  key: string | null;
  scope: MemoryScope;
  agentId: string | null;
  chunks: MemoryChunk[];
  estTokens: number;
  integrity: {
    ok: boolean;
    expectedChunks: number;
    presentIndexes: number[];
    missingIndexes: number[];
    duplicateIndexes: number[];
    conflictingTotals: number[];
    outOfRangeIds: string[];
    issues: string[];
  };
}

export interface MemoryListResponse {
  results: MemoryEntry[];
  total: number;
  limit?: number;
  offset?: number;
  mode: "semantic" | "list";
}

/**
 * Windowed usefulness analytics from `GET /api/memory/usefulness`
 * (memory-retrieval-v2 Phase 1). Mirrors `UsefulnessStats` in
 * `src/be/memory/usefulness-stats.ts`. Older API servers don't expose this
 * route; the client returns `null` on any non-2xx so the /memory page hides
 * the Usefulness panel rather than erroring.
 */
export interface MemoryUsefulnessStats {
  windowDays: number;
  threshold: number;
  /** ISO cutoff — rows strictly newer than this are inside the window. */
  cutoff: string;
  volume: {
    retrievals: number;
    distinctMemories: number;
    retrievalGroups: number;
    byEventType: { search: number; get: number };
  };
  byArm: {
    /** 'vec' | 'fts' | 'hybrid' | 'fallback' ('graph' after DES-639a); null = pre-provenance legacy rows. */
    retrievalSource: string | null;
    retrievals: number;
    distinctMemories: number;
    citedRetrievals: number;
    /** citedRetrievals / retrievals — in [0, 1]. */
    citationRate: number;
  }[];
  citationBySource: {
    source: string;
    ratings: number;
    positive: number;
    /** positive / ratings — a true rate in [0, 1]. */
    citationRate: number;
    /** AVG(signal) over the window's implicit-citation ratings — in [-1, 1]. */
    avgSignal: number;
  }[];
  posterior: {
    totalMemories: number;
    movedFromPrior: number;
    avgPosteriorMean: number | null;
    avgPosteriorMeanMoved: number | null;
    aboveThreshold: number;
  };
  sanity: {
    totalRetrievalRows: number;
    totalRatingRows: number;
    ratingsBySource: { source: string; count: number }[];
  };
}

// ─── /status (Phase 1: cloud personalization) ──────────────────────────────

export type SetupMilestoneState = "unverified" | "configured" | "verified";

export type MilestoneId =
  | "harness"
  | "embeddings"
  | "slack"
  | "github"
  | "linear"
  | "jira"
  | "gsc"
  | "agentmail"
  | "agentfs"
  | "workers"
  | "first_task";

export interface SetupMilestone {
  id: MilestoneId;
  label: string;
  state: SetupMilestoneState;
  hint?: string;
  action_url?: string;
  /**
   * Phase 1.5: only the `harness` milestone populates this. The UI uses
   * it directly (no hint-string regex). Undefined when HARNESS_PROVIDER
   * is unset or unknown.
   */
  provider?: ProviderName;
}

export interface StatusIdentity {
  name: string;
  logo_url: string | null;
  brand_color: string | null;
  is_cloud: boolean;
  marketing_url: string | null;
  hide_cloud_promo: boolean;
  /** Stable org/tenant identifier (set via `SWARM_ORG_ID`); null on self-host. */
  org_id: string | null;
  /** The swarm's public dashboard URL (`APP_URL`, else `DASHBOARD_URL`). Null when unset, absent on older APIs. */
  dashboard_url?: string | null;
}

/** Effective telemetry opt-out state (`ANONYMIZED_TELEMETRY`) as reported by the API. */
export interface StatusTelemetry {
  enabled: boolean;
}

/** Counts behind the feedback pop-up triggers (`/status` `instance`). */
export interface StatusInstance {
  /** Oldest agent registration; the install-age anchor when telemetry is off. */
  first_seen_at: string | null;
  tasks_completed: number;
  tasks_failed: number;
  workflow_runs_completed: number;
}

export interface FeedbackInput {
  submission_id: string;
  user_id: string;
  /** Left out when telemetry is off: such an install has no ID to send. */
  install_id?: string;
  installed_at?: string | null;
  /** Left out when telemetry is off, unless the user opts to include it. */
  org_name?: string;
  swarm_version: string;
  name?: string;
  email?: string;
  newsletter_consent: boolean;
  /** 0-10 with `scale: "0-10"`; older clients sent 1-5 with no scale. */
  nps?: number;
  scale?: "0-10";
  message?: string;
  submitted_at: string;
  /** Company profile answers (`lib/company-profile.ts` values). Older proxies drop them. */
  user_function?: UserFunction;
  team_size?: TeamSize;
  use_case?: UseCase;
  acquisition_source?: AcquisitionSource;
  /** What the person works on. Max 500 characters. */
  working_on?: string;
  /** The Slack Connect invite moment that sent this submission. */
  moment?: SlackConnectMoment;
}

/** When the Slack Connect invite shows in the notification bell. */
export type SlackConnectMoment = "task_failed" | "first_workflow" | "default";

/** Body of `POST /api/used-by`. */
export type ImprovementStatus = "pending_approval" | "sending" | "sent" | "failed" | "discarded";

/** A product improvement for desplega. Agents draft; only a person approves and sends. */
export interface Improvement {
  id: string;
  text: string;
  email: string | null;
  status: ImprovementStatus;
  source: "mcp" | "api" | "ui";
  requestedByAgentId: string | null;
  /** A user id or `operator`, from the approver's credential. */
  approvedBy: string | null;
  approvedAt: string | null;
  sentAt: string | null;
  proxyStatus: number | null;
  proxyId: string | null;
  proxyError: string | null;
  createdAt: string;
  updatedAt: string;
  /** Install-specific substrings to warn the approver about (pending and failed rows). */
  leakHints?: string[];
}

export interface ImprovementsResponse {
  enabled: boolean;
  improvements: Improvement[];
}

export interface SubmitImprovementInput {
  text: string;
  /** Required with `sendNow` (the API answers 400 without it). */
  email?: string;
  sendNow?: boolean;
  source?: "ui" | "api";
}

export interface UsedByConsentInput {
  granted: boolean;
  /** Required when `granted` is true (the API answers 400 without it). */
  contactEmail?: string;
  contactFunction?: UserFunction;
  /** Max 280 characters. A person reviews it before anything is public. */
  quote?: string;
}

/** Where `POST /api/telemetry/enable` was called from (`telemetry.enabled.via`). */
export type TelemetryEnableVia = "banner" | "settings" | "benchmark";

export interface StatusActivity {
  agents_online: number;
  leads_online: number;
  /** Leads with status idle or busy (not the heartbeat). Absent on servers that predate it. */
  leads_ready?: number;
  recent_tasks_count: number;
}

/** Comb, the agent-fs review space in the dashboard (`/file`). */
export interface StatusComb {
  /** Files is on: `AGENT_FS_API_URL` is set and `COMB_ENABLED` is not `false`. */
  enabled: boolean;
  /** What is missing while Files is off. Null when on. Absent on older APIs. */
  reason?: string | null;
  /** Browser-facing agent-fs URL (`AGENT_FS_PUBLIC_URL`, else the API's `/agentfs` proxy). */
  api_url: string | null;
  /** agent-fs live UI host, for "Open in agent-fs" links. */
  live_url: string;
  /** The swarm's shared agent-fs org and drive. */
  org_id: string | null;
  drive_id: string | null;
  /**
   * agent-fs user id of the swarm service account, which writes the
   * "[comb:sent ...]" replies. Null when unknown. Absent on older APIs.
   */
  service_user_id?: string | null;
  /** The API supports sending review batches as follow-ups. */
  review_follow_ups?: boolean;
}

/**
 * `GET /api/fs/me`: the current swarm user's agent-fs account. The dashboard
 * takes the identity of a minted key from here, because a minted key is
 * scoped to the shared org.
 */
export interface FsMeResponse {
  status: "ready" | "pending" | "off" | "unsupported";
  agentFsUserId?: string;
  email?: string;
  displayName?: string;
  orgId?: string;
  driveId?: string;
  reason?: string;
}

/** `POST /api/fs/keys`: a named agent-fs key for this browser, returned once. */
export interface MintedFsKey {
  apiKey: string;
  keyId: string;
  label: string;
  agentFsUserId: string;
  orgId: string;
  driveId: string;
}

/** Why "Send to swarm" left a comment out (`POST /api/comb/review-batches`). */
export type CombSkipReason = "not-found" | "reply" | "resolved" | "already-sent";

export interface CombSkippedComment {
  id: string;
  reason: CombSkipReason;
  /** The task an "already-sent" comment went to, when known. */
  taskId?: string;
}

/** A comment of an earlier send whose missing "sent" reply this send posted. */
export interface CombRepairedComment {
  id: string;
  taskId: string;
}

export interface CombReviewBatchInput {
  parentTaskId?: string;
  orgId: string;
  driveId: string;
  /** agent-fs root comment ids, 1 to 50. */
  commentIds: string[];
  /** The file or folder the batch is sent from ("/docs/a.md", "/docs/"). */
  scopePath: string;
  /** A note for the lead about the whole batch, at most `COMB_NOTE_MAX` characters. */
  note?: string;
}

export interface CombReviewBatchResult {
  /** The new task. Null when the send only posted missing "sent" replies again (HTTP 200). */
  taskId: string | null;
  sent: string[];
  skipped: CombSkippedComment[];
  repaired: CombRepairedComment[];
  /**
   * With a new task only: `online` (a lead got it), `offline` (every lead is
   * offline), or `none` (no lead, so it waits in the pool). Absent on older servers.
   */
  lead?: "online" | "offline" | "none";
}

export interface StatusAgentFs {
  configured: boolean;
  base_url: string | null;
  provider_id: string;
  capabilities: Record<string, unknown>;
  /** Absent when the dashboard talks to an API that predates Comb. */
  comb?: StatusComb;
}

export interface StatusAutomation {
  id: string;
  name: string;
  kind: "schedule" | "workflow";
  state: "running" | "needs_setup";
  missing: {
    params: string[];
    integrations: string[];
  };
  fixes: Array<
    { type: "param"; key: string; url: string } | { type: "integration"; key: string; url: string }
  >;
  fixUrl: string;
}

/**
 * Phase 2: Aggregate health rolled up server-side from the setup milestones.
 * Drives the always-on header badge color.
 */
export type StatusHealth = "ok" | "degraded" | "broken";

export interface StatusResponse {
  identity: StatusIdentity;
  setup: SetupMilestone[];
  activity: StatusActivity;
  agent_fs: StatusAgentFs;
  /**
   * Added in v1.142.0 (#1330). Absent when the dashboard talks to an older API,
   * so every consumer must treat it as optional.
   */
  automations?: StatusAutomation[];
  /** Phase 2: rolled-up health for the always-on header badge. */
  health: StatusHealth;
  /** Absent when the dashboard talks to an older API; treat absence as enabled. */
  telemetry?: StatusTelemetry;
  /** Absent on APIs without runtime pools; treat absence as disabled. */
  runtime_pools?: { enabled: boolean };
  /** Absent on servers that predate it. */
  instance?: StatusInstance;
  /** The GitHub web base (`GITHUB_URL`). Absent on servers that predate it; treat absence as github.com. */
  github?: { web_url: string; enterprise: boolean };
}

export interface TestConnectionResponse {
  ok: boolean;
  error?: string;
  latency_ms: number;
}

// ─── Pages (DB-backed artifacts) ──────────────────────────────────────────────

export type PageContentType = "text/html" | "application/json";
export type PageAuthMode = "public" | "authed" | "password";

/**
 * Response shape from `GET /p/:id.json` — current head state of a page (no
 * version history). Mirrors `pages-public.ts` JSON response. `passwordHash`
 * and `agentId` are intentionally NOT exposed by the server.
 */
export interface PageMetadata {
  id: string;
  version: number;
  title: string;
  description: string | null;
  contentType: PageContentType;
  authMode: PageAuthMode;
  body: string;
}

/** Body of `POST /api/pages/:id/feedback`, as collected by the in-page feedback overlay. */
export interface PageFeedbackPayload {
  pageUrl?: string;
  note?: string;
  comments: Array<{
    selector: string;
    comment: string;
    tagName?: string;
    text?: string;
    html?: string;
  }>;
  /** Session-panel context key, `task:ui:page:<id or slug>:<uuid>`. */
  contextKey?: string;
  requestedByUserId?: string;
}

export interface PageFeedbackResult {
  taskId: string;
  status: string;
  agentId: string | null;
  task_url: string;
}

/**
 * Public view-count payload — the page-public JSON path doesn't expose
 * `viewCount` (it would imply re-rendering every time view_count changes,
 * which would defeat any caching downstream). Listing and detail endpoints
 * do expose it.
 */

/**
 * Row shape returned by `GET /api/pages` (authed listing endpoint). Server
 * decorates each row with `app_url` + `api_url`. Unlike `PageMetadata` this
 * one exposes `agentId` (the listing is bearer-gated, so the creator is
 * visible) — used by the SPA's `/pages` page for the "My pages only" toggle.
 */
/** `GET /api/link-preview`: `ok: false` when the page could not be read. */
export interface LinkPreview {
  url: string;
  ok: boolean;
  title: string | null;
  description: string | null;
  image: string | null;
  siteName: string | null;
}

/** One answer of `POST /api/vcs/link-states`. `unknown`: no token, no support, or a failed read. */
export interface VcsLinkState {
  kind: "pull" | "issue" | "unknown";
  state: "open" | "draft" | "merged" | "closed" | "unknown";
  /** Set for an open or draft PR/MR. */
  ci: "pending" | "pass" | "fail" | "none" | "unknown";
}

export interface PageListItem {
  id: string;
  key: string;
  agentId: string;
  slug: string;
  title: string;
  description?: string;
  contentType: PageContentType;
  authMode: PageAuthMode;
  body: string;
  needsCredentials?: string[];
  viewCount: number;
  createdAt: string;
  updatedAt: string;
  app_url: string;
  api_url: string;
  favorite?: boolean;
  /** Set when an extension installed the page. */
  managedBy?: ManagedBy;
}

export interface PagesListResponse {
  pages: PageListItem[];
  total: number;
}

// ─── Cross-entity asset namespaces ─────────────────────────────────────────

export type AssetEntityType = "task" | "workflow" | "schedule" | "page" | "file";

export interface AssetProviderRef {
  providerId: string;
  orgId?: string;
  driveId?: string;
  providerKey: string;
}

export interface AssetSummary {
  entityType: AssetEntityType;
  id: string;
  key: string;
  label: string;
  updatedAt: string;
  providerRef?: AssetProviderRef;
}

export interface AssetKeyMapping {
  id: string;
  providerId: string;
  providerOrgId?: string;
  providerDriveId?: string;
  providerKey: string;
  key: string;
  sourceEntityType?: "task-attachment" | "external";
  sourceEntityId?: string;
  createdAt: string;
  updatedAt: string;
  createdBy?: string;
  updatedBy?: string;
}

export interface AssetKeyAuditIssue {
  severity: "fatal" | "warning";
  code:
    | "missing-key"
    | "noncanonical-key"
    | "unknown-personal-user"
    | "missing-provider-mapping"
    | "provider-mapping-drift";
  entityType: AssetEntityType;
  entityId: string;
  message: string;
}

export interface AssetKeyAuditResult {
  ok: boolean;
  structuralValid: boolean;
  checked: number;
  fatalCount: number;
  warningCount: number;
  issues: AssetKeyAuditIssue[];
}

export type MetricVisualization = "stat" | "table" | "bar" | "line" | "multi-bar" | "multi-line";
export type MetricFormat = "number" | "integer" | "currency" | "percent" | "duration";
export type MetricParam = string | number | boolean | null;
export type MetricVariableType = "text" | "number" | "select";

export interface MetricVariable {
  key: string;
  label?: string;
  type?: MetricVariableType;
  defaultValue?: MetricParam;
  options?: Array<{
    label: string;
    value: MetricParam;
  }>;
  optionsQuery?: {
    sql: string;
    valueKey: string;
    labelKey?: string;
  };
}

export interface MetricVizColumn {
  key: string;
  label?: string;
  format?: MetricFormat;
}

export interface MetricWidget {
  id: string;
  title: string;
  description?: string;
  query: {
    sql: string;
    params?: Array<string | number | boolean | null>;
    maxRows?: number;
  };
  viz: {
    type: MetricVisualization;
    x?: string;
    y?: string;
    series?: string[];
    label?: string;
    value?: string;
    columns?: MetricVizColumn[];
    format?: MetricFormat;
  };
  colSpan?: number;
  rowSpan?: number;
}

export interface MetricDefinition {
  version: 1;
  widgets: MetricWidget[];
  variables?: MetricVariable[];
  layout?: {
    columns?: number;
  };
  refreshSeconds?: number;
}

export interface Metric {
  id: string;
  agentId: string;
  slug: string;
  title: string;
  description?: string;
  definition: MetricDefinition;
  createdAt: string;
  updatedAt: string;
}

export type MetricListItem = Omit<Metric, "definition"> & { definition?: MetricDefinition };

export interface MetricsListResponse {
  metrics: MetricListItem[];
  total: number;
  limit: number;
  offset: number;
}

export interface MetricRunResult {
  metric: Metric;
  variables?: Record<string, MetricParam>;
  widgets: Array<{
    widget: MetricWidget;
    result: {
      columns: string[];
      rows: Record<string, unknown>[];
      elapsed: number;
      total: number;
      truncated: boolean;
      maxRows: number;
    };
  }>;
  /** First widget result, kept for older callers during rollout. */
  result: {
    columns: string[];
    rows: Record<string, unknown>[];
    elapsed: number;
    total: number;
    truncated: boolean;
    maxRows: number;
  };
}

export interface MetricSaveInput {
  slug?: string;
  title: string;
  description?: string | null;
  definition: MetricDefinition;
}

export interface MetricSaveResponse {
  id: string;
  version: number;
}

/**
 * Lightweight swarm-wide counts from `GET /api/metrics` (API >= the
 * generic-metrics release). Pure `COUNT(*)` aggregates — no cost/usage data.
 * Older API servers don't expose this route; the client returns `null` for a
 * 404 so consumers hide the indicators rather than erroring.
 */
export interface SwarmMetrics {
  tasks: { total: number; by_status: Record<string, number> };
  agents: { total: number; by_status: Record<string, number> };
  workflows: { total: number; enabled: number };
  pages: { total: number };
  sessions: { active: number };
  skills: { total: number };
}

// ─── Swarm apps (spike) ─────────────────────────────────────────────────────
// Mirrors the frozen `AppDefinition` contract served by `/api/apps/*`.

export type AppColumnKind = "string" | "number" | "boolean" | "date" | "enum" | "json" | "ref";

export type JsonDef = Record<string, unknown> | unknown[];

export interface AppColumnDef {
  kind: AppColumnKind;
  required?: boolean;
  enum?: string[];
  index?: boolean;
  default?: string | number | boolean | JsonDef;
  /** `ref` only: a model of the same app, or `swarm:task`. The value is a row (or task) id. */
  to?: string;
  onDelete?: "restrict" | "nullify";
}

export interface AppModelDef {
  columns: Record<string, AppColumnDef>;
}

/**
 * A named query filter value: a literal, or `{ "$param": "<name>" }` — a route
 * param resolved server-side at query time (see `AppPageDef.params`).
 */
export type AppQueryFilterValue = string | number | boolean | { $param: string };

export interface AppQueryDef {
  model: string;
  filter?: Record<string, AppQueryFilterValue>;
  sort?: { column: string; dir: "asc" | "desc" };
  limit?: number;
}

/**
 * A named custom action of an app definition, invoked from the runtime via the
 * `app.action` json-render action (`POST /api/apps/:id/actions/:name`).
 */
export type AppActionDef =
  | { kind: "script"; scriptId: string; args?: Record<string, unknown> }
  | { kind: "task"; prompt: string; agentId?: string };

/** Route param declared by a page; URL strings are coerced to `kind`. */
export interface AppPageParamDef {
  kind?: "string" | "number" | "boolean";
  required?: boolean;
}

/**
 * One page of an app — a json-render spec (`root` + `elements`) plus the route
 * params it reads. Rendered at `/apps/:id/p/<name>`.
 */
export interface AppPageDef {
  root: string;
  elements: Record<string, unknown>;
  /** Display title (breadcrumb / header); defaults to the page name. */
  title?: string;
  params?: Record<string, AppPageParamDef>;
  /** Sidebar layout: a catalog icon name shown next to the page in the sidebar. */
  icon?: string;
  /** Sidebar layout: one line under the title in the sticky page header. */
  description?: string;
  /** Sidebar layout: element key rendered in the sticky header's actions slot. */
  headerActions?: string;
  /** Sidebar layout: element key pinned to the bottom of the sidebar (desktop). */
  sidebarFooter?: string;
  /** Sidebar layout: `false` leaves the page out of the sidebar. */
  nav?: boolean;
  /** Page-local state: initial values, read and written at `/local/<name>`. */
  state?: Record<string, unknown>;
}

/** One declared prop of a reusable element (`definition.elements.<name>`). */
export interface AppElementPropDef {
  kind: AppColumnKind;
  required?: boolean;
  enum?: string[];
  default?: string | number | boolean;
}

/**
 * A reusable element: a json-render subtree (`root` + `elements`) referenced
 * from a page — or, when `export` is set, from another app — through an
 * `ElementRef` node. `pure` elements render only from their declared `props`;
 * `bound` elements additionally read their OWN app's queries and actions,
 * which the client assembler rewrites to `/refs/<definingAppId>/…` when the
 * element is borrowed (see `@/lib/json-render/assemble`).
 */
export interface AppElementDef {
  mode: "pure" | "bound";
  export?: boolean;
  props?: Record<string, AppElementPropDef>;
  root: string;
  elements: Record<string, unknown>;
}

/**
 * One declared per-viewer preference. The SCHEMA is versioned with the app
 * definition; the VALUES live outside it (per app × user), which is what makes
 * a definition rollback leave a viewer's preferences intact.
 *
 * No `required`: every field must be total through `default` or read as null.
 */
export interface AppUserConfigField {
  kind: AppColumnKind;
  default?: string | number | boolean;
  enum?: string[];
  label?: string;
}

/** A stored userConfig value — `null` means "unset, and no declared default". */
export type AppUserConfigValue = string | number | boolean | null;

/**
 * `GET|PUT /api/apps/:id/user-config`. `values` is the server's tolerant merge
 * of the stored row against the CURRENT schema: unknown fields dropped,
 * nonconforming ones replaced by their default (or null). An app with no
 * declared `userConfig` answers `{ values: {}, schema: {} }`.
 */
export interface AppUserConfigResponse {
  values: Record<string, AppUserConfigValue>;
  schema: Record<string, AppUserConfigField>;
}

export interface AppDefinition {
  models: Record<string, AppModelDef>;
  queries?: Record<string, AppQueryDef>;
  actions?: Record<string, AppActionDef>;
  /** Reusable element subtrees, referenced by `ElementRef` nodes. */
  elements?: Record<string, AppElementDef>;
  /**
   * The canonical multi-page form (server-normalized on every write): named
   * json-render specs plus the page a bare `/apps/:id` renders.
   */
  pages?: Record<string, AppPageDef>;
  defaultPage?: string;
  /** Per-viewer preference SCHEMA; the values live outside the definition. */
  userConfig?: Record<string, AppUserConfigField>;
  /**
   * Preset theme id for the app's rendered surface (see `@/lib/themes`).
   * Unknown ids fall back to inheriting the dashboard theme; a viewer's
   * reserved `$theme` user-config value overrides it per-user.
   */
  theme?: string;
  /** Icon on the dashboard Apps page. Missing or unrecognized falls back to a generic icon. */
  icon?: AppIcon;
  /** Name that the dashboard shows instead of the app name (see `appTitle`). */
  title?: string;
  /** `sidebar` renders the app shell: page sidebar plus sticky page header. */
  layout?: "sidebar";
  /** App-wide state: initial values, read and written at `/app/<name>` from every page. */
  state?: Record<string, unknown>;
}

/**
 * `POST /api/apps/:id/actions/:name` response. One loose shape covering both
 * action kinds: script runs answer with `result`/`stdout`/`durationMs`, task
 * actions answer with `taskId` + the freshly created task's `status`.
 */
export interface AppActionResponse {
  ok: boolean;
  result?: unknown;
  stdout?: string;
  error?: string;
  durationMs?: number;
  taskId?: string;
  status?: AgentTaskStatus;
}

export interface AppListItem {
  id: string;
  name: string;
  description?: string | null;
  /** Projected from `definition.icon`. Missing or unrecognized falls back to a generic icon. */
  icon?: AppIcon | null;
  /** Projected from `definition.title`. Set on the list, not on the detail. */
  title?: string;
  createdAt: string;
  updatedAt: string;
  /** Whether the viewer starred the app. Set on the list, not on the detail. */
  favorite?: boolean;
}

export interface AppDetail extends AppListItem {
  definition: AppDefinition;
  /** Set when an extension installed the app. Set on the detail, not on the list. */
  managedBy?: ManagedBy;
}

/** A row from `app/<appId>/<model>/row/<rowId>`. */
export type AppRow = Record<string, unknown> & {
  id: string;
  createdAt: string;
  updatedAt: string;
};

// ─── Onboarding (GET/PUT /api/onboarding) ────────────────────────────────────
// Contract: thoughts/taras/plans-yolo/2026-09-24-ui-onboarding.md § API contract.

export type OnboardingStepId =
  | "connect"
  | "name"
  | "source"
  | "ai"
  | "agents"
  | "memory"
  | "integrations"
  | "files"
  | "first_task";

export type OnboardingStepStatus = "todo" | "done" | "skipped" | "failed";

export type OnboardingErrorClass =
  | "auth"
  | "network"
  | "timeout"
  | "dimension"
  | "model"
  | "endpoint"
  | "not_enabled"
  | "expired"
  | "unknown";

export type OnboardingAiMethod =
  | "claude_setup_token"
  | "claude_api_key"
  | "codex_device"
  | "codex_cli"
  | "openrouter"
  | "openai_gateway"
  | "deepseek"
  | "devin";

/** The dial level every agent got, or `mixed` (different levels or a custom model). */
export type OnboardingAgentsMethod = "cheap" | "optimal" | "max" | "mixed";

export type OnboardingMemoryPreset =
  | "openai"
  | "openrouter"
  | "vercel"
  | "azure"
  | "custom"
  | "existing";

/**
 * Where the embeddings endpoint runs: `local` (the server or its private
 * network), the hosted preset whose host it calls, or `custom`.
 */
export type OnboardingMemoryProvider =
  | "local"
  | "openai"
  | "openrouter"
  | "vercel"
  | "azure"
  | "custom";

export type OnboardingIntegrationMethod =
  | "slack"
  | "github"
  | "gitlab"
  | "bitbucket"
  | "linear_oauth"
  | "jira_oauth";

export interface OnboardingStepState {
  status: OnboardingStepStatus;
  at: string | null;
  method: string | null;
  errorClass: OnboardingErrorClass | null;
}

export interface OnboardingState {
  version: 1;
  startedAt: string;
  currentStep: OnboardingStepId;
  minimizedAt: string | null;
  dismissedAt: string | null;
  completedAt: string | null;
  autoCompleted: boolean;
  firstTaskId: string | null;
  steps: Record<OnboardingStepId, OnboardingStepState>;
}

export interface OnboardingProviderSignal {
  provider: ProviderName;
  state: "unverified" | "configured" | "verified";
  workers: number;
  verifiedWorkers: number;
  /** The latest live test failed: its error. */
  error?: string | null;
  /** The latest live test passed, but some pool keys failed: names them. */
  warning?: string | null;
}

export interface OnboardingSignals {
  providers: OnboardingProviderSignal[];
  embeddings: {
    configured: boolean;
    dimensions: number;
    /** The model memory search uses. Null while off, absent on an older API. */
    model?: string | null;
    /** The endpoint runs on the server or its private network. Absent on an older API. */
    local?: boolean;
    /** Where the endpoint runs, from its host. Null while off, absent on an older API. */
    provider?: OnboardingMemoryProvider | null;
    /**
     * The local setup of the deployment (its environment), also while a stored
     * hosted setup replaces it. Null without one, absent on an older API.
     */
    localDefault?: { model: string } | null;
  };
  integrations: {
    slack: boolean;
    github: boolean;
    gitlab: boolean;
    bitbucket: boolean;
    linear: boolean;
    jira: boolean;
  };
  agents: { leadsOnline: number; workersOnline: number };
  firstTask: { id: string; status: string } | null;
  /** The Files step applies (Comb is on). Absent on an API from before the step. */
  files?: { enabled: boolean };
}

export interface OnboardingResponse {
  state: OnboardingState;
  signals: OnboardingSignals;
}

export type OnboardingAction =
  | { action: "view"; step: OnboardingStepId }
  | { action: "complete"; step: "connect"; method: "api_key" }
  | { action: "complete"; step: "name"; method: "custom_name" | "default_name" }
  | { action: "complete"; step: "source"; method: AcquisitionSource }
  | { action: "complete"; step: "ai"; method: OnboardingAiMethod }
  | { action: "complete"; step: "agents"; method: OnboardingAgentsMethod }
  | { action: "complete"; step: "integrations"; method: OnboardingIntegrationMethod }
  | { action: "complete"; step: "files"; method: "created" | "connected" }
  | { action: "skip"; step: Exclude<OnboardingStepId, "connect"> }
  | { action: "fail"; step: OnboardingStepId; errorClass: OnboardingErrorClass }
  | { action: "first_task"; taskId: string; method: "suggestion" | "free_form" }
  | { action: "minimize" }
  | { action: "resume" }
  | { action: "dismiss" };

export interface OnboardingMemoryTestRequest {
  preset: OnboardingMemoryPreset;
  baseUrl?: string;
  model?: string;
  apiKey?: string;
  reuseKey?: "OPENAI_API_KEY" | "OPENROUTER_API_KEY";
  /**
   * With preset `existing`: test the deployment's own setup, and when it
   * works, delete the stored embeddings config so it applies again.
   */
  restoreDefault?: boolean;
}

export interface OnboardingMemoryTestResponse {
  ok: boolean;
  dimensions?: number;
  latencyMs: number;
  error?: string;
  errorClass?: OnboardingErrorClass;
}

export interface CodexDeviceStartResponse {
  flowId: string;
  userCode: string;
  verificationUrl: string;
  intervalSeconds: number;
  expiresAt: string;
}

export interface CodexDevicePollResponse {
  status: "pending" | "complete" | "failed" | "expired";
  slot?: number;
  error?: string;
}

// ─── Credential pool keys (`/api/config/pool-keys`) ─────────────────────────

/** From the global `api_key_status` row of the key (same `keyType` and `keySuffix`). */
export type PoolKeyStatus = "ok" | "rejected" | "rate_limited" | "spend_capped" | "unchecked";

/** A provider spend limit a key hit (OpenRouter key limit, out of credits). */
export interface SpendCap {
  limitUsd: number | null;
  spendUsd: number | null;
  /** Null when the provider names no reset: the key stays benched until edited. */
  resetsAt: string | null;
}

/** One key of a stored credential pool. Only the suffix leaves the server. */
export interface PoolKey {
  /** Position in the stored pool, 0-based. */
  index: number;
  /** The last 5 characters, the same as `api_key_status.keySuffix`. */
  suffix: string;
  status: PoolKeyStatus;
  /** The last validation error when `rejected`, else null. */
  error: string | null;
  checkedAt: string | null;
  rateLimitedUntil: string | null;
  /** Set with `spend_capped`. Absent on an older API. */
  spendCap?: SpendCap | null;
  /** When the provider stops accepting the key. Absent on an older API. */
  expiresAt?: string | null;
}

export interface PoolKeysResponse {
  /** The env var name. */
  key: string;
  /** `stored`: a global swarm_config row. `env`: the deployment env only. */
  source: "stored" | "env" | "none";
  /** True when `source` is `env`: change the keys in the deployment env. */
  readOnly: boolean;
  keys: PoolKey[];
}

export type PoolKeyCheckResult = "verified" | "rejected" | "not_tested";

/** The instant check of one new key in `POST /api/config/pool-keys`. */
export interface PoolKeyCheck {
  suffix: string;
  result: PoolKeyCheckResult;
  httpStatus: number | null;
  /** Short and scrubbed. Never contains the key. */
  error: string | null;
}

export interface PoolKeysAddResponse extends PoolKeysResponse {
  checks: PoolKeyCheck[];
}

// ─── Codex ChatGPT accounts (`/api/codex-oauth/accounts`) ───────────────────

export type CodexAccountStatus = "ok" | "needs_login" | "unchecked";

export interface CodexAccount {
  /** 0 for the legacy `codex_oauth` row when no `codex_oauth_0` exists. */
  slot: number;
  /** `codex_oauth_<n>` or `codex_oauth`. */
  configKey: string;
  legacy: boolean;
  suffix: string | null;
  plan: string | null;
  email: string | null;
  status: CodexAccountStatus;
}

export interface CodexAccountsResponse {
  /** Sorted by slot. */
  accounts: CodexAccount[];
}

// ─── Antigravity Google OAuth (`/api/antigravity-oauth/*`) ──────────────────

export interface AntigravityAuthStartResponse {
  flowId: string;
  authorizationUrl: string;
  expiresAt: string;
  mode: "cli" | "direct";
}

export interface AntigravityAuthCompleteResponse {
  status: "complete" | "failed" | "expired" | "select_plan";
  plans?: string[];
  slot?: number;
  email?: string | null;
  error?: string;
}

// ─── Grok Build browser sign-in (`/api/grok-build/auth`) ────────────────────

export interface GrokBuildAuthStartResponse {
  flowId: string;
  authorizationUrl: string;
  expiresAt: string;
}

export interface GrokBuildAuthStatusResponse {
  status: "pending" | "complete" | "failed" | "expired" | "cancelled";
  email: string | null;
  keyExpiresAt: string | null;
  error: string | null;
}

export type AntigravityAccountStatus = "ok" | "needs_login" | "unchecked";

export interface AntigravityAccount {
  slot: number;
  configKey: string;
  suffix: string | null;
  email: string | null;
  authMethod: "consumer" | "enterprise" | "gcp" | null;
  tier: string | null;
  status: AntigravityAccountStatus;
}

export interface AntigravityAccountsResponse {
  accounts: AntigravityAccount[];
}

// ─── Fleet benchmark (`GET /api/fleet-benchmark`) ───────────────────────────

export type FleetBenchmarkState =
  | "ready"
  | "telemetry_off"
  | "no_org_name"
  | "not_enough_tasks"
  | "unavailable";
export type FleetBucket = "1" | "2-5" | "6+";
export type FleetBand = "top_10" | "top_25" | "above_median" | "below_median" | "bottom_25";

export interface FleetComparison {
  key: "tasksPerWeek" | "taskSuccessRate";
  value: number;
  p50: number;
  band: FleetBand;
  peers: FleetBucket | "all";
  installs: number;
}

/** The proxy's peer group for a `full` benchmark: swarms with the same team size and use case. */
export interface FleetPeerGroup {
  teamSize: string | null;
  useCase: string | null;
  orgs: number;
}

export interface FleetBenchmarkResponse {
  state: FleetBenchmarkState;
  /** `full` once the org website, team size and use case are all set. Older APIs omit it. */
  level?: "basic" | "full";
  /** Set at `full` level; null when the proxy falls back to the whole fleet. Older APIs omit it. */
  peerGroup?: FleetPeerGroup | null;
  /** This swarm's own numbers. Also set in the `telemetry_off` state (no proxy call). */
  local: {
    tasksPerWeek: number;
    taskSuccessRate: number | null;
    finishedTasks: number;
    agents: number;
    bucket: FleetBucket | null;
  } | null;
  minFinishedTasks: number;
  generatedAt: string | null;
  comparisons: FleetComparison[];
}

// ─── Automation savings (GET /api/savings/jobs) ─────────────────────────────

export type SavingsTier = "smol" | "regular" | "smart" | "ultra";

/** An 80% range: p10 and p90 around the p50 point estimate. */
export interface SavingsBand {
  p10: number;
  p50: number;
  p90: number;
}

/** One workflow or one script (by name; scripts of one name share a row across scopes). */
export type SavingsTarget = { workflowId: string } | { scriptName: string };

export interface SavingsJobRow {
  /**
   * `script-scheduled`: a schedule targets the script, priced as a standalone
   * agent task. `script-agent-invoked`: priced as the extra turns it adds to
   * the calling agent's session.
   */
  kind: "workflow" | "script-scheduled" | "script-agent-invoked";
  /** Set on workflow rows. */
  workflowId?: string;
  /** Set on script rows. */
  scriptName?: string;
  name: string;
  basis: "modelled";
  /** True when only the runs with a downstream effect count (an event router). */
  enabledOnlyRule: boolean;
  runs: number;
  substitutedRuns: number;
  effectRuns: number;
  enabledOnlyRuns: number;
  capApplied: boolean;
  opsPerRun: number;
  /** Measured spend of every run in the window. */
  measuredUsd: number;
  /** LLM spend estimated from tokens and output size, not measured; 0 when recorded. */
  estimatedLlmUsd: number;
  /**
   * Scaled estimate: `(measuredUsd + estimatedLlmUsd) * substitutedRuns / runs`,
   * the cost the saving subtracts.
   */
  actualUsd: number;
  agentOnlyUsd: SavingsBand;
  savingUsd: SavingsBand;
  /** Scaled estimate like `actualUsd`. */
  actualHours: number;
  agentOnlyHours: SavingsBand;
  hoursSaved: SavingsBand;
  agentOnlyUsdPerRun: number;
}

export interface SavingsTotals {
  runs: number;
  substitutedRuns: number;
  enabledOnlyRuns: number;
  measuredUsd: number;
  /** LLM spend estimated from tokens and output size, not measured. */
  estimatedLlmUsd: number;
  actualUsd: number;
  agentOnlyUsd: SavingsBand;
  savingUsd: SavingsBand;
  actualHours: number;
  hoursSaved: SavingsBand;
}

export interface SavingsJobsResponse {
  window: { start: string; end: string; days: number };
  tier: SavingsTier;
  calibrationModel: string;
  calibratedAt: string;
  calibrationSource: "shipped" | "deployment";
  /** Newest rollup time of the window; null before the first rollup. */
  computedAt: string | null;
  valid: boolean;
  reason: "not-computed" | "no-runs" | null;
  rows: SavingsJobRow[];
  total: SavingsTotals | null;
  /** With `components=true`: what the workflow's runs caused, each priced as on its own row. */
  components?: SavingsComponent[];
  /** With `components=true`: own runs plus every component. Never part of a list or fleet total. */
  withComponents?: SavingsTotals | null;
}

/** A child workflow, nested script or unowned tasks below a workflow's runs. */
export interface SavingsComponent {
  kind: "workflow" | "script" | "task";
  workflowId?: string;
  scriptName?: string;
  name: string;
  linkKind: "sub-workflow" | "step-workflow" | "step-script" | "step-task" | "descendant-task";
  /** 1 for a direct child. */
  depth: number;
  /** Runs (tasks for a task component) in this tree; fractional below the first level. */
  runs: number;
  actualUsd: number;
  agentOnlyUsd: SavingsBand;
  savingUsd: SavingsBand;
  hoursSaved: SavingsBand;
  /** Unowned tasks: their spend is already in the workflow's own row. */
  inOwnRow: boolean;
}

/** A schedule's row: the schedule's workflow or script target (runs carry no schedule link), or its measured spend. */
export interface SavingsScheduleRef {
  scheduleId: string;
  scheduleName: string;
  scheduleEnabled: boolean;
}

/** The target job's whole row, shared with any other schedule of the same target. */
export type SavingsTargetRow = SavingsJobRow & SavingsScheduleRef & { scope: "target-job" };

/** An agent-task schedule: what its tasks cost, with no saving to model. */
export interface SavingsMeasuredRow extends SavingsScheduleRef {
  kind: "agent-task-schedule";
  name: string;
  basis: "measured";
  /** Agent tasks the schedule created in the window. */
  runs: number;
  /** Recorded cost of those tasks; a floor, as their reviews and follow-ups are not linked to the schedule. */
  actualUsd: number;
  actualHours: number;
  savingUsd: null;
}

export type SavingsScheduleRow = SavingsTargetRow | SavingsMeasuredRow;

export interface SavingsScheduleResponse extends Omit<SavingsJobsResponse, "rows" | "reason"> {
  /** `target-missing`: the schedule's workflow or script no longer exists. */
  reason: SavingsJobsResponse["reason"] | "target-missing";
  rows: SavingsScheduleRow[];
}

/** GET /api/savings/daily: the p50 saving per UTC day; the points sum to the jobs row's p50. */
export interface SavingsDailyPoint {
  day: string;
  savingUsd: number;
  /** Scaled estimate: the day's measured and estimated spend times the substituted share. */
  actualUsd: number;
  /** The day's measured spend. */
  measuredUsd: number;
  /** The day's LLM spend estimated from tokens and output size, not measured. */
  estimatedLlmUsd: number;
}

export interface SavingsDailyResponse {
  window: { start: string; end: string; days: number };
  tier: SavingsTier;
  calibrationModel: string;
  calibratedAt: string;
  calibrationSource: "shipped" | "deployment";
  computedAt: string | null;
  valid: boolean;
  reason: "not-computed" | "no-runs" | null;
  points: SavingsDailyPoint[];
}

/** One kind of job in the fleet savings summary; p50 values. */
export interface SavingsKindTotals {
  jobs: number;
  runs: number;
  substitutedRuns: number;
  savingUsd: number;
  hoursSaved: number;
}

/** GET /api/savings/summary: every workflow and script, with the fleet band. */
export interface SavingsSummaryResponse {
  window: { start: string; end: string; days: number };
  tier: SavingsTier;
  calibrationModel: string;
  calibratedAt: string;
  calibrationSource: "shipped" | "deployment";
  computedAt: string | null;
  valid: boolean;
  reason: "not-computed" | "no-runs" | null;
  total: SavingsTotals | null;
  byKind: {
    workflows: SavingsKindTotals;
    scheduledScripts: SavingsKindTotals;
    agentInvokedScripts: SavingsKindTotals;
  } | null;
  /** Measured session spend of the whole swarm in the window. */
  fleetLlmUsd: number;
  /** `(fleetLlmUsd + savingUsd.p50) / fleetLlmUsd`; null without spend or a valid total. */
  selfOptimizationRatio: number | null;
  excluded: { enabledOnlyRuns: number } | null;
  assumptions: string[];
}
