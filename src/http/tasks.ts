import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { AssetKeyAuthorizationError } from "../be/asset-key-auth";
import { resolveHttpRequesterUserId } from "../be/audit-user";
import {
  backfillSupersedeTaskResumeTaskId,
  cancelTask,
  completeTask,
  createTaskExtended,
  ExtensionAgentAssignmentError,
  extensionAgentAssignmentError,
  failTask,
  getAgentById,
  getAgentHeader,
  getAllTasks,
  getInProgressTasksByContextKey,
  getLeadAgent,
  getLogsByTaskId,
  getPausedTasksForAgent,
  getPendingSteeringForAgent,
  getPendingSteeringForTask,
  getSteeringMessageById,
  getSteeringMessagesForTask,
  getSwarmRepos,
  getTaskAttachments,
  getTaskById,
  getTaskLineage,
  getTasksCount,
  isAgentEligibleForTask,
  isExtensionAgent,
  markSteeringDelivered,
  markSteeringHandled,
  pauseTask,
  promoteDraftTask,
  recordTaskProviderIfUnset,
  rejectTask,
  resumeTask,
  settleSupersededTaskDependents,
  skipTask,
  supersedeTask,
  TASK_LINEAGE_LIMITS,
  updateAgentStatusFromCapacity,
  updateTaskClaudeSessionId,
  updateTaskProgress,
  updateTaskTags,
  updateTaskTitle,
  updateTaskVcs,
} from "../be/db";
import { getModelGroupByName } from "../be/db/model-groups";
import {
  getModelProfileByName,
  hasUnreadableCredentialAllowlist,
  modelGroupRefError,
  modelProfileRefError,
  taskProfileError,
} from "../be/db/model-profiles";
import {
  findAcceptedTaskBatchCreate,
  findAcceptedTaskCreate,
  recordAcceptedTaskCreate,
  type TaskIdempotencyClaim,
} from "../be/db/task-idempotency";
import { reopenTask } from "../be/db/tasks/reopen";
import { IdempotencyKeyTakenError, requestFingerprint } from "../be/db/workflow-idempotency";
import { explicitModelErrorForAgent } from "../be/model-validation";
import { getUserGrant } from "../be/rbac-roles";
import {
  getSessionRoot,
  hasSessionAccess,
  type SessionAccess,
  shareSessionWithUsers,
} from "../be/session-shares";
import {
  getTaskSteeringFields,
  markSteeringUndeliverable,
  requestSteering,
  STEERING_MOVED_ERROR,
  SteeringRequestError,
} from "../be/steering";
import { getStorage } from "../be/storage";
import { getTaskCitations, TaskCitationSchema } from "../be/task-citations";
import { getTaskUiSpec, TaskUiSpecSchema } from "../be/task-ui-spec";
import { can, isRbacEnabled, type RbacPrincipal, type RbacResource } from "../rbac";
import { mirrorSessionPrompt } from "../slack/session-mirror";
import {
  BatchPlanError,
  batchTaskPlanHttpBodySchema,
  executeAtomicBatchPlan,
  finalizePreparedBatchDependencies,
  loadReplayedBatchTasks,
  type PreparedBatchItem,
  validateAndOrderTaskPlan,
  validateExternalDependencies,
} from "../tasks/batch-plan";
import { chatThreadOfContextKey } from "../tasks/context-key";
import {
  TaskCreationBlockedError,
  TaskDependencyValidationError,
  TaskRoutingAuthorizationError,
} from "../tasks/errors";
import { prepareTaskWithSiblingAwareness } from "../tasks/sibling-awareness";
import { slackChannelFromContextKey } from "../tasks/slack-routing";
import { finalizeSkippedTaskReaction, skipReasonFrom } from "../tasks/task-skip";
import { guardTerminalTaskResultWrite } from "../tasks/terminal-result-guard";
import {
  createResumeFollowUp,
  createWorkerTaskFollowUp,
  nextFallback,
} from "../tasks/worker-follow-up";
import {
  AgentLogSchema,
  type AgentTask,
  AgentTaskSchema,
  type AgentTaskSource,
  AgentTaskSourceSchema,
  type AgentTaskStatus,
  AgentTaskStatusSchema,
  AssetKeySchema,
  type FallbackHop,
  isCancellableTask,
  isPausedOnQuestion,
  isTerminalTaskStatus,
  MAX_STEERING_ATTACHMENTS,
  ModelProfileCredentialsSchema,
  ModelTierSchema,
  OnUnsupportedSchema,
  ProviderErrorClassSchema,
  ProviderNameSchema,
  ReasoningEffortSchema,
  ResumeReasonSchema,
  RoutingReasonSchema,
  ShareWithUserIdsSchema,
  SteeringMessageSchema,
  SteeringSourceSchema,
  SteerModeSchema,
  SteerResultSchema,
  SUPERSEDED_WORKFLOW_TASK_REASON,
  splitLegacyModelAlias,
  TaskAttachmentSchema,
  TaskDependencyFailurePolicySchema,
  TaskMetadataSchema,
  TaskStatusKindSchema,
} from "../types";
import { runTaskUiAction } from "../ui-spec/actions";
import { ensure } from "../utils/business-use";
import { getRequestAuth } from "../utils/request-auth-context";
import { scrubSecrets } from "../utils/secret-scrubber";
import { normalizeVcsRepo, vcsRepoUrlMatches } from "../utils/vcs-repo-match";
import { authorizeHttpAssetKeyWrite } from "./asset-key-write";
import { readsRepoSecrets } from "./config";
import {
  IDEMPOTENT_REPLAYED_HEADER,
  idempotencyKeyHeader,
  idempotencyPrincipal,
  readIdempotencyKey,
} from "./idempotency-key";
import { createListTotalCache, LIST_TOTAL_TTL_MS } from "./list-total-cache";
import {
  agentFirstPrincipal,
  authUserId,
  rejectGuest,
  requestPrincipal,
} from "./request-principal";
import {
  buildTaskRequestedBy,
  buildTaskThreadParticipants,
  TaskRequestedBySchema,
  TaskThreadParticipantsSchema,
} from "./requested-by";
import { bodyTask, route } from "./route-def";
import {
  canReadSession,
  deniesNonOwnerTaskWrite,
  denyParentAttach,
  NOT_YOUR_TASK_DENIED,
  readableByFor,
  resolveSessionActor,
  SESSION_READ_DENIED,
  SESSION_WRITE_DENIED,
  sessionAccessFor,
  sessionShareDenial,
} from "./session-access";
import { resolveTaskRequester } from "./task-requester";
import { jsonError, parseBody } from "./utils";

// ─── Response Schemas ────────────────────────────────────────────────────────

/**
 * `/api/tasks` + `/api/sessions` list item shape — mirrors the `AgentTaskSummary`
 * TS type in ../types (a strict field subset of `AgentTask`): the `task` text
 * truncated to a bounded preview and completion/integration/context blobs
 * dropped. Kept in lock-step with that type's `Pick<...>` field list.
 */
const AgentTaskSummarySchema = AgentTaskSchema.pick({
  id: true,
  key: true,
  agentId: true,
  creatorAgentId: true,
  task: true,
  title: true,
  status: true,
  source: true,
  taskType: true,
  tags: true,
  priority: true,
  dependsOn: true,
  offeredTo: true,
  acceptedAt: true,
  parentTaskId: true,
  scheduleId: true,
  model: true,
  modelTier: true,
  resolvedModel: true,
  modelSource: true,
  modelAlias: true,
  effort: true,
  resolvedEffort: true,
  profile: true,
  resolvedProfile: true,
  modelGroup: true,
  provider: true,
  requestedByUserId: true,
  progress: true,
  createdAt: true,
  lastUpdatedAt: true,
  finishedAt: true,
  statusKind: true,
  peakContextPercent: true,
  totalCostUsd: true,
});

const TaskListItemSchema = AgentTaskSummarySchema.extend({
  runModel: z.string().optional().describe("Latest named model reported by a harness session."),
});

/** `/api/tasks?fields=timeline` item — mirrors `AgentTaskTimelineItem` in ../types. */
const AgentTaskTimelineItemSchema = AgentTaskSchema.pick({
  id: true,
  agentId: true,
  parentTaskId: true,
  task: true,
  title: true,
  status: true,
  createdAt: true,
  lastUpdatedAt: true,
  finishedAt: true,
  peakContextTokens: true,
  totalCostUsd: true,
});

/** Shared by cancel/pause/resume — each sends `{ success: true, task }` on success. */
const TaskActionResultSchema = z.object({
  success: z.literal(true),
  task: AgentTaskSchema,
});

/** Shared by the steering-message delivered/handled callbacks — `{ message }`. */
const SteeringMessageEnvelopeSchema = z.object({ message: SteeringMessageSchema });

/** Shared by the steering-message list routes — `{ messages }`. */
const SteeringMessagesListSchema = z.object({ messages: z.array(SteeringMessageSchema) });

/**
 * Optional `taskId` on the delivered/undeliverable callbacks: the task whose
 * session received the message. A row handed to a successor since then
 * answers 409 and stays untouched.
 */
const SteeringCallbackTaskIdSchema = z.string().optional();

/** `POST /api/steering-messages/{id}/undeliverable` — promotion result. */
const SteeringUndeliverableResponseSchema = z.object({
  message: SteeringMessageSchema,
  promotedTaskId: z.string().optional(),
});

/** `GET /api/tasks/{id}` — full task decorated with steering + logs + attachments. */
const GetTaskResponseSchema = AgentTaskSchema.extend({
  isLeadTask: z.boolean(),
  supportedSteerModes: z.array(SteerModeSchema),
  logs: z.array(AgentLogSchema),
  attachments: z.array(TaskAttachmentSchema),
  citations: z.array(TaskCitationSchema),
  uiSpec: TaskUiSpecSchema.nullable(),
});

const FinishTaskSuccessSchema = z.object({
  success: z.literal(true),
  alreadyFinished: z.boolean(),
  task: AgentTaskSchema,
  message: z.string().optional(),
  wasNoOp: z.literal(true).optional(),
  wasForcedOverwrite: z.literal(true).optional(),
});

const FinishTaskConflictSchema = z.object({
  success: z.literal(false),
  message: z.string(),
  task: AgentTaskSchema,
  alreadyFinished: z.literal(true),
  error: z.string(),
});

const SupersedeTaskResponseSchema = z.object({
  success: z.literal(true),
  kind: z.enum(["alreadyFinished", "workflow-failed", "resumed", "noFallback"]),
  task: AgentTaskSchema.nullable(),
  resumeTaskId: z.string().nullable(),
  resumeTaskStatus: AgentTaskStatusSchema.optional(),
  /** `noFallback` only: why the chain ended, to lead the worker's failure reason. */
  failureReason: z.string().nullable().optional(),
});

// ─── Route Definitions ───────────────────────────────────────────────────────

// The task list total scans every visible task, and only the pager shows it,
// so page 1 polls reuse a total younger than 15 s.
const taskTotals = createListTotalCache(LIST_TOTAL_TTL_MS, 15_000);

const listTasks = route({
  method: "get",
  path: "/api/tasks",
  pattern: ["api", "tasks"],
  summary: "List tasks with filters",
  description:
    "Returns tasks with the full `task` text replaced by a bounded `taskPreview` and completion/integration blobs dropped by default — list views only need the preview. Pass `fields=full` to restore the full `AgentTask`, or `fields=timeline` for the narrow shape the dashboard timeline draws. Every shape gives a user caller only tasks of sessions they can read, unless `scope=all` applies. Fetch a single task in full via `GET /api/tasks/{id}`. `total` (the filtered row count, ignoring limit/offset) is computed only with `includeTotal=true`.",
  tags: ["Tasks"],
  query: z.object({
    /** Single status, or comma-separated list (e.g. "failed,cancelled"). */
    status: z.string().optional(),
    statusKind: TaskStatusKindSchema.optional().describe(
      "Why the task ended, e.g. `status=failed&statusKind=error` (crash, rate limit, exit code) vs `statusKind=agent` (the agent chose to fail). Valid kinds per status: TASK_STATUS_KINDS in src/types.ts.",
    ),
    agentId: z.string().optional(),
    scheduleId: z.string().optional(),
    /** Only tasks of this workflow run (indexed; independent of fleet size). */
    workflowRunId: z.string().uuid().optional(),
    key: AssetKeySchema.optional(),
    keyPrefix: AssetKeySchema.optional(),
    search: z
      .string()
      .optional()
      .describe(
        "Search task text and title by word or phrase, with a prefix match on the last word, or a task id by prefix. Not a substring match: '2443' does not find '12443', and '%' and '_' are not wildcards.",
      ),
    includeHeartbeat: z.enum(["true", "false"]).optional(),
    /** Return only tasks whose `dependsOn` prerequisites are all `completed` or `skipped`. */
    readyOnly: z.enum(["true", "false"]).optional(),
    /** ISO 8601 — return only tasks created on/after this timestamp. */
    createdAfter: z.string().datetime().optional(),
    /** ISO 8601 — return only tasks created before this timestamp. */
    createdBefore: z.string().datetime().optional(),
    /** Comma-separated source filter (e.g. `ui,slack`). Omit to include all. */
    source: z.string().optional(),
    tags: z
      .string()
      .optional()
      .describe(
        "Comma-separated tags (e.g. `alert:abc123,obs-lite`). Returns tasks that carry any of them, matched case-insensitively. Omit to include all.",
      ),
    /**
     * When present, restrict results to tasks where `agent_tasks.requestedByUserId`
     * equals this value. The sentinel `none` matches rows where it IS NULL
     * instead. Omit to return every task regardless of requester.
     */
    requestedByUserId: z.string().min(1).optional(),
    /** `createdAt` enables stable time-axis paging; default preserves table freshness ordering. */
    orderBy: z.enum(["lastUpdatedAt", "createdAt"]).optional(),
    // The dashboard activity timeline reads the newest 1200 tasks in one page.
    limit: z.coerce.number().int().min(0).max(1200).optional(),
    offset: z.coerce.number().int().min(0).optional(),
    /**
     * `full` restores the legacy shape (full `task` text + all fields);
     * `timeline` is the dashboard timeline's narrow shape; default is slim.
     */
    fields: z.enum(["full", "slim", "timeline"]).optional(),
    /** `true` adds `total`, a filtered COUNT(*) that pagers need. Omitted by default. */
    includeTotal: z.enum(["true", "false"]).optional(),
    scope: z
      .enum(["all"])
      .optional()
      .describe(
        "all: every user's tasks, read-only, for a user whose role lists session.read.all (the built-in auditor role; the grant-all admin role alone does not count); ignored for anyone else. The X-Swarm-Session-Scope: all header opts in the same way.",
      ),
  }),
  responses: {
    200: {
      description: "Paginated task list",
      schema: z.object({
        tasks: z.union([
          z.array(AgentTaskSchema),
          z.array(TaskListItemSchema),
          z.array(AgentTaskTimelineItemSchema),
        ]),
        /** Present only when the request passed `includeTotal=true`. */
        total: z.number().int().optional(),
      }),
    },
    400: { description: "Validation error (e.g. unknown status token)" },
  },
});

const BatchTaskPlanResponseSchema = z.object({
  tasks: z.array(AgentTaskSchema),
  keyMap: z.record(z.string(), z.string()),
  replayed: z.boolean(),
});

