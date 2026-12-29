// biome-ignore-all lint/suspicious/noConfusingVoidType: Extension handlers may explicitly return no result.
declare module "swarm-extension" {
  export type CreateTaskOptions = {
    key?: string | undefined;
    agentId?: string | null | undefined;
    creatorAgentId?: string | undefined;
    source?:
      | "chat"
      | "mcp"
      | "slack"
      | "api"
      | "ui"
      | "github"
      | "gitlab"
      | "azure-devops"
      | "bitbucket"
      | "forgejo"
      | "agentmail"
      | "system"
      | "schedule"
      | "workflow"
      | "linear"
      | "jira"
      | "comb"
      | "alert"
      | undefined;
    routingReason?:
      | "skill"
      | "continuity"
      | "overflow"
      | "human_pinned"
      | "reroute_fault"
      | undefined;
    routingSource?: "declared" | "engine_default" | undefined;
    routingNote?: string | undefined;
    taskType?: string | undefined;
    tags?: string[] | undefined;
    priority?: number | undefined;
    dependsOn?: string[] | undefined;
    onDependencyFailed?: "cascade" | "hold" | undefined;
    offeredTo?: string | undefined;
    status?: "draft" | "backlog" | "unassigned" | undefined;
    slackChannelId?: string | undefined;
    slackThreadTs?: string | undefined;
    slackTriggerMessageTs?: string | undefined;
    slackUserId?: string | undefined;
    slackParticipants?:
      | {
          people: {
            slackUserId: string;
            trust: "unknown" | "external" | "internal";
            userId?: string | undefined;
            starter?: boolean | undefined;
            newest?: boolean | undefined;
            asked?: boolean | undefined;
          }[];
          more: number;
        }
      | undefined;
    overrideSlackContext?: boolean | undefined;
    vcsProvider?: "github" | "gitlab" | "azure-devops" | "bitbucket" | "forgejo" | undefined;
    vcsRepo?: string | undefined;
    vcsEventType?: string | undefined;
    vcsNumber?: number | undefined;
    vcsCommentId?: number | undefined;
    vcsAuthor?: string | undefined;
    vcsUrl?: string | undefined;
    vcsInstallationId?: number | undefined;
    vcsNodeId?: string | undefined;
    agentmailInboxId?: string | undefined;
    agentmailMessageId?: string | undefined;
    agentmailThreadId?: string | undefined;
    mentionMessageId?: string | undefined;
    mentionChannelId?: string | undefined;
    dir?: string | undefined;
    parentTaskId?: string | undefined;
    model?: string | undefined;
    modelTier?: "smol" | "regular" | "smart" | "ultra" | undefined;
    effort?: "low" | "medium" | "high" | "xhigh" | "max" | "off" | undefined;
    profile?: string | undefined;
    modelGroup?: string | undefined;
    fallbackHops?:
      | {
          from: string;
          profile: string;
          errorClass:
            | "rate_limit"
            | "model_window"
            | "seat"
            | "credits"
            | "overloaded"
            | "server_error"
            | "auth"
            | "pool_empty";
          at: string;
          skipped?: { profile: string; reason: string }[] | undefined;
          crossHarness?: true | undefined;
        }[]
      | undefined;
    scheduleId?: string | undefined;
    workflowRunId?: string | undefined;
    workflowRunStepId?: string | undefined;
    sourceTaskId?: string | undefined;
    dispatchedByTaskId?: string | undefined;
    outputSchema?: Record<string, unknown> | undefined;
    metadata?: Record<string, unknown> | undefined;
    inheritParentOutputSchema?: boolean | undefined;
    inheritParentRequester?: boolean | undefined;
    inheritParentRoutingAffinity?: boolean | undefined;
    inheritParentFollowUpConfig?: boolean | undefined;
    inheritParentMetadata?: boolean | undefined;
    followUpConfig?:
      | {
          disabled?: boolean | undefined;
          onCompleted?: string | undefined;
          onFailed?: string | undefined;
        }
      | undefined;
    requestedByUserId?: string | undefined;
    contextKey?: string | undefined;
    bypassTrackerContextDedup?: boolean | undefined;
    routingAffinity?:
      | {
          capabilities: string[];
          sourceAgentId?: string | undefined;
          role?: string | undefined;
          harnessProvider?:
            | "codex"
            | "pi"
            | "opencode"
            | "claude"
            | "claude-managed"
            | "grok"
            | "fx"
            | "antigravity"
            | "dsh"
            | "cursor"
            | "amp"
            | "vibe"
            | "devin"
            | "acp"
            | undefined;
          leadOnly?: boolean | undefined;
        }
      | undefined;
  };

