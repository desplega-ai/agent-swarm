import { can, type RbacPrincipal } from "../../rbac";
import type { ScheduledTask } from "../../types";

export function canWriteSchedule(
  principal: RbacPrincipal,
  schedule: Pick<ScheduledTask, "taskType" | "createdByAgentId">,
  source: "mcp" | "http",
  change: {
    targetType?: ScheduledTask["targetType"];
    taskType?: string;
  } = {},
): boolean {
  // An owner can manage a deferral while it remains that agent's deferred task.
  if (
    schedule.taskType === "deferred" &&
    principal.kind === "agent" &&
    (change.taskType === undefined || change.taskType === "deferred") &&
    (change.targetType === undefined || change.targetType === "agent-task")
  ) {
    return can({
      principal,
      verb: "schedule.deferral.update.any",
      resource: { kind: "owned", ownerAgentId: schedule.createdByAgentId },
      source,
    }).allow;
  }
  return can({ principal, verb: "schedule.write.any", resource: { kind: "none" }, source }).allow;
}
