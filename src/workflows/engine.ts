import { notifyAutomationPreflightFailure } from "../automation-preflight-alert";
import {
  getAutomationSetupStates,
  isFirstWorkflowPreflightFailureToday,
  preflightAutomation,
  recordWorkflowPreflightFailure,
  workflowPreflightInput,
} from "../be/automation-preflight";
import {
  createWorkflowRun,
  createWorkflowRunStep,
  getCompletedStepNodeIds,
  getCurrentStepForNode,
  getLatestStepForNode,
  getStepByIdempotencyKey,
  getStepCountForNode,
  getWorkflowRun,
  getWorkflowRunStepsByRunId,
  pinWorkflowDefinition,
  updateWorkflowRun,
  updateWorkflowRunStep,
} from "../be/db";
import {
  getChildWorkflowRunId,
  getRunLineageBlock,
  isParentStepAttemptCurrent,
} from "../be/db/workflow-runs";
import { getStorage } from "../be/storage";
import { WorkflowReplayStateError } from "../be/workflow-replay";
import { telemetry } from "../telemetry";
import type {
  ScriptRunCapture,
  Workflow,
  WorkflowDefinition,
  WorkflowNode,
  WorkflowRunStep,
} from "../types";
import { scrubSecrets } from "../utils/secret-scrubber";
import {
  adoptStoredContext,
  checkpointStep,
  checkpointStepFailure,
  checkpointStepWaiting,
  type StepFence,
} from "./checkpoint";
import { loadCompletedStepRouting } from "./completed-step-routing";
import { FOREACH_ITEMS_WAIT_FOR } from "./constants";
import { shouldSkipCooldown } from "./cooldown";
import { findEntryNodes, getNextTargets, getSuccessors, resolveValidationPort } from "./definition";
import type { AsyncExecutorResult } from "./executors/base";
import type { ExecutorRegistry } from "./executors/registry";
import {
  isSystemOneNodeType,
  systemOneRetryViolations,
  systemOneUnresolvedError,
} from "./executors/system-one-decision";
import { parkAndDriveForeach } from "./foreach-driver";
import {
  FOREACH_TERMINAL_STEP_STATUSES,
  isRetryPending,
  resolveForeachParent,
} from "./foreach-join";
import { getSecretInputKeys, redactSecretsForStorage, resolveInputs } from "./input";
import { validateJsonSchema } from "./json-schema-validator";
import { getMaxWorkflowStepsPerRun } from "./limits";
import { runWithNodeDeadline } from "./node-timeout";
import { findWorkflowReadinessProblems, formatReadinessRunError } from "./readiness";
import { renderWorkflowParams } from "./run-definition";
import { decideWorkflowRunPrincipal } from "./run-principal";
import { recordSettledScriptStep } from "./script-step-runs";
import {
  hasOwedSuccessors,
  holdSuccessorRouting,
  type SuccessorWalkDebt,
} from "./successor-routing";
import { deepInterpolate } from "./template";
import { runStepValidation, type ValidationRunResult, validateOutputSchema } from "./validation";

// Read dynamically, NOT captured at module load: `src/http/index.ts` imports
// this module before `loadGlobalConfigsIntoEnv()` hydrates `swarm_config` into
// `process.env`, so a module-level const would permanently ignore DB-saved
// limits. Functions let a config reload take effect without a restart.
function maxIterations(): number {
  const value = Number(process.env.WORKFLOW_MAX_ITERATIONS);
  return Number.isInteger(value) && value > 0 ? value : 100;
}

export interface WorkflowExecutionOptions {
  requestedByUserId?: string;
  /**
   * The agent that started the run, as the server authenticated it: the caller
   * of a manual or API trigger, a schedule's creator, a parent run's principal.
   * A creator-less workflow's `swarm-script` nodes run as this agent. Never
   * take it from trigger data, which the caller controls.
   */
  triggeredByAgentId?: string;
  triggerType?: "schedule" | "manual" | "event" | "api";
  /** Set when a `sub-workflow` step starts this run as its child. */
  parentStepId?: string;
  /** The parent step's `retryCount`; each attempt gets its own child run. */
  parentStepAttempt?: number;
  /**
   * Runs inside the transaction that commits a top-level run (or reuses the
   * day's setup-failure run), after the run row is written. A throw rolls the
   * run back and nothing else happens: no walk, no alert, no telemetry. The
   * HTTP trigger records its `Idempotency-Key` here. `admitted` is false for
   * initial setup/readiness/input failures and cooldown skips, not runtime failures.
   */
  accept?: (run: { runId: string; skipped: boolean; admitted: boolean }) => Promise<void>;
  /**
   * Return once the run is committed and walk it in the background, as a
   * child run does. By default a top-level start resolves only after the
   * walk reaches its end or its first async step, so a caller that only
   * needs the run id waits for every instant step before it.
   */
  detach?: boolean;
  /**
   * The hold of the claim whose successors this walk routes
   * (`TaskStepRoutingResult.successorDebt`). `walkGraph` takes it over and
   * strips it, so steps never see it.
   */
  successorDebt?: SuccessorWalkDebt;
  /** The schedule that triggered this run (set by scheduler/triggers). */
  scheduleId?: string;
}

/**
 * Error thrown when trigger data fails validation against a workflow's triggerSchema.
 */
export class TriggerSchemaError extends Error {
  constructor(public readonly validationErrors: string[]) {
    super(`Trigger schema validation failed: ${validationErrors.join("; ")}`);
    this.name = "TriggerSchemaError";
  }
}

async function resolveRenderedWorkflowInputs(
  input: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const stringInputs: Record<string, string> = {};
  const resolved: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (typeof value === "string") stringInputs[key] = value;
    else resolved[key] = value;
  }
  return { ...resolved, ...(await resolveInputs(stringInputs)) };
}

// ─── Public API ────────────────────────────────────────────

/**
 * Start executing a workflow from scratch.
 *
 * 1. Check cooldown, readiness and inputs
 * 2. Create the workflow run with its initial state (one transaction)
 * 3. Walk the graph from the entry nodes
 */
