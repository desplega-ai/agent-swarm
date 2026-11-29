import { can, type RbacPrincipal } from "../rbac";
import type { ScheduledTask } from "../types";

/**
 * Global config overrides the deployment env on each integrations reload.
 * An unset or empty value means the default, `allow`. Any other value denies.
 */
export function workerCatalogWritesAllowed(): boolean {
  return (process.env.WORKER_CATALOG_WRITES?.trim() || "allow") === "allow";
}

export function allowsLegacyCatalogWrites(principal: RbacPrincipal): boolean {
  return (
    workerCatalogWritesAllowed() &&
    (principal.kind === "operator" ||
      principal.kind === "user" ||
      (principal.kind === "agent" && principal.agentId !== ""))
  );
}

/**
 * In deny mode a deferral must keep waking the worker that deferred. An edit that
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
  const allowed = allowsLegacyCatalogWrites(principal);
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