const createTaskBatch = route({
  method: "post",
  path: "/api/tasks/batch",
  pattern: ["api", "tasks", "batch"],
  session: {
    bodyTaskIds: (body) => {
      const record = body as Record<string, unknown> | null | undefined;
      const ids: unknown[] = [];
      if (record?.parentTaskId !== undefined) ids.push(record.parentTaskId);
      if (Array.isArray(record?.tasks)) {
        for (const item of record.tasks) {
          const parentTaskId = (item as Record<string, unknown> | null)?.parentTaskId;
          if (parentTaskId !== undefined) ids.push(parentTaskId);
        }
      }
      return ids;
    },
  },
  rbac: { permission: "task.create.own" },
  summary: "Create a batch DAG of tasks atomically",
  description:
    "Creates 1-50 tasks with optional symbolic plan keys and intra-plan or external UUID dependencies in a single storage transaction. Validates unknown keys, duplicate keys, cycles, external dependencies, models, profiles, routing, and permissions before writing any task.",
  tags: ["Tasks"],
  headers: idempotencyKeyHeader(
    "creates all tasks in the plan atomically (a replay returns those tasks as they are now)",
  ),
  body: batchTaskPlanHttpBodySchema,
  responses: {
    200: {
      description: "Idempotent replay of an accepted task plan",
      schema: BatchTaskPlanResponseSchema,
    },
    201: { description: "Task plan created atomically", schema: BatchTaskPlanResponseSchema },
    400: {
      description:
        "Validation error, unknown field, duplicate/unknown plan key, dependency cycle, missing/failed/cancelled dependency, unknown agent/model/repo, or malformed/conflicting Idempotency-Key",
    },
    403: {
      description:
        "Parent/session/dependency access denied, unauthorized chat-thread or Slack-thread binding, routing requirements reject an assignment, or an Idempotency-Key replay of tasks whose session the caller can no longer read",
    },
    409: { description: "Idempotency-Key was already used for a different request" },
    410: { description: "One or more tasks created under this Idempotency-Key were deleted" },
    422: {
      description: "Task creation blocked by an extension",
      schema: z.object({
        error: z.string(),
        extension: z.object({ id: z.string(), name: z.string() }),
        taskIndex: z.number().int().optional(),
      }),
    },
  },
});

const createTask = route({
  method: "post",
  path: "/api/tasks",
  pattern: ["api", "tasks"],
  session: bodyTask("parentTaskId"),
  rbac: { permission: "task.create.own" },
  summary: "Create a new task",
  tags: ["Tasks"],
  headers: idempotencyKeyHeader("creates one task (a replay returns that task as it is now)"),
  body: z
    .object({
      task: z.string().min(1),
      agentId: z.string().optional(),
      routingReason: RoutingReasonSchema.optional(),
      routingNote: z.string().max(200).optional(),
      taskType: z.string().optional(),
      tags: z.array(z.string()).optional(),
      priority: z.number().int().min(0).max(100).optional(),
      dependsOn: z
        .array(z.string())
        .max(1000)
        .refine((arr) => new Set(arr).size <= 100, {
          message: "Task cannot declare more than 100 unique dependencies.",
        })
        .optional(),
      onDependencyFailed: TaskDependencyFailurePolicySchema.optional().describe(
        "Policy when a dependency in `dependsOn` fails or is cancelled: `cascade` (default) cascade-fails this task; `hold` leaves this task open so reopening and completing the failed dependency can unblock it.",
      ),
      offeredTo: z.string().optional(),
      dir: z.string().optional(),
      vcsRepo: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe(
          "A registered repo (`swarm_repos`), as `owner/repo` or its URL. The worker clones or refreshes it and loads its `CLAUDE.md`. Stored as the registered repo's URL; an unregistered or ambiguous repo is a 400.",
        ),
      parentTaskId: z.string().optional(),
      key: AssetKeySchema.optional(),
      source: AgentTaskSourceSchema.optional(),
      outputSchema: z.record(z.string(), z.unknown()).optional(),
      metadata: TaskMetadataSchema.optional().describe(
        "Optional caller-supplied JSON object for harness-agnostic task metadata (for example `{ nativeAgent: 'reviewer' }`).",
      ),
      contextKey: z.string().optional(),
      requestedByUserId: z.string().optional(),
      model: z
        .string()
        .optional()
        .describe(
          "Concrete model override for this task, interpreted by the assignee's harness/provider. The model must run on the assignee's harness (an Anthropic model on a Claude agent, an OpenAI model on a Codex agent); a mismatch is rejected.",
        ),
      modelTier: ModelTierSchema.optional(),
      /**
       * Accept a `model` the catalog does not list. Without it an unknown id is a 400; with it
       * the id is stored as given (a fresh launch, a private deployment).
       */
      allowCustomModel: z.boolean().optional(),
      effort: ReasoningEffortSchema.optional(),
      /** Model profile name, applied at claim. Exclusive with `model` and `modelTier`. */
      profile: z.string().trim().min(1).optional(),
      /** Model group name, resolved per agent at claim. Exclusive with `model`, `modelTier` and `profile`. */
      modelGroup: z.string().trim().min(1).optional(),
      continueModelGroup: z
        .boolean()
        .optional()
        .describe(
          "Retry a terminal parent's current profile on the same agent, preserving its model group and fallback history. Requires parentTaskId, profile and agentId matching that parent; exclusive with model, modelTier, modelGroup and offeredTo. Continuation state is read from the authorized parent, never supplied by the caller.",
        ),
      /**
       * Create in `draft` status instead of the normal pending/unassigned/offered
       * status (#1240) — the task exists and is visible to its owner, but is not
       * dispatch-eligible. Used by the UI composer while attachments are still
       * uploading; the caller MUST promote it via `POST /api/tasks/{id}/promote-draft`
       * once the upload batch settles (or it self-promotes on a timeout).
       */
      draft: z.boolean().optional(),
      status: z
        .enum(["backlog"])
        .optional()
        .describe(
          "Initial status. `backlog` parks the task with no owner (no Lead default): no agent can claim it from the pool until it is moved out of the backlog. Exclusive with agentId, offeredTo, draft and continueModelGroup.",
        ),
      slackChannelId: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe(
          "Slack channel the task's progress and outcome post to. Set together with `slackThreadTs`. Needs `task.slack.thread.bind`.",
        ),
      slackThreadTs: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe("Slack thread ts in `slackChannelId` the task posts into."),
      shareWithUserIds: ShareWithUserIdsSchema.optional(),
    })
    .superRefine((body, ctx) => {
      if (
        body.continueModelGroup &&
        (!body.parentTaskId ||
          !body.profile ||
          !body.agentId ||
          body.model !== undefined ||
          body.modelTier !== undefined ||
          body.modelGroup !== undefined ||
          body.offeredTo !== undefined)
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "continueModelGroup requires parentTaskId, profile and agentId, without model, modelTier, modelGroup or offeredTo.",
          path: ["continueModelGroup"],
        });
      }
      if ((body.slackChannelId === undefined) !== (body.slackThreadTs === undefined)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "slackChannelId and slackThreadTs must both be set, or both omitted.",
          path: [body.slackChannelId === undefined ? "slackChannelId" : "slackThreadTs"],
        });
      }
      if ((body.agentId !== undefined || body.offeredTo !== undefined) && !body.routingReason) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "routingReason is required when agentId or offeredTo is supplied.",
          path: ["routingReason"],
        });
      }
      if (
        body.status === "backlog" &&
        (body.agentId !== undefined ||
          body.offeredTo !== undefined ||
          body.draft ||
          body.continueModelGroup)
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "status 'backlog' creates an ownerless task: omit agentId, offeredTo, draft and continueModelGroup.",
          path: ["status"],
        });
      }
    }),
  responses: {
    201: { description: "Task created", schema: AgentTaskSchema },
    400: {
      description:
        "Validation error, an unknown `model` (set `allowCustomModel` to store a custom id), a `vcsRepo` that is not exactly one registered repo, agentId/offeredTo targets an extension identity, an unknown user in `shareWithUserIds`, or a malformed Idempotency-Key",
    },
    409: { description: "Idempotency-Key was already used for a different request" },
    410: { description: "The task created under this Idempotency-Key was deleted" },
    403: {
      description:
        "Parent/session access denied, unauthorized chat-thread or Slack-thread binding, routing requirements reject the assignment, `shareWithUserIds` from anyone but the session owner, or an Idempotency-Key replay of a task whose session the caller can no longer read",
    },
    422: {
      description: "Task creation blocked by an extension",
      schema: z.object({
        error: z.string(),
        extension: z.object({ id: z.string(), name: z.string() }),
      }),
    },
  },
});

const promoteDraftTaskRoute = route({
  method: "post",
  path: "/api/tasks/{id}/promote-draft",
  pattern: ["api", "tasks", null, "promote-draft"],
  session: { taskParam: "id" },
  summary: "Promote a draft task out of the pre-dispatch draft state",
  description:
    "Transitions a `draft` task (#1240 — created with attachments still uploading) to its normal dispatch-eligible status: `offered` if it was offered to an agent, `pending` if it has an owning agent (the common case — UI-composer tasks default to Lead), otherwise `unassigned`. Called by the UI composer once its attachment upload batch settles, whether every file uploaded, some failed, or all failed — a draft must never be stranded by an upload error. Idempotent: calling it on a task that already left `draft` returns the current task unchanged rather than erroring, so a retried request is safe.",
  tags: ["Tasks"],
  params: z.object({ id: z.string() }),
  rbac: { permission: "task.action.own" },
  responses: {
    200: { description: "Task promoted (or already out of draft)", schema: AgentTaskSchema },
    403: { description: "Caller does not own this task" },
    404: { description: "Task not found" },
  },
});

const updateSession = route({
  method: "put",
  path: "/api/tasks/{id}/session",
  pattern: ["api", "tasks", null, "session"],
  session: { taskParam: "id" },
  summary: "Update provider session ID and harness metadata for a task",
  tags: ["Tasks"],
  params: z.object({ id: z.string() }),
  body: z.union([
    z.object({
      claudeSessionId: z.string().min(1),
      provider: z.literal("devin"),
      model: z.string().optional(),
      providerMeta: z.object({
        sessionUrl: z.string(),
        maxAcuLimit: z.number().optional(),
        acuCostUsd: z.number().optional(),
      }),
    }),
    z.object({
      claudeSessionId: z.string().min(1),
      provider: ProviderNameSchema.exclude(["devin"]).optional(),
      model: z.string().optional(),
      // Effort the session runs at; null when the harness default applies.
      effort: ReasoningEffortSchema.nullable().optional(),
      providerMeta: z
        .object({
          transport: z.enum(["cli", "sdk"]).optional(),
          nativeAgent: z.string().optional(),
        })
        .optional(),
      harnessVariant: z.string().optional(),
      harnessVariantMeta: z.record(z.string(), z.unknown()).optional(),
    }),
  ]),
  responses: {
    200: { description: "Session ID updated", schema: AgentTaskSchema },
    404: { description: "Task not found" },
  },
  rbac: {
    ungated:
      "worker runner endpoint for its own task; the route's session posture gates any user caller",
  },
});

const cancelTaskRoute = route({
  method: "post",
  path: "/api/tasks/{id}/cancel",
  pattern: ["api", "tasks", null, "cancel"],
  session: { taskParam: "id" },
  rbac: { permission: "task.cancel.own" },
  summary: "Cancel a pending or in-progress task",
  tags: ["Tasks"],
  params: z.object({ id: z.string() }),
  responses: {
    200: { description: "Task cancelled", schema: TaskActionResultSchema },
    400: { description: "Cannot cancel terminal task" },
    403: { description: "Agent caller is neither a lead nor the task creator" },
    404: { description: "Task not found" },
  },
});

const reopenTaskRoute = route({
  method: "post",
  path: "/api/tasks/{id}/reopen",
  pattern: ["api", "tasks", null, "reopen"],
  session: { taskParam: "id" },
  rbac: { permission: "task.action.own" },
  summary: "Reopen a failed task in place",
  description:
    "Transitions a `failed` task back to `pending` (if assigned to an existing agent, or when `agentId` is given) or `unassigned` (if unassigned, if the previous assignee no longer exists, or when `unassign: true`). Clears terminal fields (`finishedAt`, `failureReason`, `statusKind`, `output`, `notifiedAt`) while recording a `task_reopened` history entry. Refuses non-failed tasks and workflow-owned tasks (`workflowRunId` / `workflowRunStepId`).",
  tags: ["Tasks"],
  params: z.object({ id: z.string() }),
  body: z
    .object({
      reason: z.string().trim().min(1).max(1000).optional(),
      unassign: z.boolean().optional(),
      agentId: z.string().trim().min(1).optional(),
    })
    .superRefine((body, ctx) => {
      if (body.unassign && body.agentId) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Cannot specify both unassign and agentId.",
          path: ["agentId"],
        });
      }
    }),
  responses: {
    200: { description: "Task reopened", schema: TaskActionResultSchema },
    400: {
      description:
        "Validation error, task is not failed, task is workflow-owned, or target agent is an extension identity",
    },
    403: {
      description:
        "Caller does not own this task, agent caller is neither a lead nor the task creator, or target agent violates task routing affinity",
    },
    404: { description: "Task or target agent not found" },
  },
});

const steerTaskRoute = route({
  method: "post",
  path: "/api/tasks/{id}/steer",
  pattern: ["api", "tasks", null, "steer"],
  session: { taskParam: "id" },
  summary: "Deliver a steering message to a running task",
  tags: ["Tasks"],
  params: z.object({ id: z.string() }),
  body: z.object({
    message: z.string().min(1),
    mode: SteerModeSchema.default("queue"),
    onUnsupported: OnUnsupportedSchema,
    // Which surface the message came from. Defaults to "api" for raw callers;
    // the UI, Slack and the script SDK identify themselves so the activity
    // feed can say where a steer originated.
    source: SteeringSourceSchema.optional(),
    requestedByUserId: z.string().optional(),
    // Files uploaded to this task first (`POST /api/fs/tasks/{id}/files`).
    // The worker receives a fetch command for each one.
    attachmentIds: z.array(z.string().min(1)).max(MAX_STEERING_ATTACHMENTS).optional(),
    shareWithUserIds: ShareWithUserIdsSchema.optional(),
  }),
  rbac: { permission: "task.steer.own" },
  responses: {
    200: {
      description: "Steering accepted (see `outcome` for what actually happened)",
      schema: SteerResultSchema,
    },
    400: { description: "Validation error, or an unknown user in `shareWithUserIds`" },
    403: {
      description:
        "Caller cannot steer this task, or cannot share its session (`shareWithUserIds`)",
    },
    404: { description: "Task not found" },
    422: {
      description: "Requested mode unsupported by the target harness and onUnsupported=fail",
    },
  },
});

const getTaskSteeringMessagesRoute = route({
  method: "get",
  path: "/api/tasks/{id}/steering-messages",
  pattern: ["api", "tasks", null, "steering-messages"],
  session: { taskParam: "id" },
  summary: "List steering messages for a task",
  tags: ["Tasks"],
  params: z.object({ id: z.string() }),
  responses: {
    200: { description: "Steering messages", schema: SteeringMessagesListSchema },
    404: { description: "Task not found" },
  },
});

const getPendingSteeringMessagesRoute = route({
  method: "get",
  path: "/api/steering-messages",
  pattern: ["api", "steering-messages"],
  summary: "List pending steering messages for the current worker",
  tags: ["Tasks"],
  query: z.object({ taskId: z.string().optional() }),
  auth: { apiKey: true, agentId: true },
  responses: {
    200: { description: "Pending steering messages", schema: SteeringMessagesListSchema },
    400: { description: "Missing X-Agent-ID header" },
    404: { description: "Agent not found" },
  },
});

