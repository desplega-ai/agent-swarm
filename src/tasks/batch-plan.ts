import { z } from "zod";
import { createTaskExtended, findExistingLinearTrackerContextWork, getTaskById } from "../be/db";
import {
  findAcceptedTaskBatchCreate,
  recordAcceptedTaskBatchCreate,
  type TaskBatchIdempotencyEntry,
  type TaskIdempotencyClaim,
} from "../be/db/task-idempotency";
import { isLinearTrackerContextKey } from "../be/db/tasks/read";
import { IdempotencyKeyTakenError } from "../be/db/workflow-idempotency";
import { getStorage } from "../be/storage";
import { IDEMPOTENCY_KEY_PATTERN } from "../http/idempotency-key";
import {
  type AgentTask,
  AgentTaskSourceSchema,
  AssetKeySchema,
  type CreateTaskOptions,
  FollowUpConfigSchema,
  ModelTierSchema,
  ReasoningEffortSchema,
  RoutingReasonSchema,
  TaskDependencyFailurePolicySchema,
} from "../types";
import { findJsonSchemaShapeErrors } from "../workflows/json-schema-validator";

/** Maximum number of tasks allowed in a single atomic batch plan. */
export const MAX_BATCH_PLAN_TASKS = 50;

/** Maximum number of direct dependencies allowed on a single task in a batch plan. */
export const MAX_BATCH_TASK_DEPENDS_ON = 100;

/** Maximum total unique external dependency UUIDs allowed across a single batch plan. */
export const MAX_BATCH_PLAN_EXTERNAL_DEPS = 200;

/** Symbolic local plan key: 1-64 chars, starts with alphanumeric, allows '.', '_', '-'. */
export const PLAN_KEY_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export const PlanKeySchema = z
  .string()
  .regex(
    PLAN_KEY_PATTERN,
    "Plan key must be 1-64 characters, start with a letter or digit, and contain only letters, digits, '.', '_', or '-'.",
  );

export const PlanDependencyRefSchema = z.union([
  z.uuid().describe("UUID of an existing task this task depends on."),
  z
    .object({
      key: PlanKeySchema.describe("Symbolic key of another task in this same plan."),
    })
    .strict()
    .describe("Symbolic reference to a sibling task in the same plan."),
]);

export type PlanDependencyRef = z.infer<typeof PlanDependencyRefSchema>;

export const PLAN_IDEMPOTENCY_KEY_SCHEMA = z
  .string()
  .regex(IDEMPOTENCY_KEY_PATTERN, "idempotencyKey must be 1-255 visible ASCII characters");