  export type AgentTask = {
    id: string;
    key: string;
    agentId: string | null;
    task: string;
    status:
      | "pending"
      | "failed"
      | "draft"
      | "backlog"
      | "unassigned"
      | "offered"
      | "reviewing"
      | "in_progress"
      | "paused"
      | "completed"
      | "cancelled"
      | "superseded"
      | "skipped";
    source:
      | "chat"
      | "mcp"
      | "slack"
      | "api"
      | "ui"
      | "github"
      | "gitlab"
      | "azure-devops"
      | "bitbucket"
      | "forgejo"
      | "agentmail"
      | "system"
      | "schedule"
      | "workflow"
      | "linear"
      | "jira"
      | "comb"
      | "alert";
    tags: string[];
    priority: number;
    dependsOn: string[];
    onDependencyFailed: "cascade" | "hold";
    createdAt: string;
    lastUpdatedAt: string;
    slackReplySent: boolean;
    wasPaused: boolean;
    creatorAgentId?: string | undefined;
    title?: string | undefined;
    routingReason?:
      | "skill"
      | "continuity"
      | "overflow"
      | "human_pinned"
      | "reroute_fault"
      | undefined;
    routingSource?: "declared" | "engine_default" | undefined;
    routingNote?: string | undefined;
    poolWakeAt?: string | undefined;
    taskType?: string | undefined;
    claimEpoch?: number | undefined;
    reopenCount?: number | undefined;
    offeredTo?: string | undefined;
    offeredAt?: string | undefined;
    acceptedAt?: string | undefined;
    rejectionReason?: string | undefined;
    finishedAt?: string | undefined;
    notifiedAt?: string | undefined;
    statusKind?:
      | "error"
      | "agent"
      | "system"
      | "workflow"
      | "user"
      | "deferred"
      | "external"
      | "runner"
      | "cascade"
      | "graceful_shutdown"
      | "context_limits"
      | "manual_supersede"
      | "crash_recovery"
      | "provider_fallback"
      | "workflow_retry"
      | undefined;
    failureReason?: string | undefined;
    output?: string | undefined;
    progress?: string | undefined;
    slackChannelId?: string | undefined;
    slackThreadTs?: string | undefined;
    slackTriggerMessageTs?: string | undefined;
    slackUserId?: string | undefined;
    slackParticipants?:
      | {
          people: {
            slackUserId: string;
            trust: "unknown" | "external" | "internal";
            userId?: string | undefined;
            starter?: boolean | undefined;
            newest?: boolean | undefined;
            asked?: boolean | undefined;
          }[];
          more: number;
        }
      | undefined;
    slackProgressMessageTs?: string | undefined;
    slackTreeRootMessageTs?: string | undefined;
    vcsProvider?: "github" | "gitlab" | "azure-devops" | "bitbucket" | "forgejo" | undefined;
    vcsRepo?: string | undefined;
    vcsEventType?: string | undefined;
    vcsNumber?: number | undefined;
    vcsCommentId?: number | undefined;
    vcsAuthor?: string | undefined;
    vcsUrl?: string | undefined;
    vcsInstallationId?: number | undefined;
    vcsNodeId?: string | undefined;
    agentmailInboxId?: string | undefined;
    agentmailMessageId?: string | undefined;
    agentmailThreadId?: string | undefined;
    mentionMessageId?: string | undefined;
    mentionChannelId?: string | undefined;
    dir?: string | undefined;
    parentTaskId?: string | undefined;
    dispatchedByTaskId?: string | undefined;
    claudeSessionId?: string | undefined;
    model?: string | undefined;
    modelTier?: "smol" | "regular" | "smart" | "ultra" | undefined;
    effort?: "low" | "medium" | "high" | "xhigh" | "max" | "off" | undefined;
    resolvedModel?: string | undefined;
    modelSource?: string | undefined;
    modelAlias?: string | undefined;
    resolvedEffort?: "low" | "medium" | "high" | "xhigh" | "max" | "off" | undefined;
    profile?: string | undefined;
    resolvedProfile?: string | undefined;
    modelGroup?: string | undefined;
    fallbackHops?:
      | {
          from: string;
          profile: string;
          errorClass:
            | "rate_limit"
            | "model_window"
            | "seat"
            | "credits"
            | "overloaded"
            | "server_error"
            | "auth"
            | "pool_empty";
          at: string;
          skipped?: { profile: string; reason: string }[] | undefined;
          crossHarness?: true | undefined;
        }[]
      | undefined;
    scheduleId?: string | undefined;
    workflowRunId?: string | null | undefined;
    workflowRunStepId?: string | null | undefined;
    contextKey?: string | undefined;
    outputSchema?: Record<string, unknown> | undefined;
    followUpConfig?:
      | {
          disabled?: boolean | undefined;
          onCompleted?: string | undefined;
          onFailed?: string | undefined;
        }
      | undefined;
    metadata?: Record<string, unknown> | undefined;
    deferredAt?: string | undefined;
    deferredUntil?: string | undefined;
    deferredWait?:
      | {
          kind: "event";
          source: string;
          event: string;
          repo?: string | undefined;
          number?: number | undefined;
        }
      | { kind: "tasks" }
      | undefined;
    compactionCount?: number | undefined;
    peakContextPercent?: number | undefined;
    peakContextTokens?: number | undefined;
    contextWindowSize?: number | undefined;
    credentialKeySuffix?: string | undefined;
    credentialKeyType?: string | undefined;
    requestedByUserId?: string | undefined;
    swarmVersion?: string | undefined;
    provider?:
      | "codex"
      | "pi"
      | "opencode"
      | "claude"
      | "claude-managed"
      | "grok"
      | "fx"
      | "antigravity"
      | "dsh"
      | "cursor"
      | "amp"
      | "vibe"
      | "devin"
      | "acp"
      | undefined;
    providerMeta?: Record<string, unknown> | undefined;
    harnessVariant?: string | undefined;
    harnessVariantMeta?: Record<string, unknown> | undefined;
    totalCostUsd?: number | undefined;
    routingAffinity?:
      | {
          capabilities: string[];
          sourceAgentId?: string | undefined;
          role?: string | undefined;
          harnessProvider?:
            | "codex"
            | "pi"
            | "opencode"
            | "claude"
            | "claude-managed"
            | "grok"
            | "fx"
            | "antigravity"
            | "dsh"
            | "cursor"
            | "amp"
            | "vibe"
            | "devin"
            | "acp"
            | undefined;
          leadOnly?: boolean | undefined;
        }
      | undefined;
    routingAffinityInvalid?: boolean | undefined;
  };

  export type ActiveSession = {
    id: string;
    agentId: string;
    taskId: string | null;
    triggerType: string;
    inboxMessageId: string | null;
    taskDescription: string | null;
    runnerSessionId: string | null;
    providerSessionId: string | null;
    startedAt: string;
    lastHeartbeatAt: string;
    runtimeInstanceId?: string | null | undefined;
  };

