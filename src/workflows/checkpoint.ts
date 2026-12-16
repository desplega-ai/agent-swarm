import { getWorkflowRun, updateWorkflowRun, updateWorkflowRunStep } from "../be/db";
import { getChildWorkflowRunId, getRunLineageBlock } from "../be/db/workflow-runs";
import { getStorage } from "../be/storage";
import type { RetryPolicy, WorkflowRunStep } from "../types";

/**
 * The execution a checkpoint belongs to: the step attempt (`retryCount`) that
 * claimed the row. A fenced checkpoint writes only while that attempt still
 * owns the row: the step is `running` with that `retryCount` in a `running` or
 * `waiting` run with no cancelled ancestor. A cancel, a newer attempt or
 * another settle that committed meanwhile wins, and the stale execution
 * writes nothing.
 */
export type StepFence = { retryCount: number };

async function holdsFence(runId: string, stepId: string, fence: StepFence): Promise<boolean> {
  const held = await getStorage().repos.workflows.holdsStepFence(runId, stepId, fence.retryCount);
  return held && (await getRunLineageBlock(runId)) == null;
}

/**
 * Fold the stored run context into this walker's copy, inside the caller's
 * transaction and before it writes `context: ctx`. Each walker writes the
 * whole context from its own copy, so a key another walker stored meanwhile
 * would otherwise be dropped. The walker's own value wins on a shared key.
 */
export async function adoptStoredContext(
  runId: string,
  ctx: Record<string, unknown>,
): Promise<void> {
  const stored = (await getWorkflowRun(runId))?.context as Record<string, unknown> | undefined;
  for (const key in stored) {
    if (!(key in ctx)) ctx[key] = stored[key];
  }
}

/**
 * Checkpoint a successful step — atomic DB write of step result + run context.
 * Returns false, writing nothing, when `fence` no longer holds.
 */
export async function checkpointStep(
  runId: string,
  stepId: string,
  nodeId: string,
  result: { output?: unknown; nextPort?: string },
  ctx: Record<string, unknown>,
  options: { fence?: StepFence } = {},
): Promise<boolean> {
  // The context is built on a copy and adopted after commit: a replayed attempt
  // (decision D6) must re-read the stored context, not keep the first read.
  const committed = await getStorage().transaction(async () => {
    if (options.fence && !(await holdsFence(runId, stepId, options.fence))) return null;
    await updateWorkflowRunStep(stepId, {
      status: "completed",
      output: result.output,
      nextPort: result.nextPort,
      finishedAt: new Date().toISOString(),
    });

    // Merge step output into run context
    const next = { ...ctx };
    await adoptStoredContext(runId, next);
    next[nodeId] = result.output;
    await updateWorkflowRun(runId, {
      context: next,
    });
    return next;
  });
  if (!committed) return false;
  Object.assign(ctx, committed);
  return true;
}

/**
 * Checkpoint a step failure — marks step failed, calculates retry if applicable.
 * With `fence`, a stale execution writes nothing and gets `stale: true`.
 * `output` is kept on the failed step for observability, in the same write.
 */
export async function checkpointStepFailure(
  runId: string,
  stepId: string,
  error: string,
  retryCount: number,
  retryPolicy?: RetryPolicy,
  options?: { markRunFailed?: boolean; fence?: StepFence; output?: unknown },
): Promise<{ shouldRetry: boolean; stale?: true }> {
  const now = new Date().toISOString();

  return getStorage().transaction(async () => {
    if (options?.fence && !(await holdsFence(runId, stepId, options.fence))) {
      return { shouldRetry: false, stale: true as const };
    }

    if (retryPolicy && retryCount < retryPolicy.maxRetries) {
      const delay = calculateBackoff(retryPolicy, retryCount);
      const nextRetryAt = new Date(Date.now() + delay).toISOString();

      await updateWorkflowRunStep(stepId, {
        status: "failed",
        error,
        output: options?.output,
        retryCount: retryCount + 1,
        maxRetries: retryPolicy.maxRetries,
        nextRetryAt,
      });

      return { shouldRetry: true };
    }

    // No retries left — mark step failed, and optionally the run too
    // Clear nextRetryAt so the poller stops picking this step up
    await updateWorkflowRunStep(stepId, {
      status: "failed",
      error,
      output: options?.output,
      finishedAt: now,
      nextRetryAt: null,
    });

    const markRunFailed = options?.markRunFailed ?? true;
    if (markRunFailed) {
      // A cancel or finalization that committed while the step ran wins.
      const run = await getWorkflowRun(runId);
      if (run?.status === "running" || run?.status === "waiting") {
        await updateWorkflowRun(runId, {
          status: "failed",
          error: `Step failed: ${error}`,
          finishedAt: now,
        });
      }
    }

    return { shouldRetry: false };
  });
}

/**
 * Checkpoint a step entering waiting state (async executor).
 *
 * `keepRunStatus` parks the step and persists the context but leaves the run
 * `running`: a foreach parent parks before its driver starts the children, and
 * the run must not read as `waiting` until they are dispatched.
 */
export async function checkpointStepWaiting(
  runId: string,
  stepId: string,
  ctx: Record<string, unknown>,
  options: { keepRunStatus?: boolean } = {},
): Promise<boolean> {
  return getStorage().transaction(async () => {
    if (await getRunLineageBlock(runId)) return false;
    const parked = await getStorage().repos.workflows.parkRunningStep(runId, stepId);
    if (!parked) return false;

    await adoptStoredContext(runId, ctx);
    await updateWorkflowRun(
      runId,
      options.keepRunStatus ? { context: ctx } : { status: "waiting", context: ctx },
    );
    return true;
  });
}

/**
 * Calculate backoff delay based on retry policy and current attempt.
 */
function calculateBackoff(policy: RetryPolicy, attempt: number): number {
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

/** True for a step that `checkpointStepPrincipalPause` parked before its executor ran. */
export function awaitsPrincipalReview(step: Pick<WorkflowRunStep, "diagnostics">): boolean {
  try {
    return JSON.parse(step.diagnostics ?? "null")?.principalReviewRequired === true;
  } catch {
    return false;
  }
}

/** Keep uncertain legacy identities inert without failing their historical run. */
export async function checkpointStepPrincipalPause(
  runId: string,
  stepId: string,
  error: string,
  fence: StepFence,
): Promise<void> {
  await getStorage().transaction(async () => {
    if (!(await holdsFence(runId, stepId, fence))) return;
    // Recovery can pause an attempt after it started its child.
    // The end or deletion of that child still settles the step.
    const childStarted = (await getChildWorkflowRunId(stepId, fence.retryCount)) !== null;
    await updateWorkflowRunStep(stepId, {
      status: "waiting",
      error,
      ...(childStarted ? {} : { diagnostics: JSON.stringify({ principalReviewRequired: true }) }),
    });
    await updateWorkflowRun(runId, { status: "waiting", error });
  });
}
