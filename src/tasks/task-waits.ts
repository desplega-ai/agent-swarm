/**
 * Shared reads for callers that wait on other tasks: `await-tasks` (inline
 * wait, then defer) and `defer-task` (member admission).
 *
 * Settlement follows the deferred-wait machinery in
 * `src/scheduler/deferred-task-waits.ts`: a workflow step cut for its retry
 * reads as failed, a superseded task continues in its resume, and a task that
 * deferred itself continues in its wake-up.
 */
import { getChildTasks, getTaskById } from "@/be/db";
import { getStorage } from "@/be/storage";
import { type AgentTask, isTerminalTaskStatus, SUPERSEDED_WORKFLOW_TASK_REASON } from "@/types";

/** Hop cap for continuation walks; a defer/resume chain is short. */
const MAX_CONTINUATION_HOPS = 32;
/** Re-reads when a member's work moves to a continuation during one resolution. */
const MAX_RESOLVE_ATTEMPTS = 5;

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
 * than a workflow cut) and a task whose wake-up does not exist yet are
 * terminal rows whose work goes on, so a wait may still watch them.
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
async function walkContinuations(task: AgentTask): Promise<AgentTask> {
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
  return current;
}

/**
 * Resolve `task` to the task that carries its work and whether that settled.
 * A resume or a defer wake-up can appear between the walk and the settled
 * read (a timer that fires there makes the deferred row read as settled with
 * its deferral note), so the walk runs again after the read and the whole
 * resolution repeats until both agree.
 */
export async function resolveWaitMember(task: AgentTask): Promise<WaitMemberState> {
  let current = await walkContinuations(task);
  for (let attempt = 0; attempt < MAX_RESOLVE_ATTEMPTS; attempt++) {
    const settled = await settlesForWaits(current);
    const again = await walkContinuations((await getTaskById(task.id)) ?? task);
    if (again.id === current.id && again.status === current.status) {
      return {
        taskId: task.id,
        current,
        settled,
        status: isWorkflowCut(current) ? "failed" : current.status,
      };
    }
    current = again;
  }
  // Still moving: report it as running, never as a result it is about to replace.
  return { taskId: task.id, current, settled: false, status: current.status };
}
