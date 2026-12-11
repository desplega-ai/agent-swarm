import type { AgentTask, ApprovalRequest, ScheduledTask } from "../api/types";
import { type EventWait, eventWaitOf } from "./session-turns";
import { statusLabel } from "./status-labels";
import { WAIT_LOOKS } from "./status-marks";

/** A chip's live status: a lifecycle status for `TaskStatusIcon` and its accessible name. */
export interface ChipStatus {
  status: string;
  label: string;
  /** A deferral waiting on a PR's CI or merge: drawn with that wait's mark (`WaitMark`). */
  wait?: EventWait["kind"];
}

export const plain = (status: string): ChipStatus => ({ status, label: statusLabel(status) });

type TaskLook = Pick<AgentTask, "status" | "statusKind" | "deferredAt" | "deferredWait" | "output">;

/**
 * A task that ended in a deferral. Rows finished before `statusKind` existed
 * (migration 345, not backfilled) keep a null kind, so a completed row with
 * `deferredAt` (written only by `defer-task`) counts too.
 */
function isDeferred(task: TaskLook): boolean {
  if (task.statusKind) return task.statusKind === "deferred";
  return task.status === "completed" && typeof task.deferredAt === "string";
}

/**
 * A task's status. A deferred one (completed, waiting on its wake-up) reads as
 * waiting; one waiting on a PR's CI or merge carries that wait for its mark.
 */
export function taskChipStatus(task: TaskLook): ChipStatus {
  if (!isDeferred(task)) return plain(task.status);
  const wait = eventWaitOf(task);
  return wait
    ? {
        status: "waiting",
        label: `${WAIT_LOOKS[wait.kind].label} · PR #${wait.number}`,
        wait: wait.kind,
      }
    : { status: "waiting", label: "Deferred" };
}

/** A pending approval waits on a person: the `review` look, as a task offered for review. */
export function approvalChipStatus(request: Pick<ApprovalRequest, "status">): ChipStatus {
  return request.status === "pending"
    ? { status: "reviewing", label: "Waiting for approval" }
    : plain(request.status);
}

/** A paused schedule shows the paused icon; an enabled one keeps the route's clock. */
export function scheduleChipStatus(
  schedule: Pick<ScheduledTask, "enabled">,
): ChipStatus | undefined {
  return schedule.enabled ? undefined : { status: "paused", label: "Paused schedule" };
}
