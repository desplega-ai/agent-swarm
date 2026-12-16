import {
  type ApprovalRequest,
  cancelPendingApprovalRequestsForRun,
  cancelTask,
  getApprovalRequestById,
  getCompletedStepNodeIds,
  getPendingEventWaitNames,
  getPendingWaitsByEvent,
  getTaskByWorkflowRunStepId,
  getWaitStateById,
  getWorkflowRun,
  getWorkflowRunStep,
  getWorkflowRunStepsByRunId,
  listCancelledApprovalRequestsForStep,
  resolveWaitState,
  updateWorkflowRun,
  updateWorkflowRunStep,
} from "../be/db";
import { listUndeliveredCancelledApprovalRequestIds } from "../be/db/approvals";
import {
  cancelLiveWorkflowTreeRuns,
  cancelOpenWorkflowTreeSteps,
  createForeachAttemptSteps,
  disarmWorkflowTreeRetries,
  getChildWorkflowRunId,
  getOpenWorkflowTreeTaskIds,
  getRunLineageBlock,
  getTaskIdsWithDependents,
  getWorkflowRunStatus,
  getWorkflowRunTreeIds,
  summarizeTreeStepPendingApprovals,
  workflowRunTreeHasOpenWork,
} from "../be/db/workflow-runs";
import { getStorage } from "../be/storage";
import { recordHitlCancelled } from "../telemetry-activity";
import {
  type AgentTask,
  type AgentTaskStatus,
  type RetryPolicy,
  RetryPolicySchema,
  type WaitStateRow,
  type WorkflowDefinition,
  type WorkflowNode,
  type WorkflowRun,
  type WorkflowRunStep,
} from "../types";
import { scrubSecrets } from "../utils/secret-scrubber";
import {
  type ApprovalSlackClient,
  postApprovalCancellationUpdates,
} from "./approval-notifications";
import { shapeApprovalResolution } from "./approval-resolution";
import { awaitsPrincipalReview, checkpointStepFailure } from "./checkpoint";
import { loadCompletedStepRouting } from "./completed-step-routing";
import { FAILED_TASK_OUTPUT_PREFIX } from "./constants";
import { getNextTargets } from "./definition";
import { failRunOnUnreadableReplay, findReadyNodes, hasRunningStep, walkGraph } from "./engine";
import type { WorkflowEventBus } from "./event-bus";
import { workflowEventBus } from "./event-bus";
import type { ExecutorRegistry } from "./executors/registry";
import { childRunOutcome } from "./executors/sub-workflow";
import { computeNextPort } from "./executors/wait";
import { stepFailureMode } from "./foreach-body";
import { startForeachDrive } from "./foreach-driver";
import {
  FOREACH_TERMINAL_STEP_STATUSES,
  type ForeachChildOutcome,
  parseSyntheticNodeId,
  resolveForeachParent,
  settleForeachChild,
} from "./foreach-join";
import { getSecretInputKeys } from "./input";
import { getMaxWorkflowStepsPerRun } from "./limits";
import { findWorkflowReadinessProblems, formatReadinessProblems } from "./readiness";
import { getRenderedRunWorkflow } from "./run-definition";
import { assertRunControlCaller } from "./run-principal";
import { hasOwedSuccessors } from "./successor-routing";
import {
  checkpointPortStepAndResolveSuccessors,
  completeTaskStepAndResolveSuccessors,
  failStepAndRunIfWaiting,
  scheduleTaskStepRetry,
} from "./task-step-routing";
import { matchesFilter } from "./wait-filter";

interface TaskEvent {
  taskId: string;
  output?: string;
  agentId?: string;
  workflowRunId?: string;
  workflowRunStepId?: string;
  failureReason?: string;
}

interface ApprovalEvent {
  requestId: string;
  status: "approved" | "rejected" | "timeout" | "cancelled";
  responses: Record<string, unknown> | null;
  workflowRunId?: string;
  workflowRunStepId?: string;
}

/**
 * Wire up event bus listeners for workflow resume on task lifecycle events.
 *
 * Returns a teardown that detaches every handler this call attached. The
 * server never calls it, but tests attaching to the process-wide singleton
 * bus MUST call it in their afterAll: `bun test` runs every file in one
 * process, and a listener left on the singleton resumes runs in later files'
 * databases — it claims their waiting steps with a registry whose executors
 * don't exist there, silently stranding steps in `running`.
 */
export function setupWorkflowResumeListener(
  eventBus: WorkflowEventBus,
  registry: ExecutorRegistry,
): () => void {
  const onTaskCompleted = async (data: unknown) => {
    try {
      const event = data as TaskEvent;
      if (!event.workflowRunId || !event.workflowRunStepId) return;
      await resumeFromTaskCompletion(event, registry);
    } catch (err) {
      console.error("[workflows] Resume from task completion failed:", err);
    }
  };
  eventBus.on("task.completed", onTaskCompleted);

  const onTaskFailed = async (data: unknown) => {
    try {
      const event = data as TaskEvent;
      if (!event.workflowRunId || !event.workflowRunStepId) return;
      await handleTaskFailure(event, event.failureReason ?? "Task failed", registry, {
        retryable: true,
        taskStatus: "failed",
      });
    } catch (err) {
      console.error("[workflows] Handle task failure error:", err);
    }
  };
  eventBus.on("task.failed", onTaskFailed);

  const onTaskCancelled = async (data: unknown) => {
    try {
      const event = data as TaskEvent;
      if (!event.workflowRunId || !event.workflowRunStepId) return;
      await handleTaskFailure(event, "Task was cancelled", registry, {
        retryable: false,
        taskStatus: "cancelled",
      });
    } catch (err) {
      console.error("[workflows] Handle task cancellation error:", err);
    }
  };
  eventBus.on("task.cancelled", onTaskCancelled);

  // A skipped task did not do the node's work: route it like a cancel, never
  // as a success, so the node's failure policy decides what happens next.
  const onTaskSkipped = async (data: unknown) => {
    try {
      const event = data as TaskEvent;
      if (!event.workflowRunId || !event.workflowRunStepId) return;
      await handleTaskFailure(
        event,
        `Task was skipped: ${event.failureReason ?? "no reason given"}`,
        registry,
        { retryable: false, taskStatus: "skipped" },
      );
    } catch (err) {
      console.error("[workflows] Handle task skip error:", err);
    }
  };
  eventBus.on("task.skipped", onTaskSkipped);

  const onApprovalResolved = async (data: unknown) => {
    try {
      const event = data as ApprovalEvent;
      if (!event.workflowRunId || !event.workflowRunStepId) return;
      await resumeFromApprovalResolution(event, registry);
    } catch (err) {
      console.error("[workflows] Resume from approval resolution failed:", err);
    }
  };
  eventBus.on("approval.resolved", onApprovalResolved);

  const onChildRunFinished = async (data: unknown) => {
    try {
      const { parentStepId } = data as { parentStepId?: string };
      if (!parentStepId) return;
      await resumeFromChildRun(parentStepId, registry);
    } catch (err) {
      console.error("[workflows] Resume from child workflow run failed:", err);
    }
  };
  eventBus.on("workflow.child.finished", onChildRunFinished);

  return () => {
    eventBus.off("task.completed", onTaskCompleted);
    eventBus.off("task.failed", onTaskFailed);
    eventBus.off("task.cancelled", onTaskCancelled);
    eventBus.off("task.skipped", onTaskSkipped);
    eventBus.off("approval.resolved", onApprovalResolved);
    eventBus.off("workflow.child.finished", onChildRunFinished);
  };
}