const BASE_PLAN_TASK_ITEM_SHAPE = {
  // This slice supports single-task creation only; never strip and ignore it.
  opencodeAgent: z
    .string()
    .refine(() => false, "Native OpenCode selection is unsupported for batch creation")
    .optional()
    .describe(
      "Unsupported for batch creation; use single-task POST /api/tasks or send-task. Any supplied value is rejected.",
    ),
  key: PlanKeySchema.optional().describe(
    "Optional symbolic local key within this plan (e.g. 'fix', 'review'). Unique within the plan and referenced by sibling tasks via dependsOn: [{ key }]. Distinct from assetKey (AgentTask.key).",
  ),
  task: z.string().min(1).describe("The task description."),
  dependsOn: z
    .array(PlanDependencyRefSchema)
    .max(100)
    .optional()
    .describe(
      "Dependencies that must complete before this task starts (max 100): existing task UUID strings and/or { key } symbolic references to sibling tasks in this batch.",
    ),
  onDependencyFailed: TaskDependencyFailurePolicySchema.optional().describe(
    "Policy when a dependency in dependsOn fails or is cancelled: 'cascade' (default) cascade-fails this task; 'hold' leaves this task open so reopening and completing the failed dependency can unblock it.",
  ),
  agentId: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Explicit agent ID to assign or offer this task to. Omit to create an unassigned pool task.",
    ),
  routingReason: RoutingReasonSchema.optional().describe(
    "Why this agent was selected. Required when agentId is supplied; omit for pool routing.",
  ),
  routingNote: z
    .string()
    .max(200)
    .optional()
    .describe(
      "Why this worker fits the task. On MCP, required when agentId is supplied (10-200 chars trimmed).",
    ),
  offerMode: z
    .boolean()
    .optional()
    .describe("If true, offer the task to agentId instead of direct assignment. Requires agentId."),
  taskType: z.string().max(50).optional().describe("Task type (e.g. 'bug', 'feature', 'review')."),
  tags: z.array(z.string()).optional().describe("Tags for filtering."),
  requiredCapabilities: z
    .array(z.string())
    .optional()
    .describe("Capabilities required for pool routing."),
  leadOnly: z
    .boolean()
    .optional()
    .describe("If true, only Lead agents may be assigned, offered, or claim this task."),
  priority: z.number().int().min(0).max(100).optional().describe("Priority 0-100 (default: 50)."),
  parentTaskId: z
    .uuid()
    .optional()
    .describe(
      "Parent task ID for session and context inheritance. Overrides plan-level parentTaskId.",
    ),
  dir: z.string().min(1).startsWith("/").optional().describe("Working directory (absolute path)."),
  vcsRepo: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe("VCS repo identifier (e.g. 'owner/repo' or repo URL)."),
  model: z.string().trim().min(1).optional().describe("Concrete model override for this task."),
  modelTier: ModelTierSchema.optional().describe("Deprecated portable model tier."),
  allowCustomModel: z
    .boolean()
    .optional()
    .describe("Accept a model id not listed in the model catalog."),
  effort: ReasoningEffortSchema.optional().describe("Reasoning effort override for this task."),
  profile: z.string().trim().min(1).optional().describe("Model profile name."),
  modelGroup: z.string().trim().min(1).optional().describe("Model group name."),
  slackChannelId: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe("Slack channel ID for progress updates. Set together with slackThreadTs."),
  slackThreadTs: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe("Slack thread timestamp. Required with slackChannelId."),
  slackUserId: z.string().optional().describe("Slack user ID of the original requester."),
  overrideSlackContext: z
    .boolean()
    .optional()
    .describe(
      "Explicitly route this task's Slack updates to a different channel/thread than its parent. Requires slackChannelId and slackThreadTs.",
    ),
  requestedByUserId: z
    .string()
    .regex(/^[a-f0-9]{32}$/, "Expected a registry user ID (32 lowercase hexadecimal characters).")
    .optional()
    .describe("Registered requester ID (32 lowercase hexadecimal characters)."),
  followUpConfig: FollowUpConfigSchema.optional().describe(
    "Control the lead follow-up created when this task finishes. A failure creates one unless `disabled: true` is set; a clean completion only in a conversation, on a schedule, or with `onCompleted` set. Set `onCompleted` whenever a next step depends on the result.",
  ),
  outputSchema: z
    .record(z.string(), z.unknown())
    .optional()
    .describe("Optional JSON Schema the assignee's final output must satisfy."),
  assetKey: AssetKeySchema.optional().describe(
    "Logical asset namespace key stored on AgentTask.key (inherits parent namespace when omitted). Separate from symbolic plan key.",
  ),
} as const;