export async function startWorkflowExecution(
  workflow: Workflow,
  triggerData: unknown,
  registry: ExecutorRegistry,
  options: WorkflowExecutionOptions = {},
): Promise<string> {
  // Pin the raw definition and its params so later walks can render the same
  // execution view even if the live workflow changes while the run is waiting.
  const pinSource = workflow;
  const preflight = preflightAutomation(
    workflowPreflightInput(workflow),
    await getAutomationSetupStates(),
  );
  if (preflight.state === "needs_setup" && !options.parentStepId) {
    const { runId, recorded } = await getStorage().transaction(async () => {
      const failure = await recordWorkflowPreflightFailure({
        workflowId: workflow.id,
        triggerType: options.triggerType ?? "manual",
        triggerData,
        failureReason: preflight.failureReason!,
        createdBy: options.requestedByUserId,
        scheduleId: options.scheduleId,
      });
      await options.accept?.({ runId: failure.runId, skipped: false, admitted: false });
      return failure;
    });
    if (recorded) await notifyAutomationPreflightFailure(preflight);
    return runId;
  }

  // Settle everything the run starts from before its row exists, so the row
  // commits together with its initial context or terminal status. A crash
  // right after the commit leaves a run that recovery can walk, never a
  // `running` row with an empty context.
  let initial: InitialRunState;
  if (preflight.state === "needs_setup") {
    // A child keeps its parent link and attempt even when it cannot start:
    // the day-deduped top-level failure run is shared and unlinked, so a
    // retry or recovery of the step would never find it.
    initial = {
      status: "failed",
      error: preflight.failureReason!,
      finishedAt: new Date().toISOString(),
      preflight: true,
    };
  } else {
    // Templates can consume install params outside the graph definition (most
    // importantly workflow.input). Render the complete runtime snapshot once;
    // exact-token values retain their JSON type, including COMPETITORS arrays.
    workflow = renderWorkflowParams(workflow);

    // Validate trigger data against triggerSchema (before any DB writes)
    if (workflow.triggerSchema) {
      const validationErrors = validateJsonSchema(workflow.triggerSchema, triggerData);
      if (validationErrors.length > 0) {
        throw new TriggerSchemaError(validationErrors);
      }
    }

    if (workflow.cooldown && (await shouldSkipCooldown(workflow.id, workflow.cooldown))) {
      initial = { status: "skipped", error: "cooldown", finishedAt: new Date().toISOString() };
    } else {
      initial = await buildInitialRunState(workflow, triggerData, registry, options);
    }
  }

  // Held from before the commit until the walk holds the run itself, so a
  // recovery sweep never walks the new run alongside it.
  const newRunId = crypto.randomUUID();
  const release = holdWorkflowRun(newRunId);
  try {
    const { runId, created, preflightAlert, status } = await createRunWithInitialState(
      workflow,
      triggerData,
      options,
      initial,
      newRunId,
      pinSource,
    );
    if (!created) return runId;
    if (initial.status === "failed" && initial.preflight) {
      if (preflightAlert) await notifyAutomationPreflightFailure(preflight);
      return runId;
    }
    if (status === "skipped") return runId;
    telemetry.workflow("started", {
      workflowId: workflow.id,
      nodeCount: workflow.definition.nodes.length,
      triggerType: options.triggerType ?? "manual",
    });
    if (initial.status) return runId;

    const walk = walkGraph(
      workflow.definition,
      runId,
      initial.context,
      findEntryNodes(workflow.definition),
      registry,
      workflow.id,
      getSecretInputKeys(workflow.input),
      options,
    );
    // A child run walks on its own, outside the parent executor's timeout. Its
    // terminal status wakes the parent step (`resumeFromChildRun`). A detached
    // top-level run walks the same way; the walk holds the run before its
    // first await, so releasing the start hold below leaves no gap.
    if (options.parentStepId || options.detach) {
      const kind = options.parentStepId ? "Child" : "Detached";
      walk.catch((err) => console.error(`[workflows] ${kind} workflow run ${runId} failed:`, err));
      return runId;
    }
    await walk;
    return runId;
  } finally {
    release();
  }
}

/**
 * Thrown when a `sub-workflow` step asks for a child run while the step's
 * attempt no longer executes (cancelled, re-attempted or already parked).
 */
export class ParentStepNotCurrentError extends Error {
  constructor(parentStepId: string, attempt: number) {
    super(
      `Parent step ${parentStepId} (attempt ${attempt}) is no longer running; no child run started`,
    );
    this.name = "ParentStepNotCurrentError";
  }
}

/**
 * A new run's first committed state: a terminal status, or the context it
 * walks from. `preflight` marks a setup failure, which alerts once a day.
 */
type InitialRunState =
  | { status: "skipped" | "failed"; error: string; finishedAt: string; preflight?: true }
  | { status?: undefined; context: Record<string, unknown> };

async function buildInitialRunState(
  workflow: Workflow,
  triggerData: unknown,
  registry: ExecutorRegistry,
  options: WorkflowExecutionOptions,
): Promise<InitialRunState> {
  // An executor that cannot run (for example a system-one-decision node with no API key) fails
  // the run here, before any node has side effects, instead of partway through.
  const notReady = await findWorkflowReadinessProblems(workflow.definition, registry);
  if (notReady.length > 0) {
    return {
      status: "failed",
      error: formatReadinessRunError(notReady),
      finishedAt: new Date().toISOString(),
    };
  }

  // Resolve inputs and merge into initial context
  const ctx: Record<string, unknown> = { trigger: triggerData };
  if (options.requestedByUserId) {
    ctx.swarm = { requestedByUserId: options.requestedByUserId };
  }

  // Inject workflow-level metadata for interpolation ({{workflow.dir}}, {{workflow.vcsRepo}})
  if (workflow.dir || workflow.vcsRepo) {
    ctx.workflow = { dir: workflow.dir, vcsRepo: workflow.vcsRepo };
  }

  if (workflow.input) {
    try {
      const resolved = await resolveRenderedWorkflowInputs(workflow.input);
      Object.assign(ctx, { input: resolved });
    } catch (err) {
      return {
        status: "failed",
        error: `Input resolution failed: ${err}`,
        finishedAt: new Date().toISOString(),
      };
    }
  }
  return { context: ctx };
}

/**
 * Insert the run with its initial state in one transaction. For a child run
 * the same transaction checks that the parent step's attempt is still
 * executing and returns the child that attempt already started instead of a
 * second one; the unique (parentStepId, parentStepAttempt) index backs this
 * across processes. A setup failure claims the day's alert in the same
 * transaction, so concurrent failures alert exactly once. `options.accept`
 * runs last in it.
 */
async function createRunWithInitialState(
  workflow: Workflow,
  triggerData: unknown,
  options: WorkflowExecutionOptions,
  initial: InitialRunState,
  runId: string,
  pinSource: Workflow,
): Promise<{
  runId: string;
  created: boolean;
  preflightAlert?: boolean;
  status?: InitialRunState["status"];
}> {
  return getStorage().transaction(async () => {
    const { parentStepId } = options;
    const attempt = options.parentStepAttempt ?? 0;
    if (parentStepId) {
      if (!(await isParentStepAttemptCurrent(parentStepId, attempt))) {
        throw new ParentStepNotCurrentError(parentStepId, attempt);
      }
      const existingId = await getChildWorkflowRunId(parentStepId, attempt);
      if (existingId) return { runId: existingId, created: false };
    }
    // The cooldown check before this transaction is only a fast path: two
    // triggers can both pass it before either run exists. The write lock is
    // held from BEGIN, across processes too, so this recheck sees every run
    // committed before it and the losing trigger records a skipped run.
    const state: InitialRunState =
      !initial.status &&
      workflow.cooldown &&
      (await shouldSkipCooldown(workflow.id, workflow.cooldown))
        ? { status: "skipped", error: "cooldown", finishedAt: new Date().toISOString() }
        : initial;
    const definitionHash = await pinWorkflowDefinition(pinSource);
    // Decided from the same read as the pin, so a re-save while the run is in
    // flight cannot lend the creator's identity to a definition another agent wrote.
    const principal = await decideWorkflowRunPrincipal(pinSource, options.triggeredByAgentId);
    await createWorkflowRun({
      id: runId,
      workflowId: workflow.id,
      triggerType: options.triggerType ?? "manual",
      triggerData,
      createdBy: options.requestedByUserId,
      parentStepId,
      parentStepAttempt: parentStepId ? attempt : undefined,
      triggeredByAgentId: options.triggeredByAgentId,
      definitionHash,
      principal: JSON.stringify(principal),
      scheduleId: options.scheduleId,
    });
    await updateWorkflowRun(
      runId,
      state.status
        ? { status: state.status, error: state.error, finishedAt: state.finishedAt }
        : { context: state.context },
    );
    const preflightAlert =
      state.status === "failed" && state.preflight
        ? await isFirstWorkflowPreflightFailureToday(workflow.id, runId)
        : undefined;
    await options.accept?.({ runId, skipped: state.status === "skipped", admitted: !state.status });
    return { runId, created: true, preflightAlert, status: state.status };
  });
}

// ─── Graph Walker ──────────────────────────────────────────

/**
 * Step execution result — includes the successors to queue next.
 */
interface StepResult {
  outcome: "completed" | "waiting" | "failed";
  successors: WorkflowNode[];
}

// A run may have overlapping resume walks. Keep ownership until the last walk
// settles, including checkpointing and routing between executor calls.
const activeWalks = new Map<string, number>();

// Step rows an executeStep call in this process inserted and has not finished
// yet. Process-local like activeWalks: a crash clears it, so a `running` row
// left behind is not mistaken for a live execution.
const executingSteps = new Set<string>();

/**
 * Mark a step as executed by this process, inside the claim transaction. An
 * attempt that rolls back gives the mark back, also when the client runs the
 * callback again (decision D6): a kept mark would make the next attempt read
 * its own claim as another walker's.
 */
