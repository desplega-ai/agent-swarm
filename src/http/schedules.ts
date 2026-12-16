import type { IncomingMessage, ServerResponse } from "node:http";
import { CronExpressionParser } from "cron-parser";
import { z } from "zod";
import { canWriteSchedule, workerWritesRestricted } from "@/be/worker-write-restriction";
import { AssetKeyAuthorizationError } from "../be/asset-key-auth";
import { ForkDependencyError } from "../be/assets/fork-dependencies";
import { resolveHttpAuditUserId, resolveHttpRequesterUserId } from "../be/audit-user";
import { parseScheduleInstant } from "../be/date-utils";
import {
  createScheduledTask,
  deleteScheduledTask,
  extensionAgentAssignmentError,
  getAgentById,
  getScheduledTaskById,
  getScheduledTaskByName,
  getScheduledTasks,
  getWorkflow,
  isExtensionAgent,
  updateScheduledTask,
  withFavoriteFlags,
} from "../be/db";
import {
  modelGroupRefError,
  modelProfileRefError,
  scheduleProfileUpdate,
  taskProfileError,
} from "../be/db/model-profiles";
import {
  AutomationWriteError,
  checkScheduleUserWrite,
  normalizeScheduleUserChanges,
} from "../be/extensions/automation-write";
import { checkManagedWrite, ManagedAssetError } from "../be/extensions/managed-lock";
import { withAssetOwner, withManagedBy } from "../be/extensions/ownership";
import { explicitModelErrorForAgent } from "../be/model-validation";
import {
  changesScheduleTarget,
  mergeScheduleTiming,
  validateRecurringTiming,
} from "../be/schedules/validate";
import { getScript } from "../be/scripts/db";
import { getStorage } from "../be/storage";
import { can } from "../rbac";
import {
  calculateNextRun,
  dispatchManualSchedule,
  ScheduleCallerReviewError,
  ScheduleFireBlockedError,
} from "../scheduler/scheduler";
import {
  AgentTaskSchema,
  AssetKeySchema,
  AutomationIntegrationIdSchema,
  ModelTierSchema,
  ScheduledTaskSchema,
  ScheduledTaskTargetTypeSchema,
  splitLegacyModelAlias,
} from "../types";
import { getRequestAuth } from "../utils/request-auth-context";
import { authorizeHttpAssetKeyWrite } from "./asset-key-write";
import { resolveHttpFavoriteOwner } from "./favorite-owner";
import { agentFirstPrincipal, refuseRestrictedWrite, writePrincipal } from "./request-principal";
import { route } from "./route-def";
import { jsonError } from "./utils";

// ─── Route Definitions ───────────────────────────────────────────────────────

const scheduleUpdateBodySchema = z.object({
  key: AssetKeySchema.optional(),
  name: z.string().optional(),
  description: z.string().optional(),
  cronExpression: z.string().nullable().optional(),
  intervalMs: z.number().int().positive().nullable().optional(),
  taskTemplate: z.string().optional(),
  taskType: z.string().optional(),
  tags: z.array(z.string()).optional(),
  priority: z.number().int().min(0).max(100).optional(),
  targetAgentId: z.string().nullable().optional(),
  enabled: z.boolean().optional(),
  timezone: z.string().optional(),
  model: z.string().nullable().optional(),
  modelTier: ModelTierSchema.nullable().optional(),
  /** Model profile for every fired task. Exclusive with model/modelTier; setting one clears the other. */
  profile: z.string().nullable().optional(),
  /** Model group for every fired task. Exclusive with model/modelTier/profile; setting one clears the others. */
  modelGroup: z.string().nullable().optional(),
  /** Accept a `model` the catalog does not list (a custom id). Without it an unknown id is a 400. */
  allowCustomModel: z.boolean().optional(),
  nextRunAt: z.string().nullable().optional(),
  targetType: ScheduledTaskTargetTypeSchema.optional(),
  workflowId: z.string().uuid().nullable().optional(),
  scriptName: z.string().nullable().optional(),
  scriptArgs: z.record(z.string(), z.unknown()).nullable().optional(),
  params: z.record(z.string(), z.unknown()).optional(),
  requiredParams: z.array(z.string()).optional(),
  requires: z.array(AutomationIntegrationIdSchema).optional(),
});

// `ScheduledTaskSchema` carries `.refine()` checks, so Zod v4 forbids the
// plain `.extend()` / `.omit()` chain-builders here (they throw at call
// time: "Object schemas containing refinements cannot be extended/omitted.
// Use `.safeExtend()` instead."). Use `.safeExtend()` for additive shapes,
// and build the taskTemplate-dropping summary shape from `.shape` directly.

