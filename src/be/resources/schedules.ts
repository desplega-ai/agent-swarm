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
 * After the RBAC check, the managed lock (gates.ts) refuses a change to the
 * package fields of a schedule that an extension manages, and its delete.
 *
 * Internal writers (the scheduler, the seeders, the extension asset adapters,
 * defer-task) call the raw db functions. scripts/check-resource-writes.ts keeps
 * src/http/ and src/tools/ off them.
 */
import type { RbacCheck, RbacPrincipal } from "../../rbac";
import { calculateNextRun } from "../../scheduler/scheduler";
import type { ScheduledTask } from "../../types";
import {
  type CreateScheduledTaskData,
  createScheduledTask,
  deleteScheduledTask,
  getScheduledTaskById,
  type UpdateScheduledTaskData,
  updateScheduledTask,
} from "../db";
import { changesScheduleTarget, mergeScheduleTiming } from "../schedules/validate";
import { getStorage } from "../storage";
import { scheduleWriteCheck, workerWritesRestricted } from "../worker-write-restriction";
import {
  ResourceConflictError,
  ResourceForbiddenError,
  ResourceInvalidError,
  ResourceNotFoundError,
} from "./errors";
import { authorize, type Gate, lockManagedAsset, lockPackageFields, precheck } from "./gates";

type Source = "http" | "mcp";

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

/** Authorize the update and check the pending run against the row in the transaction. */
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
    // A timer or Run now can consume the occurrence after the caller validates
    // its snapshot. A stale edit must not restore the deadline or re-enable it.
    if (existing.scheduleType === "one_time" && !existing.enabled && existing.lastRunAt) {
      throw new ResourceConflictError(
        "One-time schedule has already executed. Create a new one instead.",
      );
    }
    const patch = await lockPackageFields("schedule", existing, changes);
    // A pause can clear the deadline after the caller saw an already enabled schedule.
    // Keep any pending run and never mutate the caller's patch across transaction retries.
    let nextRunAt = patch.nextRunAt;
    if (
      existing.scheduleType === "recurring" &&
      patch.enabled &&
      !existing.nextRunAt &&
      nextRunAt === undefined
    ) {
      const timing = mergeScheduleTiming(
        {
          cronExpression: existing.cronExpression ?? null,
          intervalMs: existing.intervalMs ?? null,
        },
        patch,
      );
      try {
        nextRunAt = calculateNextRun({
          ...existing,
          cronExpression: timing.mergedCron ?? undefined,
          intervalMs: timing.mergedInterval ?? undefined,
          timezone: patch.timezone ?? existing.timezone,
        });
      } catch {
        throw new ResourceInvalidError("Cannot calculate the next run for this schedule.");
      }
    }
    const updated = await updateScheduledTask(id, { ...patch, nextRunAt });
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
    await lockManagedAsset("schedule", existing, "delete");
    if (!(await deleteScheduledTask(id))) throw notFound();
    return existing;
  });
}