/**
 * Run one live resume of a waiting step. A sealed replay copy that cannot be
 * opened fails the step and its run now, instead of logging and leaving the
 * run `waiting` until a recovery sweep. Any other error rethrows.
 */
async function failClosedOnUnreadableReplay(
  runId: string,
  stepId: string,
  resume: () => Promise<void>,
): Promise<void> {
  try {
    await resume();
  } catch (err) {
    if (!(await failRunOnUnreadableReplay(runId, err, stepId))) throw err;
  }
}

/**
 * Resume a workflow after a linked task completes.
 *
 * 1. Verify run and step are in "waiting" state
 * 2. Checkpoint step completion with task output
 * 3. Set run status to "running"
 * 4. Find successors and continue the graph walk
 */
async function resumeFromTaskCompletion(
  event: TaskEvent,
  registry: ExecutorRegistry,
): Promise<void> {
  await failClosedOnUnreadableReplay(event.workflowRunId!, event.workflowRunStepId!, () =>
    resumeFromTaskCompletionUnguarded(event, registry),
  );
}

async function resumeFromTaskCompletionUnguarded(
  event: TaskEvent,
  registry: ExecutorRegistry,
): Promise<void> {
  const run = await getWorkflowRun(event.workflowRunId!);
  if (!run) return;
  const step = await getWorkflowRunStep(event.workflowRunStepId!);
  if (!step || step.status !== "waiting" || step.runId !== run.id) return;
  const task = await boundTaskInStatus(step.id, event, "completed");
  if (!task) return;

  // The committed row, not the event payload, carries the output.
  // JSON-parse structured output so downstream nodes can access nested fields
  let taskOutput: unknown = task.output;
  if (task.output) {
    try {
      const parsed = JSON.parse(task.output);
      if (typeof parsed === "object" && parsed !== null) {
        taskOutput = parsed;
      }
    } catch {
      // Not JSON — keep as string (non-structured output tasks)
    }
  }
  const stepOutput = { taskId: task.id, taskOutput };

  if (run.status !== "waiting" && run.status !== "running") {
    await recordLateForeachOutcome(run, step, { status: "completed", output: stepOutput });
    return;
  }

  const workflow = await getRenderedRunWorkflow(run);
  if (!workflow) return;

  // Checkpoint: atomic step completion + context update
  const ctx = (run.context ?? {}) as Record<string, unknown>;

  const routing = await completeTaskStepAndResolveSuccessors(
    workflow.definition,
    run.id,
    step,
    stepOutput,
    ctx,
    undefined,
    undefined,
    registry,
  );
  // Another handler already routed this step — routing it twice would create
  // duplicate successor steps.
  if (!routing.claimed) return;

  // Use direct successor-based routing (same as resumeFromApprovalResolution).
  // findReadyNodes is NOT loop-aware — it excludes nodes with any completed step,
  // which breaks loop workflows where a node needs re-execution on a new iteration.
  // walkGraph handles convergence internally via activeEdges reconstruction.
  const successors = routing.successors;

  if (successors.length > 0) {
    const secretKeys = getSecretInputKeys(workflow.input);
    await walkGraph(
      workflow.definition,
      run.id,
      ctx,
      successors,
      registry,
      workflow.id,
      secretKeys,
      { successorDebt: routing.successorDebt },
    );
  } else {
    await finalizeOrWait(run.id);
  }
}

/**
 * If no nodes are ready and no steps are still waiting, finalize the run.
 * Otherwise set it back to waiting for the next task completion.
 */
export async function finalizeOrWait(runId: string): Promise<void> {
  // Snapshot and status write must commit together: a concurrent branch can
  // move a step into `waiting` between the read and the write, and a run
  // finalized from a stale snapshot strands that branch.
  await getStorage().transaction(async () => {
    // A cancel (or another finalizer) that committed after the caller's claim
    // wins: a terminal run is never re-parked or completed from here.
    const status = await getWorkflowRunStatus(runId);
    if (status !== "running" && status !== "waiting") return;
    if (await getRunLineageBlock(runId)) return;
    const steps = await getWorkflowRunStepsByRunId(runId);
    // A branch still executing, or a completed step whose successors have no
    // row yet, belongs to a live walk, which finalizes the run itself; its
    // finalizer only acts on a `running` run.
    if (hasRunningStep(steps) || hasOwedSuccessors(runId)) {
      if (status === "waiting") await updateWorkflowRun(runId, { status: "running" });
      return;
    }
    // A step queued for the retry poller is still live, like a waiting one.
    const hasWaiting = steps.some(
      (s) => s.status === "waiting" || (s.status === "failed" && s.nextRetryAt != null),
    );
    if (hasWaiting) {
      await updateWorkflowRun(runId, { status: "waiting" });
    } else {
      // All steps done (completed or failed) — finalize the run
      await updateWorkflowRun(runId, {
        status: "completed",
        finishedAt: new Date().toISOString(),
      });
    }
  });
}

/**
 * Handle task failure/cancellation.
 * A failed (never cancelled) task of an agent-task node with `retry` and
 * attempts left is re-dispatched through the retry poller first.
 * Otherwise the workflow's onNodeFailure config applies:
 * 'fail' (default): mark the entire run as failed.
 * 'continue': treat as completed with error output, let convergence proceed.
 */
async function handleTaskFailure(
  event: TaskEvent,
  reason: string,
  registry: ExecutorRegistry,
  options: { retryable: boolean; taskStatus: AgentTaskStatus },
): Promise<void> {
  await failClosedOnUnreadableReplay(event.workflowRunId!, event.workflowRunStepId!, () =>
    handleTaskFailureUnguarded(event, reason, registry, options),
  );
}