/** Full schedule row decorated with the caller's favorite flag (full-mode `listSchedules`). */
const scheduleWithFavoriteSchema = ScheduledTaskSchema.safeExtend({ favorite: z.boolean() });

/**
 * `getSchedule` response: `favorite` is optional because the handler falls
 * back to the undecorated row (`decorated ?? schedule`) if `withFavoriteFlags`
 * ever returned an empty array — structurally unreachable for a 1-row input,
 * but the schema stays honest about what the code could send.
 */
const scheduleWithOptionalFavoriteSchema = ScheduledTaskSchema.safeExtend({
  favorite: z.boolean().optional(),
});

/** Slim list row — `taskTemplate` swapped for a bounded preview (see `ScheduledTaskSummary`). */
const { taskTemplate: _omittedTaskTemplate, ...scheduleShapeWithoutTemplate } =
  ScheduledTaskSchema.shape;
export const scheduleSummaryWithFavoriteSchema = z.object({
  ...scheduleShapeWithoutTemplate,
  taskTemplatePreview: z.string(),
  favorite: z.boolean(),
});

const createSchedule = route({
  method: "post",
  path: "/api/schedules",
  pattern: ["api", "schedules"],
  summary: "Create a new schedule",
  tags: ["Schedules"],
  body: z.object({
    key: AssetKeySchema.optional(),
    name: z.string().min(1),
    description: z.string().optional(),
    cronExpression: z.string().optional(),
    intervalMs: z.number().int().positive().optional(),
    taskTemplate: z.string().min(1).optional(),
    taskType: z.string().optional(),
    tags: z.array(z.string()).optional(),
    priority: z.number().int().min(0).max(100).optional(),
    targetAgentId: z.string().optional(),
    enabled: z.boolean().optional(),
    timezone: z.string().optional(),
    model: z.string().optional(),
    modelTier: ModelTierSchema.optional(),
    /** Model profile for every fired task. Exclusive with model/modelTier. */
    profile: z.string().optional(),
    /** Model group for every fired task. Exclusive with model/modelTier/profile. */
    modelGroup: z.string().optional(),
    /** Accept a `model` the catalog does not list (a custom id). Without it an unknown id is a 400. */
    allowCustomModel: z.boolean().optional(),
    scheduleType: z.enum(["recurring", "one_time"]).optional(),
    targetType: ScheduledTaskTargetTypeSchema.optional(),
    workflowId: z.string().uuid().optional(),
    scriptName: z.string().optional(),
    scriptArgs: z.record(z.string(), z.unknown()).optional(),
    params: z.record(z.string(), z.unknown()).optional(),
    requiredParams: z.array(z.string()).optional(),
    requires: z.array(AutomationIntegrationIdSchema).optional(),
    delayMs: z.number().int().positive().optional(),
    runAt: z.string().optional(),
  }),
  responses: {
    201: { description: "Schedule created", schema: ScheduledTaskSchema },
    400: { description: "Validation error" },
    409: { description: "Duplicate name" },
  },
  rbac: {
    ungated: "matches PATCH /api/schedules/{id}: bearer-authenticated agents may manage schedules",
  },
});

const runScheduleNow = route({
  method: "post",
  path: "/api/schedules/{id}/run",
  pattern: ["api", "schedules", null, "run"],
  summary: "Run a schedule immediately",
  tags: ["Schedules"],
  params: z.object({ id: z.string() }),
  responses: {
    200: {
      description: "Schedule run triggered",
      schema: z.object({
        schedule: ScheduledTaskSchema.nullable(),
        workflowRunIds: z.array(z.string()).optional(),
        task: AgentTaskSchema.optional(),
      }),
    },
    400: { description: "Schedule is disabled or unavailable" },
    403: { description: "Forbidden schedule execution" },
    404: { description: "Schedule not found" },
    409: { description: "An extension's pre.schedule.fire hook blocked the run" },
  },
  rbac: { permission: "schedule.run.any" },
});

/** What to do when a manual run pauses for caller review. The runbook gives the same steps. */
const CALLER_REVIEW_ACTION =
  "No run started. To run this content, fork the schedule with your own user token or as the Lead. The fork starts disabled and has you as its creator. Review the fork, then enable it and run it.";

