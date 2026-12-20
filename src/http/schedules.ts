import type { IncomingMessage, ServerResponse } from "node:http";
import { CronExpressionParser } from "cron-parser";
import { z } from "zod";
import { workerWritesRestricted } from "@/be/worker-write-restriction";
import { AssetKeyAuthorizationError } from "../be/asset-key-auth";
import { resolveHttpAuditUserId, resolveHttpRequesterUserId } from "../be/audit-user";
import { parseScheduleInstant } from "../be/date-utils";
import {
  extensionAgentAssignmentError,
  getAgentById,
  getScheduledTaskById,
  getScheduledTaskByName,
  getScheduledTasks,
  getWorkflow,
  isExtensionAgent,
  withFavoriteFlags,
} from "../be/db";
import {
  modelGroupRefError,
  modelProfileRefError,
  scheduleProfileUpdate,
  taskProfileError,
} from "../be/db/model-profiles";
import { oneWithManagedBy, withManagedBy } from "../be/extensions/ownership";
import { explicitModelErrorForAgent } from "../be/model-validation";
import {
  assertCanCreateSchedule,
  assertCanUpdateSchedule,
  createSchedule as createScheduleFor,
  deleteSchedule as deleteScheduleFor,
  updateSchedule as updateScheduleFor,
} from "../be/resources/schedules";
import { mergeScheduleTiming, validateRecurringTiming } from "../be/schedules/validate";
import { getScript } from "../be/scripts/db";
import { can, type RbacPrincipal } from "../rbac";
import {
  calculateNextRun,
  dispatchManualSchedule,
  ScheduleFireBlockedError,
} from "../scheduler/scheduler";
import {
  AgentTaskSchema,
  AssetKeySchema,
  AutomationIntegrationIdSchema,
  ManagedBySchema,
  ModelTierSchema,
  type ScheduledTask,
  ScheduledTaskSchema,
  ScheduledTaskTargetTypeSchema,
  splitLegacyModelAlias,
} from "../types";
import { getRequestAuth } from "../utils/request-auth-context";
import { authorizeHttpAssetKeyWrite } from "./asset-key-write";
import { resolveHttpFavoriteOwner } from "./favorite-owner";
import { agentFirstPrincipal, writePrincipal } from "./request-principal";
import { route } from "./route-def";
import { jsonError, MANAGED_ASSET_CONFLICT, respondResourceError } from "./utils";

/**
 * The caller of a schedule write, as each check resolved it before the checks moved to
 * src/be/resources/schedules.ts: with RESTRICT_WORKER_WRITES on, the write principal of
 * the restricted-write gate. Off, the agent-first principal of the deferral and target checks.
 */
async function scheduleWriter(
  req: IncomingMessage,
  myAgentId: string | undefined,
): Promise<RbacPrincipal> {
  return workerWritesRestricted()
    ? writePrincipal(getRequestAuth(req), myAgentId)
    : agentFirstPrincipal(req, myAgentId);
}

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
const scheduleWithFavoriteSchema = ScheduledTaskSchema.safeExtend({
  favorite: z.boolean(),
  managedBy: ManagedBySchema.optional(),
});

/**
 * `getSchedule` response: `favorite` is optional because the handler falls
 * back to the undecorated row (`decorated ?? schedule`) if `withFavoriteFlags`
 * ever returned an empty array — structurally unreachable for a 1-row input,
 * but the schema stays honest about what the code could send.
 */
const scheduleWithOptionalFavoriteSchema = ScheduledTaskSchema.safeExtend({
  favorite: z.boolean().optional(),
  managedBy: ManagedBySchema.optional(),
});

/** A saved schedule (PUT, PATCH), with the extension that owns it. */
const scheduleWithManagedBySchema = ScheduledTaskSchema.safeExtend({
  managedBy: ManagedBySchema.optional(),
});

/** Slim list row — `taskTemplate` swapped for a bounded preview (see `ScheduledTaskSummary`). */
const { taskTemplate: _omittedTaskTemplate, ...scheduleShapeWithoutTemplate } =
  ScheduledTaskSchema.shape;
