import {
  getRetryableSteps,
  getWorkflowRun,
  getWorkflowRunStepsByRunId,
  updateWorkflowRun,
} from "../be/db";
import { disarmWorkflowTreeRetries, getRunLineageBlock } from "../be/db/workflow-runs";
import { getStorage } from "../be/storage";
import { recordWorkflowStep } from "../telemetry-activity";
import type { RetryPolicy, ScriptRunCapture, WorkflowDefinition } from "../types";
import {
  adoptStoredContext,
  checkpointStep,
  checkpointStepFailure,
  checkpointStepWaiting,
} from "./checkpoint";
import { resolveValidationPort } from "./definition";
import {
  failRunOnUnreadableReplay,
  holdWorkflowRun,
  isStepExecuting,
  scriptBodyInterpolationError,
  settledRunOutcome,
  walkGraph,
} from "./engine";
import type { AsyncExecutorResult } from "./executors/base";
import type { ExecutorRegistry } from "./executors/registry";
import { FOREACH_ITEMS_WAIT_FOR, parkAndDriveForeach, runForeachDrive } from "./foreach-driver";
import { resolveForeachParent } from "./foreach-join";
import { getSecretInputKeys } from "./input";
import { runWithNodeDeadline } from "./node-timeout";
import { getRenderedRunWorkflow } from "./run-definition";
import { recordSettledScriptStep, type ScriptStepAttempt } from "./script-step-runs";
import { rebuildNodeExecutionInput } from "./step-input";
import { claimAndOweWalk, hasOwedSuccessors, type SuccessorWalkDebt } from "./successor-routing";
import { getResumeSuccessors } from "./task-step-routing";
import { runStepValidation, validateOutputSchema, validationStepError } from "./validation";

let pollerTimeout: ReturnType<typeof setTimeout> | null = null;
/** Bumped by every stop, so a tick in flight can tell that its poller was stopped. */
let pollerGeneration = 0;

/**
 * Start the retry poller.
 *
 * Uses setTimeout chaining (not setInterval) to prevent overlap —
 * the next tick is scheduled only after the current one completes.
 */