async function handleTaskFailureUnguarded(
  event: TaskEvent,
  reason: string,
  registry: ExecutorRegistry,
  options: { retryable: boolean; taskStatus: AgentTaskStatus },
): Promise<void> {
  const run = await getWorkflowRun(event.workflowRunId!);
  if (!run) return;
  const step = await getWorkflowRunStep(event.workflowRunStepId!);
  if (!step || step.status !== "waiting" || step.runId !== run.id) return;
  if (!(await boundTaskInStatus(step.id, event, options.taskStatus))) return;
  if (run.status !== "waiting" && run.status !== "running") {
    await recordLateForeachOutcome(run, step, { status: "failed", error: reason });
    return;
  }

  const workflow = await getRenderedRunWorkflow(run);
  if (!workflow) return;

  if (options.retryable) {
    const retry = await scheduleTaskStepRetry(
      workflow.definition,
      run.id,
      step,
      event.taskId,
      reason,
    );
    if (retry === "scheduled") {
      console.log(
        `[workflows] Task ${event.taskId} failed; step ${step.nodeId} of run ${run.id} queued for retry ${step.retryCount + 1}`,
      );
      return;
    }
    if (retry === "not-claimed") return;
  }

  // A foreach item follows its fan-out's failure policy (fail-fast or
  // collect-outcomes); any other step follows the workflow's onNodeFailure.
  const onFailure = stepFailureMode(workflow.definition, step.nodeId);

  if (onFailure === "fail") {
    await markRunFailed(workflow.definition, event, reason, registry);
    return;
  }

  // "continue": treat as completed with error output
  const ctx = (run.context ?? {}) as Record<string, unknown>;
  const stepOutput = {
    taskId: event.taskId,
    taskOutput: `${FAILED_TASK_OUTPUT_PREFIX} ${reason}] This node failed or was cancelled.`,
  };
  const routing = await completeTaskStepAndResolveSuccessors(
    workflow.definition,
    run.id,
    step,
    stepOutput,
    ctx,
    reason,
    undefined,
    registry,
  );
  if (!routing.claimed) return;

  // Use direct successor-based routing (loop-aware).
  const successors = routing.successors;

  if (successors.length > 0) {
    const secretKeys = getSecretInputKeys(workflow.input);
    await walkGraph(
      workflow.definition,
      run.id,
      ctx,
      successors,
      registry,
      workflow.id,
      secretKeys,
      { successorDebt: routing.successorDebt },
    );
  } else {
    await finalizeOrWait(run.id);
  }
}

/**
 * A fail-fast fan-out lets its in-flight items finish after the run failed.
 * Record such a late outcome on the item row so the run's history (and a
 * later retry) sees it; the run itself stays failed and nothing routes.
 */
async function recordLateForeachOutcome(
  run: WorkflowRun,
  step: WorkflowRunStep,
  outcome: ForeachChildOutcome,
): Promise<void> {
  if (run.status !== "failed") return;
  const workflow = await getRenderedRunWorkflow(run);
  if (!workflow || !resolveForeachParent(workflow.definition, step.nodeId)) return;
  await settleForeachChild(
    workflow.definition,
    run.id,
    step.id,
    outcome,
    (run.context ?? {}) as Record<string, unknown>,
  );
}

/**
 * The task row bound to the step, when the event names it and the row already
 * holds `status`; otherwise null and the event moves nothing. Task lifecycle
 * events can arrive on a later tick (after a retry bound a NEW task to the
 * step) and the bus also carries events the task mutators did not emit, so
 * only the committed row decides. The db mutators emit after commit, so a
 * genuine event always finds its row in the matching status.
 */
async function boundTaskInStatus(
  stepId: string,
  event: TaskEvent,
  status: AgentTaskStatus,
): Promise<AgentTask | null> {
  if (!event.taskId) return null;
  const boundTask = await getTaskByWorkflowRunStepId(stepId);
  return boundTask?.id === event.taskId && boundTask.status === status ? boundTask : null;
}

/**
 * Mark a workflow run as failed when its linked task fails or is cancelled.
 * Claims the step inside a transaction: `task.failed` and `task.cancelled`
 * both route here and can also race a recovery sweep or a completion that
 * already claimed the step — only the first writer may fail the run.
 */
async function markRunFailed(
  def: WorkflowDefinition,
  event: TaskEvent,
  reason: string,
  registry: ExecutorRegistry,
): Promise<void> {
  await failStepAndRunIfWaiting(
    def,
    event.workflowRunStepId!,
    event.workflowRunId!,
    reason,
    undefined,
    { registry },
  );
}

/**
 * Retry a failed workflow run from its failed step.
 */