function refinePlanTaskItem(
  item: {
    agentId?: string;
    routingReason?: string;
    routingNote?: string;
    offerMode?: boolean;
    slackChannelId?: string;
    slackThreadTs?: string;
    overrideSlackContext?: boolean;
    outputSchema?: Record<string, unknown>;
  },
  ctx: z.RefinementCtx,
  opts: { requireRoutingNote: boolean },
): void {
  const hasChannel = !!item.slackChannelId;
  const hasThread = !!item.slackThreadTs;
  if (hasChannel !== hasThread) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "slackChannelId and slackThreadTs must both be set, or both omitted.",
      path: [hasChannel ? "slackThreadTs" : "slackChannelId"],
    });
  }
  if (item.overrideSlackContext && (!hasChannel || !hasThread)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "overrideSlackContext requires both slackChannelId and slackThreadTs.",
      path: ["overrideSlackContext"],
    });
  }
  if (item.offerMode && !item.agentId) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "offerMode requires agentId.",
      path: ["offerMode"],
    });
  }
  if (item.agentId !== undefined && item.routingReason === undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "routingReason is required when agentId is supplied.",
      path: ["routingReason"],
    });
  }
  if (
    opts.requireRoutingNote &&
    item.agentId !== undefined &&
    (item.routingNote?.trim().length ?? 0) < 10
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message:
        "routingNote is required when agentId is supplied (at least 10 characters after trim).",
      path: ["routingNote"],
    });
  }
  if (item.outputSchema !== undefined) {
    for (const message of findJsonSchemaShapeErrors(item.outputSchema)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message, path: ["outputSchema"] });
    }
  }
}

export const batchPlanMcpTaskItemSchema = z
  .object(BASE_PLAN_TASK_ITEM_SHAPE)
  .strict()
  .superRefine((item, ctx) => refinePlanTaskItem(item, ctx, { requireRoutingNote: true }));

export const batchPlanHttpTaskItemSchema = z
  .object({
    ...BASE_PLAN_TASK_ITEM_SHAPE,
    source: AgentTaskSourceSchema.optional().describe("Task origin source (default: 'api')."),
    contextKey: z.string().optional().describe("External conversation or tracker context key."),
  })
  .strict()
  .superRefine((item, ctx) => refinePlanTaskItem(item, ctx, { requireRoutingNote: false }));

export const createTaskPlanInputSchema = z
  .object({
    tasks: z
      .array(batchPlanMcpTaskItemSchema)
      .min(1, "tasks must contain at least one task.")
      .max(MAX_BATCH_PLAN_TASKS, `tasks cannot exceed ${MAX_BATCH_PLAN_TASKS} items per plan.`)
      .describe("Ordered list of task specs forming a DAG (1-50 tasks)."),
    idempotencyKey: PLAN_IDEMPOTENCY_KEY_SCHEMA.optional().describe(
      "Optional plan-level idempotency key (1-255 visible ASCII chars). Re-submitting the same key with the same payload returns the created tasks without duplicates; a different payload fails with a conflict error.",
    ),
    parentTaskId: z
      .uuid()
      .optional()
      .describe(
        "Optional default parentTaskId for tasks in this plan that omit parentTaskId. Falls back to the calling task when omitted.",
      ),
  })
  .strict();

export const batchTaskPlanHttpBodySchema = z
  .object({
    tasks: z
      .array(batchPlanHttpTaskItemSchema)
      .min(1, "tasks must contain at least one task.")
      .max(MAX_BATCH_PLAN_TASKS, `tasks cannot exceed ${MAX_BATCH_PLAN_TASKS} items per plan.`)
      .describe("Ordered list of task specs forming a DAG (1-50 tasks)."),
    idempotencyKey: PLAN_IDEMPOTENCY_KEY_SCHEMA.optional().describe(
      "Optional plan-level idempotency key (1-255 visible ASCII chars). May also be passed via the Idempotency-Key HTTP header.",
    ),
    parentTaskId: z
      .uuid()
      .optional()
      .describe("Optional default parentTaskId for tasks in this plan that omit parentTaskId."),
  })
  .strict();

export type BatchPlanMcpTaskItem = z.infer<typeof batchPlanMcpTaskItemSchema>;
export type BatchPlanHttpTaskItem = z.infer<typeof batchPlanHttpTaskItemSchema>;
export type CreateTaskPlanArgs = z.infer<typeof createTaskPlanInputSchema>;
export type BatchTaskPlanHttpBody = z.infer<typeof batchTaskPlanHttpBodySchema>;

/** Domain error raised by batch plan validation or atomic execution. */
export class BatchPlanError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = "BatchPlanError";
  }
}