function claimExecutingStep(stepId: string): void {
  executingSteps.add(stepId);
  getStorage().onAttemptRollback(() => executingSteps.delete(stepId));
}

/**
 * Fail closed when a run's sealed replay state cannot be opened. Resuming from
 * the scrubbed copy would feed redaction markers to downstream nodes, so the
 * run (and `stepId`, when one was claimed) fails with the error instead.
 * Returns false, writing nothing, for any other error.
 */
export async function failRunOnUnreadableReplay(
  runId: string,
  err: unknown,
  stepId?: string,
): Promise<boolean> {
  if (!(err instanceof WorkflowReplayStateError)) return false;
  const finishedAt = new Date().toISOString();
  console.error(`[workflow] ${err.message}`);
  if (stepId) {
    await updateWorkflowRunStep(stepId, {
      status: "failed",
      error: err.message,
      finishedAt,
      nextRetryAt: null,
    });
  }
  await updateWorkflowRun(runId, { status: "failed", error: err.message, finishedAt });
  return true;
}

export function isWorkflowRunActive(runId: string): boolean {
  return activeWalks.has(runId);
}

/** True while an executeStep call in this process owns the step row. */
export function isStepExecuting(stepId: string): boolean {
  return executingSteps.has(stepId);
}

/**
 * Mark the run as owned by this process until the returned release runs.
 * Recovery skips owned runs, so an executor outside walkGraph (the retry
 * poller) holds the run for as long as it executes a step.
 */