export async function retryFailedRun(
  runId: string,
  registry: ExecutorRegistry,
  transportAgentId?: string,
): Promise<void> {
  const run = await getWorkflowRun(runId);
  if (run) await assertRunControlCaller("retry", run.workflowId, runId, transportAgentId);
  if (!run || run.status !== "failed") throw new Error("Run is not in failed state");

  const workflow = await getRenderedRunWorkflow(run);
  if (!workflow) throw new Error("Workflow not found");

  // Find the failed step. Only the latest row per node id counts: a foreach
  // item keeps its earlier attempt rows as history.
  const steps = await getWorkflowRunStepsByRunId(runId);
  const latestSteps = [...latestStepPerNode(steps).values()];
  const failedStep = latestSteps.find((s) => s.status === "failed");
  if (!failedStep) throw new Error("No failed step found");

  const completedNodeIds = new Set(await getCompletedStepNodeIds(runId));

  // A retry re-executes the failed node and everything after it. Refuse before the
  // run is reset when a node still to run cannot run (say, a system-one-decision node with no API
  // key), so the retry does not repeat side effects only to fail again downstream.
  const notReady = await findWorkflowReadinessProblems(
    { nodes: workflow.definition.nodes.filter((node) => !completedNodeIds.has(node.id)) },
    registry,
  );
  if (notReady.length > 0) {
    throw new Error(`Retry not started, run left failed: ${formatReadinessProblems(notReady)}`);
  }

  const { activeEdges } = await loadCompletedStepRouting(
    workflow.definition,
    runId,
    completedNodeIds,
  );
  const foreachParent = resolveForeachParent(workflow.definition, failedStep.nodeId);
  const failedNode =
    foreachParent ?? workflow.definition.nodes.find((n) => n.id === failedStep.nodeId);
  if (!failedNode) throw new Error(`Node ${failedStep.nodeId} not found in workflow definition`);
  const hasStructuralPredecessor = workflow.definition.nodes.some(
    (node) => node.next && getNextTargets(node.next).includes(failedNode.id),
  );
  const hasActivePredecessor = [...activeEdges].some((edge) => edge.endsWith(`→${failedNode.id}`));
  const shouldRetryFailedNode =
    foreachParent != null || !hasStructuralPredecessor || hasActivePredecessor;

  // Resume from the failed node — use findReadyNodes for convergence safety.
  // findReadyNodes returns every node without a completed step, including a
  // branch whose step is still running or waiting on its task. That branch is
  // not the retry's to run: walking it again executes it twice.
  const liveNodeIds = new Set(
    steps.filter((s) => s.status === "running" || s.status === "waiting").map((s) => s.nodeId),
  );
  const readyNodes = findReadyNodes(workflow.definition, completedNodeIds, activeEdges).filter(
    (n) => n.id === failedNode.id || !liveNodeIds.has(n.id),
  );

  // Loop and foreach retry targets can be absent from readyNodes even when
  // active; include them explicitly, but never revive an untaken branch.
  const nodesToRun =
    !shouldRetryFailedNode || readyNodes.some((n) => n.id === failedNode.id)
      ? readyNodes
      : [failedNode, ...readyNodes];

  // Reset step and run. Claimed inside a transaction: two concurrent retries
  // (HTTP route + MCP tool) both pass the guard above, and a double reset
  // walks the same failed node twice.
  const ctx = (run.context ?? {}) as Record<string, unknown>;
  const attempts = await getStorage().transaction(async () => {
    await assertRunControlCaller("retry", run.workflowId, runId, transportAgentId);
    const current = await getWorkflowRun(runId);
    if (!current || current.status !== "failed") return null;
    // A failed run inside a cancelled tree keeps its failure; the cancel
    // forbids starting it again.
    const blocked = await getRunLineageBlock(runId);
    if (blocked) throw new Error(`Retry not started, run left failed: ${blocked}`);
    // Fan-outs with failed or cancelled items get one new attempt row per such
    // item; completed items are never rerun. Selected from the rows as of this
    // transaction: an in-flight sibling of a fail-fast fan-out can record its
    // late failure while the readiness check above is awaited.
    const currentSteps = await getWorkflowRunStepsByRunId(runId);
    const latest = latestStepPerNode(currentSteps);
    const attempts = foreachRetryAttempts(workflow.definition, [...latest.values()]);
    const capError = foreachRetryCapError(currentSteps.length, attempts);
    if (capError) throw new Error(`Retry not started, run left failed: ${capError}`);
    // The retry walk and foreach driver start fresh attempts. Retire queued
    // retries first so the poller cannot also start their old rows.
    await disarmWorkflowTreeRetries([runId], new Date().toISOString());
    // Reset every failed node the walk will retry. A sibling left failed
    // would be counted as a partial failure even after its retry succeeds.
    for (const node of nodesToRun) {
      const step = latest.get(node.id);
      if (step?.status === "failed") {
        await updateWorkflowRunStep(step.id, { status: "pending", error: null });
      }
    }
    if (!shouldRetryFailedNode) {
      await updateWorkflowRunStep(failedStep.id, {
        status: "cancelled",
        error: "Skipped on retry because its branch was not active",
      });
    }
    await createForeachAttemptSteps(
      runId,
      attempts.flatMap((attempt) => attempt.rows),
    );
    await updateWorkflowRun(runId, { status: "running", error: null, context: ctx });
    return attempts;
  });
  if (!attempts) throw new Error("Run is not in failed state");

  const secretKeys = getSecretInputKeys(workflow.input);
  await walkGraph(workflow.definition, runId, ctx, nodesToRun, registry, workflow.id, secretKeys);
  // Another fan-out with new attempts is not on the walk (its parent step is
  // still waiting): drive it directly.
  for (const attempt of attempts) {
    if (attempt.parent.id !== failedNode.id) {
      startForeachDrive(runId, attempt.parent.id, registry);
    }
  }
}

/** The latest row per node id, in insert order of each node's first row. */
function latestStepPerNode(steps: WorkflowRunStep[]): Map<string, WorkflowRunStep> {
  const latest = new Map<string, WorkflowRunStep>();
  for (const step of steps) latest.set(step.nodeId, step);
  return latest;
}

interface ForeachRetryAttempts {
  parent: WorkflowNode;
  rows: Array<{ nodeId: string; nodeType: string; itemKey: string; index: number }>;
}

/**
 * The new attempt rows a run retry adds: one per foreach item whose latest
 * row is `failed` or `cancelled`, for every fan-out whose parent step is still
 * open (a closed join already routed its successors).
 */
function foreachRetryAttempts(
  def: WorkflowDefinition,
  latestSteps: WorkflowRunStep[],
): ForeachRetryAttempts[] {
  const byParent = new Map<string, ForeachRetryAttempts>();
  const latestByNode = new Map(latestSteps.map((step) => [step.nodeId, step]));
  for (const step of latestSteps) {
    if (step.status !== "failed" && step.status !== "cancelled") continue;
    const parent = resolveForeachParent(def, step.nodeId);
    if (!parent) continue;
    const parentStep = latestByNode.get(parent.id);
    if (!parentStep || FOREACH_TERMINAL_STEP_STATUSES.has(parentStep.status)) continue;
    const input = (step.input ?? {}) as Record<string, unknown>;
    const entry = byParent.get(parent.id) ?? { parent, rows: [] };
    entry.rows.push({
      nodeId: step.nodeId,
      nodeType: step.nodeType,
      itemKey:
        typeof input.itemKey === "string"
          ? input.itemKey
          : (parseSyntheticNodeId(step.nodeId)?.itemKey ?? ""),
      index: typeof input.index === "number" ? input.index : 0,
    });
    byParent.set(parent.id, entry);
  }
  return [...byParent.values()];
}

/**
 * Refuse a retry whose new attempt rows would breach WORKFLOW_MAX_STEPS_PER_RUN.
 * The retry's own walk runs walkGraph's circuit breaker after the rows are
 * inserted, and it trips at `>= max`, so the rows must leave one step of
 * headroom even for a terminal fan-out.
 */
function foreachRetryCapError(
  existingSteps: number,
  attempts: ForeachRetryAttempts[],
): string | null {
  const added = attempts.reduce((sum, attempt) => sum + attempt.rows.length, 0);
  if (added === 0) return null;
  const maxSteps = getMaxWorkflowStepsPerRun();
  if (existingSteps + added < maxSteps) return null;
  return `foreach retry would reach ${maxSteps} total steps (WORKFLOW_MAX_STEPS_PER_RUN): ${existingSteps} existing + ${added} new attempts leaves no room for the retry walk`;
}

const TERMINAL_RUN_STATUSES = new Set(["completed", "failed", "cancelled", "skipped"]);

/** What one `cancelWorkflowRunRows` call covered. */
export interface WorkflowRunCancelResult {
  /** True when this call moved the root run to `cancelled`. */
  cancelled: boolean;
  /**
   * The root and every run below it, root first, for the caller's Slack
   * posts. Also set for a repeat cancel that found nothing open, so posts a
   * failed earlier cancel left undelivered are retried. Empty when the root
   * is missing or completed, failed or skipped.
   */
  runIds: string[];
}

