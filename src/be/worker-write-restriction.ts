import type { RbacCheck, RbacPrincipal } from "../rbac";
import type { ScheduledTask } from "../types";
import { isEnvFlagEnabled } from "../utils/env-flag";

/** Read the effective value after global configuration has been loaded into the environment. */
export function workerWritesRestricted(): boolean {
  return isEnvFlagEnabled("RESTRICT_WORKER_WRITES", false);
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

/**
 * The RBAC check of the schedule write rule for RESTRICT_WORKER_WRITES. Use it only when the
 * setting is on: with the setting off, src/be/resources/schedules.ts runs the checks it had before.
 */
export function scheduleWriteCheck(
  principal: RbacPrincipal,
  schedule: Pick<
    ScheduledTask,
    "taskType" | "createdByAgentId" | "targetAgentId" | "targetType" | "scheduleType"
  >,
  source: "mcp" | "http",
  change?: {
    targetType?: ScheduledTask["targetType"];
    taskType?: string | null;
    targetAgentId?: string | null;
  },
): RbacCheck {
  // An owner can manage a deferral while it remains that agent's deferred task.
  // `taskType` is free text on create, so the label alone is not trusted: a real
  // deferral (as `defer-task` makes it) is a one-time agent task.
  if (
    schedule.taskType === "deferred" &&
    schedule.targetType === "agent-task" &&
    schedule.scheduleType === "one_time" &&
    principal.kind === "agent" &&
    (change?.taskType === undefined || change.taskType === "deferred") &&
    (change?.targetType === undefined || change.targetType === "agent-task") &&
    keepsOwnAssignee(principal.agentId, schedule, change)
  ) {
    return {
      principal,
      verb: "schedule.deferral.update.any",
      resource: { kind: "owned", ownerAgentId: schedule.createdByAgentId },
      source,
    };
  }
  return { principal, verb: "schedule.write.any", resource: { kind: "none" }, source };
}