export interface ValidatedTaskPlan {
  /** Indices into the input `tasks` array in valid topological creation order. */
  topoOrder: number[];
  /** Map from symbolic plan `key` to its index in the input `tasks` array. */
  keyToIndex: Map<string, number>;
  /** Unique external task UUIDs referenced in `dependsOn` across all items. */
  externalDepIds: string[];
}

export type PlanDagValidationResult =
  | { ok: true; plan: ValidatedTaskPlan }
  | { ok: false; message: string };

/**
 * Pure pre-write DAG validation and topological ordering.
 *
 * Rejects duplicate symbolic keys, references to unknown symbolic keys,
 * self-dependencies, and dependency cycles. Returns a deterministic
 * topological creation order (Kahn's algorithm, ascending index tie-breaking).
 */
export function validateAndOrderTaskPlan(
  tasks: ReadonlyArray<{ key?: string; dependsOn?: readonly PlanDependencyRef[] }>,
): PlanDagValidationResult {
  if (tasks.length === 0) {
    return { ok: false, message: "tasks must contain at least one task." };
  }
  if (tasks.length > MAX_BATCH_PLAN_TASKS) {
    return {
      ok: false,
      message: `tasks cannot exceed ${MAX_BATCH_PLAN_TASKS} items per plan.`,
    };
  }

  const keyToIndex = new Map<string, number>();
  for (let i = 0; i < tasks.length; i++) {
    const key = tasks[i]?.key;
    if (key === undefined) continue;
    const prev = keyToIndex.get(key);
    if (prev !== undefined) {
      return {
        ok: false,
        message: `Duplicate plan key "${key}" at tasks[${i}] (already defined at tasks[${prev}]).`,
      };
    }
    keyToIndex.set(key, i);
  }

  const externalDepSet = new Set<string>();
  // Directed edges: depIdx -> dependentIdx (for Kahn's topological sort)
  const dependentsOf: number[][] = Array.from({ length: tasks.length }, () => []);
  // Reverse edges: dependentIdx -> depIdx (for elementary cycle trace formatting)
  const siblingDepsOf: number[][] = Array.from({ length: tasks.length }, () => []);
  const inDegree = new Array<number>(tasks.length).fill(0);

  for (let i = 0; i < tasks.length; i++) {
    const item = tasks[i];
    const deps = item?.dependsOn;
    if (!deps || deps.length === 0) continue;

    const seenSiblings = new Set<number>();
    for (const dep of deps) {
      if (typeof dep === "string") {
        externalDepSet.add(dep);
        continue;
      }

      const targetIndex = keyToIndex.get(dep.key);
      if (targetIndex === undefined) {
        return {
          ok: false,
          message: `tasks[${i}] references unknown plan key "${dep.key}".`,
        };
      }
      if (targetIndex === i) {
        return {
          ok: false,
          message: `tasks[${i}] ("${dep.key}") cannot depend on itself.`,
        };
      }
      if (!seenSiblings.has(targetIndex)) {
        seenSiblings.add(targetIndex);
        dependentsOf[targetIndex]!.push(i);
        siblingDepsOf[i]!.push(targetIndex);
        inDegree[i] = (inDegree[i] ?? 0) + 1;
      }
    }
  }

  // Kahn's algorithm with deterministic ascending-index ordering among ready nodes.
  const ready: number[] = [];
  for (let i = 0; i < tasks.length; i++) {
    if (inDegree[i] === 0) ready.push(i);
  }

  const topoOrder: number[] = [];
  while (ready.length > 0) {
    // Keep ready sorted ascending by original submission index for deterministic order.
    ready.sort((a, b) => a - b);
    const current = ready.shift()!;
    topoOrder.push(current);
    for (const dependent of dependentsOf[current]!) {
      const nextDegree = (inDegree[dependent] ?? 1) - 1;
      inDegree[dependent] = nextDegree;
      if (nextDegree === 0) ready.push(dependent);
    }
  }

  if (topoOrder.length < tasks.length) {
    const remaining = new Set<number>();
    for (let i = 0; i < tasks.length; i++) {
      if ((inDegree[i] ?? 0) > 0) remaining.add(i);
    }
    const cycleTrace = formatCycleTrace(tasks, remaining, siblingDepsOf);
    return {
      ok: false,
      message: `Dependency cycle detected in task plan: ${cycleTrace}.`,
    };
  }

  if (externalDepSet.size > MAX_BATCH_PLAN_EXTERNAL_DEPS) {
    return {
      ok: false,
      message: `Batch task plan cannot reference more than ${MAX_BATCH_PLAN_EXTERNAL_DEPS} unique external dependency IDs (received ${externalDepSet.size}).`,
    };
  }

  return {
    ok: true,
    plan: {
      topoOrder,
      keyToIndex,
      externalDepIds: [...externalDepSet],
    },
  };
}