/**
 * The DB writes of a run cancel, with no Slack post. Cancels the run and its
 * whole child tree (every attempt's child, through terminal runs) in one
 * transaction:
 * - every non-terminal step, its task, and the run's other open tasks;
 * - pending approvals and queued step retries;
 * - every non-terminal run. A terminal descendant keeps its status, result
 *   and reason; only its leftover open work is cancelled.
 *
 * A missing root, or one that is completed, failed or skipped, cancels
 * nothing. An already cancelled root is walked again, so a repeat cancel
 * finishes descendants an earlier cancel missed. A tree with a cycle or past
 * its bounds throws and nothing commits.
 *
 * Called inside a caller's transaction, the writes join it (as a SAVEPOINT)
 * and commit or roll back with it. Task lifecycle events and worker nudges
 * queue behind COMMIT (afterCommit) and drop on rollback.
 */
export async function cancelWorkflowRunRows(
  runId: string,
  cancelReason: string,
): Promise<WorkflowRunCancelResult> {
  const now = new Date().toISOString();

  // A repeat cancel of a tree with nothing left open is answered by reads
  // alone, without the write lock. The guards keep a cancelled tree from
  // gaining new work, so the answer still holds when this returns.
  // Its run ids still go back, so the caller retries Slack posts an earlier
  // cancel could not deliver.
  const settledTree = await getStorage().transaction(
    async () => {
      if ((await getWorkflowRunStatus(runId)) !== "cancelled") return null;
      const ids = await getWorkflowRunTreeIds(runId);
      return (await workflowRunTreeHasOpenWork(ids)) ? null : ids;
    },
    { readOnly: true },
  );
  if (settledTree) return { cancelled: false, runIds: settledTree };

  // The tree snapshot and every write commit together. A child run, task or
  // step that commits first is in the snapshot; one that commits after sees
  // the cancelled rows in its own guard (getRunLineageBlock and the step
  // claims) and is refused.
  return await getStorage().transaction(async () => {
    const rootStatus = await getWorkflowRunStatus(runId);
    if (!rootStatus || (TERMINAL_RUN_STATUSES.has(rootStatus) && rootStatus !== "cancelled")) {
      return { cancelled: false, runIds: [] };
    }

    const runIds = await getWorkflowRunTreeIds(runId);
    // Every step task carries the run link (indexed), and a retry detaches
    // only the step link, so this covers current and earlier attempts' tasks.
    // Dependents are looked up once for the whole tree, and only when needed.
    const openTaskIds = await getOpenWorkflowTreeTaskIds(runIds);
    const withDependents =
      openTaskIds.length > 0 ? await getTaskIdsWithDependents() : new Set<string>();
    for (const taskId of openTaskIds) {
      await cancelTask(taskId, cancelReason, {
        cascadeDependents: withDependents.has(taskId),
        statusKind: "workflow",
      });
    }
    // The step-cancel trigger (migration 140) closes a cancelled HITL step's
    // pending approval in SQL, past the settle hooks in db.ts, so the
    // org.activity rollup counts those here, in SQL before the step cancel.
    // The run-level cancel below records the rest itself.
    const triggerCancelled = await summarizeTreeStepPendingApprovals(runIds, Date.parse(now));
    await cancelOpenWorkflowTreeSteps(runIds, cancelReason, now);
    await disarmWorkflowTreeRetries(runIds, now);
    for (const id of runIds) {
      await cancelPendingApprovalRequestsForRun(id, cancelReason);
    }
    getStorage().afterCommit(() => recordHitlCancelled(triggerCancelled));
    // Descendants' parent steps were just cancelled, so only the root's own
    // parent (when the root is a child) needs the child-finished wake-up.
    await cancelLiveWorkflowTreeRuns(runIds.slice(1), cancelReason, now);
    if (rootStatus !== "cancelled") {
      await updateWorkflowRun(runId, { status: "cancelled", error: cancelReason, finishedAt: now });
    }
    return { cancelled: rootStatus !== "cancelled", runIds };
  });
}

// Cancels in flight in this process, by run id. The API process owns the
// database, so this bounds concurrent walks of one tree.
const inFlightCancels = new Map<string, Promise<void>>();

/**
 * Cancel a workflow run and its child tree (see `cancelWorkflowRunRows`), then
 * post the Slack updates for every approval the cancel closed. The posts run
 * after COMMIT, and a failed post is logged without undoing the cancel.
 * Concurrent calls for the same run share one cancel and its result.
 */
export function cancelWorkflowRun(runId: string, reason?: string): Promise<void> {
  const inFlight = inFlightCancels.get(runId);
  if (inFlight) return inFlight;
  const cancel = cancelWorkflowRunOnce(runId, reason).finally(() => {
    inFlightCancels.delete(runId);
  });
  inFlightCancels.set(runId, cancel);
  return cancel;
}

async function cancelWorkflowRunOnce(runId: string, reason?: string): Promise<void> {
  const run = await getWorkflowRun(runId, "display");
  if (!run) throw new Error("Workflow run not found");

  if (TERMINAL_RUN_STATUSES.has(run.status) && run.status !== "cancelled") {
    throw new Error(`Cannot cancel run in '${run.status}' state`);
  }

  const cancelReason = reason ?? "Cancelled by user";
  const { cancelled, runIds } = await cancelWorkflowRunRows(runId, cancelReason);

  const latestRun = await getWorkflowRun(runId, "display");
  if (!cancelled && latestRun?.status !== "cancelled") {
    throw new Error(`Cannot cancel run in '${latestRun?.status ?? "missing"}' state`);
  }
  await postTreeApprovalCancellations(
    runIds,
    cancelled ? cancelReason : (latestRun?.error ?? cancelReason),
  );
}

/**
 * Post the cancellation update of every cancelled approval in the given runs
 * whose Slack post is not delivered yet. Re-read after commit: the migration
 * trigger also cancels the approvals of a directly cancelled step. Each post
 * is claimed, and a failed post releases its claim, so the next cancel of the
 * tree retries it and a delivered post is never repeated.
 */
export async function postTreeApprovalCancellations(
  runIds: string[],
  reason: string,
  options: { exceptRequestId?: string } = {},
): Promise<void> {
  try {
    const approvals: ApprovalRequest[] = [];
    for (const id of await listUndeliveredCancelledApprovalRequestIds(runIds)) {
      if (id === options.exceptRequestId) continue;
      const approval = await getApprovalRequestById(id);
      if (approval) approvals.push(approval);
    }
    if (approvals.length > 0) await postApprovalCancellationUpdates(approvals, reason);
  } catch (err) {
    console.error(
      "[workflows] approval cancellation updates not posted:",
      scrubSecrets(err instanceof Error ? err.message : String(err)),
    );
  }
}