export function startRetryPoller(registry: ExecutorRegistry, intervalMs = 5000): void {
  if (pollerTimeout !== null) return; // Already running
  const generation = pollerGeneration;

  async function poll(): Promise<void> {
    try {
      const retryableSteps = await getRetryableSteps();

      for (const step of retryableSteps) {
        let release: (() => void) | undefined;
        let successorDebt: SuccessorWalkDebt | undefined;
        let scriptAttempt: ScriptStepAttempt | undefined;
        try {
          const run = await getWorkflowRun(step.runId);
          if (!run) continue;

          const workflow = await getRenderedRunWorkflow(run);
          if (!workflow) continue;

          // A foreach child goes back to its fan-out's queue: the driver
          // rebuilds the per-item config and starts it under the concurrency
          // cap, and the item settles into the join like any other.
          const foreachParent = resolveForeachParent(workflow.definition, step.nodeId);
          if (foreachParent) {
            if (!(await claimRetry(run.id, step.id, { requeueForeachChild: true }))) continue;
            console.log(
              `[workflows] Retrying foreach item ${step.nodeId} (attempt ${step.retryCount}) for run ${step.runId}`,
            );
            await runForeachDrive(run.id, foreachParent.id, registry);
            continue;
          }

          // Find the node definition for this step
          const node = workflow.definition.nodes.find((n) => n.id === step.nodeId);
          if (!node) continue;

          // Reserve the step before the claim can publish a running row.
          // A sibling walk would otherwise treat the retry as a crash orphan.
          if (isStepExecuting(step.id)) continue;
          release = holdWorkflowRun(run.id, step.id);

          // Claim the retry and revive the run in one transaction. The row and
          // the run were read outside it: a cancel committing in between must
          // win, or the step re-executes inside a cancelled run.
          if (!(await claimRetry(run.id, step.id))) continue;
          console.log(
            `[workflows] Retrying step ${step.nodeId} (attempt ${step.retryCount}) for run ${step.runId}`,
          );
          // The committed claim starts a new attempt of the same row: count it as
          // a workflow step, as a first run is counted at its step insert.
          recordWorkflowStep(node.type);
          // Every result write below is fenced on this claim, so a cancel or
          // another settle that commits while the executor runs wins.
          const fence = { retryCount: step.retryCount };

          // Rebuild `run.id`, upstream outputs and the node's declared-inputs
          // context the way the original execution saw them. Without the alias
          // context a retried foreach with `over: "{{items}}"` burns all its
          // retries on schema rejections without ever re-dispatching.
          const {
            ctx,
            inputCtx,
            config: interpolatedConfig,
            scriptBodyUnresolved,
          } = await rebuildNodeExecutionInput(workflow.definition, run, node, registry);
          if (scriptBodyUnresolved && scriptBodyUnresolved.length > 0) {
            await checkpointStepFailure(
              run.id,
              step.id,
              scriptBodyInterpolationError(node.id, scriptBodyUnresolved, node.type),
              step.retryCount,
              undefined,
              { fence },
            );
            continue;
          }

          // Get executor and re-run
          const executor = registry.get(node.type);
          // As on the first attempt, aliases shadow run-context keys for this
          // node and its validator. Only the run context is checkpointed.
          const executionCtx = { ...ctx, ...inputCtx };
          const meta = {
            runId: run.id,
            stepId: step.id,
            nodeId: step.nodeId,
            workflowId: workflow.id,
            dryRun: false,
            requestedByUserId: run.createdBy,
            inputCtx,
            scriptRun: node.type === "swarm-script" ? ({} as ScriptRunCapture) : undefined,
            // This poller is serial: a retried node never waits for an extension's run slot.
            noRunSlotWait: true,
          };

          if (meta.scriptRun) {
            scriptAttempt = {
              runId: run.id,
              stepId: step.id,
              config: interpolatedConfig,
              capture: meta.scriptRun,
              startedAt: new Date().toISOString(),
              requestedByUserId: run.createdBy,
            };
          }
          try {
            const result = await runWithNodeDeadline(node, executor, {
              config: interpolatedConfig,
              context: executionCtx,
              meta,
            });

            if (result.status === "failed") {
              // Re-failed — use the EXISTING retryCount from the step.
              // checkpointStepFailure handles marking run as failed if no retries left,
              // or setting nextRetryAt for the next poll cycle. A non-retryable
              // failure skips the policy, as in executeStep.
              const retryPolicy =
                result.retryable === false ? undefined : node.retry || executor.retryPolicy;
              await checkpointStepFailure(
                run.id,
                step.id,
                result.error || "Retry failed",
                step.retryCount,
                retryPolicy,
                { fence, output: result.output },
              );
            } else if (
              "async" in result &&
              (result as AsyncExecutorResult).async &&
              (result as AsyncExecutorResult).waitFor === FOREACH_ITEMS_WAIT_FOR
            ) {
              // A retried foreach materialized its children: park it and start
              // them, as executeStep does. An all-inline fan-out can close its
              // join inside the drive; route the successors here then.
              const drive = await parkAndDriveForeach({
                runId: run.id,
                stepId: step.id,
                parentNodeId: node.id,
                ctx,
                registry,
              });
              if (!drive.joined) continue;
              if (drive.successors.length > 0) {
                await walkGraph(
                  workflow.definition,
                  run.id,
                  ctx,
                  drive.successors,
                  registry,
                  workflow.id,
                  undefined,
                  { successorDebt: drive.successorDebt },
                );
              } else {
                await completeRunIfSettled(workflow.definition, run.id, ctx);
              }
            } else if ("async" in result && (result as AsyncExecutorResult).async) {
              // An async executor (agent-task, foreach) re-dispatched its work —
              // the step is waiting on task events again, exactly like the
              // executeStep async path. Checkpointing the async marker as a
              // completed output would route successors while the re-dispatched
              // work is still running, and the eventual completion/join would
              // find the parent already advanced.
              const waiting = await checkpointStepWaiting(run.id, step.id, ctx);
              if (!waiting) continue;
              // As in executeStep: a child run that finished before the step
              // parked had its event dropped.
              if ((result as AsyncExecutorResult).waitFor === "workflow.child.finished") {
                const { resumeFromChildRun } = await import("./resume");
                await resumeFromChildRun(step.id, registry);
              }
            } else {
              const outputSchemaError = validateOutputSchema(node, result);
              if (outputSchemaError) {
                await checkpointStepFailure(
                  run.id,
                  step.id,
                  outputSchemaError,
                  step.retryCount,
                  undefined,
                  { fence },
                );
                continue;
              }

              // Re-run validation if configured before checkpointing.
              let validationPassed: boolean | undefined;
              if (node.validation) {
                const validationResult = await runStepValidation(
                  registry,
                  node,
                  result.output,
                  executionCtx,
                  meta,
                );

                if (validationResult.outcome === "halt") {
                  await checkpointStepFailure(
                    run.id,
                    step.id,
                    validationStepError(validationResult),
                    step.retryCount,
                    undefined,
                    { fence },
                  );
                  continue;
                }

                if (validationResult.outcome === "retry") {
                  // Append validation context to history
                  if (validationResult.retryContext) {
                    const historyKey = `${node.id}_validations`;
                    const existing = (ctx[historyKey] as unknown[]) || [];
                    ctx[historyKey] = [...existing, validationResult.retryContext];
                  }
                  const retryPolicy = node.validation.retry || node.retry;
                  await checkpointStepFailure(
                    run.id,
                    step.id,
                    validationStepError(validationResult),
                    step.retryCount,
                    retryPolicy,
                    { fence },
                  );
                  continue;
                }
                validationPassed = validationResult.passed;
              }

              // Same port rule as executeStep step 8, so a retried script node
              // with `next: { pass, fail }` does not dead-end on "success".
              result.nextPort = resolveValidationPort(node.next, result.nextPort, validationPassed);

              // A sibling may have parked the run while the retry was queued.
              // Revive it and reserve the walk in the same fenced checkpoint.
              const route = await claimAndOweWalk(run.id, async () => {
                const nextCtx = { ...ctx };
                const claimed = await checkpointStep(
                  run.id,
                  step.id,
                  step.nodeId,
                  result,
                  nextCtx,
                  { fence },
                );
                const successors =
                  claimed && node.next
                    ? await getResumeSuccessors(
                        workflow.definition,
                        run.id,
                        step.nodeId,
                        result.nextPort,
                      )
                    : [];
                if (successors.length) await updateWorkflowRun(run.id, { status: "running" });
                return { claimed, runFailed: false, successors, ctx: nextCtx };
              });
              if (!route.claimed) continue;
              successorDebt = route.successorDebt;

              // Record the attempt before walking on: the walk can run for long.
              if (scriptAttempt) await recordSettledScriptStep(scriptAttempt);
              scriptAttempt = undefined;
              if (route.successors.length) {
                await walkGraph(
                  workflow.definition,
                  run.id,
                  route.ctx,
                  route.successors,
                  registry,
                  workflow.id,
                  getSecretInputKeys(workflow.input),
                  { successorDebt },
                );
              } else {
                await completeRunIfSettled(workflow.definition, run.id, route.ctx);
              }
            }
          } catch (err) {
            // Execution threw — treat as failure
            if (await failRunOnUnreadableReplay(run.id, err, step.id)) continue;
            const errorMsg = err instanceof Error ? err.message : String(err);
            const retryPolicy = node.retry || executor.retryPolicy;
            await checkpointStepFailure(run.id, step.id, errorMsg, step.retryCount, retryPolicy, {
              fence,
            });
          }
        } catch (err) {
          if (await failRunOnUnreadableReplay(step.runId, err, step.id)) continue;
          console.error(`[workflows] Retry failed for step ${step.id}:`, err);
        } finally {
          // Also release if recording the attempt or handing off to the walk threw.
          successorDebt?.release();
          // Every other settle of a swarm-script attempt, after its write.
          if (scriptAttempt) await recordSettledScriptStep(scriptAttempt);
          release?.();
        }
      }
    } catch (err) {
      console.error("[workflows] Retry poller error:", err);
    }

    // Schedule next tick after completion, unless the poller was stopped mid-tick
    if (generation === pollerGeneration) pollerTimeout = setTimeout(poll, intervalMs);
  }

  // Start the first tick
  pollerTimeout = setTimeout(poll, intervalMs);
}

