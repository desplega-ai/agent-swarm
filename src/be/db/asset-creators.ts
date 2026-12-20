import { getStorage } from "../storage";
import { clearEventSubscribersCache } from "./workflows/read";

/**
 * Sets the creator agent of a schedule. Only the hand-over of an extension's schedule calls it
 * (`takeOverAsset` in src/be/extensions/assets.ts). No user-intent update sets a creator, so
 * `UpdateScheduledTaskData` has no such field. Returns false when the schedule does not exist.
 */
export async function setScheduledTaskCreator(id: string, agentId: string): Promise<boolean> {
  const row = await getStorage().repos.schedules.updateScheduledTask(
    id,
    { createdByAgentId: agentId },
    new Date().toISOString(),
  );
  return row !== null && row !== undefined;
}

/**
 * Sets the creator agent of a workflow. Only the hand-over of an extension's workflow calls it
 * (`takeOverAsset` in src/be/extensions/assets.ts). No user-intent update sets a creator, so
 * `updateWorkflow` takes no such field. Returns false when the workflow does not exist.
 */
export async function setWorkflowCreator(id: string, agentId: string): Promise<boolean> {
  getStorage().afterCommit(clearEventSubscribersCache);
  const row = await getStorage().repos.workflows.updateWorkflowColumns(
    id,
    { createdByAgentId: agentId },
    new Date().toISOString(),
  );
  return row !== null && row !== undefined;
}