/** Cancel one HITL step and close any approval request it gates. */
export async function cancelWorkflowRunStep(
  stepId: string,
  reason = "Cancelled by user",
  slackClient?: ApprovalSlackClient,
): Promise<void> {
  const now = new Date().toISOString();
  const persistedReason = await getStorage().transaction(async () => {
    const step = await getWorkflowRunStep(stepId);
    if (!step) throw new Error("Workflow run step not found");
    if (step.nodeType !== "human-in-the-loop") {
      throw new Error("Only human-in-the-loop steps have an approval cancellation lifecycle");
    }
    if (["completed", "failed", "skipped"].includes(step.status)) {
      throw new Error(`Cannot cancel step in '${step.status}' state`);
    }
    if (step.status === "cancelled") return step.error ?? reason;

    const task = await getTaskByWorkflowRunStepId(stepId);
    if (task) await cancelTask(task.id, reason, { statusKind: "workflow" });
    await updateWorkflowRunStep(stepId, {
      status: "cancelled",
      error: reason,
      finishedAt: now,
    });
    return reason;
  });

  const approvals = await listCancelledApprovalRequestsForStep(stepId);
  await postApprovalCancellationUpdates(approvals, persistedReason, slackClient);
}

/**
 * Resume a workflow after a linked approval request is resolved.
 *
 * 1. Verify run and step are in "waiting" state and the stored request is resolved
 * 2. Checkpoint step completion with approval response data
 * 3. Route to the appropriate port (approved/rejected/timeout)
 * 4. Continue the graph walk
 */
async function resumeFromApprovalResolution(
  event: ApprovalEvent,
  registry: ExecutorRegistry,
): Promise<void> {
  await failClosedOnUnreadableReplay(event.workflowRunId!, event.workflowRunStepId!, () =>
    resumeFromApprovalResolutionUnguarded(event, registry),
  );
}

async function resumeFromApprovalResolutionUnguarded(
  event: ApprovalEvent,
  registry: ExecutorRegistry,
): Promise<void> {
  const run = await getWorkflowRun(event.workflowRunId!);
  if (!run || (run.status !== "waiting" && run.status !== "running")) return;

  const step = await getWorkflowRunStep(event.workflowRunStepId!);
  if (!step || step.status !== "waiting") return;

  const workflow = await getRenderedRunWorkflow(run);
  if (!workflow) return;

  // Route on the stored request bound to this step, as the recovery sweep does.
  // The event payload is a notification, not the source of the answer.
  const approval = await getApprovalRequestById(event.requestId);
  if (!approval || approval.workflowRunId !== run.id || approval.workflowRunStepId !== step.id) {
    return;
  }
  if (approval.status === "cancelled") {
    console.warn(
      `[workflows] approval ${approval.id} is cancelled; step ${step.id} stays waiting for the run cancel path`,
    );
    return;
  }
  if (
    approval.status !== "approved" &&
    approval.status !== "rejected" &&
    approval.status !== "timeout"
  ) {
    return;
  }

  // Opens the sealed replay context: after the cancelled bail-out, which leaves
  // the step to the run cancel path.
  const ctx = (run.context ?? {}) as Record<string, unknown>;

  // Output and port for the approval status. A step parked by an executor other
  // than human-in-the-loop shapes its own (see shapeApprovalResolution).
  const { output: stepOutput, nextPort } = shapeApprovalResolution(
    registry,
    workflow.definition,
    step.nodeId,
    step.output,
    {
      requestId: approval.id,
      status: approval.status,
      responses: (approval.responses ?? null) as Record<string, unknown> | null,
    },
  );

  // Use port-based routing to determine the correct successors.
  // findReadyNodes without activeEdges would return ALL structural successors
  // (e.g. both "success" and "generate-question"), ignoring the port selection.
  // Instead, compute the port-specific successors and let walkGraph handle
  // convergence checks via its internal activeEdges reconstruction.
  const routing = await checkpointPortStepAndResolveSuccessors(
    workflow.definition,
    run.id,
    step.id,
    step.nodeId,
    stepOutput,
    nextPort,
    ctx,
    registry,
  );
  // Another handler (the recovery sweep) already routed this step — routing
  // it twice would create duplicate successor steps.
  if (!routing.claimed) return;
  const successors = routing.successors;

  if (successors.length > 0) {
    const secretKeys = getSecretInputKeys(workflow.input);
    await walkGraph(
      workflow.definition,
      run.id,
      ctx,
      successors,
      registry,
      workflow.id,
      secretKeys,
      { successorDebt: routing.successorDebt },
    );
  } else {
    await finalizeOrWait(run.id);
  }
}

/**
 * Resume a paused `wait` node. Single entry-point shared by the wait poller
 * (Phase 2 — time mode + event-mode timeout) and, in Phase 3, the bus listener
 * for event-mode signal arrival.
 *
 * Flow:
 *   1. Atomically resolve the `wait_states` row (`pending → fired|timeout`).
 *      Race-safe: `resolveWaitState` returns `{updated: false}` when a
 *      concurrent caller already won — we bail without further side-effects.
 *   2. Reload the run + step. Bail if the step is no longer in `waiting`
 *      (cancelled, failed, or somehow already advanced).
 *   3. Compute the output port (time → `default`, event+fired → `event`,
 *      event+timeout → `timeout`).
 *   4. Checkpoint the step as completed with the wait output, set the run
 *      back to `running`, and walk the successors of the chosen port.
 *
 * NOTE: there are intentionally NO `wait.fired` / `wait.timeout` bus events.
 * Resumption is an internal function call — the poller invokes this directly,
 * and the Phase 3 bus listener will too.
 */
export async function resumeWaitState(
  waitId: string,
  status: "fired" | "timeout",
  payload: unknown,
  registry: ExecutorRegistry,
): Promise<void> {
  // 1. Cap firedPayload at 64KB (DB-write boundary). Webhook payloads can be
  // 50KB+ — anything bigger is replaced with a marker so we don't bloat the
  // row. The same truncated form is also what the workflow sees in
  // `output.payload` so authors aren't surprised by stored vs delivered
  // diverging.
  const cappedPayload = capPayload(payload);

  // 2. Atomic state transition. Only the first caller proceeds.
  const result = await resolveWaitState(waitId, { status, firedPayload: cappedPayload });
  if (!result.updated || !result.row) return;

  const waitRow = result.row;
  await failClosedOnUnreadableReplay(waitRow.workflowRunId, waitRow.workflowRunStepId, () =>
    resumeClaimedWait(waitRow, status, cappedPayload, registry),
  );
}

/** Finish a wait resolution that committed before its step was checkpointed. */
export async function recoverResolvedWaitState(
  waitId: string,
  registry: ExecutorRegistry,
): Promise<void> {
  const waitRow = await getWaitStateById(waitId);
  if (!waitRow) return;
  const status = waitRow.status;
  if (status !== "fired" && status !== "timeout") return;

  // Replay the durable result; the step checkpoint arbitrates concurrent resumes.
  await failClosedOnUnreadableReplay(waitRow.workflowRunId, waitRow.workflowRunStepId, () =>
    resumeClaimedWait(waitRow, status, waitRow.firedPayload, registry),
  );
}