function formatCycleTrace(
  tasks: ReadonlyArray<{ key?: string }>,
  remaining: ReadonlySet<number>,
  siblingDepsOf: readonly (readonly number[])[],
): string {
  const label = (idx: number) => tasks[idx]?.key ?? `tasks[${idx}]`;
  const start = Math.min(...remaining);
  const visitedPos = new Map<number, number>();
  const path: number[] = [];
  let cursor: number | undefined = start;

  while (cursor !== undefined) {
    const seenAt = visitedPos.get(cursor);
    if (seenAt !== undefined) {
      const cycle = [...path.slice(seenAt), cursor];
      return cycle.map(label).join(" -> ");
    }
    visitedPos.set(cursor, path.length);
    path.push(cursor);
    cursor = siblingDepsOf[cursor]?.find((depIdx) => remaining.has(depIdx));
  }

  return [...remaining]
    .sort((a, b) => a - b)
    .map(label)
    .join(" -> ");
}

const UNUSABLE_DEPENDENCY_STATUSES = new Set(["failed", "cancelled", "superseded"]);

/**
 * Validate that every external UUID in `externalDepIds` exists, is not already
 * failed/cancelled/superseded, and (when `readableBy` is supplied) is readable
 * by the caller using batched repository queries (constant queries per batch).
 */
export async function validateExternalDependencies(
  externalDepIds: readonly string[],
  opts?: { readableBy?: { userId: string | null } },
): Promise<{ ok: true } | { ok: false; status: number; message: string }> {
  if (externalDepIds.length === 0) return { ok: true };
  const tasksRepo = getStorage().repos.tasks;
  const statuses = await tasksRepo.findTaskStatusesByIds(externalDepIds);
  const readable = opts?.readableBy
    ? await tasksRepo.findReadableTaskIds(externalDepIds, opts.readableBy)
    : null;
  for (const depId of externalDepIds) {
    const status = statuses.get(depId);
    if (!status) {
      return {
        ok: false,
        status: 400,
        message: `Dependency task "${depId}" not found.`,
      };
    }
    if (readable && !readable.has(depId)) {
      return {
        ok: false,
        status: 403,
        message: `You don't have access to dependency task "${depId}".`,
      };
    }
    if (UNUSABLE_DEPENDENCY_STATUSES.has(status)) {
      return {
        ok: false,
        status: 400,
        message: `Dependency task "${depId}" is already ${status} and cannot be depended on.`,
      };
    }
  }
  return { ok: true };
}

/**
 * Validate hook-final external dependencies after `pre.task.create` runs on every
 * batch item, enforcing per-task and plan-wide limits and returning a plan whose
 * `externalDepIds` reflects the hooks' final external prerequisites.
 */