/**
 * Flip a retry-pending step to `running` only while it is still retry-pending
 * and its run is live, and revive a run failed by this step.
 *
 * `requeueForeachChild` flips a foreach child to `pending` instead, for the
 * driver to claim, and clears the cut's error: the join reads `error` on a
 * completed child as a failed item, so a stale one would count the retry's
 * success as a failure.
 *
 * A queued child never fails its run. Preserve recovery of an older run
 * marked failed for its sole retryable step, but never undo a terminal
 * failure from a sibling or the run itself (such as the step limit).
 *
 * A run inside a cancelled tree is never revived: its queued retry is dropped.
 */
async function claimRetry(
  runId: string,
  stepId: string,
  options: { requeueForeachChild?: boolean } = {},
): Promise<boolean> {
  return getStorage().transaction(async () => {
    const run = await getWorkflowRun(runId);
    if (!run || !RETRYABLE_RUN_STATUSES.has(run.status)) return false;
    if (await getRunLineageBlock(runId)) {
      await disarmWorkflowTreeRetries([runId], new Date().toISOString());
      return false;
    }
    if (
      run.status === "failed" &&
      (options.requeueForeachChild ||
        run.error != null ||
        run.finishedAt != null ||
        !(await isOnlyFailedStep(runId, stepId)))
    ) {
      await getStorage().repos.workflows.dropStepRetry(runId, stepId, new Date().toISOString());
      return false;
    }
    const claimed = await getStorage().repos.workflows.claimStepRetry(
      runId,
      stepId,
      options.requeueForeachChild === true,
    );
    if (!claimed) return false;
    if (run.status === "failed") {
      await updateWorkflowRun(runId, { status: "running", error: undefined });
    }
    return true;
  });
}

