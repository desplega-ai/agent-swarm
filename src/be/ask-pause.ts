/**
 * Server pause and resume for `request-human-input` (issue 4552, step 1).
 *
 * Asking ends the task as `superseded` with statusKind `awaiting_human`, and
 * the answer, timeout or cancellation creates its one resume task
 * (`createApprovalFollowUpTask`). Superseded already means "the work goes on in
 * a continuation", so dependents stay blocked and waits follow the resume.
 */
import {
  getChildTasks,
  getResolvedConfig,
  supersedeTask,
  updateAgentStatusFromCapacity,
} from "@/be/db";
import { getStorage } from "@/be/storage";
import { EXTENSION_SETUP_TAG } from "@/extensions/setup-task";
import type { AgentTask } from "@/types";
import { isEnvFlagEnabled } from "@/utils/env-flag";
import { isEffectiveOutputSchema } from "@/utils/output-schema";

/** Tag naming the one approval request that paused a task. */
const askPauseTag = (requestId: string) => `ask:${requestId}`;

export function isPausedOnQuestion(task: AgentTask, requestId?: string): boolean {
  return (
    task.status === "superseded" &&
    task.statusKind === "awaiting_human" &&
    (requestId === undefined || task.tags.includes(askPauseTag(requestId)))
  );
}

/** `ASK_STOP_RESUME` (swarm_config, global or per agent). Unset = on. */
export async function isAskStopResumeOn(agentId: string): Promise<boolean> {
  const rows = await getResolvedConfig(agentId);
  return isEnvFlagEnabled("ASK_STOP_RESUME", true, {
    ...process.env,
    ...Object.fromEntries(rows.map((row) => [row.key, row.value])),
  });
}

/** Why `task` keeps running after it asks, or null when it can pause. */
export function askPauseBlocker(task: AgentTask): string | null {
  if (task.workflowRunId || task.workflowRunStepId) return "it is a workflow step";
  if (task.tags.includes(EXTENSION_SETUP_TAG)) return "it is an extension setup task";
  if (isEffectiveOutputSchema(task.outputSchema)) return "it has an outputSchema";
  if (task.status !== "in_progress") return `it is ${task.status}, not in progress`;
  return null;
}

/** End `task` as waiting on a person. False when another writer ended it first. */
export async function pauseTaskForQuestion(
  task: AgentTask,
  requestId: string,
  url: string,
): Promise<boolean> {
  return await getStorage().transaction(async () => {
    const paused = await supersedeTask(task.id, {
      reason: "asked a person",
      statusKind: "awaiting_human",
      resumeTaskId: null,
    });
    if (!paused) return false;
    const tasks = getStorage().repos.tasks;
    await tasks.setTaskOutput(task.id, `Waiting on a person: ${url}`);
    await tasks.setTaskTags(
      task.id,
      JSON.stringify([...paused.tags, askPauseTag(requestId)]),
      true,
    );
    if (task.agentId) await updateAgentStatusFromCapacity(task.agentId);
    return true;
  });
}

/** The resume task of a task, if one was already created. */
export async function findContinuationTask(taskId: string): Promise<AgentTask | undefined> {
  return (await getChildTasks(taskId)).find(
    (child) => child.source === "system" && child.taskType === "resume",
  );
}