export function holdWorkflowRun(runId: string): () => void {
  activeWalks.set(runId, (activeWalks.get(runId) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const remaining = activeWalks.get(runId)! - 1;
    if (remaining === 0) activeWalks.delete(runId);
    else activeWalks.set(runId, remaining);
  };
}

/**
 * Event-loop style graph walker.
 *
 * Executes start nodes, collects successor nodes from each completed step's
 * port-based routing, deduplicates convergence nodes (waiting for all
 * predecessors), then executes the next batch. Repeats until done.
 */
export async function walkGraph(
  def: WorkflowDefinition,
  runId: string,
  ctx: Record<string, unknown>,
  startNodes: WorkflowNode[],
  registry: ExecutorRegistry,
  workflowId?: string,
  secretKeys: Set<string> = new Set(),
  options: WorkflowExecutionOptions = {},
): Promise<void> {
  const release = holdWorkflowRun(runId);
  // Taken before the first await: the claim that owes this walk hands over here.
  const { successorDebt, ...walkOptions } = options;
  const routed = holdSuccessorRouting(runId, successorDebt);
  try {
    await walkGraphOwned(
      def,
      runId,
      ctx,
      startNodes,
      registry,
      routed,
      workflowId,
      secretKeys,
      walkOptions,
    );
  } catch (err) {
    if (!(await failRunOnUnreadableReplay(runId, err))) throw err;
  } finally {
    routed();
    release();
  }
}

async function walkGraphOwned(
  def: WorkflowDefinition,
  runId: string,
  ctx: Record<string, unknown>,
  startNodes: WorkflowNode[],
  registry: ExecutorRegistry,
  routed: () => void,
  workflowId?: string,
  secretKeys: Set<string> = new Set(),
  options: WorkflowExecutionOptions = {},
): Promise<void> {
  // Initial triggers carry the requester in options. Resumes, retries, and
  // recovery start from persisted state, so rehydrate it from the run.
  if (!options.requestedByUserId) {
    options = {
      ...options,
      requestedByUserId: (await getWorkflowRun(runId))?.createdBy,
    };
  }
  let nodeExecutionCount = 0;
  // `run.id` is a context builtin (like `trigger` / `input`) so nodes can reference
  // their own run — e.g. an audit/receipt node correlating its output with the run
  // that produced it. Hydrated here so every path (initial walk, resume, retry,
  // recovery) resolves it even when the stored context predates the builtin.
  if (!("run" in ctx)) {
    ctx.run = { id: runId };
  }
  const { completedNodeIds } = await rehydrateCompletedStepOutputs(def, runId, ctx, registry);

  // Track active edges: "sourceId→targetId" — only edges on actually-taken
  // execution paths, not all structural edges in the definition.
  const { activeEdges } = await loadCompletedStepRouting(def, runId, completedNodeIds);

  // Circuit breaker: fail the run if total steps exceed the per-run limit.
  // This prevents runaway workflows (e.g. infinite loop-backs) from consuming
  // unbounded resources. Checked here so it covers initial walks AND async
  // resumes (resumeFromTaskCompletion, handleTaskFailure, retry-poller).
  const allSteps = await getWorkflowRunStepsByRunId(runId);
  if (allSteps.length >= getMaxWorkflowStepsPerRun()) {
    await updateWorkflowRun(runId, {
      status: "failed",
      error: `Circuit breaker: run exceeded ${getMaxWorkflowStepsPerRun()} total steps (WORKFLOW_MAX_STEPS_PER_RUN)`,
      finishedAt: new Date().toISOString(),
    });
    return;
  }

  const incoming = unconditionalPredecessors(def);
  const initialLatest = latestStepByNode(allSteps);
  const awaited = awaitedNodeIds(def, initialLatest, activeEdges);

  const initial = new Map(startNodes.map((node) => [node.id, node]));
  for (const node of findDeferredJoins(def, allSteps)) initial.set(node.id, node);

  // Seed with start nodes whose predecessors are all completed (convergence gate).
  // For entry nodes (no predecessors), skip if already completed — these are
  // re-walk/recovery scenarios where memoization should apply.
  // For non-entry nodes, allow re-execution even if completed — these are loop
  // targets from port-based routing that need new iterations.
  let pendingNodes = [...initial.values()].filter((n) => {
    const preds = getAllPredecessors(def, n.id);
    if (preds.length === 0) {
      // True entry node — skip if already completed (memoization on re-walk)
      return !completedNodeIds.has(n.id);
    }
    if (preds.length > 1 && hasPendingBranch(incoming, n.id, initialLatest, awaited)) return false;
    // Non-entry node — allow through even if completed (loop target).
    // Check predecessors are ready.
    const activePreds = preds.filter(
      (predId) => activeEdges.has(`${predId}→${n.id}`) || awaited.has(predId),
    );
    // If no active edges yet (first walk), check ALL structural predecessors
    const predsToCheck = activePreds.length > 0 ? activePreds : preds;
    return predsToCheck.every((p) => completedNodeIds.has(p));
  });

  // Track nodes executed in THIS walk to prevent re-execution within the same
  // walkGraph call, while still allowing loop targets from prior walks.
  const executedInThisWalk = new Set<string>();

  while (pendingNodes.length > 0) {
    nodeExecutionCount += pendingNodes.length;
    if (nodeExecutionCount > maxIterations()) {
      await updateWorkflowRun(runId, {
        status: "failed",
        error: `Max node executions (${maxIterations()}) exceeded — possible infinite loop`,
        finishedAt: new Date().toISOString(),
      });
      return;
    }

    // Execute all pending nodes in parallel
    const results = await Promise.all(
      pendingNodes.map((node) =>
        executeStep(def, runId, ctx, node, registry, workflowId, secretKeys, options).catch(
          async (err): Promise<StepResult> => {
            // The run-status check below then stops the walk.
            await failRunOnUnreadableReplay(runId, err);
            return { outcome: "failed", successors: [] };
          },
        ),
      ),
    );

    // Collect successors and check for errors/pauses
    const nextBatch = new Map<string, WorkflowNode>();
    let branchHalted = false;

    for (let i = 0; i < results.length; i++) {
      const result = results[i]!;
      if (result.outcome === "failed") {
        // Check if the run was already marked failed in DB (e.g., executor error).
        // If so, stop immediately. If not (mustPass validation), skip this
        // node's successors but continue processing other branches.
        const currentRun = await getWorkflowRun(runId);
        if (currentRun?.status === "failed") return;
        branchHalted = true;
        continue;
      }
      // A waiting step pauses only its own branch. Its siblings' successors
      // still run here, and the check below holds any join it feeds.
      if (result.outcome === "waiting") continue;
      // Mark this node as completed
      const sourceNodeId = pendingNodes[i]!.id;
      completedNodeIds.add(sourceNodeId);
      executedInThisWalk.add(sourceNodeId);
      // Record active edges and queue successors
      for (const succ of result.successors) {
        activeEdges.add(`${sourceNodeId}→${succ.id}`);
        nextBatch.set(succ.id, succ);
      }
    }

    // Convergence check — only wait for predecessors with active edges to
    // this node, not all structural predecessors. This prevents deadlocks
    // when conditional branches skip nodes.
    // Use executedInThisWalk (not completedNodeIds) to gate dedup — this
    // allows loop targets from prior walks to re-execute while preventing
    // double execution within the same walk.
    // A sibling branch another walker is executing has no edge in this walk's
    // activeEdges, so re-read the steps: a live predecessor holds the join,
    // and one that completed elsewhere is rehydrated for the join's inputs.
    const readyNext: WorkflowNode[] = [];
    const batchSteps =
      nextBatch.size > 0 || branchHalted ? await getWorkflowRunStepsByRunId(runId) : [];
    const batchLatest = latestStepByNode(batchSteps);
    const batchAwaited = awaitedNodeIds(def, batchLatest, activeEdges);
    if (branchHalted) {
      for (const node of findDeferredJoins(def, batchSteps)) nextBatch.set(node.id, node);
    }
    for (const [nodeId, node] of nextBatch) {
      if (executedInThisWalk.has(nodeId)) continue; // Already done in this walk

      const allPreds = getAllPredecessors(def, nodeId);
      if (allPreds.length > 1 && hasPendingBranch(incoming, nodeId, batchLatest, batchAwaited)) {
        continue;
      }
      for (const predId of allPreds) {
        if (completedNodeIds.has(predId)) continue;
        const latest = batchLatest.get(predId);
        if (latest?.status !== "completed") continue;
        completedNodeIds.add(predId);
        if (latest.output !== undefined) ctx[predId] = latest.output;
      }
      const activePreds = allPreds.filter(
        (predId) => activeEdges.has(`${predId}→${nodeId}`) || batchAwaited.has(predId),
      );
      // A branch pending its retry was added to completedNodeIds by this walk
      // (executeStep reports it as completed with no successors), but its
      // output does not exist yet: hold the join until the retry settles.
      const allActivePredsCompleted = activePreds.every((p) => {
        const latest = batchLatest.get(p);
        return completedNodeIds.has(p) && !(latest && isRetryPending(latest));
      });

      if (allActivePredsCompleted) {
        readyNext.push(node);
      }
    }

    pendingNodes = readyNext;
  }

  // No more nodes to execute — check if the run should be completed.
  // Stay in current state if any steps are still waiting (async tasks
  // pending) or have pending retries.
  //
  // Read, guard, step snapshot and write share one transaction (same shape as
  // finalizeOrWait): a cancel committing in between would otherwise be
  // overwritten from a stale snapshot, resurrecting the run as `completed` or
  // parking it in `waiting` with no waiting step left to ever finalize it.
  routed();
  await getStorage().transaction(async () => {
    const run = await getWorkflowRun(runId);
    if (!run || run.status !== "running") return;
    // Inside a cancelled tree the run's outcome is the cancel, not its steps.
    if (await getRunLineageBlock(runId)) return;

    const finalSteps = await getWorkflowRunStepsByRunId(runId);
    // Another walker is still executing a branch, or has successors left to
    // start; it finalizes the run.
    if (hasRunningStep(finalSteps) || hasOwedSuccessors(runId)) return;
    await adoptStoredContext(runId, ctx);
    const hasWaitingSteps = finalSteps.some((s) => s.status === "waiting");
    const hasPendingRetries = finalSteps.some(
      (s) => s.status === "failed" && s.nextRetryAt != null,
    );
    // A foreach child's outcome is in its parent's aggregate; the parent step
    // is authoritative for the run outcome.
    const isForeachChild = (s: WorkflowRunStep) => resolveForeachParent(def, s.nodeId) !== null;
    const failedSteps = finalSteps.filter(
      (s) => s.status === "failed" && s.nextRetryAt == null && !isForeachChild(s),
    );
    // Exclude entry/trigger nodes when checking for completed steps — a trigger
    // completing doesn't mean a meaningful branch succeeded. Without this filter,
    // a linear workflow (trigger → mustPass validator → action) would be marked
    // as partial-failure instead of failed when the validator fails.
    const entryNodeIds = new Set(findEntryNodes(def).map((n) => n.id));
    const hasCompletedSteps = finalSteps.some(
      (s) => s.status === "completed" && !entryNodeIds.has(s.nodeId) && !isForeachChild(s),
    );

    if (hasWaitingSteps) {
      // Async tasks still in progress — set back to waiting for next event
      await updateWorkflowRun(runId, { status: "waiting" });
    } else if (!hasPendingRetries) {
      if (failedSteps.length > 0 && !hasCompletedSteps) {
        // All branches failed — mark run as failed
        const failedNodeIds = failedSteps.map((s) => s.nodeId).join(", ");
        await updateWorkflowRun(runId, {
          status: "failed",
          error: `All branches failed. Failed nodes: ${failedNodeIds}`,
          context: ctx,
          finishedAt: new Date().toISOString(),
        });
      } else if (failedSteps.length > 0) {
        // Partial failure — some branches succeeded, some failed.
        // Mark as completed with error noting partial failure.
        const failedNodeIds = failedSteps.map((s) => s.nodeId).join(", ");
        await updateWorkflowRun(runId, {
          status: "completed",
          error: `Partial failure: nodes [${failedNodeIds}] failed (mustPass validation), but other branches completed successfully`,
          context: ctx,
          finishedAt: new Date().toISOString(),
        });
      } else {
        await updateWorkflowRun(runId, {
          status: "completed",
          context: ctx,
          finishedAt: new Date().toISOString(),
        });
      }
    }
  });
}

/** Each node's latest step. Steps arrive in insert order (startedAt ASC). */
function latestStepByNode(steps: WorkflowRunStep[]): Map<string, WorkflowRunStep> {
  const latest = new Map<string, WorkflowRunStep>();
  for (const step of steps) latest.set(step.nodeId, step);
  return latest;
}

/**
 * Nodes a join must wait for even without an active edge to it: the node's
 * latest step is running, waiting, or failed with a retry pending, or a
 * predecessor routed to it and it has no step yet. A terminally failed node
 * (no retry left) is not awaited, so partial failure still lets the join run.
 * An older `running` row superseded by a newer one (crash recovery) and the
 * `pending` row a user retry leaves behind are ignored because only the
 * latest step counts.
 */
function awaitedNodeIds(
  def: WorkflowDefinition,
  latest: Map<string, WorkflowRunStep>,
  activeEdges: Set<string>,
): Set<string> {
  const awaited = new Set<string>();
  for (const [nodeId, step] of latest) {
    if (step.status === "running" || step.status === "waiting" || isRetryPending(step)) {
      awaited.add(nodeId);
    }
  }
  // Until a waiting step chooses a port, any of its targets can feed
  // the join. Keep them out of activeEdges so a skipped port drops out.
  for (const { id, next } of def.nodes) {
    if (!next || latest.get(id)?.status !== "waiting") continue;
    for (const target of getNextTargets(next)) {
      if (!latest.has(target)) awaited.add(target);
    }
  }
  for (const edge of activeEdges) {
    const target = edge.slice(edge.indexOf("→") + 1);
    if (!latest.has(target)) awaited.add(target);
  }
  return awaited;
}

/**
 * A port choice or a mustPass halt can end a branch without routing to
 * the join. Recheck joins another branch reached, never a claimed step.
 */
export function findDeferredJoins(
  def: WorkflowDefinition,
  steps: WorkflowRunStep[],
): WorkflowNode[] {
  const latest = latestStepByNode(steps);
  const reached = new Set<string>();
  for (const { id, next } of def.nodes) {
    const step = latest.get(id);
    if (!next || step?.status !== "completed") continue;
    if (getNextTargets(next).every((target) => latest.has(target))) continue;
    for (const target of getSuccessors(def, id, step.nextPort)) {
      if (!latest.has(target.id)) reached.add(target.id);
    }
  }
  return def.nodes.filter(
    (node) => reached.has(node.id) && getAllPredecessors(def, node.id).length > 1,
  );
}

function unconditionalPredecessors(def: WorkflowDefinition): Map<string, string[]> {
  const incoming = new Map<string, string[]>();
  for (const { id, next } of def.nodes) {
    if (typeof next !== "string" && !Array.isArray(next)) continue;
    for (const target of getNextTargets(next)) {
      const sources = incoming.get(target) ?? [];
      sources.push(id);
      incoming.set(target, sources);
    }
  }
  return incoming;
}

/** Walk back through unstarted steps, stopping at the join itself on a loop. */
function hasPendingBranch(
  incoming: Map<string, string[]>,
  joinId: string,
  latest: Map<string, WorkflowRunStep>,
  awaited: Set<string>,
): boolean {
  const upstream = new Set([joinId]);
  for (const target of upstream) {
    for (const id of incoming.get(target) ?? []) {
      if (upstream.has(id)) continue;
      if (awaited.has(id)) return true;
      const step = latest.get(id);
      if (!step) {
        upstream.add(id);
        continue;
      }
      // A sibling walker may have completed this step without yet starting
      // its successor. That edge is missing from this walk's activeEdges.
      if (target !== joinId && step.status === "completed") return true;
    }
  }
  return false;
}

/** True while some node's latest step is still executing. */
export function hasRunningStep(steps: WorkflowRunStep[]): boolean {
  for (const step of latestStepByNode(steps).values()) {
    if (step.status === "running") return true;
  }
  return false;
}

/**
 * Restore completed node outputs from their step checkpoints into workflow context.
 * Every recovery path must do this before resolving a node's declared inputs.
 */
export async function rehydrateCompletedStepOutputs(
  def: WorkflowDefinition,
  runId: string,
  ctx: Record<string, unknown>,
  registry: ExecutorRegistry,
): Promise<{
  completedNodeIds: Set<string>;
  latestSteps: Map<string, WorkflowRunStep>;
}> {
  const completedNodeIds = new Set(await getCompletedStepNodeIds(runId));
  const latestSteps = new Map<string, WorkflowRunStep>();

  for (const nodeId of completedNodeIds) {
    // Synthetic foreach children persist their own step output for the join,
    // but only the parent aggregate belongs in workflow context or routing.
    if (resolveForeachParent(def, nodeId)) continue;

    const step = await getLatestStepForNode(runId, nodeId);
    if (!step) continue;

    if (step.output !== undefined) {
      // Validate stored output against the executor schema before recovery.
      const node = def.nodes.find((candidate) => candidate.id === nodeId);
      if (node && registry.has(node.type)) {
        const executor = registry.get(node.type);
        const parseResult = executor.outputSchema.safeParse(step.output);
        if (!parseResult.success) {
          console.warn(
            `[workflow] Recovery: step ${nodeId} output failed validation: ${parseResult.error.message}`,
          );
          continue;
        }
      }
      ctx[nodeId] = step.output;
    }

    latestSteps.set(nodeId, step);
  }

  return { completedNodeIds, latestSteps };
}

/**
 * Get all predecessor node IDs for a given node.
 * A predecessor is any node that references this node via its `next` field.
 */
function getAllPredecessors(def: WorkflowDefinition, nodeId: string): string[] {
  const preds: string[] = [];
  for (const node of def.nodes) {
    if (!node.next) continue;
    if (getNextTargets(node.next).includes(nodeId)) {
      preds.push(node.id);
    }
  }
  return preds;
}

// ─── Step Execution ────────────────────────────────────────

/**
 * Execute a single node step:
 * 1. Check memoization (idempotency)
 * 2. Create step record
 * 3. Interpolate config
 * 4. Run executor with timeout
 * 5. Handle result (checkpoint, validation, or async)
 *
 * Returns the outcome and list of successor nodes to queue.
 */
async function executeStep(
  def: WorkflowDefinition,
  runId: string,
  ctx: Record<string, unknown>,
  node: WorkflowNode,
  registry: ExecutorRegistry,
  workflowId?: string,
  secretKeys: Set<string> = new Set(),
  options: WorkflowExecutionOptions = {},
): Promise<StepResult> {
  // Use iteration-aware idempotency key to support loops. The iteration
  // count, the dedup read, and the step insert commit together — and the key
  // rides the INSERT itself — so the UNIQUE(idempotencyKey) index arbitrates
  // concurrent executions of the same node instead of an orphan step row
  // committing before a follow-up key UPDATE throws.
  const claimStep = async () => {
    const run = await getWorkflowRun(runId);
    if (!run || (run.status !== "running" && run.status !== "waiting")) {
      return { halted: true as const };
    }
    // A live run under a cancelled ancestor (or with a broken parent link)
    // starts no step: the cancel covers its whole tree.
    if (await getRunLineageBlock(runId)) return { halted: true as const };

    // Another walker already started or finished this node for the same
    // predecessor completions (two branch completions both walking the join,
    // or a user retry reaching a branch the live walk is running). The
    // row-count key below is always new, so only this read, inside the insert
    // transaction, stops a second execution. Foreach re-enters its own
    // non-terminal row below and keeps that path.
    if (node.type !== "foreach") {
      const current = await getCurrentStepForNode(runId, node.id, getAllPredecessors(def, node.id));
      // A `running` row this process is not executing was orphaned by a
      // crash; recovery must be able to run the node again.
      if (current && (current.status !== "running" || executingSteps.has(current.id))) {
        return { current };
      }
      // An orphaned `sub-workflow` or `agent-task` row is this same invocation:
      // it covers the current predecessor completions, so it is not a new loop
      // iteration. Re-enter it under its step id, key and retry count, so the
      // executor reconnects to the child run or task it already started (a
      // crash between the insert and the step parking) instead of a second one.
      if (current && (node.type === "sub-workflow" || node.type === "agent-task")) {
        claimExecutingStep(current.id);
        return {
          existingStep: current,
          stepId: current.id,
          fence: { retryCount: current.retryCount },
          deduped: false,
        };
      }
    }

    // Count existing steps for this node to determine the current iteration.
    const iteration = await getStepCountForNode(runId, node.id);
    const idempotencyKey = `${runId}:${node.id}:${iteration}`;

    // 1. Memoization / deduplication check (within same iteration)
    const existingStep = await getStepByIdempotencyKey(idempotencyKey);
    if (
      existingStep &&
      (existingStep.status === "completed" || existingStep.status === "waiting")
    ) {
      return {
        existingStep,
        stepId: existingStep.id,
        fence: { retryCount: existingStep.retryCount },
        deduped: true,
      };
    }
    // For "pending" or "failed" steps, fall through to re-execute

    // 2. Create step
    // Redact resolved secret values from the persisted input so credentials
    // stored in `ctx.input` (resolved via `secret.*` or sensitive `${ENV}`
    // references) don't leak through `get-workflow-run` or any other reader of
    // the `workflow_run_steps` table. The live `ctx` is untouched — executors
    // still see real values.
    const latestForeachStep =
      node.type === "foreach" ? await getLatestStepForNode(runId, node.id) : undefined;
    const reusableForeachStep =
      latestForeachStep && !FOREACH_TERMINAL_STEP_STATUSES.has(latestForeachStep.status)
        ? latestForeachStep
        : undefined;
    const stepId = reusableForeachStep?.id ?? crypto.randomUUID();
    if (!reusableForeachStep) {
      await createWorkflowRunStep({
        id: stepId,
        runId,
        nodeId: node.id,
        nodeType: node.type,
        input: redactSecretsForStorage(ctx, secretKeys),
        idempotencyKey,
      });
    }
    // Registered before the transaction commits, so no other walker can see
    // this `running` row without also seeing it owned.
    claimExecutingStep(stepId);
    const fence = { retryCount: reusableForeachStep?.retryCount ?? 0 };
    return { existingStep, stepId, fence, deduped: false };
  };
  // A claim whose transaction fails gives its mark back (claimExecutingStep).
  const dedup = await getStorage().transaction(claimStep);

  if ("halted" in dedup) return { outcome: "completed", successors: [] };
  if ("current" in dedup && dedup.current) {
    // The walker that owns the step routes its successors and finalizes the
    // run; this one must not route them again.
    if (dedup.current.status !== "completed") return { outcome: "waiting", successors: [] };
    ctx[node.id] = dedup.current.output;
    return { outcome: "completed", successors: [] };
  }

  if (dedup.deduped && dedup.existingStep) {
    if (dedup.existingStep.status === "completed") {
      // Inject stored output into context
      ctx[node.id] = dedup.existingStep.output;
      const successors = getSuccessors(def, node.id, dedup.existingStep.nextPort);
      return { outcome: "completed", successors };
    }
    // Step already exists and is waiting for async completion (e.g., agent-task).
    // Don't create a duplicate — just report as waiting.
    return { outcome: "waiting", successors: [] };
  }
  const attemptStartedAt = new Date().toISOString();
  const scriptRun: ScriptRunCapture = {};
  try {
    return await runClaimedStep(
      def,
      runId,
      ctx,
      node,
      registry,
      dedup.existingStep,
      dedup.stepId,
      dedup.fence,
      workflowId,
      options,
      node.type === "swarm-script" ? scriptRun : undefined,
    );
  } catch (err) {
    if (await failRunOnUnreadableReplay(runId, err, dedup.stepId)) {
      return { outcome: "failed", successors: [] };
    }
    // A write that threw (a checkpoint the database refused) left the step
    // `running`. Recovery reads that as a crash orphan and runs the node again
    // in a new step, every sweep, so settle it here. The fence makes this a
    // no-op for a step the throwing path already settled.
    const errorMsg = err instanceof Error ? err.message : String(err);
    const settled = await checkpointStepFailure(runId, dedup.stepId, errorMsg, 0, undefined, {
      fence: dedup.fence,
    }).catch(() => undefined);
    if (settled && !settled.stale) {
      console.error(`[workflow] Step ${node.id} of run ${runId} threw: ${scrubSecrets(errorMsg)}`);
    }
    throw err;
  } finally {
    executingSteps.delete(dedup.stepId);
    // After the step settled and persisted, outside its deadline: the history
    // row reads the stored outcome and never changes it.
    if (node.type === "swarm-script") {
      await recordSettledScriptStep({
        runId,
        stepId: dedup.stepId,
        config: node.config,
        capture: scriptRun,
        startedAt: attemptStartedAt,
        requestedByUserId: options.requestedByUserId,
      });
    }
  }
}

/**
 * Steps 3-10 of executeStep, for a step row this call claimed. Every result
 * write is fenced on the claim: once a cancel, a newer attempt or another
 * settle moved the row, this execution writes nothing and routes nothing.
 */
async function runClaimedStep(
  def: WorkflowDefinition,
  runId: string,
  ctx: Record<string, unknown>,
  node: WorkflowNode,
  registry: ExecutorRegistry,
  existingStep: WorkflowRunStep | null | undefined,
  stepId: string,
  fence: StepFence,
  workflowId?: string,
  options: WorkflowExecutionOptions = {},
  scriptRun?: ScriptRunCapture,
): Promise<StepResult> {
  const stale: StepResult = { outcome: "failed", successors: [] };
  // 3. Get executor
  const executor = registry.get(node.type);

  // 3a. A system-one-decision node retries transient transport errors itself (config.maxRetries).
  // Engine retries are not status-aware, so a policy here would re-send rejected
  // requests and multiply paid attempts. Fail before any request is built.
  const systemOneRetryProblems = systemOneRetryViolations(node);
  if (systemOneRetryProblems.length > 0) {
    await checkpointStepFailure(runId, stepId, systemOneRetryProblems.join("; "), 0, undefined, {
      fence,
    });
    return { outcome: "failed", successors: [] };
  }

  // 3b. Build local interpolation context from explicit inputs mapping
  const interpolationCtx = buildNodeInterpolationCtx(node, ctx);

  // 3c. Validate resolved inputs against inputSchema if defined
  if (node.inputSchema) {
    const inputErrors = validateJsonSchema(
      node.inputSchema as Record<string, unknown>,
      interpolationCtx,
    );
    if (inputErrors.length > 0) {
      const errorMsg = `Input schema validation failed: ${inputErrors.join("; ")}`;
      const { stale: lost } = await checkpointStepFailure(runId, stepId, errorMsg, 0, undefined, {
        fence,
      });
      if (lost) return stale;
      throw new Error(errorMsg);
    }
  }

  // 4. Deep-interpolate config using local context (not global ctx)
  const {
    value: interpolatedValue,
    unresolved,
    scriptBodyUnresolved,
    strictUnresolved,
  } = interpolateNodeConfig(node, interpolationCtx);
  const interpolatedConfig = interpolatedValue as Record<string, unknown>;
  const executionCtx: Record<string, unknown> = { ...ctx, ...interpolationCtx };

  if (scriptBodyUnresolved && scriptBodyUnresolved.length > 0) {
    const errorMsg = scriptBodyInterpolationError(node.id, scriptBodyUnresolved, node.type);
    await checkpointStepFailure(runId, stepId, errorMsg, 0, undefined, { fence });
    return { outcome: "failed", successors: [] };
  }

  // A paid, non-idempotent call must not go out with a blanked field.
  if (strictUnresolved && strictUnresolved.length > 0) {
    await checkpointStepFailure(
      runId,
      stepId,
      systemOneUnresolvedError(node.id, strictUnresolved, node.type),
      0,
      undefined,
      { fence },
    );
    return { outcome: "failed", successors: [] };
  }

  if (unresolved.length > 0) {
    console.warn(
      `[workflow] Step ${node.id}: unresolved interpolation tokens: ${unresolved.join(", ")}`,
    );
    await updateWorkflowRunStep(stepId, {
      diagnostics: JSON.stringify({ unresolvedTokens: unresolved }),
    });
  }

  // 5. Execute with timeout
  const meta = {
    runId,
    stepId,
    nodeId: node.id,
    workflowId: workflowId || "",
    dryRun: false,
    requestedByUserId: options.requestedByUserId,
    inputCtx: interpolationCtx,
    scriptRun,
  };

  let result: Awaited<ReturnType<typeof executor.run>>;
  try {
    result = await runWithNodeDeadline(node, executor, {
      config: interpolatedConfig,
      context: executionCtx,
      meta,
    });
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);

    // Apply retry policy if configured
    const retryPolicy = node.retry || executor.retryPolicy;
    const currentRetryCount = existingStep?.retryCount || 0;
    const { shouldRetry, stale: lost } = await checkpointStepFailure(
      runId,
      stepId,
      errorMsg,
      currentRetryCount,
      retryPolicy,
      { fence },
    );

    if (lost) return stale;
    if (!shouldRetry) {
      throw err; // Will be caught by walkGraph
    }
    // Retry will be handled by the retry poller
    return { outcome: "completed", successors: [] };
  }

  // 6. Handle result
  if (result.status === "failed") {
    // A failure the executor marks non-retryable skips the policy here as on
    // every other path that settles the same outcome.
    const retryPolicy = result.retryable === false ? undefined : node.retry || executor.retryPolicy;
    const currentRetryCount = existingStep?.retryCount || 0;
    // Output is persisted for observability even on failure (e.g. script
    // nodes keep {exitCode, stdout, stderr}), in the same fenced write.
    const { shouldRetry, stale: lost } = await checkpointStepFailure(
      runId,
      stepId,
      result.error || "Executor returned failed status",
      currentRetryCount,
      retryPolicy,
      { fence, output: result.output },
    );
    if (lost) return stale;

    if (!shouldRetry) {
      throw new Error(result.error || "Step execution failed");
    }
    return { outcome: "completed", successors: [] }; // Retry handled by poller
  }

  // Check for async result
  if ("async" in result && (result as AsyncExecutorResult).async) {
    if ((result as AsyncExecutorResult).waitFor === FOREACH_ITEMS_WAIT_FOR) {
      // The foreach executor materialized its children; park the parent and
      // start them. Instant bodies run here, each against its own budget, and
      // can close the join before the drive returns.
      const drive = await parkAndDriveForeach({
        runId,
        stepId,
        parentNodeId: node.id,
        ctx,
        registry,
      });
      // This walk's own hold covers the successors it routes next.
      drive.successorDebt?.release();
      if (drive.joined) return { outcome: "completed", successors: drive.successors };
      return { outcome: drive.parked ? "waiting" : "completed", successors: [] };
    }
    const waiting = await checkpointStepWaiting(runId, stepId, ctx);
    // A child run that finished before the step parked had its event dropped.
    if (waiting && (result as AsyncExecutorResult).waitFor === "workflow.child.finished") {
      const { resumeFromChildRun } = await import("./resume");
      await resumeFromChildRun(stepId, registry);
    }
    return { outcome: waiting ? "waiting" : "completed", successors: [] };
  }

  // 6b. Validate output against node-level outputSchema if defined
  const outputSchemaError = validateOutputSchema(node, result);
  if (outputSchemaError) {
    const { stale: lost } = await checkpointStepFailure(
      runId,
      stepId,
      outputSchemaError,
      0,
      undefined,
      {
        fence,
      },
    );
    if (lost) return stale;
    throw new Error(outputSchemaError);
  }

  // 7. Run validation if configured
  let validationResult: ValidationRunResult | undefined;
  if (node.validation) {
    validationResult = await runStepValidation(registry, node, result.output, executionCtx, meta);

    if (validationResult.outcome === "halt") {
      const errorMsg = "Validation failed (mustPass)";
      await checkpointStepFailure(runId, stepId, errorMsg, 0, undefined, {
        markRunFailed: false,
        fence,
      });
      return { outcome: "failed", successors: [] };
    }

    if (validationResult.outcome === "retry") {
      // Bug 7 fix: Append validation context to history array instead of overwriting
      if (validationResult.retryContext) {
        const historyKey = `${node.id}_validations`;
        const existing = (ctx[historyKey] as unknown[]) || [];
        ctx[historyKey] = [...existing, validationResult.retryContext];
      }
      const retryPolicy = node.validation.retry || node.retry;
      const currentRetryCount = existingStep?.retryCount || 0;
      const { stale: lost } = await checkpointStepFailure(
        runId,
        stepId,
        "Validation failed, retrying",
        currentRetryCount,
        retryPolicy,
        { fence },
      );
      if (lost) return stale;
      return { outcome: "completed", successors: [] }; // Retry handled by poller
    }
  }

  // 8. Set nextPort from validation result for record-based routing
  // When validation determines pass/fail and the node uses port-based `next`,
  // route to the correct port instead of activating all ports. An executor port
  // that `next` does not declare (script's "success" vs `{ pass, fail }`) is
  // overridden too, otherwise the branch would dead-end.
  result.nextPort = resolveValidationPort(node.next, result.nextPort, validationResult?.passed);

  // 9. Checkpoint success
  if (!(await checkpointStep(runId, stepId, node.id, result, ctx, { fence }))) return stale;

  // 10. Determine successors based on nextPort
  // If executor returned a specific port, use it. Otherwise, get all successors
  // (fan-out behavior for non-branching nodes with record-based `next`).
  const successors = getSuccessors(def, node.id, result.nextPort);
  return { outcome: "completed", successors };
}

