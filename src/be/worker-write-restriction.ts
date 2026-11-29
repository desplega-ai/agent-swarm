import { can, type RbacPrincipal } from "../rbac";
import type { ScheduledTask } from "../types";
import { isEnvFlagEnabled } from "../utils/env-flag";

/** Read the effective value after global configuration has been loaded into the environment. */
export function workerWritesRestricted(): boolean {
  return isEnvFlagEnabled("RESTRICT_WORKER_WRITES", false);
}

export function allowsUnrestrictedWrite(principal: RbacPrincipal): boolean {
  return (
    !workerWritesRestricted() &&
    (principal.kind === "operator" ||
      principal.kind === "user" ||
      (principal.kind === "agent" && principal.agentId !== ""))
  );
}

/**
 * When restrictions are enabled, a worker must keep its deferral assigned to itself. An edit that
 * moves it to another agent, or clears the assignee, would schedule work for
 * someone else, which is the write the gate refuses. A delete changes no assignee.
 */
function keepsOwnAssignee(
  agentId: string,
  schedule: Pick<ScheduledTask, "targetAgentId">,
  change: { targetAgentId?: string | null } | undefined,
): boolean {
  if (!change) return true;
  const assignee =
    change.targetAgentId !== undefined ? change.targetAgentId : schedule.targetAgentId;
  return assignee === agentId;
}

export function canWriteSchedule(
  principal: RbacPrincipal,
  schedule: Pick<ScheduledTask, "taskType" | "createdByAgentId" | "targetAgentId">,
  source: "mcp" | "http",
  change?: {
    targetType?: ScheduledTask["targetType"];
    taskType?: string;
    targetAgentId?: string | null;
  },
): boolean {
  const allowed = allowsUnrestrictedWrite(principal);
  if (allowed && (principal.kind !== "agent" || !change || schedule.taskType !== "deferred"))
    return true;
  // An owner can manage a deferral while it remains that agent's deferred task.
  if (
    schedule.taskType === "deferred" &&
    principal.kind === "agent" &&
    (allowed ||
      ((change?.taskType === undefined || change.taskType === "deferred") &&
        (change?.targetType === undefined || change.targetType === "agent-task") &&
        keepsOwnAssignee(principal.agentId, schedule, change)))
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
