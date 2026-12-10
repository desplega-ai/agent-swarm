import type { AgentTask, ApprovalRequest, ScheduledTask } from "../api/types";
import { statusLabel } from "./status-labels";

/** A chip's live status: a lifecycle status for `TaskStatusIcon` and its accessible name. */
export interface ChipStatus {
  status: string;
  label: string;
}

export const plain = (status: string): ChipStatus => ({ status, label: statusLabel(status) });

/** A task's status; a deferred one (completed, waiting on its wake-up) reads as waiting. */
export function taskChipStatus(task: Pick<AgentTask, "status" | "statusKind">): ChipStatus {
  return task.statusKind === "deferred"
    ? { status: "waiting", label: "Deferred" }
    : plain(task.status);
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