async function isOnlyFailedStep(runId: string, stepId: string): Promise<boolean> {
  // A run retry leaves earlier failed attempts in the step history.
  const steps = await getStorage().repos.workflows.listStepsSlim(runId);
  const latest = new Map(steps.map((step) => [step.nodeId, step]));
  const failed = [...latest.values()].filter((step) => step.status === "failed");
  return failed.length === 1 && failed[0]?.id === stepId;
}

/**
 * A retried leaf succeeded. Complete the run only if it is still live and no
 * other step is running, waiting, or pending a retry — the same rule as the
 * walkGraph finalizer.
 */
async function completeRunIfSettled(
  def: WorkflowDefinition,
  runId: string,
  ctx: Record<string, unknown>,
): Promise<void> {
  await getStorage().transaction(async () => {
    const run = await getWorkflowRun(runId);
    if (!run || (run.status !== "running" && run.status !== "waiting")) return;
    if (await getRunLineageBlock(runId)) return;
    const steps = await getWorkflowRunStepsByRunId(runId);
    const live = steps.some(
      (s) =>
        s.status === "running" ||
        s.status === "waiting" ||
        (s.status === "failed" && s.nextRetryAt != null),
    );
    if (live || hasOwedSuccessors(runId)) return;
    await adoptStoredContext(runId, ctx);
    await updateWorkflowRun(runId, {
      ...settledRunOutcome(def, steps),
      context: ctx,
      finishedAt: new Date().toISOString(),
    });
  });
}

const RETRYABLE_RUN_STATUSES = new Set(["running", "waiting", "failed"]);

/**
 * Stop the retry poller (for clean shutdown).
 */
export function stopRetryPoller(): void {
  pollerGeneration++;
  if (pollerTimeout !== null) {
    clearTimeout(pollerTimeout);
    pollerTimeout = null;
  }
}

/**
 * Calculate retry delay based on policy and attempt number.
 */
export function calculateDelay(policy: RetryPolicy, attempt: number): number {
  let delay: number;

  switch (policy.strategy) {
    case "exponential": {
      // Exponential with full jitter
      const base = policy.baseDelayMs * 2 ** attempt;
      delay = Math.random() * Math.min(base, policy.maxDelayMs);
      break;
    }
    case "linear":
      delay = policy.baseDelayMs * (attempt + 1);
      break;
    case "static":
      delay = policy.baseDelayMs;
      break;
    default:
      delay = policy.baseDelayMs;
  }

  return Math.min(delay, policy.maxDelayMs);
}