export async function finalizePreparedBatchDependencies(
  preparedByIndex: readonly PreparedBatchItem[],
  plan: ValidatedTaskPlan,
  opts?: { readableBy?: { userId: string | null } },
): Promise<{ ok: true; plan: ValidatedTaskPlan } | { ok: false; status: number; message: string }> {
  const alreadyChecked = new Set(plan.externalDepIds);
  const finalExternalSet = new Set<string>();
  const newlyAddedExternal: string[] = [];

  for (const item of preparedByIndex) {
    const siblingKeys = new Set<string>();
    for (const ref of item.dependsOn) {
      if (typeof ref !== "string") siblingKeys.add(ref.key);
    }
    const hookExternal = new Set<string>();
    for (const depId of item.options.dependsOn ?? []) {
      if (typeof depId !== "string" || depId.length === 0) continue;
      hookExternal.add(depId);
      if (!finalExternalSet.has(depId)) {
        finalExternalSet.add(depId);
        if (!alreadyChecked.has(depId)) {
          newlyAddedExternal.push(depId);
        }
      }
    }
    if (hookExternal.size + siblingKeys.size > MAX_BATCH_TASK_DEPENDS_ON) {
      const label = item.key ? `tasks[${item.index}] ("${item.key}")` : `tasks[${item.index}]`;
      return {
        ok: false,
        status: 400,
        message: `${label}: task cannot declare more than ${MAX_BATCH_TASK_DEPENDS_ON} dependencies.`,
      };
    }
  }

  if (finalExternalSet.size > MAX_BATCH_PLAN_EXTERNAL_DEPS) {
    return {
      ok: false,
      status: 400,
      message: `Batch task plan cannot reference more than ${MAX_BATCH_PLAN_EXTERNAL_DEPS} unique external dependency IDs (received ${finalExternalSet.size}).`,
    };
  }

  if (newlyAddedExternal.length > 0) {
    const check = await validateExternalDependencies(newlyAddedExternal, opts);
    if (!check.ok) return check;
  }

  return {
    ok: true,
    plan: {
      ...plan,
      externalDepIds: [...finalExternalSet],
    },
  };
}

export interface PreparedBatchItem {
  index: number;
  key?: string;
  description: string;
  options: CreateTaskOptions;
  dependsOn: readonly PlanDependencyRef[];
}

export interface ExecutedBatchPlan {
  /** Created tasks in original submission order. */
  tasks: AgentTask[];
  /** Map from symbolic plan `key` to created task UUID. */
  keyMap: Record<string, string>;
}

/**
 * Insert all prepared tasks in topological order inside a single storage
 * transaction, resolving symbolic `{ key }` refs to the newly created task
 * UUIDs and recording the optional idempotency claim atomically.
 *
 * Any failure rolls back the entire batch and drops every `afterCommit` hook.
 */