const markSteeringDeliveredRoute = route({
  method: "post",
  path: "/api/steering-messages/{id}/delivered",
  pattern: ["api", "steering-messages", null, "delivered"],
  session: { steeringParam: "id" },
  summary: "Mark a steering message delivered",
  tags: ["Tasks"],
  params: z.object({ id: z.string() }),
  body: z.object({ mode: SteerModeSchema, taskId: SteeringCallbackTaskIdSchema }),
  auth: { apiKey: true, agentId: true },
  rbac: {
    ungated:
      "worker callback scoped by required X-Agent-ID and verified against the steering message task assignee",
  },
  responses: {
    200: {
      description: "Steering message delivery recorded",
      schema: SteeringMessageEnvelopeSchema,
    },
    400: { description: "Missing X-Agent-ID header or validation error" },
    403: { description: "Steering message task is assigned to another agent" },
    404: { description: "Agent or steering message not found" },
    409: { description: "Steering message moved to another task" },
  },
});

const markSteeringHandledRoute = route({
  method: "post",
  path: "/api/steering-messages/{id}/handled",
  pattern: ["api", "steering-messages", null, "handled"],
  session: { steeringParam: "id" },
  summary: "Mark a steering message handled",
  description:
    "Optionally accepts a JSON body `{ note?: string }` — a short acceptance note describing how the steering was incorporated, persisted as `handledNote`.",
  tags: ["Tasks"],
  params: z.object({ id: z.string() }),
  auth: { apiKey: true, agentId: true },
  rbac: {
    ungated:
      "worker acknowledgement scoped by required X-Agent-ID and verified against the steering message task assignee",
  },
  responses: {
    200: {
      description: "Steering message acknowledgement recorded",
      schema: SteeringMessageEnvelopeSchema,
    },
    400: { description: "Missing X-Agent-ID header or validation error" },
    403: { description: "Steering message task is assigned to another agent" },
    404: { description: "Agent or steering message not found" },
  },
});

const markSteeringUndeliverableRoute = route({
  method: "post",
  path: "/api/steering-messages/{id}/undeliverable",
  pattern: ["api", "steering-messages", null, "undeliverable"],
  session: { steeringParam: "id" },
  summary: "Promote an undeliverable steering message",
  tags: ["Tasks"],
  params: z.object({ id: z.string() }),
  body: z.object({ reason: z.string().min(1), taskId: SteeringCallbackTaskIdSchema }),
  auth: { apiKey: true, agentId: true },
  rbac: {
    ungated:
      "worker callback scoped by required X-Agent-ID and verified against the steering message task assignee",
  },
  responses: {
    200: {
      description: "Steering message promoted to a follow-up task",
      schema: SteeringUndeliverableResponseSchema,
    },
    400: { description: "Missing X-Agent-ID header or validation error" },
    403: { description: "Steering message task is assigned to another agent" },
    404: { description: "Agent or steering message not found" },
    409: { description: "Steering message moved to another task" },
  },
});

const getTask = route({
  method: "get",
  path: "/api/tasks/{id}",
  pattern: ["api", "tasks", null],
  session: { taskParam: "id" },
  summary: "Get task details with logs and attachments",
  description:
    "Returns the full `AgentTask` row decorated with `logs` (capped by `logsLimit`) and `attachments` (pointer-based artifacts stored on the task, ordered by `created_at`).",
  tags: ["Tasks"],
  params: z.object({ id: z.string() }),
  query: z.object({
    /** Max number of log entries to return (newest-first). Default 200. */
    logsLimit: z.coerce.number().int().min(1).max(1000).optional(),
  }),
  responses: {
    200: { description: "Task with logs and attachments", schema: GetTaskResponseSchema },
    403: { description: "A user caller cannot read the task's session" },
    404: { description: "Task not found" },
  },
});

const getTaskLineageRoute = route({
  method: "get",
  path: "/api/tasks/{id}/lineage",
  pattern: ["api", "tasks", null, "lineage"],
  session: { taskParam: "id" },
  summary: "Get the tree a task belongs to (ancestors and descendants)",
  description: `Follows \`parentTaskId\` up to the topmost ancestor, then returns every descendant of that root as slim task rows, the task's own subtree first. Bounded: at most ${TASK_LINEAGE_LIMITS.maxAncestors} hops up, \`maxDepth\` levels down and about twice \`maxNodes\` rows; \`truncated\` is true when any task in the tree is missing from the response.`,
  tags: ["Tasks"],
  params: z.object({ id: z.string() }),
  query: z.object({
    maxNodes: z.coerce.number().int().min(1).max(TASK_LINEAGE_LIMITS.maxNodes).optional(),
    maxDepth: z.coerce.number().int().min(1).max(TASK_LINEAGE_LIMITS.maxDepth).optional(),
  }),
  responses: {
    200: {
      description: "The lineage tree as a flat list linked by `parentTaskId`",
      schema: z.object({
        rootTaskId: z.string(),
        tasks: z.array(AgentTaskSummarySchema.extend({ workflowRunId: z.string().optional() })),
        truncated: z.boolean(),
      }),
    },
    403: { description: "A user caller cannot read the task's session" },
    404: { description: "Task not found" },
  },
});

const updateTaskProgressRoute = route({
  method: "post",
  path: "/api/tasks/{id}/progress",
  pattern: ["api", "tasks", null, "progress"],
  session: { taskParam: "id" },
  summary: "Update task progress text",
  tags: ["Tasks"],
  rbac: { permission: "task.progress.write" },
  params: z.object({ id: z.string() }),
  body: z.object({
    progress: z.string().min(1),
    claimEpoch: z.number().int().min(0).optional(),
  }),
  responses: {
    200: {
      description: "Progress updated; a no-op once the task is terminal",
      schema: z.object({ success: z.literal(true) }),
    },
    403: { description: "Task is assigned to another agent" },
    404: { description: "Task not found" },
    409: { description: "Stale task claim epoch" },
  },
});

const finishTask = route({
  method: "post",
  path: "/api/tasks/{id}/finish",
  pattern: ["api", "tasks", null, "finish"],
  session: { taskParam: "id" },
  summary: "Mark task as completed, failed, or skipped (runner endpoint)",
  description:
    "`skipped` ends a task that is not the caller's to handle. It needs a one-line reason in `failureReason` (or `output`), keeps `output` empty, posts nothing, and creates no follow-up. `failed` on an offer the caller holds in review hands it back to the pool as `unassigned`.",
  tags: ["Tasks"],
  params: z.object({ id: z.string() }),
  body: z.object({
    status: z.enum(["completed", "failed", "skipped"]),
    output: z.string().optional(),
    failureReason: z.string().optional(),
    force: z.boolean().optional(),
    /** Harness that ran the task. Recorded only when no session reported one (spawn failure). */
    provider: ProviderNameSchema.optional(),
    /** Claim epoch from the poll/claim response; rejects delayed writes from an older attempt. */
    claimEpoch: z.number().int().min(0).optional(),
  }),
  auth: { apiKey: true, agentId: true },
  responses: {
    200: { description: "Task finished", schema: FinishTaskSuccessSchema },
    400: { description: "Invalid status, or a skip without a reason" },
    403: { description: "Not assigned to this agent" },
    404: { description: "Task not found" },
    409: {
      description: "Differing terminal result text was discarded",
      schema: FinishTaskConflictSchema,
    },
  },
  rbac: {
    ungated:
      "worker runner endpoint for its own task; the route's session posture gates any user caller",
  },
});

const listPausedTasks = route({
  method: "get",
  path: "/api/paused-tasks",
  pattern: ["api", "paused-tasks"],
  summary: "Get paused tasks for this agent",
  tags: ["Tasks"],
  auth: { apiKey: true, agentId: true },
  responses: {
    200: {
      description: "Paused task list",
      schema: z.object({
        tasks: z.array(
          AgentTaskSchema.extend({
            attachments: z.array(TaskAttachmentSchema),
            // Same requester projection a fresh task_assigned trigger carries,
            // so a resumed session gets the same requester-profile prompt.
            requestedBy: TaskRequestedBySchema.optional(),
            threadParticipants: TaskThreadParticipantsSchema.optional(),
            // The claimed profile's pooled-key allowlist, read again from the
            // profile, so the recovery spawn picks keys as the claim did.
            credentialAllowlist: ModelProfileCredentialsSchema.optional(),
          }),
        ),
      }),
    },
  },
});

const pauseTaskRoute = route({
  method: "post",
  path: "/api/tasks/{id}/pause",
  pattern: ["api", "tasks", null, "pause"],
  session: { taskParam: "id" },
  rbac: { permission: "task.action.own" },
  summary: "Pause an in-progress task",
  tags: ["Tasks"],
  params: z.object({ id: z.string() }),
  responses: {
    200: { description: "Task paused", schema: TaskActionResultSchema },
    400: { description: "Task not in_progress" },
    403: { description: "Task belongs to another agent" },
    404: { description: "Task not found" },
  },
});

const resumeTaskRoute = route({
  method: "post",
  path: "/api/tasks/{id}/resume",
  pattern: ["api", "tasks", null, "resume"],
  session: { taskParam: "id" },
  rbac: { permission: "task.action.own" },
  summary: "Resume a paused task",
  tags: ["Tasks"],
  params: z.object({ id: z.string() }),
  responses: {
    200: { description: "Task resumed", schema: TaskActionResultSchema },
    400: { description: "Task not paused" },
    403: { description: "Task belongs to another agent" },
    404: { description: "Task not found" },
  },
});

const runTaskUiActionRoute = route({
  method: "post",
  path: "/api/tasks/{id}/ui-actions/{actionId}",
  pattern: ["api", "tasks", null, "ui-actions", null],
  session: { taskParam: "id" },
  rbac: { permission: "task.action.own" },
  summary: "Run the action a task card Button declares",
  description:
    "Runs a task card action. Only the task requester may run it: a user token, or the operator key with the requester in `X-Swarm-User-Id`. Agent callers, and operator calls with no picked user, get 403. Needs UI_SPEC_ACTIONS_ENABLED=true. A `follow_up` action runs once per task and action. A `script` action re-runs its allowlisted script (UI_SPEC_SCRIPT_ACTIONS) and returns the new card; it can run again after a 30 s cooldown.",
  tags: ["Tasks"],
  params: z.object({ id: z.string(), actionId: z.string() }),
  responses: {
    200: {
      description:
        "The follow-up started or already ran, or the script action replaced the card (`refreshed`, with the new `uiSpec`)",
      schema: z.object({
        status: z.enum(["started", "already_done", "refreshed"]),
        taskId: z.string().optional(),
        uiSpec: TaskUiSpecSchema.optional(),
      }),
    },
    403: {
      description:
        "Only the task requester may run the action, or the action's script is not allowlisted or changed since it was allowlisted",
    },
    404: { description: "Task or action not found" },
    409: {
      description:
        "Card actions are turned off (UI_SPEC_ACTIONS_ENABLED), or the script action is already running (with `Retry-After`)",
    },
    422: { description: "The script failed or returned an invalid card; the old card stays" },
    429: {
      description: "The script action ran recently; `Retry-After` says when it can run again",
    },
  },
});

const supersedeTaskRoute = route({
  method: "post",
  path: "/api/tasks/{id}/supersede",
  pattern: ["api", "tasks", null, "supersede"],
  session: { taskParam: "id" },
  summary: "Supersede an in-progress task (terminate + spawn resume follow-up)",
  description:
    "Marks the original task `superseded` (terminal) and creates a fresh `taskType=\"resume\"` follow-up so a worker can pick up the work in a new provider session. Workflow-step tasks (those with `workflowRunStepId`) are carved out: the original is marked `failed` with reason `superseded_workflow_task` and no follow-up is created — the workflow engine's retry/failure policy applies, and the task moves to `superseded` once the engine queues the step's retry or the step ends without failing. With `reason: provider_fallback` (and its `errorClass`), the resume runs on the same agent: on the same profile while a key-scoped error (`rate_limit`, `credits`) leaves another unbenched key in its pool, else on the next fallback profile that passes the profile check. A model group task whose members on the agent's harness are used up moves to the next member on another harness, as a pool task only that harness's agents claim, when `workspace` shows no unsaved change since the work began on this agent; when none is left, or the task is a workflow step, nothing changes and `kind: noFallback` tells the worker to fail the task itself, led by `failureReason` when set.",
  tags: ["Tasks"],
  params: z.object({ id: z.string() }),
  body: z
    .object({
      reason: ResumeReasonSchema,
      errorClass: ProviderErrorClassSchema.optional(),
      workspace: z
        .object({
          latestChangeAt: z.string().datetime().nullable(),
        })
        .optional()
        .describe(
          "The worker's git workspace: `latestChangeAt` is its newest unsaved change (uncommitted or unpushed), null when there is none. Sent with `provider_fallback`; without it the resume never leaves the agent.",
        ),
    })
    .refine((body) => (body.reason === "provider_fallback") === (body.errorClass !== undefined), {
      message: "`errorClass` is required with `reason: provider_fallback` and only allowed with it",
      path: ["errorClass"],
    }),
  auth: { apiKey: true, agentId: true },
  responses: {
    200: {
      description: "Task superseded (or workflow-failed)",
      schema: SupersedeTaskResponseSchema,
    },
    400: { description: "Task not in_progress" },
    403: { description: "Task belongs to another agent" },
    404: { description: "Task not found" },
  },
  rbac: {
    ungated:
      "worker runner endpoint for its own task; the route's session posture gates any user caller",
  },
});

const updateTaskVcsRoute = route({
  method: "patch",
  path: "/api/tasks/{id}/vcs",
  pattern: ["api", "tasks", null, "vcs"],
  session: { taskParam: "id" },
  summary: "Update VCS (PR/MR) info for a task",
  tags: ["Tasks"],
  params: z.object({ id: z.string() }),
  body: z.object({
    vcsProvider: z.enum(["github", "gitlab", "azure-devops", "bitbucket"]),
    vcsRepo: z.string(),
    vcsNumber: z.number().int().positive(),
    vcsUrl: z.string().url(),
  }),
  responses: {
    200: { description: "VCS info updated", schema: AgentTaskSchema },
    403: { description: "Task belongs to another token agent" },
    404: { description: "Task not found" },
  },
  auth: { apiKey: true },
  rbac: {
    ungated:
      "worker runner endpoint for its own task; the route's session posture gates any user caller",
  },
});

const updateTaskTitleRoute = route({
  method: "patch",
  path: "/api/tasks/{id}/title",
  pattern: ["api", "tasks", null, "title"],
  session: { taskParam: "id" },
  summary: "Set or clear a task's display title (session rename)",
  description:
    "Sets a human-facing display title override on a task. The sessions UI only reads this from root tasks (session list items), but titles on child tasks are harmless. Pass `title: null` (or an empty string) to clear the override and fall back to the task prompt.",
  tags: ["Tasks"],
  params: z.object({ id: z.string() }),
  body: z.object({
    title: z.string().trim().max(120).nullable(),
  }),
  responses: {
    200: { description: "Title updated", schema: z.object({ task: AgentTaskSchema }) },
    404: { description: "Task not found" },
  },
  auth: { apiKey: true },
  rbac: { permission: "task.action.own" },
});

/**
 * Only dashboard presentation tags (`ui:` namespace). Every other tag drives
 * behaviour (classification such as `heartbeat`, routing, follow-ups) and is
 * set by the server, never through this route.
 */
const TaskTagListSchema = z
  .array(
    z
      .string()
      .regex(/^ui:[a-z0-9][a-z0-9-]{0,60}$/, "Only ui: presentation tags can be changed here"),
  )
  .max(20);

