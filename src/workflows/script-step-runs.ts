import {
  getRunWorkflow,
  getWorkflowRun,
  getWorkflowRunStep,
  recordInlineScriptRun,
} from "../be/db";
import { extensionActorId } from "../extensions/principal";
import type { ScriptRunCapture } from "../types";
import { scrubSecrets } from "../utils/secret-scrubber";
import { resolveWorkflowRunPrincipal } from "./run-principal";

/**
 * A thin `script_runs` row per settled swarm-script attempt, so scripts run by
 * workflows show up in the Script runs list. Status, timing and error only:
 * args and output stay on the workflow step it points at.
 *
 * Every write happens after the engine settled and persisted the step, outside
 * the node deadline, and never throws: a slow or failing history write cannot
 * change a step's outcome.
 */

type RowWriter = typeof recordInlineScriptRun;
let writeRow: RowWriter = recordInlineScriptRun;

/** Tests swap the writer to delay or reject the history insert. */
export function setScriptStepRunWriterForTests(writer: RowWriter | null): void {
  writeRow = writer ?? recordInlineScriptRun;
}

export interface ScriptStepAttempt {
  runId: string;
  /** The persisted step this attempt settled. */
  stepId: string;
  /** The node config; its `scriptName` is the last-resort name. */
  config: Record<string, unknown>;
  /**
   * Passed to the executor as `meta.scriptRun`: the name and source this
   * attempt resolved when it ran. A later upsert of the script, or a templated
   * `scriptName`, cannot change what the row records.
   */
  capture: ScriptRunCapture;
  /** When this attempt started (a retried step keeps its first `startedAt`). */
  startedAt: string;
  requestedByUserId?: string;
}

/**
 * Record one settled attempt of a swarm-script step from its persisted row:
 * completed or failed, whatever path settled it (an executor failure, a stale
 * pin, an output-schema or validation failure, a timeout). A step that is still
 * running or parked was not settled by this attempt and gets no row.
 */
export async function recordSettledScriptStep(attempt: ScriptStepAttempt): Promise<void> {
  try {
    const step = await getWorkflowRunStep(attempt.stepId);
    if (!step || step.runId !== attempt.runId) return;
    if (step.status !== "completed" && step.status !== "failed" && step.status !== "cancelled") {
      return;
    }
    await writeScriptStepRow(attempt, {
      error: step.status === "completed" ? undefined : (step.error ?? `step ${step.status}`),
      finishedAt: step.finishedAt,
    });
  } catch (err) {
    warnUnrecorded(attempt.stepId, err);
  }
}

/**
 * Record a swarm-script validator run. A validator has no step row of its own,
 * so its row points at the step it validated.
 */
export async function recordValidatorScriptRun(
  attempt: ScriptStepAttempt,
  result: { status: string; error?: string },
): Promise<void> {
  try {
    await writeScriptStepRow(attempt, {
      error:
        result.status === "success" ? undefined : (result.error ?? `validator ${result.status}`),
    });
  } catch (err) {
    warnUnrecorded(attempt.stepId, err);
  }
}

async function writeScriptStepRow(
  attempt: ScriptStepAttempt,
  row: { error?: string; finishedAt?: string },
): Promise<void> {
  const run = await getWorkflowRun(attempt.runId);
  const workflow = run ? await getRunWorkflow(run) : null;
  const principal = await resolveWorkflowRunPrincipal(workflow, attempt.runId);
  const configName = attempt.config.scriptName;
  await writeRow({
    id: crypto.randomUUID(),
    agentId:
      principal.ok === "extension"
        ? extensionActorId(principal)
        : ((principal.ok ? principal.agentId : undefined) ?? "workflow"),
    // What the executor resolved while it ran; never re-read from the catalog.
    // An attempt that never reached the executor falls back to the config.
    scriptName:
      attempt.capture.scriptName ?? (typeof configName === "string" ? configName : undefined),
    source: attempt.capture.source ?? "",
    args: null,
    status: row.error === undefined ? "completed" : "failed",
    error: row.error === undefined ? undefined : scrubSecrets(row.error),
    startedAt: attempt.startedAt,
    finishedAt: row.finishedAt ?? new Date().toISOString(),
    workflowRunId: attempt.runId,
    sourceStepId: attempt.stepId,
    requestedByUserId: attempt.requestedByUserId,
  });
}

function warnUnrecorded(stepId: string, err: unknown): void {
  console.warn(
    `[workflow] could not record the script run of step ${stepId}: ${scrubSecrets(
      err instanceof Error ? err.message : String(err),
    )}`,
  );
}
