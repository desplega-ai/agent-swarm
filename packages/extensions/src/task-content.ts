/**
 * Exact allowlist of task fields kept when a principal-mode extension runs a task hook
 * without the `task-content-read` runtime grant. Any other field (text, title, output,
 * progress, failure reason, requester profile, metadata, attachments, future columns) is
 * omitted rather than replaced with an empty string.
 */
export const REDUCED_TASK_KEYS = [
  "id",
  "status",
  "createdAt",
  "lastUpdatedAt",
  "finishedAt",
  "notifiedAt",
  "offeredAt",
  "acceptedAt",
  "deferredAt",
  "deferredUntil",
  "poolWakeAt",
  "agentId",
  "parentTaskId",
  "taskType",
  "tags",
  "source",
  "creatorAgentId",
] as const;

export const REDUCED_TASK_KEY_SET: ReadonlySet<string> = new Set<string>(REDUCED_TASK_KEYS);

/**
 * Hook events whose payloads are reduced when a principal-mode extension lacks
 * `task-content-read`. `pre.task.create` is excluded because creation gates need the proposed
 * description to accept, reject or rewrite new tasks.
 */
export const TASK_CONTENT_EVENTS = [
  "post.task.created",
  "post.task.blocked",
  "post.task.completed",
  "post.task.failed",
  "post.task.cancelled",
  "post.task.superseded",
  "post.task.progress",
  "post.task.skipped",
  "post.task.reopened",
  "post.task.unassigned",
  "post.task.budgetRefused",
  "pre.task.followUp",
  "pre.task.steer",
  "pre.heartbeat.remediate",
] as const;

export type TaskContentEventName = (typeof TASK_CONTENT_EVENTS)[number];

const TASK_CONTENT_EVENT_SET: ReadonlySet<string> = new Set<string>(TASK_CONTENT_EVENTS);

export function isTaskContentEvent(event: string): event is TaskContentEventName {
  return TASK_CONTENT_EVENT_SET.has(event);
}