// ─── Ready Node Detection ──────────────────────────────────

/**
 * Find nodes that are ready to execute (used for recovery/resume).
 * A node is ready when all its predecessors (nodes that reference it via `next`)
 * have been completed.
 *
 * When `activeEdges` is provided, only predecessors with an active edge to the
 * node are considered (prevents deadlocks on conditional branches where some
 * predecessors were never executed).
 */
export function findReadyNodes(
  def: WorkflowDefinition,
  completedNodeIds: Set<string>,
  activeEdges?: Set<string>,
): WorkflowNode[] {
  // Build predecessor map: nodeId -> set of nodes that must complete before it
  const predecessors = new Map<string, Set<string>>();
  for (const node of def.nodes) {
    if (!predecessors.has(node.id)) {
      predecessors.set(node.id, new Set());
    }
  }

  for (const node of def.nodes) {
    if (!node.next) continue;
    for (const target of getNextTargets(node.next)) {
      if (!predecessors.has(target)) {
        predecessors.set(target, new Set());
      }
      predecessors.get(target)!.add(node.id);
    }
  }

  // A node is ready if:
  // 1. It hasn't been completed yet (for non-loop discovery)
  // 2. All its relevant predecessors are completed
  // Note: Loop targets bypass findReadyNodes — they are passed directly
  // as startNodes to walkGraph via port-based routing.
  return def.nodes.filter((node) => {
    if (completedNodeIds.has(node.id)) return false;
    const preds = predecessors.get(node.id);
    if (!preds || preds.size === 0) return true; // Entry node

    if (activeEdges) {
      // Only consider predecessors with active edges to this node
      const activePreds = [...preds].filter((predId) => activeEdges.has(`${predId}→${node.id}`));
      // If no active edges point here, the node is not reachable yet
      if (activePreds.length === 0) return false;
      return activePreds.every((pred) => completedNodeIds.has(pred));
    }

    // Fallback: structural predecessors (backward compat)
    for (const pred of preds) {
      if (!completedNodeIds.has(pred)) return false;
    }
    return true;
  });
}