export async function executeAtomicBatchPlan(args: {
  preparedByIndex: readonly PreparedBatchItem[];
  plan: ValidatedTaskPlan;
  claim?: TaskIdempotencyClaim;
}): Promise<ExecutedBatchPlan> {
  const { preparedByIndex, plan, claim } = args;

  return getStorage().transaction(async () => {
    if (claim && (await findAcceptedTaskBatchCreate(claim))) {
      throw new IdempotencyKeyTakenError();
    }

    // Authoritative batched re-check of external dependencies inside the write transaction.
    if (plan.externalDepIds.length > 0) {
      const statuses = await getStorage().repos.tasks.findTaskStatusesByIds(plan.externalDepIds);
      for (const depId of plan.externalDepIds) {
        const status = statuses.get(depId);
        if (!status) {
          throw new BatchPlanError(400, `Dependency task "${depId}" not found.`);
        }
        if (UNUSABLE_DEPENDENCY_STATUSES.has(status)) {
          throw new BatchPlanError(
            400,
            `Dependency task "${depId}" is already ${status} and cannot be depended on.`,
          );
        }
      }
    }

    // All mutable state is declared inside the callback so Postgres retries
    // and `--tx-replay` always start clean.
    const indexToTask = new Map<number, AgentTask>();
    const createdIds = new Set<string>();
    const parentContextCache = new Map<string, string | null>();
    const keyMap: Record<string, string> = {};

    const resolveEffectiveContextKey = async (
      options: CreateTaskOptions,
    ): Promise<string | undefined> => {
      if (options.contextKey) return options.contextKey;
      if (!options.parentTaskId) return undefined;
      if (!parentContextCache.has(options.parentTaskId)) {
        const parent = await getTaskById(options.parentTaskId);
        parentContextCache.set(options.parentTaskId, parent?.contextKey ?? null);
      }
      return parentContextCache.get(options.parentTaskId) ?? undefined;
    };

    for (const idx of plan.topoOrder) {
      const item = preparedByIndex[idx]!;
      const label = item.key ? `tasks[${idx}] ("${item.key}")` : `tasks[${idx}]`;

      // Combine hook-final external dependencies from item.options.dependsOn with
      // resolved symbolic { key } sibling references, deduplicated in order.
      const resolvedDeps: string[] = [];
      const seenDeps = new Set<string>();
      for (const depId of item.options.dependsOn ?? []) {
        if (typeof depId === "string" && depId.length > 0 && !seenDeps.has(depId)) {
          seenDeps.add(depId);
          resolvedDeps.push(depId);
        }
      }
      for (const dep of item.dependsOn) {
        if (typeof dep === "string") continue;
        const depTaskId = indexToTask.get(plan.keyToIndex.get(dep.key)!)!.id;
        if (!seenDeps.has(depTaskId)) {
          seenDeps.add(depTaskId);
          resolvedDeps.push(depTaskId);
        }
      }

      // Lineage-aware Linear tracker dedup: reject and roll back the entire batch
      // if an unrelated active tracker task already owns this contextKey (or if two
      // unparented steps target the same tracker key), while allowing delegated
      // steps under an existing tracker parent lineage to create distinct child tasks.
      const effectiveContextKey = await resolveEffectiveContextKey(item.options);
      let bypassTrackerContextDedup = item.options.bypassTrackerContextDedup;
      if (!bypassTrackerContextDedup && isLinearTrackerContextKey(effectiveContextKey)) {
        const existing = await findExistingLinearTrackerContextWork(
          effectiveContextKey,
          item.options.parentTaskId,
        );
        if (existing) {
          throw new BatchPlanError(
            409,
            `${label}: Linear tracker contextKey "${effectiveContextKey}" already has ${existing.reason === "active_task" ? "active task" : "linked open PR"} ${existing.task.id}.`,
          );
        }
        if (item.options.parentTaskId) {
          bypassTrackerContextDedup = true;
        }
      }

      const created = await createTaskExtended(item.description, {
        ...item.options,
        dependsOn: resolvedDeps,
        ...(bypassTrackerContextDedup ? { bypassTrackerContextDedup: true } : {}),
      });
      if (createdIds.has(created.id)) {
        throw new BatchPlanError(
          409,
          `${label}: Task creation returned an existing task "${created.id}"; rolling back batch plan to preserve DAG edges.`,
        );
      }
      createdIds.add(created.id);
      indexToTask.set(idx, created);
      if (item.key !== undefined) {
        keyMap[item.key] = created.id;
      }
    }

    const tasks = preparedByIndex.map((_, i) => indexToTask.get(i)!);
    const entries: TaskBatchIdempotencyEntry[] = preparedByIndex.map((item, i) => ({
      taskId: indexToTask.get(i)!.id,
      ...(item.key !== undefined ? { key: item.key } : {}),
    }));

    if (claim) {
      await recordAcceptedTaskBatchCreate(claim, entries);
    }

    return { tasks, keyMap };
  });
}

export interface ReplayedBatchResult {
  missingTaskIds: string[];
  tasks: AgentTask[];
  keyMap: Record<string, string>;
}

/**
 * Load the tasks recorded under an accepted batch idempotency key in their
 * original submission order and rebuild `keyMap`.
 */
export async function loadReplayedBatchTasks(
  entries: readonly TaskBatchIdempotencyEntry[],
): Promise<ReplayedBatchResult> {
  const tasks: AgentTask[] = [];
  const missingTaskIds: string[] = [];
  const keyMap: Record<string, string> = {};

  for (const entry of entries) {
    const task = await getTaskById(entry.taskId);
    if (!task) {
      missingTaskIds.push(entry.taskId);
      continue;
    }
    tasks.push(task);
    if (entry.key !== undefined) {
      keyMap[entry.key] = task.id;
    }
  }

  return { missingTaskIds, tasks, keyMap };
}
