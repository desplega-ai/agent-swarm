import {
  detachTaskFromWorkflowRunStep,
  getTaskById,
  getTaskByWorkflowRunStepId,
  getWorkflowRun,
  getWorkflowRunStep,
  getWorkflowRunStepsByRunId,
  markWorkflowStepTaskSuperseded,
  updateWorkflowRun,
  updateWorkflowRunStep,
} from "../be/db";
import { getRunLineageBlock, getWorkflowRunStatus } from "../be/db/workflow-runs";
import { getStorage } from "../be/storage";
import {
  type RetryPolicy,
  RetryPolicySchema,
  SUPERSEDED_WORKFLOW_TASK_REASON,
  type WorkflowDefinition,
  type WorkflowNode,
  type WorkflowRunStep,
} from "../types";
import { checkpointStep, checkpointStepFailure } from "./checkpoint";
import { getSuccessors, resolveValidationPort } from "./definition";
import { buildNodeInterpolationCtx, findDeferredJoins } from "./engine";
import type { ExecutorRegistry } from "./executors/registry";
import { resolveStepNode } from "./foreach-body";
import { type ForeachSettleResult, resolveForeachParent, settleForeachChild } from "./foreach-join";
import { claimAndOweWalk, type SuccessorWalkDebt } from "./successor-routing";
import {
  runStepValidation,
  type ValidationRunResult,
  validateOutputSchema,
  validationHaltError,
} from "./validation";

export interface TaskStepRoutingResult {
  /** A validation retry owns the next attempt. */
  retryScheduled?: boolean;
  /** A mandatory check ended this branch. Let the graph classify the remaining branches. */
  validationHalted?: boolean;
  /**
   * False when another handler already moved the step out of `waiting` — the
   * caller must not route successors again. The same task terminal event can
   * reach two resume paths (the DB-emitted bus event and a direct emit, or a
   * recovery sweep racing a live event); only the first one may route.
   */
  claimed: boolean;
  foreachChild: boolean;
  joined: boolean;
  successors: WorkflowNode[];
  /** True when this call failed the run: nothing may route or re-park it. */
  runFailed: boolean;
  /** This claim's hold on the run; pass it to the `walkGraph` that routes `successors`. */
  successorDebt?: SuccessorWalkDebt;
}

const UNCLAIMED: TaskStepRoutingResult = {
  claimed: false,
  foreachChild: false,
  joined: false,
  successors: [],
  runFailed: false,
};

/**
 * Port-routed resume result. `claimed` is false when the step was already
 * claimed or its run is terminal. A foreach child (`foreachChild`) routes
 * nothing unless its settlement closed the join (`joined`), in which case
 * `successors` are the parent's.
 */
export type PortStepRoutingResult = TaskStepRoutingResult;

/**
 * True while `taskId` is still the task bound to `stepId`. A retry detaches
 * the failed task and the poller binds a fresh one to the same step, so a
 * caller holding an older snapshot (the recovery sweep) can find the step
 * `waiting` again on a task it never saw. Call inside the claim transaction.
 */
async function isTaskBoundToStep(taskId: string, stepId: string): Promise<boolean> {
  const task = await getTaskById(taskId);
  return task?.workflowRunStepId === stepId;
}

/**
 * Atomically fail a waiting step and its run. Returns `claimed: false` when
 * another handler already moved the step out of `waiting` — the same task
 * terminal event can reach both the live bus listener and a recovery sweep,
 * and a blind write here would stomp a run another handler is already
 * advancing. With `ownerTaskId`, also unclaimed when that task is no longer
 * the one bound to the step (a stale snapshot of a step that was since
 * redriven).
 *
 * A synthetic foreach child settles `failed` through `settleForeachChild`
 * instead: under `onNodeFailure: "fail"` that fails the run as before; under
 * `"continue"` the item counts as failed and the join may close, so the
 * caller walks `successors` when `joined`.
 */