/**
 * Build a node's interpolation context: the built-in sources plus its declared
 * `inputs` aliases resolved against the run context. This is THE dataflow
 * boundary for node config — every path that interpolates a node's config
 * (initial execution AND the retry poller) must resolve aliases through this,
 * or `{{alias}}` tokens silently resolve to empty strings on that path.
 */
export function buildNodeInterpolationCtx(
  node: Pick<WorkflowNode, "inputs">,
  ctx: Record<string, unknown>,
): Record<string, unknown> {
  const interpolationCtx: Record<string, unknown> = {};
  // Always include built-in sources
  if (ctx.trigger !== undefined) interpolationCtx.trigger = ctx.trigger;
  if (ctx.input !== undefined) interpolationCtx.input = ctx.input;
  if (ctx.workflow !== undefined) interpolationCtx.workflow = ctx.workflow;
  if (ctx.swarm !== undefined) interpolationCtx.swarm = ctx.swarm;
  if (ctx.run !== undefined) interpolationCtx.run = ctx.run;
  if (!node.inputs) return interpolationCtx;
  // Resolve declared inputs
  for (const [localName, sourcePath] of Object.entries(node.inputs)) {
    const keys = sourcePath.split(".");
    let value: unknown = ctx;
    for (const key of keys) {
      if (value == null || typeof value !== "object") {
        value = undefined;
        break;
      }
      value = (value as Record<string, unknown>)[key];
    }
    interpolationCtx[localName] = value;
  }
  return interpolationCtx;
}

