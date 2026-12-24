import { extensionActorId, isExtensionActor } from "@desplega/extensions/runtime-operations";
import { createTaskExtended, getAgentById, getTaskById } from "@/be/db";
import { repointTrackerSyncBySwarmId } from "@/be/db-queries/tracker";
import { carryUnhandledSteering } from "@/be/steering";
import { getStorage } from "@/be/storage";
import { BLANK_EXTENSION_TASK, extensionTaskText } from "@/extensions/extension-task";
import type { ExtensionPrincipal } from "@/rbac/types";
import { chatThreadOfContextKey, scheduleContextKey } from "@/tasks/context-key";
import {
  type PreparedTaskCreate,
  prepareTaskWithSiblingAwareness,
} from "@/tasks/sibling-awareness";
import { extensionRequestInfo } from "@/tools/utils";
import type { AgentTask, ScheduledTask } from "@/types";

/**
 * Whether the task's own answer is posted to its chat thread. Mirrors the
 * relay triggers (migration 235): a delegated worker task, or its resume,
 * reports through the Lead follow-up instead.
 */
async function answersInChat(task: AgentTask): Promise<boolean> {
  if (task.source === "chat") return true;
  if (task.source === "system" && task.taskType === "follow-up") return true;
  // Only a wake-up that passed `scheduleTaskContextKey` has a chat key.
  if (task.source === "schedule" && task.taskType === "deferred") return true;
  if (task.source === "system" && task.taskType === "resume" && task.agentId) {
    return (await getAgentById(task.agentId))?.isLead === true;
  }
  return false;
}

/**
 * A defer-task wake-up of a chat task stays in its chat thread, so the chat
 * relay posts the real answer there (and `/status` and `/cancel` see it).
 * Only the deferring agent continuing its own task gets the thread: a schedule
 * re-targeted or re-owned after the deferral, or the deferral of a task that
 * never answered in chat, fires like any other schedule. Every other firing
 * gets the schedule's own key.
 */
async function scheduleTaskContextKey(schedule: ScheduledTask): Promise<string> {
  if (schedule.taskType === "deferred" && schedule.parentTaskId) {
    const parent = await getTaskById(schedule.parentTaskId);
    if (
      parent?.contextKey &&
      chatThreadOfContextKey(parent.contextKey) &&
      parent.agentId &&
      schedule.targetAgentId === parent.agentId &&
      schedule.createdByAgentId === parent.agentId &&
      (await answersInChat(parent))
    ) {
      return parent.contextKey;
    }
  }
  return scheduleContextKey({ scheduleId: schedule.id });
}

/**
 * Run the `pre.task.create` extension hooks for a schedule firing. Call this OUTSIDE
 * the transaction that creates the task: the dispatcher skips hooks while a
 * transaction is open. Throws `TaskCreationBlockedError` when a hook blocks.
 *
 * `extension`: the principal-mode extension whose package manages the schedule
 * (`scheduledTaskExtension`). The task is then created as that extension
 * (src/extensions/extension-task.ts): its actor ID as the creator, its sender line first, no
 * requesting user (not the installer), and `extension:<name>` as the origin that the other
 * extensions' `pre.task.create` hooks judge. Its own hooks do not judge its own task. The
 * operator's settings of the schedule (agent, model, tags, priority, key) still apply.
 */
export async function prepareStandaloneScheduleTask(
  schedule: ScheduledTask,
  extraTags: string[] = [],
  extension?: ExtensionPrincipal | null,
): Promise<PreparedTaskCreate> {
  if (!schedule.taskTemplate) {
    throw new Error(`Schedule "${schedule.name}" has no taskTemplate (targetType=agent-task)`);
  }
  const prepared = await prepareTaskWithSiblingAwareness(
    schedule.taskTemplate,
    {
      key: schedule.key,
      creatorAgentId: extension ? extensionActorId(extension) : schedule.createdByAgentId,
      taskType: schedule.taskType,
      tags: [...schedule.tags, "scheduled", `schedule:${schedule.name}`, ...extraTags],
      priority: schedule.priority,
      agentId: schedule.targetAgentId,
      routingReason: schedule.targetAgentId ? "human_pinned" : undefined,
      routingSource: schedule.targetAgentId ? "engine_default" : undefined,
      model: schedule.model,
      modelTier: schedule.modelTier,
      profile: schedule.profile,
      modelGroup: schedule.modelGroup,
      scheduleId: schedule.id,
      source: "schedule",
      requestedByUserId: extension ? undefined : schedule.createdBy,
      ...(extension ? { inheritParentRequester: false } : {}),
      contextKey: await scheduleTaskContextKey(schedule),
      // Set only by `defer-task`. An explicit parent wins over the sibling-awareness
      // auto-wiring (see withSiblingAwareness in src/tasks/sibling-awareness.ts), so
      // the wake-up run continues the deferred task rather than a random sibling.
      parentTaskId: schedule.parentTaskId,
      // A defer-task wake-up continues the deferred work, so it keeps the
      // creator's onCompleted/onFailed. Other schedules start new work.
      inheritParentFollowUpConfig: schedule.taskType === "deferred" && !!schedule.parentTaskId,
      inheritParentMetadata: schedule.taskType === "deferred" && !!schedule.parentTaskId,
    },
    {
      origin: "schedule",
      // Only tasks that the extension created: another task under the schedule's key (a person's
      // question, a delegation or a Lead follow-up of an earlier fire) never becomes the parent,
      // and its text never enters the extension's task, which the extension can read.
      ...(extension
        ? {
            requestInfo: extensionRequestInfo(extension),
            siblings: (task: AgentTask) =>
              isExtensionActor(task.creatorAgentId, extension.extensionId),
          }
        : {}),
    },
  );
  if (!extension) return prepared;
  const description = extensionTaskText(extension, prepared.description);
  if (description === null) {
    throw new Error(
      `Schedule "${schedule.name}" of extension "${extension.name}" did not run: ${BLANK_EXTENSION_TASK}`,
    );
  }
  return { ...prepared, description };
}

/**
 * Insert the schedule's task. Pass the result of `prepareStandaloneScheduleTask`
 * when calling from inside a transaction; without it the hooks run here.
 */
export async function createStandaloneScheduleTask(
  schedule: ScheduledTask,
  extraTags: string[] = [],
  prepared?: PreparedTaskCreate,
): Promise<AgentTask> {
  const { description, options } =
    prepared ?? (await prepareStandaloneScheduleTask(schedule, extraTags));
  const task = await createTaskExtended(description, options);
  // Both timer and event dispatch wrap this helper in a transaction. Transfer
  // pending watchers before the resume task becomes visible or its schedule is
  // disabled; their own schedules retain the original ceilings.
  if (schedule.taskType === "deferred" && schedule.parentTaskId) {
    await getStorage().repos.tasks.transferWaitMembers(
      schedule.parentTaskId,
      task.id,
      new Date().toISOString(),
    );
    // The wake-up continues the deferred task, so it takes over steering the
    // deferred task received but never accepted.
    await carryUnhandledSteering(schedule.parentTaskId, task.id);
    // The deferral posted nothing to its Linear/Jira issue, so the wake-up answers there.
    await repointTrackerSyncBySwarmId(schedule.parentTaskId, task.id);
  }
  return task;
}