export async function failStepAndRunIfWaiting(
  def: WorkflowDefinition,
  stepId: string,
  runId: string,
  reason: string,
  ownerTaskId?: string,
  options: { ctx?: Record<string, unknown>; registry?: ExecutorRegistry } = {},
): Promise<TaskStepRoutingResult> {
  const now = new Date().toISOString();
  return await getStorage().transaction(async (): Promise<TaskStepRoutingResult> => {
    const current = await getWorkflowRunStep(stepId);
    if (!current || current.status !== "waiting") return UNCLAIMED;
    if (ownerTaskId && !(await isTaskBoundToStep(ownerTaskId, stepId))) return UNCLAIMED;
    if (resolveForeachParent(def, current.nodeId)) {
      const ctx =
        options.ctx ?? (((await getWorkflowRun(runId))?.context ?? {}) as Record<string, unknown>);
      return toRoutingResult(
        await settleForeachChild(def, runId, stepId, { status: "failed", error: reason }, ctx, {
          registry: options.registry,
        }),
      );
    }
    await updateWorkflowRunStep(stepId, {
      status: "failed",
      error: reason,
      finishedAt: now,
    });
    await updateWorkflowRun(runId, {
      status: "failed",
      error: reason,
      finishedAt: now,
    });
    return { claimed: true, foreachChild: false, joined: false, successors: [], runFailed: true };
  });
}

function toRoutingResult(settle: ForeachSettleResult): TaskStepRoutingResult {
  return {
    claimed: settle.claimed,
    foreachChild: true,
    joined: settle.joined,
    successors: settle.successors,
    runFailed: settle.runFailed,
  };
}

/**
 * Checkpoint a waiting step with a port-based result and resolve its
 * successors. Mirrors `completeTaskStepAndResolveSuccessors`: callers check
 * `waiting` before their own awaits, so the claim is only authoritative
 * inside this transaction — the same approval resolution reaching two resume
 * paths (bus event + recovery sweep) routes once.
 */
export async function checkpointPortStepAndResolveSuccessors(
  def: WorkflowDefinition,
  runId: string,
  stepId: string,
  nodeId: string,
  output: unknown,
  nextPort: string,
  ctx: Record<string, unknown>,
  registry?: ExecutorRegistry,
): Promise<PortStepRoutingResult> {
  return await claimAndOweWalk(runId, async () => {
    const current = await getWorkflowRunStep(stepId);
    if (!current || current.status !== "waiting") return UNCLAIMED;
    const run = await getWorkflowRun(runId);
    if (!run || (run.status !== "waiting" && run.status !== "running")) {
      return UNCLAIMED;
    }
    if (await getRunLineageBlock(runId)) return UNCLAIMED;
    // A foreach child's port (approval rejected/timeout, wait event/timeout)
    // is stored for display and still counts as a completed item: the body's
    // ports do not route, the item's consumer reads the output.
    if (resolveForeachParent(def, nodeId)) {
      return toRoutingResult(
        await settleForeachChild(
          def,
          runId,
          stepId,
          { status: "completed", output, nextPort },
          ctx,
          {
            registry,
          },
        ),
      );
    }
    await checkpointStep(runId, stepId, nodeId, { output, nextPort }, ctx);
    await updateWorkflowRun(runId, { status: "running" });
    return {
      claimed: true,
      foreachChild: false,
      joined: true,
      successors: await getResumeSuccessors(def, runId, nodeId, nextPort),
      runFailed: false,
    };
  });
}

/**
 * Resolve routes inside the claim that checkpoints a resume or retry.
 * An unmapped port may release a sibling's join. Include it in the claim
 * so a concurrent finalizer cannot drop it before the walk starts.
 */
export async function getResumeSuccessors(
  def: WorkflowDefinition,
  runId: string,
  nodeId: string,
  nextPort?: string,
): Promise<WorkflowNode[]> {
  const successors = getSuccessors(def, nodeId, nextPort);
  if (successors.length || !def.nodes.find((node) => node.id === nodeId)?.next) return successors;
  return findDeferredJoins(def, await getWorkflowRunStepsByRunId(runId));
}

