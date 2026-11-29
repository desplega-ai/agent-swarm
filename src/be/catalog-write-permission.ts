import { can, type RbacPrincipal } from "../rbac";
import type { ScheduledTask } from "../types";

/**
 * Global config overrides the deployment env on each integrations reload.
 * An unset or empty value means the default, `allow`. Any other value denies.
 */
export function allowsWorkerCatalogWrites(principal: RbacPrincipal): boolean {
  return (
    principal.kind === "agent" &&
    principal.agentId !== "" &&
    (process.env.WORKER_CATALOG_WRITES?.trim() || "allow") === "allow"
  );
}

export function canWriteSchedule(
  principal: RbacPrincipal,
  schedule: Pick<ScheduledTask, "taskType" | "createdByAgentId">,
  source: "mcp" | "http",
  change?: {
    targetType?: ScheduledTask["targetType"];
    taskType?: string;
  },
): boolean {
  const allowed = allowsWorkerCatalogWrites(principal);
  if (allowed && (!change || schedule.taskType !== "deferred")) return true;
  // An owner can manage a deferral while it remains that agent's deferred task.
  if (
    schedule.taskType === "deferred" &&
    principal.kind === "agent" &&
    (allowed ||
      ((change?.taskType === undefined || change.taskType === "deferred") &&
        (change?.targetType === undefined || change.targetType === "agent-task")))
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