export const scheduleSummaryWithFavoriteSchema = z.object({
  ...scheduleShapeWithoutTemplate,
  taskTemplatePreview: z.string(),
  favorite: z.boolean(),
  managedBy: ManagedBySchema.optional(),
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
    409: { description: `Duplicate name. ${MANAGED_ASSET_CONFLICT}` },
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
    400: { description: "Schedule is disabled" },
    404: { description: "Schedule not found" },
    409: { description: "An extension's pre.schedule.fire hook blocked the run" },
  },
  rbac: { permission: "schedule.run.any" },
});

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
    200: { description: "Schedule updated", schema: scheduleWithManagedBySchema.nullable() },
    400: { description: "Validation error" },
    403: { description: "Deferral or target owned by another agent" },
    404: { description: "Schedule not found" },
    409: { description: `Duplicate name. ${MANAGED_ASSET_CONFLICT}` },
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
    200: { description: "Schedule patched", schema: scheduleWithManagedBySchema.nullable() },
    400: { description: "Validation error" },
    403: { description: "Deferral or target owned by another agent" },
    404: { description: "Schedule not found" },
    409: { description: `Duplicate name. ${MANAGED_ASSET_CONFLICT}` },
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
    404: { description: "Schedule not found" },
    409: { description: MANAGED_ASSET_CONFLICT },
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
    const decoratedSchedules = await withManagedBy(
      "schedule",
      await withFavoriteFlags(schedules, { favoriteScope, itemType: "schedule" }),
    );
    listSchedules.respond(res, 200, {
      schedules: decoratedSchedules,
      count: decoratedSchedules.length,
    });
    return true;
  }

  if (createSchedule.match(req.method, pathSegments)) {
    const parsed = await createSchedule.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const writer = await scheduleWriter(req, myAgentId);
    try {
      assertCanCreateSchedule(writer, "http");
    } catch (error) {
      if (respondResourceError(res, error)) return true;
      throw error;
    }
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

      const schedule = await createScheduleFor(
        writer,
        {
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
        },
        { source: "http" },
      );

      createSchedule.respond(res, 201, schedule);
    } catch (error) {
      if (respondResourceError(res, error)) return true;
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
      const result = await dispatchManualSchedule(schedule);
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
      runScheduleNow.respond(res, 200, { schedule: updatedSchedule, workflowRunIds, task });
    } catch (error) {
      if (error instanceof ScheduleFireBlockedError) {
        jsonError(res, error.message, 409);
        return true;
      }
      jsonError(res, error instanceof Error ? error.message : "Failed to run schedule", 500);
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
    getSchedule.respond(res, 200, await oneWithManagedBy("schedule", decorated ?? schedule));
    return true;
  }

  if (
    updateSchedule.match(req.method, pathSegments) ||
    patchSchedule.match(req.method, pathSegments)
  ) {
    const routeHandle = updateSchedule.match(req.method, pathSegments)
      ? updateSchedule
      : patchSchedule;
    const parsed = await routeHandle.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const body = parsed.body as Record<string, unknown>;
    if (parsed.body.key !== undefined) {
      try {
        body.key = await authorizeHttpAssetKeyWrite(req, myAgentId, parsed.body.key);
      } catch (error) {
        if (error instanceof AssetKeyAuthorizationError) {
          jsonError(res, error.message, error.statusCode);
          return true;
        }
        throw error;
      }
    }
    // The escape hatch is a request flag, not a schedule column. `body` aliases
    // `parsed.body`, so read the flag before stripping it.
    const allowCustomModel = parsed.body.allowCustomModel;
    delete body.allowCustomModel;
    const existing = await getScheduledTaskById(parsed.params.id);
    if (!existing) {
      jsonError(res, "Schedule not found", 404);
      return true;
    }
    const writer = await scheduleWriter(req, myAgentId);
    try {
      assertCanUpdateSchedule(writer, existing, parsed.body, "http");
    } catch (error) {
      if (respondResourceError(res, error)) return true;
      throw error;
    }
    // A move to another agent re-judges the stored model against the new harness.
    const agentChanged =
      parsed.body.targetAgentId !== undefined &&
      parsed.body.targetAgentId !== existing.targetAgentId;
    const profileUpdate = await scheduleProfileUpdate(existing, parsed.body);
    if (profileUpdate.error !== undefined) {
      jsonError(res, profileUpdate.error, 400);
      return true;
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
          jsonError(res, modelError, 400);
          return true;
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
        jsonError(res, modelError, 400);
        return true;
      }
    }
    Object.assign(body, profileUpdate.fields);

    // Reject updates on completed one-time schedules
    if (existing.scheduleType === "one_time" && !existing.enabled && existing.lastRunAt) {
      jsonError(res, "One-time schedule has already executed. Create a new one instead.", 400);
      return true;
    }

    // Validate merged timing state — catches cases where one side is null in the DB
    // and the patch nulls the other, which the schema-level check cannot see.
    const previousTiming = {
      cronExpression: existing.cronExpression ?? null,
      intervalMs: existing.intervalMs ?? null,
    };
    const timing = mergeScheduleTiming(previousTiming, parsed.body);
    if (existing.scheduleType !== "one_time" && validateRecurringTiming(timing)) {
      jsonError(res, "At least one of intervalMs or cronExpression must be set", 400);
      return true;
    }

    if (parsed.body.cronExpression) {
      try {
        CronExpressionParser.parse(parsed.body.cronExpression);
      } catch {
        jsonError(res, "Invalid cron expression", 400);
        return true;
      }
    }

    if (parsed.body.targetAgentId) {
      const agent = await getAgentById(parsed.body.targetAgentId);
      if (!agent) {
        jsonError(res, "Target agent not found", 400);
        return true;
      }
      if (isExtensionAgent(agent)) {
        jsonError(res, extensionAgentAssignmentError(agent), 400);
        return true;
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
      jsonError(res, "taskTemplate is required when targetType is 'agent-task'.", 400);
      return true;
    }
    if (mergedTargetType === "workflow") {
      if (!mergedWorkflowId) {
        jsonError(res, "workflowId is required when targetType is 'workflow'.", 400);
        return true;
      }
      if (!(await getWorkflow(mergedWorkflowId))) {
        jsonError(res, `Workflow not found: ${mergedWorkflowId}`, 400);
        return true;
      }
    }
    if (mergedTargetType === "script") {
      if (!mergedScriptName) {
        jsonError(res, "scriptName is required when targetType is 'script'.", 400);
        return true;
      }
      if (!(await getScript({ name: mergedScriptName, scope: "global" }))) {
        jsonError(res, `Script not found: ${mergedScriptName}`, 400);
        return true;
      }
    }

    if (parsed.body.name && parsed.body.name !== existing.name) {
      const nameConflict = await getScheduledTaskByName(parsed.body.name);
      if (nameConflict) {
        jsonError(res, "Schedule with this name already exists", 409);
        return true;
      }
    }

    if (typeof parsed.body.nextRunAt === "string" && !parseScheduleInstant(parsed.body.nextRunAt)) {
      jsonError(res, "nextRunAt must be a valid timestamp.", 400);
      return true;
    }
    // Recalculate nextRunAt when timing fields or enabled status changes
    const newEnabled = parsed.body.enabled !== undefined ? parsed.body.enabled : existing.enabled;
    const cronTimezoneChanged =
      Boolean(existing.cronExpression) &&
      parsed.body.timezone !== undefined &&
      parsed.body.timezone !== existing.timezone;
    if (existing.scheduleType === "one_time") {
      const deadline =
        parsed.body.nextRunAt === undefined ? existing.nextRunAt : parsed.body.nextRunAt;
      if (newEnabled && !deadline) {
        jsonError(res, "Set nextRunAt to enable a one-time schedule without a deadline.", 400);
        return true;
      }
    } else {
      if (!newEnabled) {
        // Only the pause write should clear the deadline. An edit based on a
        // paused snapshot could otherwise clear a concurrent resume's next run.
        body.nextRunAt = parsed.body.enabled === false ? null : undefined;
      } else if (
        // The dashboard restates both fields even when only the description changed.
        timing.mergedCron !== previousTiming.cronExpression ||
        timing.mergedInterval !== previousTiming.intervalMs ||
        cronTimezoneChanged ||
        (parsed.body.enabled === true && !existing.enabled)
      ) {
        if (timing.mergedCron || timing.mergedInterval) {
          try {
            body.nextRunAt = calculateNextRun({
              ...existing,
              cronExpression: timing.mergedCron ?? undefined,
              intervalMs: timing.mergedInterval ?? undefined,
              timezone: parsed.body.timezone ?? existing.timezone,
            });
          } catch {
            jsonError(res, "Cannot calculate the next run for this schedule.", 400);
            return true;
          }
        }
      }
      if (newEnabled && body.nextRunAt === null) {
        jsonError(res, "Disable the recurring schedule to clear nextRunAt.", 400);
        return true;
      }
    }

    // The audit pair describes this write: the person is null when unknown,
    // never left over from an earlier writer.
    body.updatedBy = await resolveHttpAuditUserId(req, myAgentId);
    body.updatedByAgentId = myAgentId ?? null;
    let schedule: ScheduledTask;
    try {
      schedule = await updateScheduleFor(writer, parsed.params.id, body, { source: "http" });
    } catch (error) {
      if (respondResourceError(res, error)) return true;
      // The profile or group was deleted between scheduleProfileUpdate and the write.
      if (modelGroupRefError(error)) {
        jsonError(res, `Unknown model group "${body.modelGroup}".`, 400);
        return true;
      }
      if (modelProfileRefError(error) !== "missing") throw error;
      jsonError(res, `Unknown model profile "${body.profile}".`, 400);
      return true;
    }
    routeHandle.respond(res, 200, await oneWithManagedBy("schedule", schedule));
    return true;
  }

  if (deleteSchedule.match(req.method, pathSegments)) {
    const parsed = await deleteSchedule.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    try {
      await deleteScheduleFor(await scheduleWriter(req, myAgentId), parsed.params.id, {
        source: "http",
      });
    } catch (error) {
      if (respondResourceError(res, error)) return true;
      throw error;
    }
    deleteSchedule.respond(res, 200, { success: true });
    return true;
  }

  return false;
}