const listSchedules = route({
  method: "get",
  path: "/api/schedules",
  pattern: ["api", "schedules"],
  summary: "List schedules",
  description:
    "Returns schedules with the full `taskTemplate` replaced by a short `taskTemplatePreview` by default — list views never render the full template. Pass `fields=full` to restore `taskTemplate`. Fetch the full template via `GET /api/schedules/{id}`.",
  tags: ["Schedules"],
  query: z.object({
    enabled: z
      .enum(["true", "false"])
      .optional()
      .transform((v) => (v === undefined ? undefined : v === "true")),
    name: z.string().optional(),
    scheduleType: z.enum(["recurring", "one_time"]).optional(),
    targetType: ScheduledTaskTargetTypeSchema.optional(),
    workflowId: z.string().uuid().optional(),
    scriptName: z.string().optional(),
    hideCompleted: z
      .enum(["true", "false"])
      .optional()
      .transform((v) => (v === undefined ? undefined : v === "true")),
    consecutiveErrorsMin: z.coerce.number().int().min(0).optional(),
    lastRunStatus: z.enum(["failed", "succeeded"]).optional(),
    /** `full` restores the legacy shape (includes `taskTemplate`); default is slim. */
    fields: z.enum(["full", "slim"]).optional(),
    key: AssetKeySchema.optional(),
    keyPrefix: AssetKeySchema.optional(),
  }),
  responses: {
    200: {
      description: "List of schedules",
      schema: z.object({
        schedules: z.union([
          z.array(scheduleSummaryWithFavoriteSchema),
          z.array(scheduleWithFavoriteSchema),
        ]),
        count: z.number().int(),
      }),
    },
  },
});

const getSchedule = route({
  method: "get",
  path: "/api/schedules/{id}",
  pattern: ["api", "schedules", null],
  summary: "Get a schedule by ID",
  tags: ["Schedules"],
  params: z.object({ id: z.string() }),
  responses: {
    200: { description: "Schedule details", schema: scheduleWithOptionalFavoriteSchema },
    404: { description: "Schedule not found" },
  },
});

const updateSchedule = route({
  method: "put",
  path: "/api/schedules/{id}",
  pattern: ["api", "schedules", null],
  summary: "Update a schedule",
  tags: ["Schedules"],
  params: z.object({ id: z.string() }),
  body: scheduleUpdateBodySchema,
  responses: {
    200: { description: "Schedule updated", schema: ScheduledTaskSchema.nullable() },
    400: { description: "Validation error" },
    403: { description: "Forbidden mutation or asset managed by an extension" },
    404: { description: "Schedule not found" },
    409: { description: "Duplicate name" },
  },
  rbac: {
    ungated: "matches PATCH /api/schedules/{id}: bearer-authenticated agents may manage schedules",
  },
});

const patchSchedule = route({
  method: "patch",
  path: "/api/schedules/{id}",
  pattern: ["api", "schedules", null],
  summary: "Patch a schedule",
  description:
    "Partially updates a schedule by shallow-merging provided fields over the existing row.",
  tags: ["Schedules"],
  params: z.object({ id: z.string() }),
  body: scheduleUpdateBodySchema,
  responses: {
    200: { description: "Schedule patched", schema: ScheduledTaskSchema.nullable() },
    400: { description: "Validation error" },
    403: { description: "Forbidden mutation or asset managed by an extension" },
    404: { description: "Schedule not found" },
    409: { description: "Duplicate name" },
  },
  rbac: {
    ungated:
      "matches existing schedule update/delete posture: bearer-authenticated agents may manage schedules",
  },
});

const deleteSchedule = route({
  method: "delete",
  path: "/api/schedules/{id}",
  pattern: ["api", "schedules", null],
  summary: "Delete a schedule",
  tags: ["Schedules"],
  params: z.object({ id: z.string() }),
  responses: {
    200: { description: "Schedule deleted", schema: z.object({ success: z.literal(true) }) },
    403: { description: "Forbidden mutation or asset managed by an extension" },
    404: { description: "Schedule not found" },
  },
  rbac: {
    ungated: "matches PATCH /api/schedules/{id}: bearer-authenticated agents may manage schedules",
  },
});

// ─── Handler ─────────────────────────────────────────────────────────────────