/**
 * Outcome of `scheduleTaskStepRetry`:
 * - `scheduled`: the step is queued for the retry poller; the caller stops.
 * - `not-claimed`: another handler already moved the step out of `waiting`,
 *   or the failed task is no longer the one bound to the step (it was
 *   already retried and a fresh task now owns it); the caller stops.
 * - `not-eligible`: no retry applies (no `node.retry` and not a supersede
 *   cut, not an agent-task node, retries exhausted, or a foreach child whose
 *   run is no longer live); the caller applies `onNodeFailure` as before.
 */
export type TaskStepRetryOutcome = "scheduled" | "not-claimed" | "not-eligible";

/**
 * Retry applied to an agent-task step whose task was cut by a supersede
 * (deploy drain, heartbeat remediation) when the node declares no `retry`.
 * The cut is not the task's fault, so the step gets one fresh attempt after
 * the restart settles. An explicit `node.retry` always wins; `retry:
 * { maxRetries: 0 }` opts a node with external side effects out.
 */
export const SUPERSEDE_RETRY_POLICY: RetryPolicy = {
  maxRetries: 1,
  strategy: "static",
  baseDelayMs: 30_000,
  maxDelayMs: 30_000,
};

/**
 * Apply a node's `retry` policy to a FAILED agent-task step task. The sync
 * executor path does this in `executeStep`; an async agent-task step only
 * learns about the failure here, from `task.failed` or the recovery sweep.
 * A node without `retry` gets `SUPERSEDE_RETRY_POLICY` when the task was
 * failed with `SUPERSEDED_WORKFLOW_TASK_REASON`. The task row is checked as
 * well as `reason`, because the recovery sweep passes its own reason text.
 *
 * In one transaction: re-claim the step while it is still `waiting` AND still
 * bound to the failed task, detach that task (the executor reuses any task
 * bound to the step, so a bound failed task would park the retry forever), and
 * record the failure with `nextRetryAt` so the retry poller re-dispatches a new
 * task. A detached task failed by a supersede cut moves to `superseded`.
 * Bounded by `maxRetries` via the step's persisted `retryCount`, read only
 * after ownership is confirmed: a stale caller's step snapshot may carry the
 * counter of a newer attempt.
 *
 * A foreach child (`<foreachId>#<key>`) with an `agent-task` body takes the
 * parent foreach node's `retry`, else the same supersede default. While queued
 * it does not settle, so the join stays open; the retry poller re-queues it and
 * the foreach driver starts it under the fan-out's concurrency cap. A child is
 * queued only while its run is live. Exhausted retries, a run that is no longer
 * live and every other failure settle the item through `onNodeFailure` and the
 * fan-out's failure policy as before.
 */
export async function scheduleTaskStepRetry(
  def: WorkflowDefinition,
  runId: string,
  step: WorkflowRunStep,
  taskId: string,
  reason: string,
): Promise<TaskStepRetryOutcome> {
  const foreachParent = resolveForeachParent(def, step.nodeId);
  const node = resolveStepNode(def, step.nodeId);
  if (!node || node.type !== "agent-task") return "not-eligible";
  // A synthesized child node carries only the body; its retry lives on the parent.
  const declaredRetry = foreachParent ? foreachParent.retry : node.retry;
  let policy: RetryPolicy;
  if (declaredRetry) {
    const parsed = RetryPolicySchema.safeParse(declaredRetry);
    if (!parsed.success) return "not-eligible";
    policy = parsed.data;
  } else {
    if (!(await isSupersedeCut(taskId, reason))) return "not-eligible";
    policy = SUPERSEDE_RETRY_POLICY;
  }

  return await getStorage().transaction(async (): Promise<TaskStepRetryOutcome> => {
    const current = await getWorkflowRunStep(step.id);
    if (!current || current.status !== "waiting") return "not-claimed";
    if (!(await isTaskBoundToStep(taskId, step.id))) return "not-claimed";
    // A sibling's fail-fast or another branch can fail the run while the
    // caller awaited. A child queued then would revive the failed run, so the
    // caller records the cut as the item's late outcome instead.
    if (foreachParent) {
      const run = await getWorkflowRun(runId);
      if (run?.status !== "running" && run?.status !== "waiting") return "not-eligible";
    }
    // No retry is queued inside a cancelled tree.
    if (await getRunLineageBlock(runId)) return "not-claimed";
    if (current.retryCount >= policy.maxRetries) return "not-eligible";
    await detachTaskFromWorkflowRunStep(taskId);
    await checkpointStepFailure(runId, step.id, reason, current.retryCount, policy);
    // A supersede cut that gets a retry is not a real failure: the step goes
    // on in a fresh task. A cut with no retry stays `failed`.
    await markWorkflowStepTaskSuperseded(taskId);
    return "scheduled";
  });
}