/**
 * Context roots a `script` node's BODY may interpolate from. Everything here is
 * operator- or system-authored: `input` comes from the workflow definition
 * (resolving `secret.` / `${ENV}` refs), `workflow`/`run`/`swarm` are engine
 * metadata. Deliberately excluded: `trigger` (webhook payloads — attacker
 * controlled), upstream node outputs (`{{someNode.field}}` — LLM- or
 * script-generated text), and any declared `inputs` alias rooted at one of
 * those. See `buildScriptBodyCtx`.
 */
const SCRIPT_BODY_ALLOWED_SOURCES = new Set(["input", "workflow", "swarm", "run"]);

/**
 * Config field, per node type, whose string value is executable source and so
 * interpolates only from SCRIPT_BODY_ALLOWED_SOURCES. A wait filter is source
 * only in its string form; the object form is matched as data.
 */
const EXECUTABLE_SOURCE_FIELDS = new Map<string, string>([
  ["script", "script"],
  ["code-match", "code"],
  ["wait", "filter"],
]);

/**
 * Project `interpolationCtx` down to the sources a script body is allowed to
 * read. Aliases are classified by the ROOT of their declared source path, not
 * by their local name, so `inputs: { payload: "trigger.payload" }` is excluded
 * even though it is called `payload`, and a builtin name shadowed by an unsafe
 * alias (`inputs: { input: "trigger.body" }`) is excluded too.
 */