async function resumeClaimedWait(
  waitRow: WaitStateRow,
  status: "fired" | "timeout",
  cappedPayload: unknown,
  registry: ExecutorRegistry,
): Promise<void> {
  // 2. Load the surrounding run + step. If anything has moved on (cancelled,
  // failed, retried, etc.), stay quiet.
  const run = await getWorkflowRun(waitRow.workflowRunId);
  if (!run || (run.status !== "waiting" && run.status !== "running")) return;

  const step = await getWorkflowRunStep(waitRow.workflowRunStepId);
  if (!step || step.status !== "waiting") return;

  const workflow = await getRenderedRunWorkflow(run);
  if (!workflow) return;

  // 3. Pick the output port.
  const nextPort = computeNextPort(waitRow.mode, status);

  // 4. Build step output, checkpoint, transition run, walk successors.
  const ctx = (run.context ?? {}) as Record<string, unknown>;
  const stepOutput = {
    waitId: waitRow.id,
    mode: waitRow.mode,
    firedAt: waitRow.resolvedAt,
    payload: cappedPayload === undefined ? undefined : cappedPayload,
  };

  // The `waiting` checks above ran before the workflow was loaded. The wait-state
  // claim only arbitrates two resumeWaitState callers, not a user cancel
  // landing in that window (cancelWorkflowRun never touches wait_states), so
  // the authoritative claim is the in-transaction re-read of the step.
  const routing = await checkpointPortStepAndResolveSuccessors(
    workflow.definition,
    run.id,
    step.id,
    step.nodeId,
    stepOutput,
    nextPort,
    ctx,
    registry,
  );
  if (!routing.claimed) return;

  // 5. Bus listener bookkeeping: this wait is no longer pending, so drop it
  // from the per-event subscription set. If the set empties out, unwire the
  // bus listener.
  if (waitRow.mode === "event" && waitRow.eventName) {
    pruneWaitFromBus(waitRow.id, waitRow.eventName);
  }

  const successors = routing.successors;
  if (successors.length > 0) {
    const secretKeys = getSecretInputKeys(workflow.input);
    await walkGraph(
      workflow.definition,
      run.id,
      ctx,
      successors,
      registry,
      workflow.id,
      secretKeys,
      { successorDebt: routing.successorDebt },
    );
  } else {
    await finalizeOrWait(run.id);
  }
}

/**
 * Resume a waiting `sub-workflow` step once its current attempt's child run is
 * terminal: a completed child completes the step, any other end (or a deleted
 * child) fails the step and its run. Returns true when this call claimed the
 * step. Safe to call repeatedly: the live event and the recovery sweep both
 * route here, and only the call that claims the step walks its successors.
 */
export async function resumeFromChildRun(
  parentStepId: string,
  registry: ExecutorRegistry,
): Promise<boolean> {
  const step = await getWorkflowRunStep(parentStepId);
  if (!step || step.status !== "waiting" || step.nodeType !== "sub-workflow") return false;

  let claimed = false;
  await failClosedOnUnreadableReplay(step.runId, step.id, async () => {
    const run = await getWorkflowRun(step.runId);
    if (!run || (run.status !== "waiting" && run.status !== "running")) return;
    const workflow = await getRenderedRunWorkflow(run);
    if (!workflow) return;

    const ctx = (run.context ?? {}) as Record<string, unknown>;
    // The step's attempt, that attempt's child and the claim share one
    // transaction: a retry that re-parks the step under a newer attempt in
    // between must not be settled by the previous attempt's child.
    const routing = await getStorage().transaction(async () => {
      const current = await getWorkflowRunStep(step.id);
      if (!current || current.status !== "waiting") return null;
      // Inside a cancelled tree a child's end settles nothing and queues no retry.
      if (await getRunLineageBlock(run.id)) return null;
      const childId = await getChildWorkflowRunId(step.id, current.retryCount);
      const child = childId ? await getWorkflowRun(childId) : null;
      // Caller review parks the step before its child starts. It waits for review.
      if (!child && awaitsPrincipalReview(current)) return null;
      // The child row exists before the step parks, so a missing one was deleted.
      const outcome = child
        ? childRunOutcome(child)
        : { error: `Child workflow run of step ${parentStepId} was deleted`, retryable: false };
      if (!outcome) return null;
      // A retryable end (a failed child) is this attempt failing: the node's
      // retry policy applies exactly as on the executor path. The poller
      // re-executes the step under the next attempt, which starts a new child.
      if ("error" in outcome && outcome.retryable) {
        const policy = childStepRetryPolicy(workflow.definition, step.nodeId);
        if (policy && current.retryCount < policy.maxRetries) {
          await checkpointStepFailure(run.id, step.id, outcome.error, current.retryCount, policy);
          return CHILD_RETRY_SCHEDULED;
        }
      }
      // A foreach item's failure settles the item: under `onNodeFailure:
      // "continue"` it can close the join, so it routes like a success.
      return "error" in outcome
        ? await failStepAndRunIfWaiting(
            workflow.definition,
            step.id,
            run.id,
            outcome.error,
            undefined,
            { ctx, registry },
          )
        : await checkpointPortStepAndResolveSuccessors(
            workflow.definition,
            run.id,
            step.id,
            step.nodeId,
            outcome.output,
            "success",
            ctx,
            registry,
          );
    });
    if (!routing) return;
    if (routing === CHILD_RETRY_SCHEDULED) {
      claimed = true;
      return;
    }
    if (!routing.claimed || routing.runFailed) {
      claimed = routing.claimed;
      return;
    }
    claimed = true;

    if (routing.successors.length > 0) {
      const secretKeys = getSecretInputKeys(workflow.input);
      await walkGraph(
        workflow.definition,
        run.id,
        ctx,
        routing.successors,
        registry,
        workflow.id,
        secretKeys,
        { successorDebt: routing.successorDebt },
      );
    } else {
      await finalizeOrWait(run.id);
    }
  });
  return claimed;
}

const CHILD_RETRY_SCHEDULED = {
  claimed: true,
  runFailed: false,
  successors: [] as WorkflowNode[],
  successorDebt: undefined,
} as const;

/** The `node.retry` of a top-level `sub-workflow` node; foreach items retry through their parent. */
function childStepRetryPolicy(def: WorkflowDefinition, nodeId: string): RetryPolicy | null {
  const node = def.nodes.find((candidate) => candidate.id === nodeId);
  if (!node?.retry) return null;
  const parsed = RetryPolicySchema.safeParse(node.retry);
  return parsed.success ? parsed.data : null;
}

// ─── 64KB firedPayload cap ──────────────────────────────────────────────────

