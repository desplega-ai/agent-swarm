import type { AgentTask } from "@/api/types";

/**
 * The task page steers any assignee: a running task directly, a `pending` one
 * by queueing until its session starts, and a `paused` one by resuming it. A
 * finished task gets the follow-up box instead. The caller also checks that
 * the server supports steering and has it on.
 */
export function canSteerTask(task: Pick<AgentTask, "status">): boolean {
  return task.status === "in_progress" || task.status === "pending" || task.status === "paused";
}

/**
 * Sessions steers only its latest task, and only when it is a lead task that
 * is running or `pending` (the server holds the message until the session
 * starts). Anything else sends a follow-up task, which the server routes to
 * the Lead. The caller also checks that the server supports steering and has
 * it on.
 */
export function canSteerSessionTask(
  task: Pick<AgentTask, "status" | "isLeadTask"> | null | undefined,
): boolean {
  return !!task?.isLeadTask && (task.status === "in_progress" || task.status === "pending");
}

/**
 * Tasks in `chain` that belong to `rootTaskId`'s own `parentTaskId` tree.
 * `GET /api/sessions/:id` merges dispatched tasks from other readable sessions
 * into `chain` so they stay visible in the timeline; those foreign tasks must
 * never become steer or follow-up targets for this session.
 */
function sessionOwnTasks<T extends Pick<AgentTask, "id" | "parentTaskId">>(
  chain: readonly T[],
  rootTaskId: string,
): T[] {
  const children = new Map<string, string[]>();
  for (const task of chain) {
    if (!task.parentTaskId) continue;
    const list = children.get(task.parentTaskId);
    if (list) list.push(task.id);
    else children.set(task.parentTaskId, [task.id]);
  }
  const own = new Set<string>([rootTaskId]);
  for (const id of own) {
    for (const childId of children.get(id) ?? []) own.add(childId);
  }
  return chain.filter((task) => own.has(task.id));
}

/**
 * The task the Sessions composer talks to. The newest live lead task, so a
 * message steers the turn that is running even while a delegated worker
 * task is the newest in the chain. With none live, the newest lead task: the
 * message follows up on the Lead's last turn, not on a delegated worker task
 * or another agent's task, whose context the Lead never wrote. With no lead
 * task at all, the newest task. Only tasks in `rootTaskId`'s own parent chain
 * are eligible, so foreign dispatched tasks never pull messages into another
 * session.
 */
export function sessionComposerTarget<
  T extends Pick<AgentTask, "id" | "parentTaskId" | "status" | "isLeadTask" | "createdAt">,
>(chain: readonly T[], rootTaskId: string): T | null {
  const newestFirst = [...sessionOwnTasks(chain, rootTaskId)].sort((a, b) =>
    b.createdAt.localeCompare(a.createdAt),
  );
  return (
    newestFirst.find((task) => canSteerSessionTask(task)) ??
    newestFirst.find((task) => task.isLeadTask) ??
    newestFirst[0] ??
    null
  );
}

/**
 * Statuses no steer can reach: the task ended, or it is a draft outside the
 * pool. Every other status takes one: the server delivers it, queues it until
 * the session starts, or promotes it into a follow-up task.
 */
const UNSTEERABLE_STATUSES = new Set<AgentTask["status"]>([
  "completed",
  "failed",
  "cancelled",
  "superseded",
  "skipped",
  "draft",
]);

/**
 * The "any agent" steer rule, for a session whose tasks run on workers (a
 * json-render app page dispatches its tasks to the action's agent, not the
 * lead): any task that has not finished.
 */
export function canSteerAnyAgentTask(task: Pick<AgentTask, "status"> | null | undefined): boolean {
  return !!task && !UNSTEERABLE_STATUSES.has(task.status);
}

/**
 * The Lead's review of a finished worker task (`createWorkerTaskFollowUp`:
 * a `system` task of type `follow-up`).
 */
export function isLeadReviewTask(task: Pick<AgentTask, "source" | "taskType">): boolean {
  return task.source === "system" && task.taskType === "follow-up";
}

/**
 * The composer target under the "any agent" rule: the newest unfinished task
 * of any agent in `rootTaskId`'s own parent chain, else the newest own task
 * (the message follows up on it). A Lead review is never the target while
 * another own task exists: an app page's messages steer and chain off its own
 * tasks, not the Lead's review of them or foreign dispatched tasks.
 */
export function anyAgentComposerTarget<
  T extends Pick<AgentTask, "id" | "parentTaskId" | "status" | "createdAt" | "source" | "taskType">,
>(chain: readonly T[], rootTaskId: string): T | null {
  const newestFirst = [...sessionOwnTasks(chain, rootTaskId)].sort((a, b) =>
    b.createdAt.localeCompare(a.createdAt),
  );
  const own = newestFirst.filter((task) => !isLeadReviewTask(task));
  const candidates = own.length > 0 ? own : newestFirst;
  return candidates.find((task) => canSteerAnyAgentTask(task)) ?? candidates[0] ?? null;
}
