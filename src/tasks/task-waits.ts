/**
 * Shared reads for callers that wait on other tasks: `await-tasks` (inline
 * wait, then defer), `defer-task` (member admission), and the worker
 * follow-up (skip the Lead follow-up an inline waiter already read).
 *
 * Settlement follows the deferred-wait machinery in
 * `src/scheduler/deferred-task-waits.ts`: a workflow step cut for its retry
 * reads as failed, a superseded task continues in its resume, and a task that
 * deferred itself continues in its wake-up.
 */
import { createLogEntry, getChildTasks, getLogsByTaskIdAndEventType, getTaskById } from "@/be/db";
import { getStorage } from "@/be/storage";
import { type AgentTask, isTerminalTaskStatus, SUPERSEDED_WORKFLOW_TASK_REASON } from "@/types";

/** Hop cap for continuation walks; a defer/resume chain is short. */
const MAX_CONTINUATION_HOPS = 32;

export const INLINE_WAIT_STARTED_EVENT = "task_inline_wait_started";
export const INLINE_WAIT_ENDED_EVENT = "task_inline_wait_ended";

/** A defer wake-up (`schedule/deferred`) or a resume (`system/resume`) continues its parent. */
export function isContinuationTask(task: AgentTask): boolean {
  return (
    (task.source === "schedule" && task.taskType === "deferred") ||
    (task.source === "system" && task.taskType === "resume")
  );
}

function isWorkflowCut(task: AgentTask): boolean {
  return task.status === "superseded" && task.failureReason === SUPERSEDED_WORKFLOW_TASK_REASON;
}

/**
 * True when deferred waits read `task` as settled. A superseded task (other
 * than a workflow cut) and a task whose deferral has not fired are terminal
 * rows whose work goes on, so a wait may still watch them.
 */
export async function settlesForWaits(task: AgentTask): Promise<boolean> {
  if (!isTerminalTaskStatus(task.status)) return false;
  if (task.status === "superseded") return isWorkflowCut(task);
  return !(await getStorage().repos.tasks.hasPendingDeferral(task.id));
}

export type WaitMemberState = {
  /** The id the caller asked about. */
  taskId: string;
  /** The task that carries the work now: `taskId`, or its resume or defer wake-up. */
  current: AgentTask;
  settled: boolean;
  /** Status as waits read it: a workflow step cut for its retry reads as `failed`. */
  status: string;
};

/** Follow `task` through its resumes and defer wake-ups to the task that carries the work now. */
export async function resolveWaitMember(task: AgentTask): Promise<WaitMemberState> {
  let current = task;
  for (let hop = 0; hop < MAX_CONTINUATION_HOPS; hop++) {
    const handsOff =
      (current.status === "superseded" && !isWorkflowCut(current)) ||
      (isTerminalTaskStatus(current.status) && current.statusKind === "deferred");
    const next = handsOff
      ? (await getChildTasks(current.id)).find((child) => isContinuationTask(child))
      : undefined;
    if (!next) break;
    current = next;
  }
  return {
    taskId: task.id,
    current,
    settled: await settlesForWaits(current),
    status: isWorkflowCut(current) ? "failed" : current.status,
  };
}

/**
 * Record that `waiterTaskId` is reading `taskIds` inline until `until`. While
 * it holds and the waiter is still in progress, a settlement of one of these
 * tasks (or of a continuation of one) creates no Lead follow-up for `agentId`:
 * the waiter returns that result itself. `endInlineWait` must run before the
 * waiter's last read of the members, so a settlement that saw the hold is
 * always in that read.
 */
export async function startInlineWait(args: {
  waitId: string;
  waiterTaskId: string;
  agentId: string;
  taskIds: string[];
  until: string;
}): Promise<void> {
  for (const taskId of args.taskIds) {
    await createLogEntry({
      eventType: INLINE_WAIT_STARTED_EVENT,
      taskId,
      agentId: args.agentId,
      metadata: { waitId: args.waitId, waiterTaskId: args.waiterTaskId, until: args.until },
    });
  }
}

export async function endInlineWait(args: {
  waitId: string;
  agentId: string;
  taskIds: string[];
}): Promise<void> {
  for (const taskId of args.taskIds) {
    await createLogEntry({
      eventType: INLINE_WAIT_ENDED_EVENT,
      taskId,
      agentId: args.agentId,
      metadata: { waitId: args.waitId },
    });
  }
}

/**
 * The in-progress task of `agentId` that holds an inline wait on `task` or on
 * the work it continues, if any.
 */
export async function findInlineWaiter(
  task: AgentTask,
  agentId: string,
): Promise<{ waitId: string; waiterTaskId: string } | null> {
  const seen = new Set<string>();
  const now = new Date().toISOString();
  let current: AgentTask | null = task;
  while (current && !seen.has(current.id) && seen.size < MAX_CONTINUATION_HOPS) {
    seen.add(current.id);
    const ended = new Set(
      (await getLogsByTaskIdAndEventType(current.id, INLINE_WAIT_ENDED_EVENT))
        .filter((log) => log.agentId === agentId)
        .map((log) => (JSON.parse(log.metadata ?? "{}") as { waitId?: string }).waitId),
    );
    for (const log of await getLogsByTaskIdAndEventType(current.id, INLINE_WAIT_STARTED_EVENT)) {
      if (log.agentId !== agentId) continue;
      const meta = JSON.parse(log.metadata ?? "{}") as {
        waitId?: string;
        waiterTaskId?: string;
        until?: string;
      };
      if (!meta.waitId || !meta.waiterTaskId || ended.has(meta.waitId)) continue;
      if (!meta.until || meta.until < now) continue;
      const waiter = await getTaskById(meta.waiterTaskId);
      if (waiter?.status === "in_progress") {
        return { waitId: meta.waitId, waiterTaskId: meta.waiterTaskId };
      }
    }
    if (!isContinuationTask(current) || !current.parentTaskId) break;
    current = await getTaskById(current.parentTaskId);
  }
  return null;
}