function buildScriptBodyCtx(
  node: Pick<WorkflowNode, "inputs">,
  interpolationCtx: Record<string, unknown>,
): Record<string, unknown> {
  const aliases = node.inputs ?? {};
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(interpolationCtx)) {
    const sourcePath = aliases[key];
    // A key with no declared alias is a builtin source and is judged by its own
    // name; an aliased key is judged by the root of what it points at.
    const root = sourcePath === undefined ? key : (sourcePath.split(".")[0] ?? "");
    if (SCRIPT_BODY_ALLOWED_SOURCES.has(root)) safe[key] = value;
  }
  return safe;
}

/** System One config fields whose whole-token references keep their JSON type. */
const SYSTEM_ONE_DATA_FIELDS = new Set(["state", "questions", "fields", "images"]);

export function interpolateNodeConfig(
  node: Pick<WorkflowNode, "type" | "config" | "inputs">,
  interpolationCtx: Record<string, unknown>,
): {
  value: unknown;
  unresolved: string[];
  scriptBodyUnresolved?: string[];
  /** Tokens that must resolve before dispatch; the caller fails the step when non-empty. */
  strictUnresolved?: string[];
} {
  if (isSystemOneNodeType(node.type)) {
    // `state` and the question / field specs (and extraction `images`) keep a
    // whole-token reference's JSON type (an object stays an object; string
    // interpolation would flatten it to JSON text). The resolved value is data,
    // never re-interpolated, so a literal `{{` inside a lead's text is not read as
    // another template. Every other field, and every unresolved token anywhere in
    // the config, is strict: no blank reaches the API.
    const rest: Record<string, unknown> = {};
    const dynamic: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node.config)) {
      if (SYSTEM_ONE_DATA_FIELDS.has(key)) dynamic[key] = value;
      else rest[key] = value;
    }
    const restResult = deepInterpolate(rest, interpolationCtx);
    const dynamicResult = deepInterpolate(dynamic, interpolationCtx, { preserveRawTokens: true });
    const unresolved = [...restResult.unresolved, ...dynamicResult.unresolved];
    return {
      value: {
        ...(restResult.value as Record<string, unknown>),
        ...(dynamicResult.value as Record<string, unknown>),
      },
      unresolved,
      strictUnresolved: unresolved,
    };
  }

  if (node.type === "foreach" && Object.hasOwn(node.config, "over")) {
    const { over, body, ...configWithoutOverAndBody } = node.config;
    const configResult = deepInterpolate(configWithoutOverAndBody, interpolationCtx);
    const overResult = deepInterpolate(over, interpolationCtx, { preserveRawTokens: true });

    return {
      value: {
        ...(configResult.value as Record<string, unknown>),
        over: overResult.value,
        // {{item.*}} and {{index}} do not exist until the foreach executor
        // materializes a child, so preserve the body for that per-item pass.
        body,
      },
      unresolved: [...configResult.unresolved, ...overResult.unresolved],
    };
  }

  if (node.type === "human-in-the-loop" && typeof node.config.questions === "string") {
    // Dynamic questions: an exact `{{token}}` injects the upstream array as-is
    // (string interpolation would JSON-stringify it). The resolved value is
    // display data, never re-interpolated; the executor validates it before
    // creating the approval card. Static question arrays keep the default path.
    const { questions, ...configWithoutQuestions } = node.config;
    const configResult = deepInterpolate(configWithoutQuestions, interpolationCtx);
    const questionsResult = deepInterpolate(questions, interpolationCtx, {
      preserveRawTokens: true,
    });
    return {
      value: {
        ...(configResult.value as Record<string, unknown>),
        questions: questionsResult.value,
      },
      unresolved: [...configResult.unresolved, ...questionsResult.unresolved],
    };
  }

  const sourceField = EXECUTABLE_SOURCE_FIELDS.get(node.type);
  if (sourceField !== undefined && typeof node.config[sourceField] === "string") {
    const { [sourceField]: script, ...configWithoutScript } = node.config;
    const restResult = deepInterpolate(configWithoutScript, interpolationCtx);

    // The interpolated script body is handed straight to `bash -c` / `bun -e` /
    // `python3 -c` (ScriptExecutor.runScript), and code-match code and string
    // wait filters run as JavaScript in the QuickJS predicate sandbox, so
    // string-substituting untrusted text into them is a direct code injection
    // vector. Restrict the source to an ALLOWLIST of operator/system-authored
    // sources rather than blocking
    // `trigger` alone: excluding only the literal `trigger` key would still let
    // a declared alias (`inputs: { payload: "trigger.payload" }` used as
    // `{{payload}}`) carry webhook data into the body, and upstream node outputs
    // (`{{someNode.stdout}}`) are LLM- or script-generated text with the same
    // problem. Dynamic per-run values must flow through args or env as data,
    // not be spliced into source text.
    // Preserve the original source when a body token cannot be resolved. The
    // caller fails the node before execution and reports the token explicitly;
    // returning partially blanked source here would recreate the silent-green
    // failure this guard is intended to prevent.
    const scriptResult = deepInterpolate(script, buildScriptBodyCtx(node, interpolationCtx));

    return {
      value: {
        ...(restResult.value as Record<string, unknown>),
        [sourceField]: scriptResult.unresolved.length > 0 ? script : scriptResult.value,
      },
      unresolved: [...restResult.unresolved, ...scriptResult.unresolved],
      scriptBodyUnresolved: scriptResult.unresolved,
    };
  }

  if (node.type !== "swarm-script" || !Object.hasOwn(node.config, "args")) {
    return deepInterpolate(node.config, interpolationCtx);
  }

  const { args, ...configWithoutArgs } = node.config;
  const configResult = deepInterpolate(configWithoutArgs, interpolationCtx);
  const argsResult = deepInterpolate(args, interpolationCtx, { preserveRawTokens: true });

  return {
    value: {
      ...(configResult.value as Record<string, unknown>),
      args: argsResult.value,
    },
    unresolved: [...configResult.unresolved, ...argsResult.unresolved],
  };
}

export function scriptBodyInterpolationError(
  nodeId: string,
  tokens: string[],
  nodeType = "script",
): string {
  const renderedTokens = [...new Set(tokens)].map((token) => `{{${token}}}`).join(", ");
  const field = EXECUTABLE_SOURCE_FIELDS.get(nodeType);
  if (nodeType !== "script" && field !== undefined) {
    return (
      `Executable source interpolation failed for node "${nodeId}" (config.${field}): unresolved or disallowed token(s): ${renderedTokens}. ` +
      "Executable source may interpolate only input, workflow, swarm, or run values. " +
      (nodeType === "wait"
        ? "Match trigger or upstream values with the object form of config.filter, whose values interpolate as data."
        : "Read trigger, alias, item, or upstream values at runtime from the function's input argument.")
    );
  }
  return (
    `Script body interpolation failed for node "${nodeId}": unresolved or disallowed token(s): ${renderedTokens}. ` +
    "Executable source may interpolate only input, workflow, swarm, or run values. " +
    "Pass dynamic trigger or upstream values through config.args and read them from argv. " +
    "Inline script nodes also support config.env for environment variables."
  );
}