async function isSupersedeCut(taskId: string, reason: string): Promise<boolean> {
  if (reason === SUPERSEDED_WORKFLOW_TASK_REASON) return true;
  const task = await getTaskById(taskId);
  return task?.failureReason === SUPERSEDED_WORKFLOW_TASK_REASON;
}

// The live event and recovery can see the same completed task. Run its validator
// once in this process, outside the write transaction (it may call a model).
const validatingTasks = new Set<string>();

interface TaskCompletion {
  def: WorkflowDefinition;
  runId: string;
  step: WorkflowRunStep;
  node?: WorkflowNode;
  output: unknown;
  ctx: Record<string, unknown>;
  failureReason?: string;
  ownerTaskId?: string;
  registry?: ExecutorRegistry;
}

type TaskCheck = ValidationRunResult | { outcome: "error"; error: string };

async function checkTaskResult(
  { runId, step, output, ctx }: TaskCompletion,
  node: WorkflowNode,
  taskId: string,
  registry: ExecutorRegistry,
): Promise<TaskCheck | null> {
  const run = await getWorkflowRun(runId);
  if (!run || (run.status !== "running" && run.status !== "waiting")) return null;
  if ((await getWorkflowRunStep(step.id))?.status !== "waiting") return null;
  const task = await getTaskById(taskId);
  if (task?.workflowRunStepId !== step.id || task.status !== "completed") return null;
  if (await getRunLineageBlock(runId)) return null;

  try {
    const error = validateOutputSchema(node, { status: "success", output });
    if (error) return { outcome: "error", error };
    const inputCtx = buildNodeInterpolationCtx(node, ctx);
    return await runStepValidation(
      registry,
      node,
      output,
      { ...ctx, ...inputCtx },
      {
        runId,
        stepId: step.id,
        nodeId: node.id,
        workflowId: run.workflowId,
        requestedByUserId: run.createdBy,
        dryRun: false,
        inputCtx,
      },
    );
  } catch (err) {
    return { outcome: "error", error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Persist an agent-task result and resolve its next nodes. Synthetic foreach
 * children never checkpoint into workflow context; only their parent join does.
 * With `failureReason` (a failed task the workflow carries on without), a
 * supersede cut on the step's task moves to `superseded`.
 */
export async function completeTaskStepAndResolveSuccessors(
  def: WorkflowDefinition,
  runId: string,
  step: WorkflowRunStep,
  output: unknown,
  ctx: Record<string, unknown>,
  failureReason?: string,
  ownerTaskId?: string,
  registry?: ExecutorRegistry,
): Promise<TaskStepRoutingResult> {
  const node = def.nodes.find((n) => n.id === step.nodeId);
  const completion = { def, runId, step, output, ctx, failureReason, ownerTaskId, registry, node };
  // Only ordinary successful tasks have node-level checks. A foreach child
  // belongs to its join, and an absorbed task failure keeps its own policy.
  if (
    failureReason === undefined &&
    node?.type === "agent-task" &&
    (node.outputSchema || node.validation)
  ) {
    if (!ownerTaskId || !registry) {
      throw new Error("Task validation requires the bound task and registry");
    }
    if (validatingTasks.has(ownerTaskId)) return UNCLAIMED;
    validatingTasks.add(ownerTaskId);
    try {
      const check = await checkTaskResult(completion, node, ownerTaskId, registry);
      return check === null ? UNCLAIMED : await settleTaskStep(completion, check);
    } finally {
      validatingTasks.delete(ownerTaskId);
    }
  }
  return settleTaskStep(completion);
}

async function settleTaskStep(
  { def, runId, step, output, ctx, failureReason, ownerTaskId, registry, node }: TaskCompletion,
  check?: TaskCheck,
): Promise<TaskStepRoutingResult> {
  // The task step, optional foreach join checkpoint, workflow context, and
  // running status must commit together. A crash after this transaction is
  // recoverable through the running-run graph re-walk.
  return await claimAndOweWalk(runId, async () => {
    // Re-read inside the transaction: callers checked `waiting` before their
    // own awaits, so the claim is only authoritative here.
    const current = await getWorkflowRunStep(step.id);
    if (!current || current.status !== "waiting") return UNCLAIMED;
    // A stale snapshot of a step since redriven to a fresh task must not route it.
    if (ownerTaskId) {
      const task = await getTaskById(ownerTaskId);
      if (task?.workflowRunStepId !== step.id || (check && task.status !== "completed"))
        return UNCLAIMED;
    }
    // A late result inside a cancelled tree routes nothing and revives nothing.
    if (await getRunLineageBlock(runId)) return UNCLAIMED;

    if (check !== undefined) {
      // A sibling may have failed the run while the validator was in flight.
      const status = await getWorkflowRunStatus(runId);
      if (status !== "running" && status !== "waiting") return UNCLAIMED;
      if (check.outcome === "error") {
        await checkpointStepFailure(runId, step.id, check.error, current.retryCount);
        return { ...UNCLAIMED, claimed: true, runFailed: true };
      }
      if (check.outcome === "retry") {
        const policy = node?.validation?.retry;
        const { shouldRetry } = await checkpointStepFailure(
          runId,
          step.id,
          "Validation failed, retrying",
          current.retryCount,
          policy,
        );
        // A new attempt needs a fresh task. Keep the final task attached on exhaustion.
        if (shouldRetry && ownerTaskId) await detachTaskFromWorkflowRunStep(ownerTaskId);
        return {
          ...UNCLAIMED,
          claimed: true,
          runFailed: !shouldRetry,
          retryScheduled: shouldRetry,
        };
      }
      if (check.outcome === "halt") {
        await checkpointStepFailure(
          runId,
          step.id,
          validationHaltError(check),
          current.retryCount,
          undefined,
          { markRunFailed: false },
        );
        await updateWorkflowRun(runId, { status: "running" });
        return {
          ...UNCLAIMED,
          claimed: true,
          validationHalted: true,
          successors: findDeferredJoins(def, await getWorkflowRunStepsByRunId(runId)),
        };
      }
    }

    // Read before the step settles: the task stays bound, so the step's task
    // is the one whose failure this call absorbs.
    const failedTaskId =
      failureReason !== undefined
        ? (ownerTaskId ?? (await getTaskByWorkflowRunStepId(step.id))?.id)
        : undefined;

    let result: TaskStepRoutingResult;
    if (resolveForeachParent(def, step.nodeId)) {
      // onNodeFailure:"continue" completions persist the failure reason as
      // explicit metadata — the join classifies children on THIS, not on
      // whether user-controlled output text happens to start with "[FAILED:".
      result = toRoutingResult(
        await settleForeachChild(
          def,
          runId,
          step.id,
          {
            status: "completed",
            output,
            ...(failureReason !== undefined ? { error: failureReason } : {}),
          },
          ctx,
          { registry },
        ),
      );
    } else {
      const nextPort = resolveValidationPort(node?.next, undefined, check?.passed);
      await checkpointStep(runId, step.id, step.nodeId, { output, nextPort }, ctx);
      await updateWorkflowRun(runId, { status: "running" });
      result = {
        claimed: true,
        foreachChild: false,
        joined: true,
        successors: await getResumeSuccessors(def, runId, step.nodeId, nextPort),
        runFailed: false,
      };
    }

    // The workflow absorbed the failure (onNodeFailure "continue" or a
    // collect-outcomes fan-out): the step ends `completed` and the run goes on,
    // so a supersede cut behind it is not a real failure either. A cut whose
    // step ends `failed` never reaches here and stays `failed`.
    if (failedTaskId && result.claimed && !result.runFailed) {
      await markWorkflowStepTaskSuperseded(failedTaskId);
    }
    return result;
  });
}
