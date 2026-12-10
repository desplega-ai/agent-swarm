import type { AgentTask, CreateTaskOptions } from "../../../types";
import { createTaskExtended } from "../../db";
import { getStorage } from "../../storage";
import { type ExistingTrackerContextWork, findExistingLinearTrackerContextWork } from "./read";

/**
 * Create a task that continues a finished task (`parentTaskId`) on a Linear tracker key, as a
 * follow-up prompt or a new AgentSession does. The dedup read and the INSERT commit as one
 * transaction, as in `createTaskExtended`: any live task on the key refuses it, the parent's
 * own descendants included, while a linked PR refuses it only outside the parent's lineage
 * (the finished task's own PR is what the follow-up continues).
 */
export async function createTrackerContextFollowUpTask(
  task: string,
  options: CreateTaskOptions & { contextKey: string; parentTaskId: string },
): Promise<{ task: AgentTask } | { existing: ExistingTrackerContextWork }> {
  return getStorage().transaction(async () => {
    const existing = await findExistingLinearTrackerContextWork(
      options.contextKey,
      undefined,
      options.parentTaskId,
    );
    if (existing) return { existing };
    return {
      task: await createTaskExtended(task, { ...options, bypassTrackerContextDedup: true }),
    };
  });
}