export async function handleSchedules(
  req: IncomingMessage,
  res: ServerResponse,
  pathSegments: string[],
  queryParams: URLSearchParams,
  myAgentId: string | undefined,
): Promise<boolean> {
  if (listSchedules.match(req.method, pathSegments)) {
    const parsed = await listSchedules.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const filters = {
      enabled: parsed.query.enabled,
      name: parsed.query.name,
      scheduleType: parsed.query.scheduleType,
      targetType: parsed.query.targetType,
      workflowId: parsed.query.workflowId,
      scriptName: parsed.query.scriptName,
      hideCompleted: parsed.query.hideCompleted,
      consecutiveErrorsMin: parsed.query.consecutiveErrorsMin,
      lastRunStatus: parsed.query.lastRunStatus,
      key: parsed.query.key,
      keyPrefix: parsed.query.keyPrefix,
    };
    // List responses default to slim (no full `taskTemplate`); `?fields=full` restores it.
    const schedules =
      parsed.query.fields === "full"
        ? await getScheduledTasks(filters)
        : await getScheduledTasks(filters, { slim: true });
    const favoriteScope = (await resolveHttpFavoriteOwner(req, myAgentId))?.scope;
    const decoratedSchedules = await withFavoriteFlags(schedules, {
      favoriteScope,
      itemType: "schedule",
    });
    listSchedules.respond(res, 200, {
      schedules: await withManagedBy("schedule", decoratedSchedules),
      count: decoratedSchedules.length,
    });
    return true;
  }

  if (createSchedule.match(req.method, pathSegments)) {
    const parsed = await createSchedule.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (await refuseRestrictedWrite(req, res, myAgentId, "schedule.write.any")) return true;
    const body = parsed.body;

    const isOneTime = body.scheduleType === "one_time";

    // Cross-field validation
    if (isOneTime) {
      if (body.cronExpression || body.intervalMs) {
        jsonError(
          res,
          "One-time schedules cannot use cronExpression or intervalMs. Use delayMs or runAt.",
          400,
        );
        return true;
      }
      if (!body.delayMs && !body.runAt) {
        jsonError(res, "One-time schedules require either delayMs or runAt.", 400);
        return true;
      }
      if (body.delayMs && body.runAt) {
        jsonError(res, "Provide either delayMs or runAt, not both.", 400);
        return true;
      }
      if (body.runAt) {
        const instant = parseScheduleInstant(body.runAt);
        if (!instant) {
          jsonError(res, "runAt must be a valid timestamp.", 400);
          return true;
        }
        if (instant.getTime() <= Date.now()) {
          jsonError(res, "runAt must be in the future.", 400);
          return true;
        }
      }
    } else {
      if (body.delayMs || body.runAt) {
        jsonError(
          res,
          "delayMs and runAt are only for one-time schedules. Set scheduleType to 'one_time'.",
          400,
        );
        return true;
      }
      if (!body.cronExpression && !body.intervalMs) {
        jsonError(res, "Either cronExpression or intervalMs must be provided.", 400);
        return true;
      }
    }

    if (body.cronExpression) {
      try {
        CronExpressionParser.parse(body.cronExpression);
      } catch {
        jsonError(res, "Invalid cron expression", 400);
        return true;
      }
    }

    const existing = await getScheduledTaskByName(body.name);
    if (existing) {
      jsonError(res, "Schedule with this name already exists", 409);
      return true;
    }

    if (body.targetAgentId) {
      const agent = await getAgentById(body.targetAgentId);
      if (!agent) {
        jsonError(res, "Target agent not found", 400);
        return true;
      }
      if (isExtensionAgent(agent)) {
        jsonError(res, extensionAgentAssignmentError(agent), 400);
        return true;
      }
    }

    const targetType = body.targetType ?? "agent-task";
    if (targetType === "agent-task" && !body.taskTemplate) {
      jsonError(res, "taskTemplate is required when targetType is 'agent-task'.", 400);
      return true;
    }
    if (targetType === "workflow") {
      if (!body.workflowId) {
        jsonError(res, "workflowId is required when targetType is 'workflow'.", 400);
        return true;
      }
      if (!(await getWorkflow(body.workflowId))) {
        jsonError(res, `Workflow not found: ${body.workflowId}`, 400);
        return true;
      }
    }
    if (targetType === "script") {
      if (!body.scriptName) {
        jsonError(res, "scriptName is required when targetType is 'script'.", 400);
        return true;
      }
      if (!(await getScript({ name: body.scriptName, scope: "global" }))) {
        jsonError(res, `Script not found: ${body.scriptName}`, 400);
        return true;
      }
    }

    const modelError = await explicitModelErrorForAgent({
      model: splitLegacyModelAlias({ model: body.model, modelTier: body.modelTier }).model,
      allowCustomModel: body.allowCustomModel,
      agentId: body.targetAgentId,
    });
    if (modelError) {
      jsonError(res, modelError, 400);
      return true;
    }
    const profileError = await taskProfileError({
      profile: body.profile,
      model: body.model,
      modelTier: body.modelTier,
      modelGroup: body.modelGroup,
      agentId: body.targetAgentId,
    });
    if (profileError) {
      jsonError(res, profileError, 400);
      return true;
    }

    try {
      const trustedUserId = await resolveHttpRequesterUserId(req, myAgentId);
      let key: string | undefined;
      try {
        key = body.key
          ? await authorizeHttpAssetKeyWrite(req, myAgentId, body.key, trustedUserId)
          : undefined;
      } catch (error) {
        if (error instanceof AssetKeyAuthorizationError) {
          jsonError(res, error.message, error.statusCode);
          return true;
        }
        throw error;
      }
      let nextRunAt: string | undefined;
      if (isOneTime) {
        nextRunAt = body.delayMs ? new Date(Date.now() + body.delayMs).toISOString() : body.runAt;
      } else if (body.enabled !== false) {
        const tempSchedule = {
          cronExpression: body.cronExpression || null,
          intervalMs: body.intervalMs || null,
          timezone: body.timezone || "UTC",
        };
        if (tempSchedule.cronExpression || tempSchedule.intervalMs) {
          // biome-ignore lint/suspicious/noExplicitAny: need partial ScheduledTask for calculateNextRun
          nextRunAt = calculateNextRun(tempSchedule as any);
        }
      }

      const schedule = await createScheduledTask({
        key,
        name: body.name,
        description: body.description,
        cronExpression: body.cronExpression,
        intervalMs: body.intervalMs,
        taskTemplate: body.taskTemplate,
        taskType: body.taskType,
        tags: body.tags,
        priority: body.priority,
        targetAgentId: body.targetAgentId,
        enabled: body.enabled,
        nextRunAt,
        timezone: body.timezone,
        ...splitLegacyModelAlias({ model: body.model, modelTier: body.modelTier }),
        profile: body.profile?.trim() || undefined,
        modelGroup: body.modelGroup?.trim() || undefined,
        scheduleType: body.scheduleType,
        targetType: body.targetType,
        workflowId: body.workflowId,
        scriptName: body.scriptName,
        scriptArgs: body.scriptArgs,
        params: body.params,
        requiredParams: body.requiredParams,
        requires: body.requires,
        createdByAgentId: myAgentId,
        // Not the audit header: a schedule fires its tasks as requested by created_by.
        createdBy: trustedUserId ?? undefined,
      });

      createSchedule.respond(res, 201, await withAssetOwner("schedule", schedule));
    } catch (error) {
      // The profile or group was deleted between taskProfileError and the insert.
      if (modelGroupRefError(error)) {
        jsonError(res, `Unknown model group "${body.modelGroup}".`, 400);
        return true;
      }
      if (modelProfileRefError(error) === "missing") {
        jsonError(res, `Unknown model profile "${body.profile}".`, 400);
        return true;
      }
      jsonError(res, "Failed to create schedule", 500);
    }
    return true;
  }

  if (runScheduleNow.match(req.method, pathSegments)) {
    const parsed = await runScheduleNow.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const schedule = await getScheduledTaskById(parsed.params.id);

    if (!schedule) {
      jsonError(res, "Schedule not found", 404);
      return true;
    }

    // A schedule runs as its creator. An agent-bound token may run it only as
    // its creator or a lead.
    if (
      getRequestAuth(req)?.kind === "agent" &&
      !can({
        principal: await agentFirstPrincipal(req, myAgentId),
        verb: "schedule.run.any",
        resource: { kind: "owned", ownerAgentId: schedule.createdByAgentId },
        source: "http",
      }).allow
    ) {
      jsonError(
        res,
        `Schedule "${schedule.name}" runs as the agent that created it. Only that agent or a lead can run it.`,
        403,
      );
      return true;
    }

    try {
      // Read the owner before dispatch. A failed read after dispatch would report an error
      // for a run that already started, and a retry would start it again.
      const ownership = await withAssetOwner("schedule", { id: schedule.id });
      const result = await dispatchManualSchedule(schedule, myAgentId);
      if (!result) {
        jsonError(
          res,
          schedule.enabled ? "Schedule is no longer pending" : "Schedule is disabled",
          400,
        );
        return true;
      }

      const { workflowRunIds, task } = result;
      const updatedSchedule = await getScheduledTaskById(parsed.params.id);
      runScheduleNow.respond(res, 200, {
        schedule: updatedSchedule ? { ...updatedSchedule, ...ownership } : null,
        workflowRunIds,
        task,
      });
    } catch (error) {
      if (error instanceof ManagedAssetError) throw error;
      if (error instanceof ScheduleFireBlockedError) {
        jsonError(res, error.message, 409);
        return true;
      }
      // An intended refusal, not a server fault: the schedule has no verified caller.
      if (error instanceof ScheduleCallerReviewError) {
        jsonError(res, `${error.message}. ${CALLER_REVIEW_ACTION}`, 403);
        return true;
      }
      jsonError(
        res,
        error instanceof Error ? error.message : "Failed to run schedule",
        error instanceof AutomationWriteError
          ? error.status
          : error instanceof ForkDependencyError
            ? error.status
            : 500,
      );
    }
    return true;
  }

  if (getSchedule.match(req.method, pathSegments)) {
    const parsed = await getSchedule.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const schedule = await getScheduledTaskById(parsed.params.id);

    if (!schedule) {
      jsonError(res, "Schedule not found", 404);
      return true;
    }

    const favoriteScope = (await resolveHttpFavoriteOwner(req, myAgentId))?.scope;
    const [decorated] = await withFavoriteFlags([schedule], {
      favoriteScope,
      itemType: "schedule",
    });
    getSchedule.respond(res, 200, await withAssetOwner("schedule", decorated ?? schedule));
    return true;
  }

  if (
    updateSchedule.match(req.method, pathSegments) ||
    patchSchedule.match(req.method, pathSegments)
  ) {
    const routeHandle = updateSchedule.match(req.method, pathSegments)
      ? updateSchedule
      : patchSchedule;
    const requestParsed = await routeHandle.parse(req, res, pathSegments, queryParams);
    if (!requestParsed) return true;
    try {
      const schedule = await getStorage().transaction(async () => {
        const existing = await getScheduledTaskById(requestParsed.params.id);
        if (!existing) throw new AutomationWriteError("Schedule not found", 404);
        const parsed = {
          ...requestParsed,
          body: normalizeScheduleUserChanges(existing, requestParsed.body),
        };
        const body = parsed.body as Record<string, unknown>;
        if (parsed.body.key !== undefined) {
          try {
            body.key = await authorizeHttpAssetKeyWrite(req, myAgentId, parsed.body.key);
          } catch (error) {
            if (error instanceof AssetKeyAuthorizationError) {
              throw new AutomationWriteError(error.message, error.statusCode);
            }
            throw error;
          }
        }
        // The escape hatch is a request flag, not a schedule column. `body` aliases
        // `parsed.body`, so read the flag before stripping it.
        const allowCustomModel = parsed.body.allowCustomModel;
        delete body.allowCustomModel;
        if (workerWritesRestricted()) {
          const writer = await writePrincipal(getRequestAuth(req), myAgentId);
          if (!canWriteSchedule(writer, existing, "http", parsed.body)) {
            throw new AutomationWriteError(
              "Forbidden: changing schedules requires a lead, operator, user, or the owner of a deferral.",
              403,
            );
          }
        } else if (existing.taskType === "deferred") {
          // A deferral continues its owner's task, in that task's chat thread when
          // it has one (src/scheduler/schedule-task.ts). An agent may change it only
          // as its owner or a lead, as in the patch-schedule and update-schedule tools.
          const principal = await agentFirstPrincipal(req, myAgentId);
          if (
            principal.kind === "agent" &&
            !can({
              principal,
              verb: "schedule.deferral.update.any",
              resource: { kind: "owned", ownerAgentId: existing.createdByAgentId },
              source: "http",
            }).allow
          ) {
            throw new AutomationWriteError(
              `Schedule "${existing.name}" defers another agent's task. Only that agent or a lead can change it.`,
              403,
            );
          }
        }
        // A schedule fires as its creator. An agent may change what it runs only
        // as its creator or a lead, as in the patch-schedule and update-schedule tools.
        if (changesScheduleTarget(existing, parsed.body)) {
          const principal = await agentFirstPrincipal(req, myAgentId);
          if (
            principal.kind === "agent" &&
            !can({
              principal,
              verb: "schedule.target.update.any",
              resource: { kind: "owned", ownerAgentId: existing.createdByAgentId },
              source: "http",
            }).allow
          ) {
            throw new AutomationWriteError(
              `Schedule "${existing.name}" runs as the agent that created it. Only that agent or a lead can change its targetType, taskTemplate, workflowId, scriptName, scriptArgs or params.`,
              403,
            );
          }
        }
        // A move to another agent re-judges the stored model against the new harness.
        const agentChanged =
          parsed.body.targetAgentId !== undefined &&
          parsed.body.targetAgentId !== existing.targetAgentId;
        const profileUpdate = await scheduleProfileUpdate(existing, parsed.body);
        if (profileUpdate.error !== undefined) {
          throw new AutomationWriteError(profileUpdate.error, 400);
        }
        if (parsed.body.model !== undefined || parsed.body.modelTier !== undefined) {
          const normalizedModel = splitLegacyModelAlias({
            model: parsed.body.model,
            modelTier: parsed.body.modelTier,
          });
          // A model the schedule already stores is not re-judged, so an unrelated edit still saves.
          if (normalizedModel.model !== existing.model || agentChanged) {
            const modelError = await explicitModelErrorForAgent({
              model: normalizedModel.model,
              allowCustomModel: allowCustomModel || normalizedModel.model === existing.model,
              agentId: parsed.body.targetAgentId ?? existing.targetAgentId,
            });
            if (modelError) {
              throw new AutomationWriteError(modelError, 400);
            }
          }
          if (parsed.body.model !== undefined) body.model = normalizedModel.model ?? null;
          if (parsed.body.modelTier !== undefined || normalizedModel.modelTier) {
            body.modelTier = normalizedModel.modelTier ?? null;
          }
        } else if (
          agentChanged &&
          existing.model &&
          !profileUpdate.fields.profile &&
          !profileUpdate.fields.modelGroup
        ) {
          // Harness only: the stored id already passed the catalog check when it was written.
          const modelError = await explicitModelErrorForAgent({
            model: existing.model,
            allowCustomModel: true,
            agentId: parsed.body.targetAgentId ?? existing.targetAgentId,
          });
          if (modelError) {
            throw new AutomationWriteError(modelError, 400);
          }
        }
        Object.assign(body, profileUpdate.fields);

        // Reject updates on completed one-time schedules
        if (existing.scheduleType === "one_time" && !existing.enabled && existing.lastRunAt) {
          throw new AutomationWriteError(
            "One-time schedule has already executed. Create a new one instead.",
            400,
          );
        }

        // Validate merged timing state — catches cases where one side is null in the DB
        // and the patch nulls the other, which the schema-level check cannot see.
        if (existing.scheduleType !== "one_time") {
          const timing = mergeScheduleTiming(
            {
              cronExpression: existing.cronExpression ?? null,
              intervalMs: existing.intervalMs ?? null,
            },
            { cronExpression: parsed.body.cronExpression, intervalMs: parsed.body.intervalMs },
          );
          if (validateRecurringTiming(timing)) {
            throw new AutomationWriteError(
              "At least one of intervalMs or cronExpression must be set",
              400,
            );
          }
        }

        if (parsed.body.cronExpression) {
          try {
            CronExpressionParser.parse(parsed.body.cronExpression);
          } catch {
            throw new AutomationWriteError("Invalid cron expression", 400);
          }
        }

        if (parsed.body.targetAgentId) {
          const agent = await getAgentById(parsed.body.targetAgentId);
          if (!agent) {
            throw new AutomationWriteError("Target agent not found", 400);
          }
          if (isExtensionAgent(agent)) {
            throw new AutomationWriteError(extensionAgentAssignmentError(agent), 400);
          }
        }

        // Cross-field targetType validation — merge patch over existing, then
        // check the target-specific field is present and (for workflow/script)
        // resolves to a real row.
        const mergedTargetType = parsed.body.targetType ?? existing.targetType;
        const mergedTaskTemplate =
          parsed.body.taskTemplate !== undefined ? parsed.body.taskTemplate : existing.taskTemplate;
        const mergedWorkflowId =
          parsed.body.workflowId !== undefined ? parsed.body.workflowId : existing.workflowId;
        const mergedScriptName =
          parsed.body.scriptName !== undefined ? parsed.body.scriptName : existing.scriptName;

        if (mergedTargetType === "agent-task" && !mergedTaskTemplate) {
          throw new AutomationWriteError(
            "taskTemplate is required when targetType is 'agent-task'.",
            400,
          );
        }
        if (mergedTargetType === "workflow") {
          if (!mergedWorkflowId) {
            throw new AutomationWriteError(
              "workflowId is required when targetType is 'workflow'.",
              400,
            );
          }
          if (!(await getWorkflow(mergedWorkflowId))) {
            throw new AutomationWriteError(`Workflow not found: ${mergedWorkflowId}`, 400);
          }
        }
        if (mergedTargetType === "script") {
          if (!mergedScriptName) {
            throw new AutomationWriteError(
              "scriptName is required when targetType is 'script'.",
              400,
            );
          }
          if (!(await getScript({ name: mergedScriptName, scope: "global" }))) {
            throw new AutomationWriteError(`Script not found: ${mergedScriptName}`, 400);
          }
        }

        if (parsed.body.name && parsed.body.name !== existing.name) {
          const nameConflict = await getScheduledTaskByName(parsed.body.name);
          if (nameConflict) {
            throw new AutomationWriteError("Schedule with this name already exists", 409);
          }
        }

        if (
          typeof parsed.body.nextRunAt === "string" &&
          !parseScheduleInstant(parsed.body.nextRunAt)
        ) {
          throw new AutomationWriteError("nextRunAt must be a valid timestamp.", 400);
        }
        // Recalculate nextRunAt when timing fields or enabled status changes
        const newEnabled =
          parsed.body.enabled !== undefined ? parsed.body.enabled : existing.enabled;
        const cronTimezoneChanged =
          Boolean(existing.cronExpression) &&
          parsed.body.timezone !== undefined &&
          parsed.body.timezone !== existing.timezone;
        if (existing.scheduleType === "one_time") {
          const deadline =
            parsed.body.nextRunAt === undefined ? existing.nextRunAt : parsed.body.nextRunAt;
          if (newEnabled && !deadline) {
            throw new AutomationWriteError(
              "Set nextRunAt to enable a one-time schedule without a deadline.",
              400,
            );
          }
        } else {
          if (!newEnabled) {
            // Only the pause write should clear the deadline. An edit based on a
            // paused snapshot could otherwise clear a concurrent resume's next run.
            body.nextRunAt = parsed.body.enabled === false ? null : undefined;
          } else if (
            parsed.body.cronExpression !== undefined ||
            parsed.body.intervalMs !== undefined ||
            cronTimezoneChanged ||
            (parsed.body.enabled === true && !existing.enabled)
          ) {
            const timing = mergeScheduleTiming(
              {
                cronExpression: existing.cronExpression ?? null,
                intervalMs: existing.intervalMs ?? null,
              },
              { cronExpression: parsed.body.cronExpression, intervalMs: parsed.body.intervalMs },
            );
            if (timing.mergedCron || timing.mergedInterval) {
              try {
                body.nextRunAt = calculateNextRun({
                  ...existing,
                  cronExpression: timing.mergedCron ?? undefined,
                  intervalMs: timing.mergedInterval ?? undefined,
                  timezone: parsed.body.timezone ?? existing.timezone,
                });
              } catch {
                throw new AutomationWriteError(
                  "Cannot calculate the next run for this schedule.",
                  400,
                );
              }
            }
          }
          if (newEnabled && body.nextRunAt === null) {
            throw new AutomationWriteError(
              "Disable the recurring schedule to clear nextRunAt.",
              400,
            );
          }
        }

        // The audit pair describes this write: the person is null when unknown,
        // never left over from an earlier writer.
        body.updatedBy = await resolveHttpAuditUserId(req, myAgentId);
        body.updatedByAgentId = myAgentId ?? null;
        const effective = await checkScheduleUserWrite(existing, body, myAgentId);
        let schedule: Awaited<ReturnType<typeof updateScheduledTask>>;
        try {
          schedule = await updateScheduledTask(parsed.params.id, effective);
        } catch (error) {
          // The profile or group was deleted between scheduleProfileUpdate and the write.
          if (modelGroupRefError(error)) {
            throw new AutomationWriteError(`Unknown model group "${body.modelGroup}".`, 400);
          }
          if (modelProfileRefError(error) !== "missing") throw error;
          throw new AutomationWriteError(`Unknown model profile "${body.profile}".`, 400);
        }
        return schedule;
      });
      routeHandle.respond(res, 200, schedule ? await withAssetOwner("schedule", schedule) : null);
    } catch (error) {
      if (!(error instanceof AutomationWriteError) && !(error instanceof ForkDependencyError))
        throw error;
      jsonError(res, error.message, error.status);
    }
    return true;
  }

  if (deleteSchedule.match(req.method, pathSegments)) {
    const parsed = await deleteSchedule.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    try {
      await getStorage().transaction(async () => {
        if (workerWritesRestricted()) {
          const principal = await writePrincipal(getRequestAuth(req), myAgentId);
          const existing = await getScheduledTaskById(parsed.params.id);
          if (!existing) {
            throw new AutomationWriteError("Schedule not found", 404);
          }
          if (!canWriteSchedule(principal, existing, "http")) {
            throw new AutomationWriteError(
              "Forbidden: changing schedules requires a lead, operator, user, or the owner of a deferral.",
              403,
            );
          }
        }
        await checkManagedWrite("schedule", parsed.params.id, "delete", myAgentId);
        const deleted = await deleteScheduledTask(parsed.params.id);

        if (!deleted) {
          throw new AutomationWriteError("Schedule not found", 404);
        }
      });
    } catch (error) {
      if (!(error instanceof AutomationWriteError) && !(error instanceof ForkDependencyError))
        throw error;
      jsonError(res, error.message, error.status);
      return true;
    }

    deleteSchedule.respond(res, 200, { success: true });
    return true;
  }

  return false;
}