const updateTaskTagsRoute = route({
  method: "patch",
  path: "/api/tasks/{id}/tags",
  pattern: ["api", "tasks", null, "tags"],
  session: { taskParam: "id" },
  summary: "Add or remove task tags",
  description:
    "Adds the `add` tags and removes the `remove` tags. A tag in both lists is removed. Only `ui:` presentation tags are accepted (400 otherwise); tags that drive behaviour are server-owned. The dashboard uses `ui:dismissed` to hide a failed task from Home's Needs you. Does not change `lastUpdatedAt`.",
  tags: ["Tasks"],
  params: z.object({ id: z.string() }),
  body: z
    .object({
      add: TaskTagListSchema.optional(),
      remove: TaskTagListSchema.optional(),
    })
    .refine((body) => (body.add?.length ?? 0) + (body.remove?.length ?? 0) > 0, {
      message: "Give at least one tag to add or remove",
    }),
  responses: {
    200: { description: "Tags updated", schema: z.object({ task: AgentTaskSchema }) },
    403: { description: "Task belongs to another user" },
    404: { description: "Task not found" },
  },
  auth: { apiKey: true },
  rbac: { permission: "task.action.own" },
});

async function canSteerTask(
  req: IncomingMessage,
  myAgentId: string | undefined,
  task: AgentTask,
  sessionAccess: SessionAccess = "none",
): Promise<boolean> {
  const userId = authUserId(getRequestAuth(req));
  const resource: RbacResource = {
    kind: "task",
    taskId: task.id,
    // A user with a write share steers as if the session were their own; the
    // verb gate (and any role grant) still applies. Only an actual share
    // counts: `owner` from an ownerless root must not widen steering.
    requestedByUserId: userId && sessionAccess === "write" ? userId : task.requestedByUserId,
    creatorAgentId: task.creatorAgentId,
    agentId: task.agentId,
  };
  const principal = await requestPrincipal(req, myAgentId, { requireRegisteredAgent: true });
  if (!principal) return false;
  const verb = principal.kind === "agent" ? "task.steer.any" : "task.steer.own";

  return can({ principal, verb, resource, source: "http" }).allow;
}

/**
 * Ownership gate for `task.action.own` — single verb, no `.any` counterpart:
 * the underlying `requester-owns-task` policy already lets any non-user
 * principal (agent/operator) through, so agent-side callers never need a
 * separate escalated verb. User principals must match the task's
 * `requestedByUserId`. Used by `POST /api/tasks/{id}/promote-draft`.
 */
async function canActOnOwnTask(
  req: IncomingMessage,
  myAgentId: string | undefined,
  task: AgentTask,
): Promise<boolean> {
  const resource: RbacResource = {
    kind: "task",
    taskId: task.id,
    requestedByUserId: task.requestedByUserId,
    creatorAgentId: task.creatorAgentId,
    agentId: task.agentId,
  };
  const principal = await requestPrincipal(req, myAgentId, { requireRegisteredAgent: true });
  if (!principal) return false;

  return can({ principal, verb: "task.action.own", resource, source: "http" }).allow;
}

/**
 * Principal for task writes (progress, cancel). Workers share the swarm API
 * key, so on an operator bearer the X-Agent-ID header is the caller's
 * identity, as in POST /api/tasks/{id}/finish. A keyed call without it (the
 * runner wrapper, the dashboard) stays the operator.
 */
async function resolveTaskWritePrincipal(
  req: IncomingMessage,
  myAgentId: string | undefined,
): Promise<RbacPrincipal> {
  return agentFirstPrincipal(req, myAgentId);
}

/**
 * May this caller bind a new task to a chat thread? The operator may. An agent needs the
 * lead's chat post permission. A user needs admin, or a role with `integration.chat.post`.
 */
async function mayBindChatThread(principal: RbacPrincipal): Promise<boolean> {
  if (principal.kind === "operator") return true;
  if (principal.kind === "user") {
    if (!isRbacEnabled()) return true;
    const grant = await getUserGrant(principal.userId);
    return grant.grantsAll || grant.verbs.has("integration.chat.post");
  }
  return can({
    principal,
    verb: "integration.chat.post",
    resource: { kind: "none" },
    source: "http",
  }).allow;
}

/**
 * May this caller bind a new task to a Slack thread? The task's agent then posts its progress
 * and outcome there. The operator may; an agent uses `send-task`. A user needs admin, or a
 * role with `task.slack.thread.bind`.
 */
async function mayBindSlackThread(principal: RbacPrincipal): Promise<boolean> {
  if (principal.kind === "user") {
    if (!isRbacEnabled()) return true;
    const grant = await getUserGrant(principal.userId);
    return grant.grantsAll || grant.verbs.has("task.slack.thread.bind");
  }
  return can({
    principal,
    verb: "task.slack.thread.bind",
    resource: { kind: "none" },
    source: "http",
  }).allow;
}

/**
 * Sibling awareness copies the open tasks under a contextKey into the new task, and may pick
 * one as its parent. A non-admin user may name a context only when they may write each of
 * its open tasks.
 */
async function deniesForeignContext(req: IncomingMessage, contextKey: string): Promise<boolean> {
  const auth = getRequestAuth(req);
  if (auth?.kind !== "user" || !isRbacEnabled()) return false;
  if ((await getUserGrant(auth.userId)).grantsAll) return false;
  for (const task of await getInProgressTasksByContextKey(contextKey)) {
    if (await deniesNonOwnerTaskWrite(req, task)) return true;
  }
  return false;
}

export { resolveTaskRequester };

// ─── Handler ─────────────────────────────────────────────────────────────────

