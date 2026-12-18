/**
 * Schedule writes made for a caller. HTTP and MCP resolve the principal, run the
 * pre-check (`assertCanCreateSchedule` / `assertCanUpdateSchedule`) before they
 * validate the request, so a refused caller gets the 403 before any 400, then
 * call the operation with the final row data. The operation loads the row,
 * authorizes the same data again and writes it, in one transaction: the second
 * check closes the race with the pre-check.
 *
 * Each decision is audited once per request. The pre-check decides without an
 * audit and audits only its refusal. The operation audits its decisions after
 * the commit, or its refusal after the rollback, so a Postgres retry or
 * `--tx-replay` does not add rows.
 *
 * Internal writers (the scheduler, the seeders, the extension asset adapters,
 * defer-task) call the raw db functions. scripts/check-resource-writes.ts keeps
 * src/http/ and src/tools/ off them.
 */
import { can, decide, type RbacCheck, type RbacPrincipal } from "../../rbac";
import type { ScheduledTask } from "../../types";
import {
  type CreateScheduledTaskData,
  createScheduledTask,
  deleteScheduledTask,
  getScheduledTaskById,
  type UpdateScheduledTaskData,
  updateScheduledTask,
} from "../db";
import { changesScheduleTarget } from "../schedules/validate";
import { getStorage } from "../storage";
import { scheduleWriteCheck, workerWritesRestricted } from "../worker-write-restriction";
import { ResourceForbiddenError, ResourceNotFoundError } from "./errors";

type Source = "http" | "mcp";

/** One RBAC check of a write, with the refusal to throw when it denies. */
type Gate = { check: RbacCheck; refuse: (reason: string) => ResourceForbiddenError };

const notFound = () => new ResourceNotFoundError("Schedule not found", "Schedule not found.");

function restrictedGate(check: RbacCheck): Gate {
  return {
    check,
    refuse: () =>
      new ResourceForbiddenError(
        check.verb,
        "Forbidden: changing schedules requires a lead, operator, user, or the owner of a deferral.",
        {
          toolMessage:
            "Changing schedules requires a lead, operator, user, or the owner of a deferral.",
          restricted: true,
        },
      ),
  };
}

function createGates(principal: RbacPrincipal, source: Source): Gate[] {
  if (!workerWritesRestricted()) return [];
  return [
    {
      check: { principal, verb: "schedule.write.any", resource: { kind: "none" }, source },
      refuse: (reason) =>
        new ResourceForbiddenError("schedule.write.any", `Forbidden: ${reason}`, {
          toolMessage: "Changing schedules requires a lead agent, operator, or user.",
          restricted: true,
        }),
    },
  ];
}

function updateGates(
  principal: RbacPrincipal,
  existing: ScheduledTask,
  changes: UpdateScheduledTaskData,
  source: Source,
): Gate[] {
  const restricted = workerWritesRestricted();
  const owned = { kind: "owned", ownerAgentId: existing.createdByAgentId } as const;
  const gates: Gate[] = [];
  if (restricted) {
    gates.push(restrictedGate(scheduleWriteCheck(principal, existing, source, changes)));
  } else if (principal.kind === "agent" && existing.taskType === "deferred") {
    // A deferral continues its owner's task, in that task's chat thread when it
    // has one (src/scheduler/schedule-task.ts). Only the owner or a lead may change it.
    gates.push({
      check: { principal, verb: "schedule.deferral.update.any", resource: owned, source },
      refuse: () =>
        new ResourceForbiddenError(
          "schedule.deferral.update.any",
          `Schedule "${existing.name}" defers another agent's task. Only that agent or a lead can change it.`,
        ),
    });
  }
  // A schedule fires as its creator. Only the creator or a lead picks what it runs.
  if (principal.kind === "agent" && changesScheduleTarget(existing, changes)) {
    gates.push({
      check: { principal, verb: "schedule.target.update.any", resource: owned, source },
      refuse: () =>
        new ResourceForbiddenError(
          "schedule.target.update.any",
          `Schedule "${existing.name}" runs as the agent that created it. Only that agent or a lead can change its targetType, taskTemplate, workflowId, scriptName, scriptArgs or params.`,
          {
            // MCP cannot change params.
            toolMessage: `Schedule "${existing.name}" runs as the agent that created it. Only that agent or a lead can change its targetType, taskTemplate, workflowId, scriptName or scriptArgs.`,
            restricted,
          },
        ),
    });
  }
  return gates;
}

function deleteGates(principal: RbacPrincipal, existing: ScheduledTask, source: Source): Gate[] {
  return workerWritesRestricted()
    ? [restrictedGate(scheduleWriteCheck(principal, existing, source))]
    : [];
}

/** Throw the first refusal, audited once. Allowed decisions are not audited here. */
function precheck(gates: Gate[]): void {
  for (const gate of gates) {
    const decision = decide(gate.check);
    if (!decision.allow) {
      can(gate.check);
      throw gate.refuse(decision.reason);
    }
  }
}

/** The check inside the write transaction: audits after the commit, or the refusal after the rollback. */
function authorize(gates: Gate[]): void {
  const storage = getStorage();
  for (const gate of gates) {
    const decision = decide(gate.check);
    if (!decision.allow) {
      storage.afterRollback(() => can(gate.check));
      throw gate.refuse(decision.reason);
    }
  }
  if (gates.length > 0) {
    storage.afterCommit(() => {
      for (const gate of gates) can(gate.check);
    });
  }
}

/** Throws ResourceForbiddenError when `principal` may not create a schedule. */
export function assertCanCreateSchedule(principal: RbacPrincipal, source: Source): void {
  precheck(createGates(principal, source));
}

/** Throws ResourceForbiddenError when `principal` may not make `changes` to `existing`. */
export function assertCanUpdateSchedule(
  principal: RbacPrincipal,
  existing: ScheduledTask,
  changes: UpdateScheduledTaskData,
  source: Source,
): void {
  precheck(updateGates(principal, existing, changes, source));
}

export async function createSchedule(
  principal: RbacPrincipal,
  data: CreateScheduledTaskData,
  { source }: { source: Source },
): Promise<ScheduledTask> {
  return getStorage().transaction(async () => {
    authorize(createGates(principal, source));
    return createScheduledTask(data);
  });
}

/** Writes `changes` as given, after it authorizes them against the row in the transaction. */
export async function updateSchedule(
  principal: RbacPrincipal,
  id: string,
  changes: UpdateScheduledTaskData,
  { source }: { source: Source },
): Promise<ScheduledTask> {
  return getStorage().transaction(async () => {
    const existing = await getScheduledTaskById(id);
    if (!existing) throw notFound();
    authorize(updateGates(principal, existing, changes, source));
    const updated = await updateScheduledTask(id, changes);
    if (!updated) throw notFound();
    return updated;
  });
}

/** Returns the row as it was before the delete. */
export async function deleteSchedule(
  principal: RbacPrincipal,
  id: string,
  { source }: { source: Source },
): Promise<ScheduledTask> {
  return getStorage().transaction(async () => {
    const existing = await getScheduledTaskById(id);
    if (!existing) throw notFound();
    authorize(deleteGates(principal, existing, source));
    if (!(await deleteScheduledTask(id))) throw notFound();
    return existing;
  });
}
