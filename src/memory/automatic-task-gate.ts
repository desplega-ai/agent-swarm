const SCHEDULE_TAG_PREFIX = "schedule:";
const AUTOMATIC_TASK_TYPES = new Set([
  "boot-triage",
  "heartbeat",
  "heartbeat-checklist",
  "health-check",
  "health-probe",
  "monitor",
  "monitoring",
]);

export interface MemoryGateTask {
  source?: string | null;
  taskType?: string | null;
  tags?: string[] | null;
  requestedByUserId?: string | null;
  slackParticipants?: { people: { trust: string; newest?: boolean }[] } | null;
}

// Message channels whose sender resolves to a user only when known and authenticated.
const SENDER_RESOLVED_SOURCES = new Set(["agentmail", "chat"]);

export function isScheduledTaskCompletion(task: { tags?: string[] | null }): boolean {
  return task.tags?.some((tag) => tag.startsWith(SCHEDULE_TAG_PREFIX)) ?? false;
}

export function isAutomaticOrRecurringTaskCompletion(task: MemoryGateTask): boolean {
  const tags = task.tags ?? [];
  const taskType = task.taskType?.toLowerCase();

  return (
    task.source === "schedule" ||
    task.source === "system" ||
    tags.includes("scheduled") ||
    tags.includes("auto-generated") ||
    tags.some((tag) => tag.startsWith(SCHEDULE_TAG_PREFIX)) ||
    (taskType !== undefined &&
      (AUTOMATIC_TASK_TYPES.has(taskType) ||
        taskType.endsWith("-monitor") ||
        taskType.endsWith("-digest")))
  );
}

/**
 * The message that triggered the task came from someone the swarm does not
 * trust: a Slack sender marked external or unknown, or an email or chat sender
 * that did not resolve to a user. Their text is information for this task
 * only, so it must not outlive it as recalled memory.
 */
export function isUntrustedSenderTask(task: MemoryGateTask): boolean {
  const newest = task.slackParticipants?.people.find((person) => person.newest);
  if (newest && newest.trust !== "internal") return true;
  return SENDER_RESOLVED_SOURCES.has(task.source ?? "") && !task.requestedByUserId;
}

export function shouldPersistAutomaticTaskMemory(
  task: MemoryGateTask,
  persistMemory?: boolean,
): boolean {
  if (isUntrustedSenderTask(task)) return false;
  if (persistMemory) return true;
  return !isAutomaticOrRecurringTaskCompletion(task);
}

export const shouldPersistTaskCompletionMemory = shouldPersistAutomaticTaskMemory;