export async function handleTasks(
  req: IncomingMessage,
  res: ServerResponse,
  pathSegments: string[],
  queryParams: URLSearchParams,
  myAgentId: string | undefined,
): Promise<boolean> {
  if (pathSegments[0] === "api" && pathSegments[1] === "tasks" && rejectGuest(req, res)) {
    return true;
  }
  if (listTasks.match(req.method, pathSegments)) {
    const parsed = await listTasks.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;

    // Multi-status CSV: split on `,` and validate each token against the
    // canonical enum. Empty / single-status callers still work.
    let status: AgentTaskStatus | AgentTaskStatus[] | undefined;
    if (parsed.query.status) {
      const tokens = parsed.query.status
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const validated: AgentTaskStatus[] = [];
      for (const tok of tokens) {
        const result = AgentTaskStatusSchema.safeParse(tok);
        if (!result.success) {
          jsonError(res, `Invalid status token: ${tok}`, 400);
          return true;
        }
        validated.push(result.data);
      }
      status = validated.length === 1 ? validated[0] : validated;
    }

    let source: AgentTaskSource[] | undefined;
    if (parsed.query.source) {
      const tokens = parsed.query.source
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const validated: AgentTaskSource[] = [];
      for (const tok of tokens) {
        const result = AgentTaskSourceSchema.safeParse(tok);
        if (!result.success) {
          jsonError(res, `Invalid source token: ${tok}`, 400);
          return true;
        }
        validated.push(result.data);
      }
      if (validated.length > 0) source = validated;
    }

    const tags = parsed.query.tags
      ?.split(",")
      .map((t) => t.trim())
      .filter(Boolean);

    // Every shape carries task text, so a user sees only sessions they can
    // read, and `total` counts the same rows.
    const actor = await resolveSessionActor(req, myAgentId, {
      allUsers: parsed.query.scope === "all",
    });
    const filters = {
      status,
      statusKind: parsed.query.statusKind,
      agentId: parsed.query.agentId || undefined,
      scheduleId: parsed.query.scheduleId || undefined,
      workflowRunId: parsed.query.workflowRunId,
      key: parsed.query.key,
      keyPrefix: parsed.query.keyPrefix,
      search: parsed.query.search || undefined,
      includeHeartbeat: parsed.query.includeHeartbeat === "true" || undefined,
      readyOnly: parsed.query.readyOnly === "true" || undefined,
      createdAfter: parsed.query.createdAfter || undefined,
      createdBefore: parsed.query.createdBefore || undefined,
      source,
      tags: tags && tags.length > 0 ? tags : undefined,
      requestedByUserId:
        parsed.query.requestedByUserId && parsed.query.requestedByUserId !== "none"
          ? parsed.query.requestedByUserId
          : undefined,
      requestedByUserIdIsNull: parsed.query.requestedByUserId === "none" || undefined,
      orderBy: parsed.query.orderBy,
      limit: parsed.query.limit,
      offset: parsed.query.offset,
      readableBy: readableByFor(actor),
    };
    // List responses default to slim (full `task` text → bounded `taskPreview`,
    // heavy blobs dropped); `?fields=full` restores the full `AgentTask`.
    const tasks =
      parsed.query.fields === "full"
        ? await getAllTasks(filters)
        : parsed.query.fields === "timeline"
          ? await getAllTasks(filters, { fields: "timeline" })
          : await getAllTasks(filters, { slim: true });
    // The COUNT(*) re-scans every matching row, so only pagers pay for it.
    // Page 1 counts; later pages reuse that count for 30 s.
    if (parsed.query.includeTotal === "true") {
      const { limit: _limit, offset: _offset, orderBy: _orderBy, ...totalKey } = filters;
      const total = await taskTotals.get(totalKey, filters.offset, () => getTasksCount(filters));
      listTasks.respond(res, 200, { tasks, total });
    } else {
      listTasks.respond(res, 200, { tasks });
    }
    return true;
  }

  if (createTaskBatch.match(req.method, pathSegments)) {
    const headerIdempotency = readIdempotencyKey(req, res, myAgentId);
    if (headerIdempotency === null) return true;
    const parsed = await createTaskBatch.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;

    const bodyKey = parsed.body.idempotencyKey;
    if (headerIdempotency && bodyKey && headerIdempotency.key !== bodyKey) {
      jsonError(res, "Conflicting Idempotency-Key header and body idempotencyKey", 400);
      return true;
    }

    let claim: TaskIdempotencyClaim | undefined;
    const resolvedKey = headerIdempotency?.key ?? bodyKey;
    if (resolvedKey) {
      const principalId = headerIdempotency?.principal ?? idempotencyPrincipal(req, myAgentId);
      if (!principalId) {
        jsonError(res, "Idempotency-Key needs an identified caller", 400);
        return true;
      }
      claim = {
        principal: principalId,
        key: resolvedKey,
        fingerprint: requestFingerprint("task.batch_create", {
          parentTaskId: parsed.body.parentTaskId,
          tasks: parsed.body.tasks,
        }),
      };
    }

    const sessionActor = await resolveSessionActor(req, myAgentId);
    const readableBy = readableByFor(sessionActor);

    const replayBatchCreate = async (): Promise<boolean> => {
      if (!claim) return false;
      const accepted = await findAcceptedTaskBatchCreate(claim);
      if (!accepted) return false;
      if (accepted.fingerprint !== claim.fingerprint) {
        jsonError(res, "Idempotency-Key was already used for a different request", 409);
        return true;
      }
      const replayed = await loadReplayedBatchTasks(accepted.entries);
      if (replayed.missingTaskIds.length > 0) {
        jsonError(res, "One or more tasks created under this Idempotency-Key were deleted", 410);
        return true;
      }
      if (readableBy) {
        const readableIds = await getStorage().repos.tasks.findReadableTaskIds(
          replayed.tasks.map((t) => t.id),
          readableBy,
        );
        if (replayed.tasks.some((t) => !readableIds.has(t.id))) {
          jsonError(res, SESSION_READ_DENIED, 403);
          return true;
        }
      }
      res.setHeader(IDEMPOTENT_REPLAYED_HEADER, "true");
      createTaskBatch.respond(res, 200, {
        tasks: replayed.tasks,
        keyMap: replayed.keyMap,
        replayed: true,
      });
      return true;
    };
    if (await replayBatchCreate()) return true;

    const dag = validateAndOrderTaskPlan(parsed.body.tasks);
    if (!dag.ok) {
      jsonError(res, dag.message, 400);
      return true;
    }

    const extCheck = await validateExternalDependencies(dag.plan.externalDepIds, { readableBy });
    if (!extCheck.ok) {
      jsonError(res, extCheck.message, extCheck.status);
      return true;
    }

    const trustedUserId = await resolveHttpRequesterUserId(req, myAgentId);
    const principal = await resolveTaskWritePrincipal(req, myAgentId);
    const swarmRepos = parsed.body.tasks.some((item) => item.vcsRepo)
      ? await getSwarmRepos()
      : null;
    const parentCache = new Map<string, AgentTask | null>();
    const preparedByIndex: PreparedBatchItem[] = [];

    for (let i = 0; i < parsed.body.tasks.length; i++) {
      const item = parsed.body.tasks[i]!;
      const label = item.key ? `tasks[${i}] ("${item.key}")` : `tasks[${i}]`;
      const requestedByUserId = await resolveTaskRequester(
        req,
        myAgentId,
        item.requestedByUserId,
        trustedUserId,
      );

      let vcsRepo: string | undefined;
      if (item.vcsRepo && swarmRepos) {
        const requested = item.vcsRepo;
        const [repo, ...others] = swarmRepos.filter((r) => vcsRepoUrlMatches(r.url, requested));
        if (!repo) {
          jsonError(res, `${label}: Unknown repo "${requested}": register it in Repos first.`, 400);
          return true;
        }
        if (others.length > 0) {
          jsonError(
            res,
            `${label}: Repo "${requested}" matches several registered repos: pass its URL.`,
            400,
          );
          return true;
        }
        vcsRepo = normalizeVcsRepo(repo.url);
      }

      const effectiveParentTaskId = item.parentTaskId ?? parsed.body.parentTaskId;
      let parentTask: AgentTask | null = null;
      if (effectiveParentTaskId) {
        if (!parentCache.has(effectiveParentTaskId)) {
          parentCache.set(effectiveParentTaskId, await getTaskById(effectiveParentTaskId));
        }
        parentTask = parentCache.get(effectiveParentTaskId) ?? null;
        if (!parentTask) {
          jsonError(res, `${label}: Parent task "${effectiveParentTaskId}" not found.`, 400);
          return true;
        }
        if (await denyParentAttach(req, res, myAgentId, parentTask, principal)) {
          return true;
        }
        if (parentTask.routingAffinityInvalid) {
          jsonError(res, `${label}: Cannot continue a task with an invalid routing affinity.`, 403);
          return true;
        }
      }

      if (
        item.contextKey &&
        item.contextKey !== parentTask?.contextKey &&
        chatThreadOfContextKey(item.contextKey) &&
        !(await mayBindChatThread(principal))
      ) {
        jsonError(
          res,
          "Permission denied: only a lead or an admin can bind a task to a chat thread.",
          403,
        );
        return true;
      }

      const contextSlack = slackChannelFromContextKey(item.contextKey);
      const bindsSlackThread =
        Boolean(item.slackChannelId) ||
        (contextSlack !== null &&
          (contextSlack.channelId !== parentTask?.slackChannelId ||
            contextSlack.threadTs !== parentTask?.slackThreadTs));
      if (bindsSlackThread && !(await mayBindSlackThread(principal))) {
        jsonError(
          res,
          "Permission denied: binding a task to a Slack thread needs task.slack.thread.bind.",
          403,
        );
        return true;
      }
      if (
        item.contextKey &&
        item.contextKey !== parentTask?.contextKey &&
        (await deniesForeignContext(req, item.contextKey))
      ) {
        jsonError(res, "You don't have access to the tasks in this context.", 403);
        return true;
      }

      const effectiveLeadOnly =
        Boolean(item.leadOnly) || parentTask?.routingAffinity?.leadOnly === true;
      const explicitRoutingAffinity =
        effectiveLeadOnly || item.requiredCapabilities?.length
          ? {
              leadOnly: effectiveLeadOnly,
              capabilities: [
                ...new Set([
                  ...(parentTask?.routingAffinity?.leadOnly
                    ? (parentTask.routingAffinity.capabilities ?? [])
                    : []),
                  ...(item.requiredCapabilities ?? []),
                ]),
              ],
            }
          : effectiveParentTaskId && (principal.kind === "user" || principal.kind === "operator")
            ? { capabilities: [] }
            : undefined;

      const targetAgentId = item.agentId || undefined;
      if (targetAgentId) {
        const targetAgent = await getAgentById(targetAgentId);
        if (!targetAgent) {
          jsonError(res, `${label}: Agent with ID "${targetAgentId}" not found.`, 400);
          return true;
        }
        if (isExtensionAgent(targetAgent)) {
          jsonError(res, `${label}: ${extensionAgentAssignmentError(targetAgent)}`, 400);
          return true;
        }
        if (
          explicitRoutingAffinity &&
          (explicitRoutingAffinity.leadOnly || explicitRoutingAffinity.capabilities.length > 0) &&
          !isAgentEligibleForTask(targetAgent, { routingAffinity: explicitRoutingAffinity })
        ) {
          jsonError(
            res,
            explicitRoutingAffinity.leadOnly
              ? `${label}: Lead-only task routing affinity does not authorize assignment or offer to agent "${targetAgentId}".`
              : `${label}: Task routing affinity does not authorize assignment or offer to agent "${targetAgentId}".`,
            403,
          );
          return true;
        }
      }

      const normalizedModel = splitLegacyModelAlias({
        model: item.model,
        modelTier: item.modelTier,
      });
      const modelError = await explicitModelErrorForAgent({
        model: normalizedModel.model,
        allowCustomModel: item.allowCustomModel,
        agentId: targetAgentId,
      });
      if (modelError) {
        jsonError(res, `${label}: ${modelError}`, 400);
        return true;
      }
      const profileError = await taskProfileError({
        profile: item.profile,
        modelGroup: item.modelGroup,
        ...normalizedModel,
        agentId: targetAgentId,
        vcsRepo: vcsRepo ?? parentTask?.vcsRepo,
      });
      if (profileError) {
        jsonError(res, `${label}: ${profileError}`, 400);
        return true;
      }

      let assetKey: string | undefined;
      try {
        const requestedAssetKey = item.assetKey ?? parentTask?.key;
        assetKey = requestedAssetKey
          ? await authorizeHttpAssetKeyWrite(req, myAgentId, requestedAssetKey, trustedUserId)
          : undefined;
      } catch (error) {
        if (error instanceof AssetKeyAuthorizationError) {
          jsonError(res, `${label}: ${error.message}`, error.statusCode);
          return true;
        }
        throw error;
      }

      const externalItemDeps = (item.dependsOn ?? []).filter(
        (dep): dep is string => typeof dep === "string",
      );
      try {
        const prepared = await prepareTaskWithSiblingAwareness(
          item.task,
          {
            key: assetKey,
            agentId: item.offerMode ? undefined : targetAgentId,
            offeredTo: item.offerMode ? targetAgentId : undefined,
            routingReason: targetAgentId ? item.routingReason : undefined,
            routingSource: targetAgentId ? "declared" : undefined,
            routingNote: item.routingNote,
            creatorAgentId: myAgentId || undefined,
            taskType: item.taskType || undefined,
            tags: item.tags || undefined,
            priority: item.priority,
            dependsOn: externalItemDeps,
            onDependencyFailed: item.onDependencyFailed,
            dir: item.dir || undefined,
            vcsRepo,
            parentTaskId: effectiveParentTaskId,
            inheritParentOutputSchema: principal.kind === "agent",
            routingAffinity: explicitRoutingAffinity,
            source: item.source || "api",
            outputSchema: item.outputSchema || undefined,
            followUpConfig: item.followUpConfig || undefined,
            metadata: item.metadata || undefined,
            contextKey: item.contextKey || undefined,
            slackChannelId: item.slackChannelId,
            slackThreadTs: item.slackThreadTs,
            slackUserId: item.slackUserId,
            overrideSlackContext: item.overrideSlackContext,
            requestedByUserId,
            ...normalizedModel,
            effort: item.effort,
            profile: item.profile,
            modelGroup: item.modelGroup,
          },
          { origin: "rest", allowCustomModel: item.allowCustomModel },
        );
        preparedByIndex.push({
          index: i,
          key: item.key,
          description: prepared.description,
          options: prepared.options,
          dependsOn: item.dependsOn ?? [],
        });
      } catch (error) {
        if (error instanceof TaskCreationBlockedError) {
          createTaskBatch.respond(res, 422, {
            error: error.reason,
            extension: error.extension,
            taskIndex: i,
          });
          return true;
        }
        throw error;
      }
    }

    const finalized = await finalizePreparedBatchDependencies(preparedByIndex, dag.plan, {
      readableBy,
    });
    if (!finalized.ok) {
      jsonError(res, finalized.message, finalized.status);
      return true;
    }

    try {
      const executed = await executeAtomicBatchPlan({
        preparedByIndex,
        plan: finalized.plan,
        claim,
      });

      for (let i = 0; i < executed.tasks.length; i++) {
        const task = executed.tasks[i]!;
        const source = parsed.body.tasks[i]?.source || "api";
        ensure({
          id: "created",
          flow: "task",
          runId: task.id,
          data: {
            taskId: task.id,
            agentId: task.agentId,
            source,
            status: task.status,
            task: task.task.slice(0, 200),
            priority: task.priority,
            tags: task.tags,
            parentTaskId: task.parentTaskId,
          },
        });
        if (principal.kind === "user" || principal.kind === "operator") {
          getStorage().afterCommit(() => mirrorSessionPrompt(task));
        }
      }

      createTaskBatch.respond(res, 201, {
        tasks: executed.tasks,
        keyMap: executed.keyMap,
        replayed: false,
      });
    } catch (error) {
      if (error instanceof IdempotencyKeyTakenError && (await replayBatchCreate())) return true;
      if (error instanceof BatchPlanError) {
        jsonError(res, error.message, error.status);
        return true;
      }
      if (error instanceof TaskRoutingAuthorizationError) {
        jsonError(res, error.message, 403);
        return true;
      }
      if (error instanceof ExtensionAgentAssignmentError) {
        jsonError(res, error.message, 400);
        return true;
      }
      if (modelGroupRefError(error)) {
        jsonError(res, "Unknown model group in batch task plan", 400);
        return true;
      }
      if (modelProfileRefError(error) === "missing") {
        jsonError(res, "Unknown model profile in batch task plan", 400);
        return true;
      }
      console.error("[HTTP] Failed to create task batch:", error);
      jsonError(res, "Failed to create task batch", 500);
    }
    return true;
  }

  if (createTask.match(req.method, pathSegments)) {
    const idempotency = readIdempotencyKey(req, res, myAgentId);
    if (idempotency === null) return true;
    const parsed = await createTask.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const claim: TaskIdempotencyClaim | undefined = idempotency && {
      ...idempotency,
      fingerprint: requestFingerprint("task.create", parsed.body),
    };
    // Answer from the task this key already created, if any. Before the
    // routing and create checks: the key is scoped to this caller, and a retry
    // gets the original task even if the same request would no longer pass.
    // The replay returns the task as it is now (output included), so it needs
    // the same session read access as GET /api/tasks/{id}: a revoked share
    // must not keep reading the task through its old key.
    const replayCreate = async (): Promise<boolean> => {
      const accepted = claim && (await findAcceptedTaskCreate(claim));
      if (!accepted) return false;
      const task =
        accepted.fingerprint === claim.fingerprint ? await getTaskById(accepted.taskId) : null;
      if (accepted.fingerprint !== claim.fingerprint) {
        jsonError(res, "Idempotency-Key was already used for a different request", 409);
      } else if (!task) {
        jsonError(res, "The task this Idempotency-Key created was deleted", 410);
      } else if (!(await canReadSession(req, myAgentId, task.id))) {
        jsonError(res, SESSION_READ_DENIED, 403);
      } else {
        res.setHeader(IDEMPOTENT_REPLAYED_HEADER, "true");
        createTask.respond(res, 201, task);
      }
      return true;
    };
    if (await replayCreate()) return true;

    // Trusted identity first, then the body hint; see resolveTaskRequester.
    const trustedUserId = await resolveHttpRequesterUserId(req, myAgentId);
    const requestedByUserId = await resolveTaskRequester(
      req,
      myAgentId,
      parsed.body.requestedByUserId,
      trustedUserId,
    );

    // Default agent for ingress-created tasks: when no explicit `agentId` is
    // provided, route to the lead so the task has an owner immediately
    // (regardless of whether it's a root or a follow-up under a parentTaskId).
    // Without this, UI composer follow-ups land unassigned and never get
    // picked up. Mirrors Slack's pattern (slack/actions.ts uses lead?.id when
    // there's no working agent). An offer stays ownerless until its agent accepts:
    // owned by the lead, the offered agent's /finish is refused and the offer sticks.
    let defaultAgentId = parsed.body.agentId || undefined;
    if (!defaultAgentId && !parsed.body.offeredTo && parsed.body.status !== "backlog") {
      const lead = await getLeadAgent();
      if (lead) defaultAgentId = lead.id;
    }

    const modelError = await explicitModelErrorForAgent({
      model: splitLegacyModelAlias({ model: parsed.body.model, modelTier: parsed.body.modelTier })
        .model,
      allowCustomModel: parsed.body.allowCustomModel,
      agentId: defaultAgentId ?? parsed.body.offeredTo,
    });
    if (modelError) {
      jsonError(res, modelError, 400);
      return true;
    }
    // Store the registered repo's URL, not its `owner/repo` path: the path can name
    // repos on two hosts, and a display-named repo has no name hit. The worker and
    // the profile check match a qualified URL only by equality, so they load this repo.
    let vcsRepo: string | undefined;
    if (parsed.body.vcsRepo) {
      const requested = parsed.body.vcsRepo;
      const [repo, ...others] = (await getSwarmRepos()).filter((r) =>
        vcsRepoUrlMatches(r.url, requested),
      );
      if (!repo) {
        jsonError(res, `Unknown repo "${requested}": register it in Repos first.`, 400);
        return true;
      }
      if (others.length > 0) {
        jsonError(res, `Repo "${requested}" matches several registered repos: pass its URL.`, 400);
        return true;
      }
      vcsRepo = normalizeVcsRepo(repo.url);
    }
    const parentTask = parsed.body.parentTaskId
      ? await getTaskById(parsed.body.parentTaskId)
      : null;
    // The child inherits the parent's thread context, so an agent caller must own or
    // have created the parent, and a follow-up in someone else's session needs a
    // write share. The same gate guards app actions that chain under a task.
    const principal = await resolveTaskWritePrincipal(req, myAgentId);
    if (parentTask && (await denyParentAttach(req, res, myAgentId, parentTask, principal))) {
      return true;
    }
    if (parsed.body.continueModelGroup) {
      const group = parentTask?.modelGroup
        ? await getModelGroupByName(parentTask.modelGroup)
        : null;
      if (
        !parentTask ||
        !isTerminalTaskStatus(parentTask.status) ||
        !parentTask.profile ||
        parentTask.profile !== parsed.body.profile ||
        parentTask.agentId !== parsed.body.agentId ||
        !group?.members.includes(parentTask.profile)
      ) {
        jsonError(
          res,
          "continueModelGroup requires a terminal parent with the same agent and current member profile in its model group.",
          400,
        );
        return true;
      }
    }
    // A chat-sdk contextKey binds the task to a chat thread that its assignee and creator
    // may then read and post to. Only a caller with chat post permission may name a thread
    // other than the parent's.
    if (
      parsed.body.contextKey &&
      parsed.body.contextKey !== parentTask?.contextKey &&
      chatThreadOfContextKey(parsed.body.contextKey) &&
      !(await mayBindChatThread(principal))
    ) {
      jsonError(
        res,
        "Permission denied: only a lead or an admin can bind a task to a chat thread.",
        403,
      );
      return true;
    }
    // createTaskExtended backfills the Slack fields from a slack-family contextKey, and its
    // normalization keeps the contextKey's thread over explicit fields, so naming a Slack
    // thread in the contextKey binds it as surely as the fields do. Only the parent's own
    // thread is exempt: parent access is checked above.
    const contextSlack = slackChannelFromContextKey(parsed.body.contextKey);
    const bindsSlackThread =
      Boolean(parsed.body.slackChannelId) ||
      (contextSlack !== null &&
        (contextSlack.channelId !== parentTask?.slackChannelId ||
          contextSlack.threadTs !== parentTask?.slackThreadTs));
    if (bindsSlackThread && !(await mayBindSlackThread(principal))) {
      jsonError(
        res,
        "Permission denied: binding a task to a Slack thread needs task.slack.thread.bind.",
        403,
      );
      return true;
    }
    if (
      parsed.body.contextKey &&
      parsed.body.contextKey !== parentTask?.contextKey &&
      (await deniesForeignContext(req, parsed.body.contextKey))
    ) {
      jsonError(res, "You don't have access to the tasks in this context.", 403);
      return true;
    }
    // The task's repo (else the parent's, inherited in createTaskExtended) is the one
    // the worker loads config from, so the profile check judges the same pool.
    const profileError = await taskProfileError({
      profile: parsed.body.profile,
      modelGroup: parsed.body.modelGroup,
      ...splitLegacyModelAlias({ model: parsed.body.model, modelTier: parsed.body.modelTier }),
      agentId: defaultAgentId ?? parsed.body.offeredTo,
      vcsRepo: vcsRepo ?? parentTask?.vcsRepo,
    });
    if (profileError) {
      jsonError(res, profileError, 400);
      return true;
    }
    let assetKey: string | undefined;
    try {
      const inheritedKey = parentTask?.key;
      const requestedKey = parsed.body.key ?? inheritedKey;
      assetKey = requestedKey
        ? await authorizeHttpAssetKeyWrite(req, myAgentId, requestedKey, trustedUserId)
        : undefined;
    } catch (error) {
      if (error instanceof AssetKeyAuthorizationError) {
        jsonError(res, error.message, error.statusCode);
        return true;
      }
      throw error;
    }

    try {
      const prepared = await prepareTaskWithSiblingAwareness(
        parsed.body.task,
        {
          key: assetKey,
          agentId: defaultAgentId,
          routingReason:
            parsed.body.routingReason ??
            (defaultAgentId
              ? parentTask?.agentId === defaultAgentId
                ? "continuity"
                : "skill"
              : undefined),
          routingSource: parsed.body.routingReason
            ? "declared"
            : defaultAgentId
              ? "engine_default"
              : undefined,
          routingNote: parsed.body.routingNote,
          creatorAgentId: myAgentId || undefined,
          taskType: parsed.body.taskType || undefined,
          tags: parsed.body.tags || undefined,
          priority: parsed.body.priority,
          dependsOn: parsed.body.dependsOn || undefined,
          onDependencyFailed: parsed.body.onDependencyFailed,
          offeredTo: parsed.body.offeredTo || undefined,
          dir: parsed.body.dir || undefined,
          vcsRepo,
          parentTaskId: parsed.body.parentTaskId || undefined,
          // Human chat starts a new output contract; agent children keep inheriting.
          inheritParentOutputSchema: principal.kind === "agent",
          // Un mensaje humano abre trabajo nuevo; el padre conserva contexto, no requisitos del worker.
          // Solo en respuestas a un hilo: sin padre no hay requisitos que heredar.
          routingAffinity:
            parsed.body.parentTaskId && (principal.kind === "user" || principal.kind === "operator")
              ? { capabilities: [] }
              : undefined,
          source: parsed.body.source || "api",
          outputSchema: parsed.body.outputSchema || undefined,
          metadata: parsed.body.metadata || undefined,
          contextKey: parsed.body.contextKey || undefined,
          slackChannelId: parsed.body.slackChannelId,
          slackThreadTs: parsed.body.slackThreadTs,
          requestedByUserId,
          status: parsed.body.draft ? "draft" : parsed.body.status,
          ...splitLegacyModelAlias({
            model: parsed.body.model,
            modelTier: parsed.body.modelTier,
          }),
          effort: parsed.body.effort,
          profile: parsed.body.profile,
          modelGroup: parsed.body.modelGroup,
          ...(parsed.body.continueModelGroup && parentTask
            ? { modelGroup: parentTask.modelGroup, fallbackHops: parentTask.fallbackHops }
            : {}),
        },
        { origin: "rest", allowCustomModel: parsed.body.allowCustomModel },
      );
      if (
        parsed.body.continueModelGroup &&
        (prepared.options.agentId !== parentTask?.agentId ||
          prepared.options.profile !== parentTask?.profile ||
          prepared.options.modelGroup !== parentTask?.modelGroup ||
          prepared.options.offeredTo ||
          prepared.options.model ||
          prepared.options.modelTier ||
          JSON.stringify(prepared.options.fallbackHops) !==
            JSON.stringify(parentTask?.fallbackHops))
      ) {
        jsonError(
          res,
          "A group continuation cannot change its agent, model selection or fallback history.",
          400,
        );
        return true;
      }
      const shareWith = parsed.body.shareWithUserIds ?? [];
      const sharer = shareWith.length > 0 ? await resolveSessionActor(req, myAgentId) : null;
      if (sharer) {
        // The prepared parent: a running sibling under the contextKey may have become it.
        const parentId = prepared.options.parentTaskId;
        const root = parentId ? await getSessionRoot(parentId) : null;
        const denial = await sessionShareDenial(req, myAgentId, root, shareWith);
        if (denial) {
          jsonError(res, denial.error, denial.status);
          return true;
        }
      }
      // Extension pre-hooks ran above, outside the transaction; the key record
      // and the shares commit with the task, so a rollback drops them all.
      const task =
        claim || sharer
          ? await getStorage().transaction(async () => {
              // A concurrent request with this key committed while this one got ready.
              if (claim && (await findAcceptedTaskCreate(claim))) {
                throw new IdempotencyKeyTakenError();
              }
              const created = await createTaskExtended(prepared.description, prepared.options);
              if (claim) await recordAcceptedTaskCreate(claim, created.id);
              if (sharer) {
                const sender = sharer.kind === "user" ? sharer.userId : null;
                await shareSessionWithUsers(created.id, shareWith, sender);
              }
              return created;
            })
          : await createTaskExtended(prepared.description, prepared.options, {
              readCommitted: true,
            });

      ensure({
        id: "created",
        flow: "task",
        runId: task.id,
        data: {
          taskId: task.id,
          agentId: task.agentId,
          source: parsed.body.source || "api",
          status: task.status,
          task: task.task.slice(0, 200),
          priority: task.priority,
          tags: task.tags,
          parentTaskId: task.parentTaskId,
        },
      });

      // A person's Sessions follow-up shows up in the session's Slack thread too.
      if (principal.kind === "user" || principal.kind === "operator") {
        getStorage().afterCommit(() => mirrorSessionPrompt(task));
      }

      createTask.respond(res, 201, task);
    } catch (error) {
      // A concurrent request with this key committed first; nothing of this one did.
      if (error instanceof IdempotencyKeyTakenError && (await replayCreate())) return true;
      if (error instanceof TaskRoutingAuthorizationError) {
        console.warn(
          "[HTTP] Task assignment rejected:",
          scrubSecrets(
            JSON.stringify({
              parentTaskId: parsed.body.parentTaskId,
              source: parsed.body.source ?? "api",
              contextKey: parsed.body.contextKey ?? parentTask?.contextKey,
              reason: error.message,
            }),
          ),
        );
        jsonError(res, error.message, 403);
        return true;
      }
      if (error instanceof TaskCreationBlockedError) {
        createTask.respond(res, 422, { error: error.reason, extension: error.extension });
        return true;
      }
      if (
        error instanceof ExtensionAgentAssignmentError ||
        error instanceof TaskDependencyValidationError
      ) {
        jsonError(res, error.message, 400);
        return true;
      }
      // The profile or group was deleted between taskProfileError and the insert.
      if (modelGroupRefError(error)) {
        jsonError(res, `Unknown model group "${parsed.body.modelGroup}"`, 400);
        return true;
      }
      if (modelProfileRefError(error) === "missing") {
        jsonError(res, `Unknown model profile "${parsed.body.profile}"`, 400);
        return true;
      }
      console.error("[HTTP] Failed to create task:", error);
      jsonError(res, "Failed to create task", 500);
    }
    return true;
  }

  if (promoteDraftTaskRoute.match(req.method, pathSegments)) {
    const parsed = await promoteDraftTaskRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;

    const existingTask = await getTaskById(parsed.params.id);
    if (!existingTask) {
      jsonError(res, "Task not found", 404);
      return true;
    }

    const allowed = await canActOnOwnTask(req, myAgentId, existingTask);
    if (!allowed) {
      jsonError(res, "Not authorized to act on this task", 403);
      return true;
    }

    // Idempotent: a task already out of `draft` (already promoted, or a
    // retried request) is returned as-is rather than erroring — the UI calls
    // this exactly once per upload batch but must stay safe under retry.
    const promoted =
      existingTask.status === "draft" ? await promoteDraftTask(parsed.params.id) : existingTask;
    if (!promoted) {
      jsonError(res, "Task not found", 404);
      return true;
    }
    // A draft holds back its mirror until its uploads settle, like its claim.
    if (existingTask.status === "draft") {
      getStorage().afterCommit(() => mirrorSessionPrompt(promoted));
    }

    promoteDraftTaskRoute.respond(res, 200, promoted);
    return true;
  }

  if (updateSession.match(req.method, pathSegments)) {
    const parsed = await updateSession.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const auth = getRequestAuth(req);
    // An agent session token writes only its own task's session: a task token
    // its bound task, any other agent token a task its agent holds. The holder is
    // the offeree while a task is offered or in review (its review session), else
    // strictly the assignee, so a stale offer never grants a write.
    // Check and write in one transaction so a reassignment cannot slip between.
    const task = await getStorage().transaction(async () => {
      if (auth?.kind === "agent") {
        if (auth.taskId !== null && auth.taskId !== parsed.params.id) return "forbidden";
        const existing = await getTaskById(parsed.params.id);
        if (!existing) return null;
        const offerOpen = existing.status === "offered" || existing.status === "reviewing";
        const holder = offerOpen ? existing.offeredTo : existing.agentId;
        if (holder !== auth.agentId) return "forbidden";
      }
      return await updateTaskClaudeSessionId(
        parsed.params.id,
        parsed.body.claudeSessionId,
        parsed.body.provider,
        parsed.body.providerMeta,
        parsed.body.model,
        "harnessVariant" in parsed.body ? parsed.body.harnessVariant : undefined,
        "harnessVariantMeta" in parsed.body ? parsed.body.harnessVariantMeta : undefined,
        "effort" in parsed.body ? parsed.body.effort : undefined,
      );
    });
    if (task === "forbidden") {
      jsonError(res, "Task belongs to another token agent", 403);
      return true;
    }
    if (!task) {
      jsonError(res, "Task not found", 404);
      return true;
    }
    updateSession.respond(res, 200, task);
    return true;
  }

  if (cancelTaskRoute.match(req.method, pathSegments)) {
    const parsed = await cancelTaskRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const task = await getTaskById(parsed.params.id);

    if (!task) {
      jsonError(res, "Task not found", 404);
      return true;
    }

    if (await deniesNonOwnerTaskWrite(req, task)) {
      jsonError(res, NOT_YOUR_TASK_DENIED, 403);
      return true;
    }

    // Admins may cancel any task. Agents get the MCP cancel-task policy:
    // lead or task creator.
    const principal = await resolveTaskWritePrincipal(req, myAgentId);
    if (
      principal.kind === "agent" &&
      !can({
        principal,
        verb: "task.cancel.any",
        resource: { kind: "task", taskId: task.id, creatorAgentId: task.creatorAgentId },
        source: "http",
      }).allow
    ) {
      jsonError(res, "Only the lead or task creator can cancel tasks.", 403);
      return true;
    }

    if (!isCancellableTask(task)) {
      jsonError(res, `Cannot cancel task with status '${task.status}'`, 400);
      return true;
    }

    // Parse optional reason from body (already consumed by parse if body schema exists,
    // but cancel has no body schema — read raw)
    let reason: string | undefined;
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }
    const raw = Buffer.concat(chunks).toString();
    if (raw) {
      try {
        const body = JSON.parse(raw);
        reason = body.reason;
      } catch {
        // No body or invalid JSON — proceed without reason
      }
    }

    // Who cancelled comes from the resolved principal, never the body: an agent
    // (X-Agent-ID, including ctx.swarm.task_cancel) records `agent`, as MCP
    // cancel-task does; the dashboard and operator record `user`.
    const cancelledTask = await cancelTask(parsed.params.id, reason, {
      statusKind: principal.kind === "agent" ? "agent" : "user",
    });
    if (!cancelledTask) {
      // A paused task refuses only once its question was answered: 400, cancel the continuation.
      jsonError(res, "Failed to cancel task", isPausedOnQuestion(task) ? 400 : 500);
      return true;
    }

    if (task.status === "pending") {
      ensure({
        id: "cancelled_pending",
        flow: "task",
        runId: parsed.params.id,
        depIds: ["created"],
        data: {
          taskId: parsed.params.id,
          agentId: task.agentId,
          previousStatus: task.status,
          reason,
        },
        validator: (data) => data.previousStatus === "pending",
        // biome-ignore lint/correctness/noEmptyPattern: data unused, ctx needed
        filter: ({}, ctx) => ctx.deps.length > 0,
        conditions: [{ timeout_ms: 86_400_000 }], // 1 day: task may sit pending for a long time
      });
    } else if (!isPausedOnQuestion(task)) {
      ensure({
        id: "cancelled_in_progress",
        flow: "task",
        runId: parsed.params.id,
        depIds:
          task.status === "paused"
            ? ["started", "paused"]
            : task.wasPaused
              ? ["started", "resumed"]
              : ["started"],
        data: {
          taskId: parsed.params.id,
          agentId: task.agentId,
          previousStatus: task.status,
          reason,
        },
        validator: (data) =>
          data.previousStatus === "in_progress" || data.previousStatus === "paused",
        // biome-ignore lint/correctness/noEmptyPattern: data unused, ctx needed
        filter: ({}, ctx) => ctx.deps.length > 0,
        conditions: [{ timeout_ms: 3_600_000 }], // 1 hour: task running time
      });
    }

    if (task.agentId) {
      await updateAgentStatusFromCapacity(task.agentId);
    }

    cancelTaskRoute.respond(res, 200, { success: true, task: cancelledTask });
    return true;
  }

  if (reopenTaskRoute.match(req.method, pathSegments)) {
    const parsed = await reopenTaskRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const task = await getTaskById(parsed.params.id);

    if (!task) {
      jsonError(res, "Task not found", 404);
      return true;
    }

    if (await deniesNonOwnerTaskWrite(req, task)) {
      jsonError(res, NOT_YOUR_TASK_DENIED, 403);
      return true;
    }

    const principal = await resolveTaskWritePrincipal(req, myAgentId);
    if (
      principal.kind === "agent" &&
      !can({
        principal,
        verb: "task.reopen.any",
        resource: { kind: "task", taskId: task.id, creatorAgentId: task.creatorAgentId },
        source: "http",
      }).allow
    ) {
      jsonError(res, "Only the lead or task creator can reopen tasks.", 403);
      return true;
    }

    const reopened = await reopenTask(parsed.params.id, {
      reason: parsed.body.reason,
      unassign: parsed.body.unassign,
      agentId: parsed.body.agentId,
    });
    if (!reopened.ok) {
      const status =
        reopened.code === "not_found" || reopened.code === "agent_not_found"
          ? 404
          : reopened.code === "routing_affinity"
            ? 403
            : 400;
      jsonError(res, reopened.message, status);
      return true;
    }

    reopenTaskRoute.respond(res, 200, { success: true, task: reopened.task });
    return true;
  }

  if (steerTaskRoute.match(req.method, pathSegments)) {
    const parsed = await steerTaskRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const task = await getTaskById(parsed.params.id);

    if (!task) {
      jsonError(res, "Task not found", 404);
      return true;
    }
    const sessionActor = await resolveSessionActor(req, myAgentId);
    const steerAccess = await sessionAccessFor(sessionActor, task.id);
    if (!hasSessionAccess(steerAccess, "write")) {
      jsonError(res, SESSION_WRITE_DENIED, 403);
      return true;
    }
    if (!(await canSteerTask(req, myAgentId, task, steerAccess))) {
      jsonError(res, "Forbidden: caller cannot steer this task", 403);
      return true;
    }

    // Same rules as POST /api/tasks: a non-lead agent cannot name another user.
    const requestedByUserId = await resolveTaskRequester(
      req,
      myAgentId,
      parsed.body.requestedByUserId,
    );

    // Before the steer: a refused share must not resume a paused task.
    const shareWith = parsed.body.shareWithUserIds ?? [];
    if (shareWith.length > 0) {
      const root = await getSessionRoot(task.id);
      const denial = await sessionShareDenial(req, myAgentId, root, shareWith);
      if (denial) {
        jsonError(res, denial.error, denial.status);
        return true;
      }
    }

    try {
      const auth = getRequestAuth(req);
      const createdByAgentId =
        !auth && myAgentId && (await getAgentHeader(myAgentId)) ? myAgentId : undefined;
      const result = await requestSteering({
        taskId: task.id,
        message: parsed.body.message,
        mode: parsed.body.mode,
        onUnsupported: parsed.body.onUnsupported,
        source: parsed.body.source ?? "api",
        createdByKind:
          authUserId(auth) || requestedByUserId ? "user" : createdByAgentId ? "agent" : "system",
        createdByAgentId,
        createdByUserId: requestedByUserId,
        attachmentIds: parsed.body.attachmentIds,
        shareWith:
          shareWith.length > 0
            ? {
                userIds: shareWith,
                actorUserId: sessionActor.kind === "user" ? sessionActor.userId : null,
              }
            : undefined,
      });
      steerTaskRoute.respond(res, 200, result);
    } catch (error) {
      if (error instanceof SteeringRequestError) {
        jsonError(res, error.message, error.statusCode);
        return true;
      }
      throw error;
    }
    return true;
  }

  if (getTaskSteeringMessagesRoute.match(req.method, pathSegments)) {
    // Keep history readable after a kill-switch flip so past steering remains auditable.
    const parsed = await getTaskSteeringMessagesRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (!(await getTaskById(parsed.params.id))) {
      jsonError(res, "Task not found", 404);
      return true;
    }
    if (!(await canReadSession(req, myAgentId, parsed.params.id))) {
      jsonError(res, SESSION_READ_DENIED, 403);
      return true;
    }
    getTaskSteeringMessagesRoute.respond(res, 200, {
      messages: await getSteeringMessagesForTask(parsed.params.id),
    });
    return true;
  }

  if (getPendingSteeringMessagesRoute.match(req.method, pathSegments)) {
    // Keep read-only worker history available while disabled; only new requests are blocked.
    if (!myAgentId) {
      jsonError(res, "Missing X-Agent-ID header", 400);
      return true;
    }
    const parsed = await getPendingSteeringMessagesRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (!(await getAgentHeader(myAgentId))) {
      jsonError(res, "Agent not found", 404);
      return true;
    }

    // A user token naming an agent in X-Agent-ID still reads only its sessions.
    if (parsed.query.taskId) {
      if (!(await canReadSession(req, myAgentId, parsed.query.taskId))) {
        jsonError(res, SESSION_READ_DENIED, 403);
        return true;
      }
      const task = await getTaskById(parsed.query.taskId);
      const messages =
        task?.agentId === myAgentId ? await getPendingSteeringForTask(parsed.query.taskId) : [];
      getPendingSteeringMessagesRoute.respond(res, 200, { messages });
      return true;
    }

    const actor = await resolveSessionActor(req, myAgentId);
    getPendingSteeringMessagesRoute.respond(res, 200, {
      messages: await getPendingSteeringForAgent(myAgentId, readableByFor(actor)),
    });
    return true;
  }

  if (markSteeringDeliveredRoute.match(req.method, pathSegments)) {
    // Do not gate drain callbacks: messages in flight must still reach a terminal state.
    if (!myAgentId) {
      jsonError(res, "Missing X-Agent-ID header", 400);
      return true;
    }
    const parsed = await markSteeringDeliveredRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (!(await getAgentHeader(myAgentId))) {
      jsonError(res, "Agent not found", 404);
      return true;
    }

    const message = await getSteeringMessageById(parsed.params.id);
    if (!message) {
      jsonError(res, "Steering message not found", 404);
      return true;
    }
    const task = await getTaskById(message.taskId);
    if (task?.agentId !== myAgentId) {
      jsonError(res, "Steering message task is assigned to another agent", 403);
      return true;
    }
    const expectedTaskId = parsed.body.taskId;
    if (expectedTaskId && message.taskId !== expectedTaskId) {
      jsonError(res, STEERING_MOVED_ERROR, 409);
      return true;
    }
    if (message.status !== "pending") {
      markSteeringDeliveredRoute.respond(res, 200, { message });
      return true;
    }

    const delivered =
      (await markSteeringDelivered(message.id, parsed.body.mode, expectedTaskId)) ??
      (await getSteeringMessageById(message.id));
    if (expectedTaskId && delivered && delivered.taskId !== expectedTaskId) {
      jsonError(res, STEERING_MOVED_ERROR, 409);
      return true;
    }
    if (!delivered) {
      jsonError(res, "Failed to mark steering message delivered", 500);
      return true;
    }
    markSteeringDeliveredRoute.respond(res, 200, { message: delivered });
    return true;
  }

  if (markSteeringHandledRoute.match(req.method, pathSegments)) {
    // Do not gate drain callbacks: messages in flight must still reach a terminal state.
    if (!myAgentId) {
      jsonError(res, "Missing X-Agent-ID header", 400);
      return true;
    }
    const parsed = await markSteeringHandledRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (!(await getAgentHeader(myAgentId))) {
      jsonError(res, "Agent not found", 404);
      return true;
    }

    const message = await getSteeringMessageById(parsed.params.id);
    if (!message) {
      jsonError(res, "Steering message not found", 404);
      return true;
    }
    const task = await getTaskById(message.taskId);
    if (task?.agentId !== myAgentId) {
      jsonError(res, "Steering message task is assigned to another agent", 403);
      return true;
    }
    if (message.status !== "delivered") {
      markSteeringHandledRoute.respond(res, 200, { message });
      return true;
    }

    // Optional acceptance note ("how the steering was incorporated"). Read
    // tolerantly — existing callers post an empty body, which must stay valid.
    let note: string | undefined;
    try {
      const raw = await parseBody<{ note?: unknown }>(req);
      if (raw && typeof raw.note === "string" && raw.note.trim().length > 0) {
        note = scrubSecrets(raw.note.slice(0, 500));
      }
    } catch {
      // No/invalid JSON body — the note is optional.
    }

    const handled =
      (await markSteeringHandled(message.id, note)) ?? (await getSteeringMessageById(message.id));
    if (!handled) {
      jsonError(res, "Failed to mark steering message handled", 500);
      return true;
    }
    markSteeringHandledRoute.respond(res, 200, { message: handled });
    return true;
  }

  if (markSteeringUndeliverableRoute.match(req.method, pathSegments)) {
    // Do not gate drain callbacks: messages in flight must still reach a terminal state.
    if (!myAgentId) {
      jsonError(res, "Missing X-Agent-ID header", 400);
      return true;
    }
    const parsed = await markSteeringUndeliverableRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (!(await getAgentHeader(myAgentId))) {
      jsonError(res, "Agent not found", 404);
      return true;
    }

    const message = await getSteeringMessageById(parsed.params.id);
    if (!message) {
      jsonError(res, "Steering message not found", 404);
      return true;
    }
    const task = await getTaskById(message.taskId);
    if (task?.agentId !== myAgentId) {
      jsonError(res, "Steering message task is assigned to another agent", 403);
      return true;
    }
    if (parsed.body.taskId && message.taskId !== parsed.body.taskId) {
      jsonError(res, STEERING_MOVED_ERROR, 409);
      return true;
    }
    if (message.status !== "pending") {
      markSteeringUndeliverableRoute.respond(res, 200, {
        message,
        promotedTaskId: message.promotedTaskId,
      });
      return true;
    }

    try {
      markSteeringUndeliverableRoute.respond(
        res,
        200,
        await markSteeringUndeliverable(message.id, parsed.body.reason, parsed.body.taskId),
      );
    } catch (error) {
      if (error instanceof SteeringRequestError) {
        jsonError(res, error.message, error.statusCode);
        return true;
      }
      throw error;
    }
    return true;
  }

  if (getTask.match(req.method, pathSegments)) {
    const parsed = await getTask.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const task = await getTaskById(parsed.params.id);

    if (!task) {
      jsonError(res, "Task not found", 404);
      return true;
    }
    const readAccess = await sessionAccessFor(await resolveSessionActor(req, myAgentId), task.id);
    if (!hasSessionAccess(readAccess, "read")) {
      jsonError(res, "You don't have access to this session. Ask the owner to share it.", 403);
      return true;
    }

    const logs = await getLogsByTaskId(parsed.params.id, parsed.query.logsLimit ?? 200);
    const attachments = await getTaskAttachments(parsed.params.id);
    getTask.respond(res, 200, {
      ...task,
      ...(await getTaskSteeringFields(task)),
      logs,
      attachments,
      citations: await getTaskCitations(task.id),
      uiSpec: await getTaskUiSpec(task.id),
    });
    return true;
  }

  if (getTaskLineageRoute.match(req.method, pathSegments)) {
    const parsed = await getTaskLineageRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    // Every task in the tree shares the session root, so the path posture covers them all.
    const lineage = await getTaskLineage(parsed.params.id, {
      maxNodes: parsed.query.maxNodes,
      maxDepth: parsed.query.maxDepth,
    });
    if (!lineage) {
      jsonError(res, "Task not found", 404);
      return true;
    }
    getTaskLineageRoute.respond(res, 200, lineage);
    return true;
  }

  if (updateTaskProgressRoute.match(req.method, pathSegments)) {
    const parsed = await updateTaskProgressRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const principal = await resolveTaskWritePrincipal(req, myAgentId);

    // Check and write in one transaction so a reassignment cannot slip between.
    const status = await getStorage().transaction(async (): Promise<200 | 403 | 404 | 409> => {
      const task = await getTaskById(parsed.params.id);
      if (!task) return 404;
      const decision = can({
        principal,
        verb: "task.progress.write",
        resource: { kind: "task", taskId: task.id, agentId: task.agentId },
        source: "http",
      });
      if (!decision.allow) return 403;
      const currentEpoch = task.claimEpoch ?? 0;
      const staleEpoch =
        (parsed.body.claimEpoch !== undefined && parsed.body.claimEpoch !== currentEpoch) ||
        ((task.reopenCount ?? 0) > 0 && parsed.body.claimEpoch !== currentEpoch);
      if (staleEpoch) {
        return 409;
      }
      // A harness keeps streaming after the agent finishes the task; its
      // late progress must not overwrite a terminal task's last line.
      if (!isTerminalTaskStatus(task.status)) {
        await updateTaskProgress(parsed.params.id, parsed.body.progress);
      }
      return 200;
    });

    if (status === 404) {
      jsonError(res, "Task not found", 404);
      return true;
    }
    if (status === 403) {
      jsonError(res, "Task is assigned to another agent", 403);
      return true;
    }
    if (status === 409) {
      jsonError(res, "Stale task claim epoch", 409);
      return true;
    }
    updateTaskProgressRoute.respond(res, 200, { success: true });
    return true;
  }

  if (finishTask.match(req.method, pathSegments)) {
    if (!myAgentId) {
      jsonError(res, "Missing X-Agent-ID header", 400);
      return true;
    }

    const parsed = await finishTask.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;

    // Explicit (plain, non-derived) return type: without it TS infers a merged
    // shape across these branches and the `"success" in result` / `"error" in
    // result` narrowing below stops working. A `Pick`/`Extract`-derived alias
    // for the middle (guard-handled) variant was tried and also defeated
    // narrowing, so its fields are spelled out by hand here — keep in sync
    // with the `handled: true` branch of `TerminalResultGuardResult`
    // (../tasks/terminal-result-guard) minus the `handled` discriminant.
    type FinishTaskTransactionResult =
      | { error: string; status: number }
      | {
          success: boolean;
          message: string;
          task: AgentTask;
          wasNoOp?: boolean;
          wasForcedOverwrite?: boolean;
          alreadyFinished: true;
        }
      | { success: true; task: AgentTask; alreadyFinished: true }
      | { task: AgentTask; wasPaused: boolean };

    // User-defined type guards (rather than inline `"x" in r && r.x` checks)
    // so TS narrows both branches of each condition — plain `&&`/`!(...)`
    // guards only narrow the true-branch (or don't narrow at all when negated),
    // leaving `result` unnarrowed (and e.g. `.task` inaccessible) for the rest
    // of this handler. Each predicate below evaluates the exact same runtime
    // condition the inline checks used to.
    const hasFinishError = (
      r: FinishTaskTransactionResult,
    ): r is Extract<FinishTaskTransactionResult, { error: string }> => "error" in r && !!r.error;
    const isFinishConflict = (
      r: FinishTaskTransactionResult,
    ): r is {
      success: false;
      message: string;
      task: AgentTask;
      wasNoOp?: boolean;
      wasForcedOverwrite?: boolean;
      alreadyFinished: true;
    } => "success" in r && r.success === false;
    const isFreshFinishResult = (
      r: FinishTaskTransactionResult,
    ): r is Extract<FinishTaskTransactionResult, { task: AgentTask; wasPaused: boolean }> =>
      !("alreadyFinished" in r && r.alreadyFinished);

    // Decision D7 opt-down: on Postgres this transaction runs at READ COMMITTED.
    // Reason: under SERIALIZABLE, 72% of finishes retried in stress-poll-claim on
    // a seeded database (ledger part 7), from predicate reads of agent_tasks
    // (capacity count, dependents). Locks that keep the old invariants, taken in
    // the poll write pass order (agent, then task): the caller's agent row (its
    // capacity count and status write run one at a time, and never beside its
    // own poll claim), then the task row (one finish per task; the terminal
    // guard and every status write read the locked row). Each status write also
    // keeps its `status NOT IN terminal` guard. Scenario: stress-task-finish.
    const result = await getStorage().transaction(
      async (): Promise<FinishTaskTransactionResult> => {
        await getStorage().repos.agents.lockAgent(myAgentId);
        await getStorage().repos.tasks.lockTask(parsed.params.id);
        const task = await getTaskById(parsed.params.id);

        if (!task) {
          return { error: "Task not found", status: 404 };
        }

        if (task.agentId && task.agentId !== myAgentId) {
          return { error: "Task is assigned to another agent", status: 403 };
        }

        const currentEpoch = task.claimEpoch ?? 0;
        const staleEpoch =
          (parsed.body.claimEpoch !== undefined && parsed.body.claimEpoch !== currentEpoch) ||
          ((task.reopenCount ?? 0) > 0 && parsed.body.claimEpoch !== currentEpoch);
        if (staleEpoch) {
          return {
            error: `Stale task claim epoch: expected ${currentEpoch}, got ${parsed.body.claimEpoch ?? "none"}`,
            status: 409,
          };
        }

        const skipReason =
          parsed.body.status === "skipped"
            ? skipReasonFrom(parsed.body.failureReason, parsed.body.output)
            : undefined;
        if (parsed.body.status === "skipped" && !skipReason) {
          return {
            error: 'Status "skipped" needs a one-line reason in failureReason',
            status: 400,
          };
        }

        const terminalResultGuard = await guardTerminalTaskResultWrite(
          task,
          parsed.body.status === "skipped"
            ? { status: "skipped", failureReason: skipReason, force: parsed.body.force }
            : parsed.body,
        );
        if (terminalResultGuard.handled) {
          const { handled: _handled, ...guardResult } = terminalResultGuard;
          return { ...guardResult, alreadyFinished: true };
        }

        // A runner that took an offer into review and could not start it
        // (prep or spawn failed) hands it back to the pool: `failed` is not a
        // transition out of `reviewing`, and the offer would hold capacity.
        if (
          task.status === "reviewing" &&
          task.offeredTo === myAgentId &&
          parsed.body.status === "failed"
        ) {
          const released = await rejectTask(task.id, myAgentId, parsed.body.failureReason);
          await updateAgentStatusFromCapacity(myAgentId);
          return { success: true, task: released ?? task, alreadyFinished: true };
        }

        if (task.status !== "in_progress") {
          return { success: true, task, alreadyFinished: true };
        }

        const wasPaused = task.wasPaused;

        if (parsed.body.provider && !task.provider) {
          await recordTaskProviderIfUnset(parsed.params.id, parsed.body.provider);
        }

        let updatedTask: typeof task;
        if (parsed.body.status === "completed") {
          const result = await completeTask(
            parsed.params.id,
            parsed.body.output || "Completed by runner wrapper (no explicit output)",
            { statusKind: "runner" },
          );
          if (!result) {
            return { error: "Failed to complete task", status: 500 };
          }
          updatedTask = result;
        } else if (parsed.body.status === "skipped") {
          const result = await skipTask(parsed.params.id, skipReason!, { statusKind: "runner" });
          if (!result) {
            return { error: "Failed to mark task as skipped", status: 500 };
          }
          updatedTask = result;
        } else {
          // The runner posts `failed` for a crash, a non-zero exit, a provider
          // error or an output-schema parse failure: none is the agent's call.
          const result = await failTask(
            parsed.params.id,
            parsed.body.failureReason || "Process exited without explicit completion",
            { statusKind: "error" },
          );
          if (!result) {
            return { error: "Failed to mark task as failed", status: 500 };
          }
          updatedTask = result;
        }

        if (task.agentId) {
          await updateAgentStatusFromCapacity(task.agentId);
        }

        return { task: updatedTask, wasPaused };
      },
      { isolation: "read committed" },
    );

    if (hasFinishError(result)) {
      jsonError(res, result.error, result.status ?? 500);
      return true;
    }

    if (isFinishConflict(result)) {
      finishTask.respond(res, 409, {
        ...result,
        error: "message" in result ? result.message : "Terminal result write was discarded",
      });
      return true;
    }

    if (result.task && isFreshFinishResult(result) && parsed.body.status === "skipped") {
      finalizeSkippedTaskReaction(result.task, "tasks.finish");
    } else if (result.task && isFreshFinishResult(result)) {
      const finishEventId = parsed.body.status === "completed" ? "completed" : "failed";

      ensure({
        id: finishEventId,
        flow: "task",
        runId: parsed.params.id,
        depIds: result.wasPaused ? ["started", "resumed"] : ["started"],
        data: {
          taskId: parsed.params.id,
          agentId: myAgentId,
          previousStatus: "in_progress",
          ...(finishEventId === "completed"
            ? { hasOutput: !!parsed.body.output }
            : { failureReason: parsed.body.failureReason }),
        },
        validator: (data) => data.previousStatus === "in_progress",
        // biome-ignore lint/correctness/noEmptyPattern: data unused, ctx needed
        filter: ({}, ctx) => ctx.deps.length > 0,
        conditions: [{ timeout_ms: 3_600_000 }], // 1 hour: task running time
      });

      try {
        const followUp = await createWorkerTaskFollowUp({
          task: result.task,
          status: finishEventId,
          output: parsed.body.output,
          failureReason: parsed.body.failureReason,
        });
        if (followUp) {
          console.log(
            `[tasks.finish] Created follow-up task ${followUp.id.slice(0, 8)} for ${parsed.body.status} task ${parsed.params.id.slice(0, 8)}`,
          );
        }
      } catch (err) {
        console.warn(`[tasks.finish] Failed to create follow-up task: ${err}`);
      }
    }

    finishTask.respond(res, 200, {
      success: true,
      alreadyFinished: "alreadyFinished" in result ? result.alreadyFinished : false,
      task: result.task,
      ...("message" in result ? { message: result.message } : {}),
      ...("wasNoOp" in result && result.wasNoOp ? { wasNoOp: true } : {}),
      ...("wasForcedOverwrite" in result && result.wasForcedOverwrite
        ? { wasForcedOverwrite: true }
        : {}),
    });
    return true;
  }

  if (listPausedTasks.match(req.method, pathSegments)) {
    if (!myAgentId) {
      jsonError(res, "Missing X-Agent-ID header", 400);
      return true;
    }
    // A user token naming an agent in X-Agent-ID still reads only its sessions.
    const pausedTasks = await getPausedTasksForAgent(
      myAgentId,
      readableByFor(await resolveSessionActor(req, myAgentId)),
    );
    const tasks = await Promise.all(
      pausedTasks.map(async (task) => {
        const requestedBy = await buildTaskRequestedBy(task);
        const threadParticipants = await buildTaskThreadParticipants(task);
        const profile = task.resolvedProfile
          ? await getModelProfileByName(task.resolvedProfile)
          : null;
        // Without an allowlist the recovery spawn picks from the whole pool, so
        // the task stays paused until the profile's credentials are set again.
        if (profile && hasUnreadableCredentialAllowlist(profile)) {
          console.warn(
            `[paused-tasks] holding task ${task.id}: profile "${profile.name}" has an unreadable credential allowlist`,
          );
          return null;
        }
        return {
          ...task,
          attachments: await getTaskAttachments(task.id),
          ...(requestedBy && { requestedBy }),
          ...(threadParticipants && { threadParticipants }),
          ...(profile?.credentials && { credentialAllowlist: profile.credentials }),
        };
      }),
    );
    listPausedTasks.respond(res, 200, { tasks: tasks.filter((task) => task !== null) });
    return true;
  }

  if (pauseTaskRoute.match(req.method, pathSegments)) {
    const parsed = await pauseTaskRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const task = await getTaskById(parsed.params.id);

    if (!task) {
      jsonError(res, "Task not found", 404);
      return true;
    }

    if (await deniesNonOwnerTaskWrite(req, task)) {
      jsonError(res, NOT_YOUR_TASK_DENIED, 403);
      return true;
    }

    if (myAgentId && task.agentId !== myAgentId) {
      jsonError(res, "Task belongs to another agent", 403);
      return true;
    }

    if (task.status !== "in_progress") {
      jsonError(res, `Task status is '${task.status}', not 'in_progress'`, 400);
      return true;
    }

    const pausedTask = await pauseTask(parsed.params.id);
    if (!pausedTask) {
      jsonError(res, "Failed to pause task", 500);
      return true;
    }

    ensure({
      id: "paused",
      flow: "task",
      runId: parsed.params.id,
      depIds: ["started"],
      data: {
        taskId: parsed.params.id,
        agentId: task.agentId,
        previousStatus: task.status,
      },
      validator: (data) => data.previousStatus === "in_progress",
      // biome-ignore lint/correctness/noEmptyPattern: data unused, ctx needed
      filter: ({}, ctx) => ctx.deps.length > 0,
      conditions: [{ timeout_ms: 3_600_000 }], // 1 hour
    });

    pauseTaskRoute.respond(res, 200, { success: true, task: pausedTask });
    return true;
  }

  if (updateTaskVcsRoute.match(req.method, pathSegments)) {
    const parsed = await updateTaskVcsRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const auth = getRequestAuth(req);
    const task = await getStorage().transaction(async () => {
      if (auth?.kind === "agent") {
        const existing = await getTaskById(parsed.params.id);
        if (!existing) return null;
        if (existing.agentId !== auth.agentId) return "forbidden";
      }
      return await updateTaskVcs(parsed.params.id, parsed.body);
    });
    if (task === "forbidden") {
      jsonError(res, "Task belongs to another token agent", 403);
      return true;
    }
    if (!task) {
      jsonError(res, "Task not found", 404);
      return true;
    }
    updateTaskVcsRoute.respond(res, 200, task);
    return true;
  }

  if (updateTaskTitleRoute.match(req.method, pathSegments)) {
    const parsed = await updateTaskTitleRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const existing = await getTaskById(parsed.params.id);
    if (!existing) {
      jsonError(res, "Task not found", 404);
      return true;
    }
    if (await deniesNonOwnerTaskWrite(req, existing)) {
      jsonError(res, NOT_YOUR_TASK_DENIED, 403);
      return true;
    }
    const task = await updateTaskTitle(parsed.params.id, parsed.body.title);
    if (!task) {
      jsonError(res, "Task not found", 404);
      return true;
    }
    updateTaskTitleRoute.respond(res, 200, { task });
    return true;
  }

  if (updateTaskTagsRoute.match(req.method, pathSegments)) {
    const parsed = await updateTaskTagsRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const existing = await getTaskById(parsed.params.id);
    if (!existing) {
      jsonError(res, "Task not found", 404);
      return true;
    }
    if (await deniesNonOwnerTaskWrite(req, existing)) {
      jsonError(res, NOT_YOUR_TASK_DENIED, 403);
      return true;
    }
    const task = await updateTaskTags(parsed.params.id, parsed.body);
    if (!task) {
      jsonError(res, "Task not found", 404);
      return true;
    }
    updateTaskTagsRoute.respond(res, 200, { task });
    return true;
  }

  if (runTaskUiActionRoute.match(req.method, pathSegments)) {
    const parsed = await runTaskUiActionRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const task = await getTaskById(parsed.params.id);
    if (!task) {
      jsonError(res, "Task not found", 404);
      return true;
    }
    if (!(await canActOnOwnTask(req, myAgentId, task))) {
      jsonError(res, "Not authorized to act on this task", 403);
      return true;
    }
    // Only a user clicks a card button: a user token, or a dashboard tab on the
    // operator key that names its user. An agent, or an operator call with no
    // picked user, resolves to no user, so the requester check refuses it.
    // TRUST_BODY_REQUESTED_BY_USER_ID=false stops trusting a caller-named user
    // on the shared key, so then only a user token can click.
    const actor = await resolveSessionActor(req, myAgentId);
    const tokenUserId = authUserId(getRequestAuth(req));
    const trustsPickedUser = process.env.TRUST_BODY_REQUESTED_BY_USER_ID !== "false";
    const actorUserId =
      actor.kind === "user" && (tokenUserId || trustsPickedUser)
        ? (actor.userId ?? undefined)
        : undefined;
    const result = await runTaskUiAction({
      taskId: task.id,
      actionId: parsed.params.actionId,
      surface: "web",
      actorUserId,
    });
    switch (result.status) {
      case "forbidden":
        jsonError(res, "Only the task requester may run this action", 403);
        return true;
      case "unknown_action":
        jsonError(res, "This task declares no such action", 404);
        return true;
      case "disabled":
        jsonError(res, "Card actions are turned off (UI_SPEC_ACTIONS_ENABLED)", 409);
        return true;
      case "already_done":
        runTaskUiActionRoute.respond(res, 200, { status: "already_done" });
        return true;
      case "started":
      case "refreshed":
        runTaskUiActionRoute.respond(res, 200, result);
        return true;
      case "not_allowlisted":
        jsonError(res, "This action's script is not allowlisted (UI_SPEC_SCRIPT_ACTIONS)", 403);
        return true;
      case "script_changed":
        jsonError(
          res,
          "This action's script changed since it was allowlisted; an admin must re-pin it in UI_SPEC_SCRIPT_ACTIONS",
          403,
        );
        return true;
      case "running":
        res.setHeader("Retry-After", String(result.retryAfterSec));
        jsonError(res, "This action is already running", 409);
        return true;
      case "rate_limited":
        res.setHeader("Retry-After", String(result.retryAfterSec));
        jsonError(res, `This action ran recently; try again in ${result.retryAfterSec}s`, 429);
        return true;
      case "script_failed":
      case "invalid_output":
        jsonError(res, `Refresh failed: ${result.error}`, 422);
        return true;
    }
  }

  if (resumeTaskRoute.match(req.method, pathSegments)) {
    const parsed = await resumeTaskRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const task = await getTaskById(parsed.params.id);

    if (!task) {
      jsonError(res, "Task not found", 404);
      return true;
    }

    if (await deniesNonOwnerTaskWrite(req, task)) {
      jsonError(res, NOT_YOUR_TASK_DENIED, 403);
      return true;
    }

    if (myAgentId && task.agentId !== myAgentId) {
      jsonError(res, "Task belongs to another agent", 403);
      return true;
    }

    if (task.status !== "paused") {
      jsonError(res, `Task status is '${task.status}', not 'paused'`, 400);
      return true;
    }

    const resumedTask = await resumeTask(parsed.params.id);
    if (!resumedTask) {
      jsonError(res, "Failed to resume task", 500);
      return true;
    }

    ensure({
      id: "resumed",
      flow: "task",
      runId: parsed.params.id,
      depIds: ["paused"],
      data: {
        taskId: parsed.params.id,
        agentId: task.agentId,
        previousStatus: task.status,
      },
      validator: (data) => data.previousStatus === "paused",
      // biome-ignore lint/correctness/noEmptyPattern: data unused, ctx needed
      filter: ({}, ctx) => ctx.deps.length > 0,
      conditions: [{ timeout_ms: 86_400_000 }], // 1 day: tasks may stay paused for extended periods
    });

    resumeTaskRoute.respond(res, 200, { success: true, task: resumedTask });
    return true;
  }

  if (supersedeTaskRoute.match(req.method, pathSegments)) {
    const parsed = await supersedeTaskRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const task = await getTaskById(parsed.params.id);

    if (!task) {
      jsonError(res, "Task not found", 404);
      return true;
    }

    if (myAgentId && task.agentId !== myAgentId) {
      jsonError(res, "Task belongs to another agent", 403);
      return true;
    }

    // Idempotency: if already terminal, return the alreadyFinished-shaped
    // response (mirrors finishTask). Caller treats this as a successful
    // supersede.
    if (isTerminalTaskStatus(task.status)) {
      supersedeTaskRoute.respond(res, 200, {
        success: true,
        kind: "alreadyFinished",
        task,
        resumeTaskId: null,
      });
      return true;
    }

    if (task.status !== "in_progress") {
      jsonError(res, `Task status is '${task.status}', not 'in_progress'`, 400);
      return true;
    }

    // Provider error: pick the next fallback before touching the task. No
    // pick (or a workflow step, whose engine owns retries) leaves it running,
    // and the worker fails it with the real error, as without fallbacks.
    let fallback: { profile: string; hop: FallbackHop } | undefined;
    if (parsed.body.reason === "provider_fallback" && parsed.body.errorClass) {
      const pick =
        task.workflowRunStepId == null
          ? await nextFallback(task, parsed.body.errorClass, {
              includeRepoSecrets: readsRepoSecrets(
                getRequestAuth(req),
                task.agentId ? await getAgentById(task.agentId) : null,
              ),
              workspace: parsed.body.workspace,
            })
          : ({ kind: "none", message: null } as const);
      if (pick.kind === "none") {
        supersedeTaskRoute.respond(res, 200, {
          success: true,
          kind: "noFallback",
          task,
          resumeTaskId: null,
          failureReason: pick.message,
        });
        return true;
      }
      fallback = { profile: pick.profile, hop: pick.hop };
      if (pick.hop.from === pick.profile) {
        console.log(
          `[Supersede] Task ${task.id.slice(0, 8)} hit ${pick.hop.errorClass} on ${pick.profile} (key ...${task.credentialKeySuffix ?? "?"}); retrying the profile on another key`,
        );
      }
    }

    // Workflow-step tasks: fail back to the engine instead of superseding.
    // Check this BEFORE the supersede UPDATE: the engine's retry path runs off
    // `task.failed`. Once it queues the step's retry it moves the task to
    // `superseded` itself (`scheduleTaskStepRetry`).
    if (task.workflowRunStepId != null) {
      const failed = await failTask(parsed.params.id, SUPERSEDED_WORKFLOW_TASK_REASON, {
        statusKind: "error",
      });
      if (task.agentId) {
        await updateAgentStatusFromCapacity(task.agentId);
      }
      ensure({
        id: "task.workflow_step_failed_on_supersede",
        flow: "task",
        runId: parsed.params.id,
        data: {
          taskId: parsed.params.id,
          agentId: task.agentId,
          stepId: task.workflowRunStepId,
          reason: parsed.body.reason,
        },
      });
      supersedeTaskRoute.respond(res, 200, {
        success: true,
        kind: "workflow-failed",
        task: failed,
        resumeTaskId: null,
      });
      return true;
    }

    // Supersede FIRST (atomic + idempotent in db.ts) so we don't orphan a
    // resume child if a worker races to complete/fail/cancel between the
    // pre-read status check and the supersede UPDATE.
    const superseded = await supersedeTask(parsed.params.id, {
      reason: parsed.body.reason,
      // resumeTaskId is attached AFTER the child is created. Lost race here
      // means no child is created at all, so the log entry's null is accurate.
      resumeTaskId: null,
    });
    if (!superseded) {
      // Worker won the race (terminal transition between status check and
      // this UPDATE). Treat as `alreadyFinished` — no resume child is created.
      const fresh = await getTaskById(parsed.params.id);
      supersedeTaskRoute.respond(res, 200, {
        success: true,
        kind: "alreadyFinished",
        task: fresh,
        resumeTaskId: null,
      });
      return true;
    }

    // Cancel and finish recompute the agent status; a superseded task frees its slot too.
    if (task.agentId) {
      await updateAgentStatusFromCapacity(task.agentId);
    }

    // Parent is now superseded. Create the resume child.
    const followUp = await createResumeFollowUp({
      parentId: parsed.params.id,
      reason: parsed.body.reason,
      fallback,
    });

    // `workflow-skip` is unreachable here (workflow-step path branched above).
    // `skipped` covers parent_not_found / lead_not_found edge cases — the
    // supersede already landed, so log + roll forward without a resume task.
    if (followUp.kind !== "created") {
      await settleSupersededTaskDependents(parsed.params.id, null);
      console.warn(
        `[Supersede] Task ${parsed.params.id.slice(0, 8)} superseded but resume creation skipped (${
          followUp.kind === "skipped" ? followUp.reason : followUp.kind
        })`,
      );
      supersedeTaskRoute.respond(res, 200, {
        success: true,
        kind: "resumed",
        task: superseded,
        resumeTaskId: null,
      });
      return true;
    }

    const resumeTaskId = followUp.task.id;
    await backfillSupersedeTaskResumeTaskId(parsed.params.id, resumeTaskId);

    ensure({
      id: "task.superseded",
      flow: "task",
      runId: parsed.params.id,
      data: {
        taskId: parsed.params.id,
        agentId: task.agentId,
        reason: parsed.body.reason,
        resumeTaskId,
      },
    });

    supersedeTaskRoute.respond(res, 200, {
      success: true,
      kind: "resumed",
      task: superseded,
      resumeTaskId,
      resumeTaskStatus: followUp.task.status,
    });
    return true;
  }

  return false;
}