  export type SteerMode = "steer" | "queue";

  export type SteeringSource = "chat" | "mcp" | "slack" | "api" | "ui" | "script" | "app-page";

  export type ModelTier = "smol" | "regular" | "smart" | "ultra";

  export type AutomationIntegrationId =
    | "slack"
    | "github"
    | "agentmail"
    | "linear"
    | "jira"
    | "gsc"
    | "agentfs";

  export type RequestInfo = {
    sessionId: string | undefined;
    agentId: string | undefined;
    runtimeInstanceId: string | undefined;
    sourceTaskId: string | undefined;
    taskClaimEpoch?: number | undefined;
    auditSourceTaskId: string | undefined;
    contextKey: string | undefined;
    callOrigin: "native" | "mcp" | "extension" | "script-sdk";
    harness?: string | undefined;
  };

  import type { SwarmSdk } from "swarm-sdk";
  import type { z } from "zod";
  export type Runtime = "api" | "worker";
  export interface ExtensionScriptAsset {
    name: string;
    file: string;
    description: string;
    intent?: string;
  }
  /** A schedule has exactly one target: `script`, `workflow` or `task`. */
  export interface ExtensionScheduleAsset {
    name: string;
    description?: string;
    /** Target: a script declared in `assets.scripts`. */
    script?: string;
    /** Target: the name of a workflow declared in `assets.workflows`. */
    workflow?: string;
    /** Target: the bundle path of the Markdown prompt of the agent task it creates. */
    task?: string;
    /** `task` targets only. */
    taskType?: string;
    /** `task` targets only. */
    tags?: readonly string[];
    /** `task` targets only: the model tier it starts with. The operator can change it. */
    modelTier?: ModelTier;
    cronExpression?: string;
    intervalMs?: number;
    timezone?: string;
    /** `script` targets only. */
    args?: Record<string, unknown>;
    /** Parameters an operator must set (in `params`) before it runs. */
    placeholders?: readonly string[];
    /** Integrations that must be set up before it runs. */
    requires?: readonly AutomationIntegrationId[];
  }
  export interface ExtensionWorkflowAsset {
    file: string;
  }
  export interface ExtensionSkillAsset {
    dir: string;
  }
  export interface ExtensionAgentProfileAsset {
    name: string;
    dir: string;
  }
  export interface ExtensionAppAsset {
    file: string;
  }
  export interface ExtensionPageAsset {
    /** The slug of the page. An app of the package shows it with `PageFrame.pageId: "page:<name>"`. */
    name: string;
    title: string;
    /** An `.html` or `.svg` file. */
    file: string;
    description?: string;
    /** Theme preset ID. Absent: the page follows the theme of the viewer. */
    theme?: string;
  }
  export interface ExtensionManifest {
    $schema?: string;
    name: string;
    description: string;
    version: string;
    runtime: Runtime;
    assets: {
      /** Absent when the package ships only assets. */
      hooks?: string;
      scripts?: readonly ExtensionScriptAsset[];
      schedules?: readonly ExtensionScheduleAsset[];
      workflows?: readonly ExtensionWorkflowAsset[];
      skills?: readonly ExtensionSkillAsset[];
      agentProfiles?: readonly ExtensionAgentProfileAsset[];
      apps?: readonly ExtensionAppAsset[];
      pages?: readonly ExtensionPageAsset[];
    };
    /**
     * One-time setup at the first enable. `script` runs first, as the extension: it names a script
     * of `assets.scripts`. Then `task`, the Markdown prompt of the Lead's task. One is required.
     */
    setup?: {
      script?: {
        name: string;
        args?: Record<string, unknown>;
      };
      task?: string;
    };
    homepage?: string;
    author?: string;
    /** Tool-call sources this extension's tool handlers receive. Default `["mcp"]`. */
    toolSources?: readonly ToolSource[];
  }
  /** `mcp`: swarm MCP tools. `native`: harness built-ins reported by a worker shim. */
  export type ToolSource = "mcp" | "native";
  export interface HooksModule {
    default: SwarmExtension;
    config?: z.ZodTypeAny;
  }
  export interface ExtensionState {
    get<T = unknown>(key: string): Promise<T | null>;
    set<T>(key: string, value: T): Promise<void>;
    incr(key: string, by?: number): Promise<number>;
    del(key: string): Promise<void>;
  }
  export interface ExtensionLogger {
    debug(message: string, data?: unknown): void;
    info(message: string, data?: unknown): void;
    warn(message: string, data?: unknown): void;
    error(message: string, data?: unknown): void;
  }
  type ConfigFor<M extends ExtensionManifest> = M extends {
    config: infer C extends z.ZodTypeAny;
  }
    ? z.infer<C>
    : Record<string, unknown>;
  export interface ApiCtx<Config = Record<string, unknown>> {
    swarm: SwarmSdk;
    state: ExtensionState;
    config: Config;
    log: ExtensionLogger;
    signal: AbortSignal;
    event: {
      name: keyof SwarmEventMap;
      at: string;
      extension: {
        id: string;
        version: number;
      };
    };
  }
  export interface WorkerCtx<Config = Record<string, unknown>>
    extends Omit<ApiCtx<Config>, "swarm"> {
    swarm: SwarmSdk;
    worker: {
      agentId: string;
      taskId: string;
      harness: string;
    };
  }
  export type CtxFor<M extends ExtensionManifest> = M["runtime"] extends "api"
    ? ApiCtx<ConfigFor<M>>
    : WorkerCtx<ConfigFor<M>>;
  export type PreResult<Modify> =
    | void
    | {
        action: "continue";
      }
    | {
        action: "modify";
        data: Modify;
      }
    | {
        action: "block";
        reason: string;
      };
  export type TaskCreateOrigin =
    | "rest"
    | "app"
    | "mcp"
    | "slack"
    | "schedule"
    | "workflow"
    | "webhook"
    | "followUp"
    | `extension:${string}`;
  export interface TaskCreateEvent {
    options: CreateTaskOptions;
    description: string;
    origin: TaskCreateOrigin;
    requestInfo?: RequestInfo;
    /** Slack ingress metadata; not persisted or writable through modify. */
    slack?: {
      trigger: "mention" | "thread-buffer";
      messages: {
        ts: string;
        userId: string;
        text: string;
      }[];
    };
  }
  /**
   * Task fields kept in hook payloads when a principal-mode extension lacks `task-content-read`.
   */
  export type ReducedTaskKey =
    | "id"
    | "status"
    | "createdAt"
    | "lastUpdatedAt"
    | "finishedAt"
    | "notifiedAt"
    | "offeredAt"
    | "acceptedAt"
    | "deferredAt"
    | "deferredUntil"
    | "poolWakeAt"
    | "agentId"
    | "parentTaskId"
    | "taskType"
    | "tags"
    | "source"
    | "creatorAgentId";
  /**
   * A task row as hooks see it. An extension that reads task content gets the `task-content-read`
   * grant at install, and then every field of `AgentTask` is present. Without the grant in principal
   * mode, only `ReducedTaskKey` fields are present and every other field is `undefined`. The type
   * keeps the fields as they are with the grant, so that the code of existing extensions still
   * compiles when they install a new version.
   */
  export type HookTask = AgentTask;
  /** A pre.task.create hook blocked a task before it was created. */
  export interface TaskBlockedEvent {
    /** The extension that blocked, or whose model/agent rewrite was rejected. */
    extension: {
      id: string;
      name: string;
    };
    /** The scrubbed block reason. `undefined` without `task-content-read` in principal mode. */
    reason: string;
    origin: TaskCreateOrigin;
    source?: AgentTask["source"];
    /** Requester markers. Without `task-content-read`, `userId` and `slackUserId` are omitted. */
    requester: {
      userId?: string;
      agentId?: string;
      slackUserId?: string;
    };
    /** Without `task-content-read`, only `scheduleId`, `workflowRunId`, `workflowRunStepId` and `parentTaskId` are kept. */
    context?: {
      contextKey?: string;
      scheduleId?: string;
      workflowRunId?: string;
      workflowRunStepId?: string;
      parentTaskId?: string;
      vcsRepo?: string;
      vcsNumber?: number;
      slackChannelId?: string;
      slackThreadTs?: string;
    };
    /** The original task description, scrubbed and cut to 500 characters. `undefined` without `task-content-read`. */
    description: string;
  }
  export type TaskCreateModify = Partial<
    Pick<
      CreateTaskOptions,
      | "agentId"
      | "creatorAgentId"
      | "source"
      | "taskType"
      | "tags"
      | "priority"
      | "dependsOn"
      | "offeredTo"
      | "vcsProvider"
      | "vcsRepo"
      | "vcsEventType"
      | "vcsNumber"
      | "vcsCommentId"
      | "vcsAuthor"
      | "vcsUrl"
      | "vcsInstallationId"
      | "vcsNodeId"
      | "agentmailInboxId"
      | "agentmailMessageId"
      | "agentmailThreadId"
      | "mentionMessageId"
      | "mentionChannelId"
      | "dir"
      | "model"
      | "modelTier"
      | "effort"
      | "outputSchema"
      | "followUpConfig"
      | "metadata"
      | "bypassTrackerContextDedup"
    >
  > & {
    description?: string;
  };
  export interface TaskFollowUpEvent {
    completedTask: HookTask;
    status: "completed" | "failed";
    /** `undefined` without `task-content-read` in principal mode. */
    output?: string;
    /** `undefined` without `task-content-read` in principal mode. */
    failureReason?: string;
    workerAgentId: string;
    leadAgentId: string;
    /** The rendered follow-up summary. `undefined` without `task-content-read` in principal mode. */
    summary: string;
  }
  export interface TaskSteerEvent {
    task: HookTask;
    /** The steering message. `undefined` without `task-content-read` in principal mode. */
    message: string;
    mode: SteerMode;
    source: SteeringSource;
    /** Without `task-content-read` in principal mode, `userId` is omitted. */
    sender: {
      kind: "user" | "agent" | "system";
      userId?: string;
      agentId?: string;
    };
    /** `undefined` without `task-content-read` in principal mode. */
    messageTimestamps?: string[];
    /** Slack ingress metadata; not persisted or writable through modify. `undefined` without `task-content-read`. */
    slack?: {
      channelId: string;
      threadTs: string;
      userId?: string;
    };
  }
  export interface TaskSteerModify {
    message: string;
  }
  export type TaskFollowUpModify = Partial<
    Pick<CreateTaskOptions, "agentId" | "priority" | "followUpConfig" | "metadata">
  > & {
    description?: string;
  };
  export interface SlackRouteEvent {
    channelId: string;
    userId: string;
    text: string;
    threadTs?: string;
    botMentioned: boolean;
    threadContext?: {
      channelId: string;
      threadTs: string;
    };
  }
  export interface SlackRouteModify {
    target:
      | {
          kind: "agent";
          agentId: string;
        }
      | {
          kind: "lead";
        }
      | {
          kind: "broadcast";
        };
  }
  /** A Chat SDK message after its thread buffer flushed, before routing. */
  export interface ChatRouteEvent {
    /** Adapter name, such as `telegram` or `slack`. */
    adapter: string;
    channelId: string;
    /** The Chat SDK thread id, prefixed with the adapter name. */
    threadId: string;
    /** The first buffered sender. */
    userId: string;
    userName?: string;
    /** The buffered messages, joined. */
    text: string;
    /** True for an @mention and for a reply to one of the bot's messages. */
    botMentioned: boolean;
    isDirectMessage: boolean;
    /** Platform chat type, such as Telegram `private`, `group`, `supergroup` or `channel`. */
    chatType?: string;
    /** Set for a Telegram supergroup with topics. */
    isForum?: boolean;
    /** A buffered message replies to one of the bot's own messages. */
    replyToBot: boolean;
    /** Set when earlier swarm tasks exist in this thread. */
    threadContext?: {
      adapter: string;
      threadId: string;
    };
  }
  export interface ChatRouteModify {
    target:
      | {
          kind: "agent";
          agentId: string;
        }
      | {
          kind: "lead";
        }
      | {
          kind: "broadcast";
        }
      | {
          kind: "workflow";
          workflowId: string;
        };
  }
  /** Why a pooled key is out of the draw right now. */
  export type CredentialBlockedBy = "rate_limited" | "rejected" | "model_blocked" | "seat_blocked";
  /** One pooled key, as `pre.credential.select` sees it. Never carries the key itself. */
  export interface CredentialCandidate {
    /** Pool position: the key's index in the worker's comma-separated pool. */
    index: number;
    /** The last 5 characters of the key, as shown in the dashboard. */
    keySuffix: string;
    /** Harness provider of the key (`claude`, `codex`, ...), when the key has a status row. */
    provider: string | null;
    /** The key's dashboard label (`PUT /api/keys/name`), when set. */
    name: string | null;
    /** Subscription plan id, when known. */
    plan: string | null;
    /** Set on an unavailable key: why it is out of the draw. */
    blockedBy: CredentialBlockedBy | null;
    rateLimitedUntil: string | null;
    /** The rate limit is a provider spend cap. */
    spendCapped: boolean;
    /** Max utilization of the live 5h and 7d windows (fraction, can exceed 1). */
    usage: number;
    /** Used minus elapsed share of the window; lower means more headroom. */
    pace: number;
    /** Running sessions on this key. */
    activeSessions: number;
  }
  /** A worker asked which pooled keys it may use (`GET /api/keys/available`). */
  export interface CredentialSelectEvent {
    /** The pool variable, such as `CLAUDE_CODE_OAUTH_TOKEN`. */
    keyType: string;
    /** Model family the worker is about to run (`fable`, `opus`, `sonnet`, `haiku`), when sent. */
    model?: string;
    /** Usable keys, in pool order. Return a subset of these, in any order. */
    candidates: CredentialCandidate[];
    /** Keys out of the draw now, with `blockedBy` set. Context only: they cannot be returned. */
    unavailable: CredentialCandidate[];
    /** The requesting agent, when the worker sent it. */
    agentId?: string;
    /** The task the worker is about to start, when known. */
    taskId?: string;
    /** ISO time of the request. */
    now: string;
  }
  export interface CredentialSelectModify {
    /** A subset of `event.candidates` (matched by `index`); its order is the worker's pick order. */
    candidates: CredentialCandidate[];
  }
  export type HeartbeatClassification = "no-session" | "stale-session" | "fresh-stalled";
  export type HeartbeatAction = "supersede-resume" | "fail" | "record";
  export interface HeartbeatRemediateEvent {
    task: HookTask;
    session?: ActiveSession;
    classification: HeartbeatClassification;
    proposedAction: HeartbeatAction;
    reason: string;
    taskAgeMs: number;
    sessionHeartbeatAgeMs?: number;
  }
  export interface HeartbeatRemediateModify {
    proposedAction: HeartbeatAction;
  }
  export interface ToolCallEvent {
    tool: string;
    /** Secret-scrubbed on native calls: a secret reads as `[REDACTED:<name>]`. */
    args: unknown;
    requestInfo: RequestInfo;
    /** Native calls only: the harness's own tool name, such as `Bash`. */
    nativeTool?: string;
    /** Native calls only: the harness's own argument shape, secret-scrubbed. */
    rawArgs?: unknown;
    /** Native calls only: the harness's call id, and its parent for a nested call. */
    toolCallId?: string;
    parentToolCallId?: string;
  }
  export interface ToolCallModify {
    args: unknown;
  }
  export interface TaskEvent {
    task: HookTask;
  }
  export interface TaskCompletedEvent extends TaskEvent {
    /** `undefined` without `task-content-read` in principal mode. */
    output: string;
  }
  export interface TaskFailedEvent extends TaskEvent {
    /** `undefined` without `task-content-read` in principal mode. */
    failureReason: string;
  }
  export interface TaskSupersededEvent extends TaskEvent {
    supersededBy: string;
  }
  export interface TaskProgressEvent extends TaskEvent {
    /** `undefined` without `task-content-read` in principal mode. */
    progress: string;
  }
  export interface TaskSkippedEvent extends TaskEvent {
    /** Why the task was skipped. `undefined` without `task-content-read` in principal mode. */
    reason: string;
  }
  /** A finished task was reopened in place. `task` is the reopened row. */
  export interface TaskReopenedEvent extends TaskEvent {
    previousStatus: AgentTask["status"];
    previousAgentId?: string;
    /** `undefined` without `task-content-read` in principal mode. */
    previousFailureReason?: string;
    /** The reason given for the reopen. `undefined` without `task-content-read` in principal mode. */
    reason?: string;
  }
  /** A workflow run, top-level or child, turned terminal. Sent once per live-to-terminal change, never for `running` or `waiting`; a retried run reuses its `runId` and can finish again. */
  export interface WorkflowRunFinishedEvent {
    runId: string;
    workflowId: string;
    status: "completed" | "failed" | "cancelled" | "skipped";
  }
  /** The schedule behind a fire. Script args, params and the task template are never included. */
  export interface ScheduleRef {
    id: string;
    name: string;
    key: string;
    scheduleType: "recurring" | "one_time";
    targetType: "agent-task" | "workflow" | "script";
    cronExpression?: string;
    intervalMs?: number;
    timezone: string;
    workflowId?: string;
    scriptName?: string;
    targetAgentId?: string;
    createdByAgentId?: string;
    createdByUserId?: string;
    tags: string[];
  }
  /** A schedule fired: one event per claimed occurrence (timer, catch-up) or manual run. Defer-task wake-ups never fire it. */
  export interface ScheduleFiredEvent {
    schedule: ScheduleRef;
    trigger: "timer" | "catch-up" | "manual";
    /** The occurrence that was claimed. Absent for a manual run of a recurring schedule. */
    scheduledFor?: string;
    firedAt: string;
    /**
     * Key on it to deduplicate. `${schedule.id}:${scheduledFor}` for a claimed occurrence;
     * `${schedule.id}:manual:<uuid>` for a run-now of a recurring schedule, unique per run.
     */
    fireId: string;
    outcome: "dispatched" | "failed" | "needs_setup" | "blocked";
    taskId?: string;
    workflowRunIds?: string[];
    /** A fixed message, never the raw error. Set when `outcome` is `failed` or `needs_setup`. */
    error?: ScheduleFireError;
    /** The extension whose `pre.schedule.fire` handler blocked the fire. Set when `outcome` is `blocked`. */
    blockedBy?: {
      id: string;
      name: string;
    };
    /** The scrubbed block reason. Set when `outcome` is `blocked`. */
    reason?: string;
  }
  /**
   * A schedule is about to fire, before its occurrence is claimed or its target dispatched.
   * Return `block(reason)` to stop it; a block consumes a timer, catch-up or one-time
   * occurrence without counting an error. Defer-task wake-ups never reach it.
   */
  export interface ScheduleFireEvent {
    schedule: ScheduleRef;
    trigger: "timer" | "catch-up" | "manual";
    /** The occurrence about to be claimed. Absent for a manual run of a recurring schedule. */
    scheduledFor?: string;
    firedAt: string;
    /** The `fireId` the matching `post.schedule.fired` carries. */
    fireId: string;
  }
  /** The raw error stays on the schedule's `lastErrorMessage` and its script or workflow run records. */
  export type ScheduleFireError =
    | "The schedule needs setup before it can run."
    | `The ${ScheduleRef["targetType"]} target failed to dispatch.`;
  export interface SlackMessageEvent {
    channelId: string;
    userId: string;
    text: string;
    threadTs?: string;
    taskId?: string;
  }
  /** A Chat SDK message the swarm received or sent. */
  export interface ChatMessageEvent {
    adapter: string;
    channelId: string;
    threadId: string;
    /** The sender, for an inbound message. */
    userId?: string;
    text: string;
    direction: "inbound" | "outbound";
    taskId?: string;
    messageId?: string;
  }
  /**
   * A person answered an approval request. Fires for workflow and standalone
   * requests. Timeouts and cancellations do not emit it today.
   */
  export interface ApprovalResolvedEvent {
    requestId: string;
    status: "approved" | "rejected" | "timeout" | "cancelled";
    responses: Record<string, unknown> | null;
    /** Set when a workflow human-in-the-loop step asked. Absent for a standalone request. */
    workflowRunId?: string;
    workflowRunStepId?: string;
    /** The task whose agent asked, for a standalone request. */
    sourceTaskId?: string;
  }
  /** A task was refused because a daily spend budget is used up. */
  export interface TaskBudgetRefusedEvent extends TaskEvent {
    /** The agent the task was refused for. */
    agentId: string;
    /** Which budget refused it. The matching spend and budget fields are set. */
    cause: "agent" | "global" | "user";
    agentSpendUsd?: number;
    agentBudgetUsd?: number;
    globalSpendUsd?: number;
    globalBudgetUsd?: number;
    userSpendUsd?: number;
    userBudgetUsd?: number;
    /** ISO 8601 time the daily budget resets. */
    resetAt: string;
  }
  /** An inbound AgentMail message. */
  export interface EmailReceivedEvent {
    inboxId: string;
    /** The From header as sent. */
    from: string;
    subject: string;
    /** The text body, or the HTML when there is no text, cut to 500 characters with `...` appended. */
    body: string;
    threadId: string;
    messageId: string;
  }
  /** An inbound Kapso (WhatsApp) message. */
  export interface KapsoMessageEvent {
    phoneNumberId: string;
    conversationId?: string;
    messageId: string;
    from?: string;
    /** Kapso message type, such as `text` or `image`. */
    type?: string;
    /** The text, or a placeholder naming the type for a non-text message. */
    text: string;
  }
  /**
   * A Jira issue was assigned, commented on, or moved to a new status. One Jira update that both
   * reassigns and transitions an issue sends two events with the same `deliveryId`.
   */
  export interface JiraIssueEvent {
    action: "assigned" | "commented" | "transitioned";
    /** The issue key, such as `PROJ-123`. */
    issueKey: string;
    issueId?: string;
    /** The project key. */
    project?: string;
    title?: string;
    labels: string[];
    /** The status after the event. */
    status?: string;
    /** Transitioned only: the status before. */
    previousStatus?: string;
    /** The assignee after the event: the display name, or the account id when the name is absent. */
    assignee?: string;
    assigneeAccountId?: string;
    /** Assigned only: the assignee before. */
    previousAssignee?: string;
    /** Commented only: the comment as plain text. */
    comment?: string;
    commentId?: string;
    /** The user behind the event, the comment author on a comment: display name, else account id. */
    author?: string;
    authorAccountId?: string;
    /** The same on every retry of one Atlassian delivery: key on it with `action` to deduplicate. */
    deliveryId: string;
  }
  /** A memory document: ids and metadata, never its content. */
  export interface MemoryRef {
    /** The first chunk's id, which is the document id. */
    id: string;
    scope: "agent" | "swarm";
    source: "manual" | "file_index" | "session_summary" | "task_completion";
    ownerAgentId: string | null;
    chunks: number;
    /** Single-chunk documents only. */
    version?: number;
    contentHash?: string;
    sourceTaskId?: string;
    /** Swarm scope only: an agent-scoped memory is private, and these often quote its content. */
    key?: string;
    name?: string;
    tags?: string[];
  }
  /** One logical memory write, sent after it commits. Fetch the content by id under your own permissions. */
  export interface MemoryDocumentChangedEvent {
    action: "stored" | "edited" | "moved" | "deleted";
    /** Every chunk the write touched. */
    memoryIds: string[];
    memory: MemoryRef;
    /** Moved, swarm scope only: the key before the move. */
    previousKey?: string;
    /** Stored over an existing document with the same key or source path, which it replaced. */
    replaced?: boolean;
    /** The agent that made the write, when known. */
    actorAgentId?: string;
    /** True for writes the server makes on its own: task-completion and session-summary memories. */
    automatic: boolean;
    /** `<id>:stored`, `<id>:v<version>` (edited, moved) or `<id>:deleted`: key on it to deduplicate. */
    changeId: string;
    at: string;
  }
  /** One committed batch of the expiry cleanup: the ids it removed, nothing else. */
  export interface MemoryPurgedEvent {
    action: "purged";
    /** Every row the batch removed, at most 500. */
    memoryIds: string[];
    automatic: true;
    /** `purge:<first id>:<count>`: key on it to deduplicate. */
    changeId: string;
    at: string;
  }
  /** A memory write or an expiry purge. Narrow on `action`: only a purge has no `memory`. */
  export type MemoryChangedEvent = MemoryDocumentChangedEvent | MemoryPurgedEvent;
  /** One applied rating, without its reasoning or references source. */
  export interface MemoryRating {
    memoryId: string;
    /** In [-1, 1]: positive is useful, negative misleading. */
    signal: number;
    /** In [0, 1]. */
    weight: number;
    /** The rater, such as `explicit-self`, `llm` or `implicit-citation`. */
    source: string;
  }
  /** One rating call whose ratings committed. Rejected ratings are not listed. */
  export interface MemoryRatedEvent {
    /** The task the ratings belong to, when the rater named one. */
    taskId?: string;
    /** The first 100 applied ratings; `count` is the total. */
    ratings: MemoryRating[];
    count: number;
    /** The agent that sent the ratings, when known. Server raters name none. */
    actorAgentId?: string;
    /** A fresh id per call: ratings add up, so a retried call is a second rating. */
    changeId: string;
    at: string;
  }
  /**
   * The memory a deliberate write targets. For `store` it holds the requested
   * fields and no `id`; otherwise it is the stored document. Pre handlers run
   * in-process as the policy point, so name, key and tags are set for both scopes.
   */
  export interface MemoryWriteTarget {
    /** The document id: its first chunk's, whichever chunk the caller named. Absent on `store`. */
    id?: string;
    scope: "agent" | "swarm";
    source: "manual" | "file_index" | "session_summary" | "task_completion";
    ownerAgentId: string | null;
    /** Stored documents only. */
    chunks?: number;
    /** Single-chunk stored documents only. */
    version?: number;
    contentHash?: string;
    key?: string;
    name?: string;
    tags?: string[];
  }
  /**
   * A deliberate memory write is about to run, before its transaction opens.
   * Return `block(reason)` to refuse it: nothing is written and no
   * `post.memory.changed` fires. Automatic writes never reach it.
   */
  export interface MemoryWriteEvent {
    /** `move` is an edit with a new key; it may change the content too. */
    operation: "store" | "edit" | "move" | "delete";
    writer: {
      /** Null for the operator key or a dashboard user. */
      agentId: string | null;
      isLead: boolean;
      origin: "mcp" | "script-sdk" | "extension" | "http";
    };
    target: MemoryWriteTarget;
    /** Store: the new text. Edit or move with a content change: the text after the edit. Secret-scrubbed. */
    content?: string;
    /** Move: the destination key. */
    newKey?: string;
    /** A fresh id per write attempt. */
    writeId: string;
  }
  export type VcsProvider = "github" | "gitlab" | "azure-devops" | "bitbucket";
  /**
   * The provider object the event is about, as the provider names it. GitLab
   * calls a pull request a merge request, and a comment a `note`.
   */
  export type VcsEventKind =
    | "pull_request"
    | "merge_request"
    | "issue"
    | "issue_comment"
    | "note"
    | "pull_request_review"
    | "pipeline"
    | "check_run"
    | "work_item";
  /**
   * A webhook event from a connected code host. `action` is the provider's own
   * value: `opened`, `closed`, `synchronize`, `merge`, `created`, `commented`, or,
   * for a pipeline, its status such as `success` or `failed`. Fields a kind does
   * not carry are absent.
   */
  export interface VcsEvent {
    provider: VcsProvider;
    kind: VcsEventKind;
    action: string;
    /**
     * `owner/name` on GitHub and GitLab, `workspace/repo_slug` on Bitbucket, the repository URL on
     * Azure DevOps, or the project name for an Azure DevOps work item (the project id when
     * the payload omits the name).
     */
    repo: string;
    /**
     * The PR, merge request, issue, or work item number. Absent for a pipeline outside a merge request and
     * for a check run.
     */
    number?: number;
    /** The title, or the check name on a check run. */
    title?: string;
    /** The PR or issue body, or the comment text on an Azure DevOps work item comment. */
    body?: string | null;
    /** Login of the user behind the event. Set for pull requests, merge requests, and Azure DevOps comments. */
    author?: string;
    url?: string;
    merged?: boolean;
    changedFiles?: number;
    /** The review verdict, on a pull request review. */
    reviewState?: string;
    /** Check run only: the conclusion once completed, such as `success` or `failure`. */
    conclusion?: string;
    /** Check run only: the commit the check ran on. */
    headSha?: string;
    /** Check run only: the open pull request numbers on that commit. */
    pullRequests?: number[];
  }
  export interface ToolCallCompletedEvent extends ToolCallEvent {
    result: unknown;
    durationMs: number;
    /** Native calls only: the harness reported the call as failed. */
    isError?: boolean;
  }
  export interface SwarmEventMap {
    "pre.task.create": {
      event: TaskCreateEvent;
      modify: TaskCreateModify;
      result: PreResult<TaskCreateModify>;
    };
    "pre.task.followUp": {
      event: TaskFollowUpEvent;
      modify: TaskFollowUpModify;
      result: PreResult<TaskFollowUpModify>;
    };
    "pre.task.steer": {
      event: TaskSteerEvent;
      modify: TaskSteerModify;
      result: PreResult<TaskSteerModify>;
    };
    "pre.slack.route": {
      event: SlackRouteEvent;
      modify: SlackRouteModify;
      result: PreResult<SlackRouteModify>;
    };
    "pre.chat.route": {
      event: ChatRouteEvent;
      modify: ChatRouteModify;
      result: PreResult<ChatRouteModify>;
    };
    "pre.heartbeat.remediate": {
      event: HeartbeatRemediateEvent;
      modify: HeartbeatRemediateModify;
      result: PreResult<HeartbeatRemediateModify>;
    };
    "pre.schedule.fire": {
      event: ScheduleFireEvent;
      modify: never;
      result: PreResult<never>;
    };
    "pre.credential.select": {
      event: CredentialSelectEvent;
      modify: CredentialSelectModify;
      result: PreResult<CredentialSelectModify>;
    };
    "pre.memory.write": {
      event: MemoryWriteEvent;
      modify: never;
      result: PreResult<never>;
    };
    "pre.tool.call": {
      event: ToolCallEvent;
      modify: ToolCallModify;
      result: PreResult<ToolCallModify>;
    };
    "post.task.created": {
      event: TaskEvent;
      modify: never;
      result: void;
    };
    "post.task.blocked": {
      event: TaskBlockedEvent;
      modify: never;
      result: void;
    };
    "post.task.completed": {
      event: TaskCompletedEvent;
      modify: never;
      result: void;
    };
    "post.task.failed": {
      event: TaskFailedEvent;
      modify: never;
      result: void;
    };
    "post.task.cancelled": {
      event: TaskEvent;
      modify: never;
      result: void;
    };
    "post.task.superseded": {
      event: TaskSupersededEvent;
      modify: never;
      result: void;
    };
    "post.task.progress": {
      event: TaskProgressEvent;
      modify: never;
      result: void;
    };
    "post.task.skipped": {
      event: TaskSkippedEvent;
      modify: never;
      result: void;
    };
    "post.task.reopened": {
      event: TaskReopenedEvent;
      modify: never;
      result: void;
    };
    "post.task.unassigned": {
      event: TaskEvent;
      modify: never;
      result: void;
    };
    "post.workflow.run.finished": {
      event: WorkflowRunFinishedEvent;
      modify: never;
      result: void;
    };
    "post.schedule.fired": {
      event: ScheduleFiredEvent;
      modify: never;
      result: void;
    };
    "post.slack.message": {
      event: SlackMessageEvent;
      modify: never;
      result: void;
    };
    "post.chat.message": {
      event: ChatMessageEvent;
      modify: never;
      result: void;
    };
    "post.approval.resolved": {
      event: ApprovalResolvedEvent;
      modify: never;
      result: void;
    };
    "post.task.budgetRefused": {
      event: TaskBudgetRefusedEvent;
      modify: never;
      result: void;
    };
    "post.email.received": {
      event: EmailReceivedEvent;
      modify: never;
      result: void;
    };
    "post.kapso.message": {
      event: KapsoMessageEvent;
      modify: never;
      result: void;
    };
    "post.vcs.event": {
      event: VcsEvent;
      modify: never;
      result: void;
    };
    "post.jira.issue": {
      event: JiraIssueEvent;
      modify: never;
      result: void;
    };
    "post.memory.changed": {
      event: MemoryChangedEvent;
      modify: never;
      result: void;
    };
    "post.memory.rated": {
      event: MemoryRatedEvent;
      modify: never;
      result: void;
    };
    "post.tool.call": {
      event: ToolCallCompletedEvent;
      modify: never;
      result: void;
    };
  }
  export interface ExtensionApi<
    M extends ExtensionManifest = ExtensionManifest & {
      runtime: "api";
    },
  > {
    on<E extends keyof SwarmEventMap>(
      event: E,
      handler: (
        event: SwarmEventMap[E]["event"],
        ctx: CtxFor<M>,
      ) => Promise<SwarmEventMap[E]["result"]> | SwarmEventMap[E]["result"],
      opts?: {
        priority?: number;
      },
    ): void;
  }
  export type SwarmExtension<
    M extends ExtensionManifest = ExtensionManifest & {
      runtime: "api";
    },
  > = (api: ExtensionApi<M>) => void;
  export { block, modify } from "./contract-runtime";
}