const FIRED_PAYLOAD_BYTE_CAP = 64 * 1024; // 64KB

/**
 * Apply the 64KB cap policy to event-mode `firedPayload`. If the JSON-encoded
 * payload exceeds the cap, replace it with a structured truncation marker so
 * downstream nodes can detect the truncation and either ignore it or pull the
 * full payload from the source if needed.
 *
 * The same form flows into both the DB row AND the step output — see
 * docstring above for rationale.
 */
function capPayload(payload: unknown): unknown {
  if (payload === undefined || payload === null) return payload;
  let encoded: string;
  try {
    encoded = JSON.stringify(payload);
  } catch {
    // Non-serializable (function, symbol, circular ref, …) — hand back a
    // marker rather than letting JSON.stringify failure bubble up.
    return { truncated: true, reason: "non-serializable" };
  }
  if (encoded.length <= FIRED_PAYLOAD_BYTE_CAP) {
    return payload;
  }
  // Build a 1KB summary slice for visibility.
  const summary = encoded.slice(0, 1024);
  return {
    truncated: true,
    originalSize: encoded.length,
    summary,
  };
}

// ─── Wait bus subscription registry (event mode) ────────────────────────────
//
// One bus listener per distinct `eventName`. Each listener iterates a Set of
// pending waitIds, looks up each row, applies scope + filter, and resolves on
// match. Listeners are created lazily (on first subscribeWaitToBus for an
// eventName) and torn down when the per-name Set empties.

const waitsByEvent = new Map<string, Set<string>>();
const listenersByEvent = new Map<string, (data: unknown) => void>();
let busRegistry: ExecutorRegistry | null = null;

/**
 * Initialize the wait-bus subscription system. Called from `initWorkflows()`
 * AFTER `setupWorkflowResumeListener`. Scans all pending event-mode waits and
 * registers one listener per distinct event name.
 *
 * Subsequent calls update the registry reference (idempotent — listeners
 * already registered are not re-registered).
 */
export async function initWaitBusSubscriptions(registry: ExecutorRegistry): Promise<void> {
  busRegistry = registry;
  // Pre-existing listeners are fine — they pick up the new registry via the
  // module-level `busRegistry` reference.
  // Recover pending event-mode waits from DB so signals fired pre-recovery
  // arrive at the right wait once the listener is registered.
  // We use a dedicated DB query rather than getPendingWaitsByEvent so we can
  // page through ALL distinct event names in one pass.
  const pendingNames = await collectPendingEventNames();
  for (const name of pendingNames) {
    const pending = await getPendingWaitsByEvent(name);
    for (const w of pending) {
      registerWait(w.id, name);
    }
  }
}

async function collectPendingEventNames(): Promise<Set<string>> {
  return new Set(await getPendingEventWaitNames());
}

/**
 * Add `waitId` to the subscription set for `eventName` and register the
 * listener if not already present. Idempotent — safe to call from
 * `WaitExecutor.execute`.
 */
export function subscribeWaitToBus(waitId: string, eventName: string): void {
  registerWait(waitId, eventName);
}

function registerWait(waitId: string, eventName: string): void {
  let set = waitsByEvent.get(eventName);
  if (!set) {
    set = new Set();
    waitsByEvent.set(eventName, set);
  }
  set.add(waitId);

  if (!listenersByEvent.has(eventName)) {
    const listener = (data: unknown) => {
      // Fire-and-forget: don't block the bus thread. Per-wait errors are
      // logged inside processBusEvent's loop, but the code around that loop
      // is not covered by it — and the emitter cannot observe this promise,
      // since EventEmitter discards whatever a listener returns.
      processBusEvent(eventName, data).catch((err) => {
        console.error(
          `[workflows] Wait bus listener failed for event=${eventName}:`,
          scrubSecrets(err instanceof Error ? err.message : String(err)),
        );
      });
    };
    listenersByEvent.set(eventName, listener);
    workflowEventBus.on(eventName, listener);
  }
}

function pruneWaitFromBus(waitId: string, eventName: string): void {
  const set = waitsByEvent.get(eventName);
  if (!set) return;
  set.delete(waitId);
  if (set.size === 0) {
    waitsByEvent.delete(eventName);
    const listener = listenersByEvent.get(eventName);
    if (listener) {
      workflowEventBus.off(eventName, listener);
      listenersByEvent.delete(eventName);
    }
  }
}

/**
 * Bus listener body. Walks the per-event waitId set, applies scope + filter,
 * resolves on match. Race-safety lives inside `resumeWaitState`.
 */
async function processBusEvent(eventName: string, payload: unknown): Promise<void> {
  const set = waitsByEvent.get(eventName);
  if (!set || set.size === 0) return;
  if (!busRegistry) return; // Pre-init — drop the event silently.

  // Snapshot the set so we can mutate (prune) during iteration.
  const waitIds = [...set];
  for (const waitId of waitIds) {
    try {
      const row = await getWaitStateById(waitId);
      if (!row || row.status !== "pending") {
        // Already resolved (race) or vanished — drop the stale subscription.
        set.delete(waitId);
        continue;
      }

      // Scope enforcement: 'run' requires payload._runId or
      // payload.workflowRunId to match the wait's workflowRunId.
      if (row.eventScope === "run") {
        if (!isPayloadInRun(payload, row.workflowRunId)) continue;
      }

      // Filter match.
      const ok = await matchesFilter(payload, row.eventFilter ?? undefined);
      if (!ok) continue;

      // Resolve via the shared helper. Race-safe: only the first caller wins.
      await resumeWaitState(waitId, "fired", payload, busRegistry);
    } catch (err) {
      console.error(
        `[workflows] Wait bus listener failed for wait=${waitId} event=${eventName}:`,
        err,
      );
    }
  }

  // Resuming can replace this set with a new wait for the same event. Only
  // clean up the set this handler processed, never its replacement.
  if (set.size === 0 && waitsByEvent.get(eventName) === set) {
    waitsByEvent.delete(eventName);
    const listener = listenersByEvent.get(eventName);
    if (listener) {
      workflowEventBus.off(eventName, listener);
      listenersByEvent.delete(eventName);
    }
  }
}

function isPayloadInRun(payload: unknown, runId: string): boolean {
  if (typeof payload !== "object" || payload === null) return false;
  const rec = payload as Record<string, unknown>;
  return rec._runId === runId || rec.workflowRunId === runId;
}

// Test-only: clear in-memory subscription state. Used by unit tests that
// mount/unmount the bus across describe blocks.
export function _resetWaitBusSubscriptionsForTests(): void {
  for (const [name, listener] of listenersByEvent.entries()) {
    workflowEventBus.off(name, listener);
  }
  listenersByEvent.clear();
  waitsByEvent.clear();
  busRegistry = null;
}
