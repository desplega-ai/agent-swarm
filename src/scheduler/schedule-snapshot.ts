import { getScheduledTaskById } from "../be/db";
import type { ScheduledTask } from "../types";

/** Execution inputs exclude the bookkeeping that an occurrence claim changes. */
function executionInputs(schedule: ScheduledTask) {
  return {
    name: schedule.name,
    key: schedule.key,
    targetType: schedule.targetType,
    taskTemplate: schedule.taskTemplate ?? null,
    taskType: schedule.taskType ?? null,
    tags: schedule.tags ?? [],
    priority: schedule.priority,
    workflowId: schedule.workflowId ?? null,
    scriptName: schedule.scriptName ?? null,
    scriptArgs: schedule.scriptArgs ?? {},
    params: schedule.params ?? {},
    requiredParams: schedule.requiredParams ?? [],
    requires: schedule.requires ?? [],
    targetAgentId: schedule.targetAgentId ?? null,
    model: schedule.model ?? null,
    modelTier: schedule.modelTier ?? null,
    profile: schedule.profile ?? null,
    modelGroup: schedule.modelGroup ?? null,
    createdByAgentId: schedule.createdByAgentId ?? null,
    createdBy: schedule.createdBy ?? null,
    parentTaskId: schedule.parentTaskId ?? null,
  };
}

export class ScheduleChangedError extends Error {}

/** Verify the unrendered snapshot before dispatch and again after asynchronous preparation. */
export async function assertScheduleSnapshot(snapshot: ScheduledTask): Promise<void> {
  const live = await getScheduledTaskById(snapshot.id);
  if (!live || !Bun.deepEquals(executionInputs(snapshot), executionInputs(live))) {
    throw new ScheduleChangedError(
      "The schedule changed or disappeared before dispatch. Retry with its current settings.",
    );
  }
}
