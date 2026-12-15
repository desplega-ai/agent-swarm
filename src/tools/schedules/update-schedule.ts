import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CronExpressionParser } from "cron-parser";
import * as z from "zod";
import { authorizeAssetKeyWrite } from "@/be/asset-key-auth";
import { resolveTaskAuditUserId } from "@/be/audit-user";
import {
  extensionAgentAssignmentError,
  getAgentById,
  getScheduledTaskById,
  getScheduledTaskByName,
  getWorkflow,
  isExtensionAgent,
  updateScheduledTask,
} from "@/be/db";
import {
  modelGroupRefError,
  modelProfileRefError,
  scheduleProfileUpdate,
} from "@/be/db/model-profiles";
import { checkScheduleUserWrite } from "@/be/extensions/automation-write";
import { ManagedAssetError } from "@/be/extensions/managed-lock";
import { explicitModelErrorForAgent } from "@/be/model-validation";
import {
  changesScheduleTarget,
  mergeScheduleTiming,
  validateRecurringTiming,
} from "@/be/schedules/validate";
import { getScript } from "@/be/scripts/db";
import { getStorage } from "@/be/storage";
import { canWriteSchedule, workerWritesRestricted } from "@/be/worker-write-restriction";
import { writePrincipal } from "@/http/request-principal";
import { can, type RbacPrincipal } from "@/rbac";
import { calculateNextRun } from "@/scheduler";
import {
  createToolRegistrar,
  modelTierDeprecatedOutputSchema,
  modelTierDeprecation,
  type RequestInfo,
  swarmToolOutputSchema,
  toolErr,
  toolOk,
} from "@/tools/utils";
import { getCurrentRequestAuth } from "@/utils/request-auth-context";
import {
  AssetKeySchema,
  AutomationIntegrationIdSchema,
  ModelTierSchema,
  ScheduledTaskTargetTypeSchema,
  splitLegacyModelAlias,
} from "../../types";

const updateScheduleInputSchema = z.object({
  key: AssetKeySchema.optional().describe("Move to a logical namespace."),
  scheduleId: z.string().uuid().optional().describe("Schedule ID to update"),
  name: z.string().optional().describe("Schedule name to update (alternative to ID)"),
  newName: z.string().min(1).max(100).optional().describe("New name for the schedule"),
  taskTemplate: z.string().min(1).optional().describe("New task template"),
  targetType: ScheduledTaskTargetTypeSchema.optional().describe(
    "Change the execution target: 'agent-task', 'workflow', or 'script'.",
  ),
  workflowId: z
    .string()
    .uuid()
    .nullable()
    .optional()
    .describe("New workflow ID (required when targetType is 'workflow'; null to clear)"),
  scriptName: z
    .string()
    .nullable()
    .optional()
    .describe("New catalog script name (required when targetType is 'script'; null to clear)"),
  params: z.record(z.string(), z.unknown()).optional().describe("Set the schedule parameters."),
  requiredParams: z.array(z.string()).optional().describe("Set the required parameter names."),
  requires: z
    .array(AutomationIntegrationIdSchema)
    .optional()
    .describe("Set the required integrations."),
  scriptArgs: z
    .record(z.string(), z.unknown())
    .nullable()
    .optional()
    .describe("New JSON args for the script target (null to clear)"),
  cronExpression: z.string().nullable().optional().describe("New cron expression (null to clear)"),
  intervalMs: z
    .number()
    .int()
    .positive()
    .nullable()
    .optional()
    .describe("New interval in milliseconds (null to clear)"),
  description: z.string().optional().describe("New description"),
  taskType: z.string().max(50).optional().describe("New task type"),
  tags: z.array(z.string()).optional().describe("New tags"),
  priority: z.number().int().min(0).max(100).optional().describe("New priority"),
  targetAgentId: z.string().nullable().optional().describe("New target agent ID"),
  timezone: z.string().optional().describe("New timezone"),
  enabled: z.boolean().optional().describe("Enable or disable the schedule"),
  nextRunAt: z
    .string()
    .datetime({ offset: true })
    .optional()
    .describe(
      "Replacement deadline for a pending one-time schedule. May be set while enabling it.",
    ),
  model: z
    .string()
    .trim()
    .min(1)
    .nullable()
    .optional()
    .describe(
      "Concrete model override for tasks created by this schedule. Set to null to clear. The model must run on the assignee's harness (an Anthropic model on a Claude agent, an OpenAI model on a Codex agent); a mismatch is rejected.",
    ),
  modelTier: ModelTierSchema.nullable()
    .optional()
    .describe(
      'Deprecated: pass modelGroup "<tier>" (the group of that tier) or profile "<harness>-<tier>" (same model) instead. Portable model tier for tasks created by this schedule, resolved at claim time through the model group named after the tier, else the seeded <harness>-<tier> profile. Set to null to clear.',
    ),
  profile: z
    .string()
    .trim()
    .min(1)
    .nullable()
    .optional()
    .describe(
      "Model profile name for tasks created by this schedule (see list-model-profiles). Must run on the target agent. Exclusive with model and modelTier: setting a profile clears them, and setting either clears the profile. Set to null to clear.",
    ),
  modelGroup: z
    .string()
    .trim()
    .min(1)
    .nullable()
    .optional()
    .describe(
      "Model group name for tasks created by this schedule (GET /api/model-groups): an ordered list of profiles that may span harnesses. Each fired task runs the first member that runs on the claiming agent and hops to the next one on a provider error. With a target agent, one member must run there. Exclusive with model, modelTier and profile: setting a group clears them, and setting any of them clears the group. Set to null to clear.",
    ),
  allowCustomModel: z
    .boolean()
    .optional()
    .describe(
      "Accept a `model` the model catalog does not list. Without it an unknown model id is rejected. Only for ids the catalog cannot know yet.",
    ),
});

const scheduleDataShape = {
  id: z.string().optional(),
  key: AssetKeySchema.optional(),
  name: z.string().optional(),
  description: z.string().optional(),
  cronExpression: z.string().optional(),
  intervalMs: z.number().optional(),
  taskTemplate: z.string().optional(),
  taskType: z.string().optional(),
  tags: z.array(z.string()).optional(),
  priority: z.number().optional(),
  targetAgentId: z.string().optional(),
  enabled: z.boolean().optional(),
  lastRunAt: z.string().optional(),
  nextRunAt: z.string().optional(),
  createdByAgentId: z.string().optional(),
  parentTaskId: z.string().optional(),
  timezone: z.string().optional(),
  model: z.string().optional(),
  modelTier: ModelTierSchema.optional(),
  profile: z.string().optional(),
  modelGroup: z.string().optional(),
  scheduleType: z.string().optional(),
  targetType: ScheduledTaskTargetTypeSchema.optional(),
  workflowId: z.string().optional(),
  scriptName: z.string().optional(),
  scriptArgs: z.record(z.string(), z.unknown()).optional(),
  createdAt: z.string().optional(),
  lastUpdatedAt: z.string().optional(),
};

export const registerUpdateScheduleTool = (server: McpServer) => {
  createToolRegistrar(server)(
    "update-schedule",
    {
      title: "Update Scheduled Task",
      annotations: { idempotentHint: true },
      description:
        "Update an existing scheduled task. Any registered agent can update schedules; only the creator or a lead can change what one runs (targetType, taskTemplate, workflowId, scriptName, scriptArgs).",
      inputSchema: updateScheduleInputSchema,
      outputSchema: swarmToolOutputSchema({
        yourAgentId: z.string().optional(),
        schedule: z.looseObject(scheduleDataShape).optional(),
        modelTierDeprecated: modelTierDeprecatedOutputSchema.optional(),
      }),
    },
    (args, requestInfo) => writeSchedule("Updated", args, requestInfo),
  );
};

const patchScheduleInputSchema = updateScheduleInputSchema.extend({
  scheduleId: z.string().uuid().optional().describe("Schedule ID to patch"),
  name: z.string().optional().describe("Schedule name to patch (alternative to ID)"),
});

export const registerPatchScheduleTool = (server: McpServer) => {
  createToolRegistrar(server)(
    "patch-schedule",
    {
      title: "Patch Scheduled Task",
      annotations: { idempotentHint: true },
      description:
        "Patch an existing scheduled task by shallow-merging provided fields over the current row. Any registered agent can patch schedules.",
      inputSchema: patchScheduleInputSchema,
      outputSchema: swarmToolOutputSchema({
        yourAgentId: z.string().optional(),
        schedule: z.looseObject(scheduleDataShape).optional(),
        modelTierDeprecated: modelTierDeprecatedOutputSchema.optional(),
      }),
    },
    (args, requestInfo) => writeSchedule("Patched", args, requestInfo),
  );
};

async function writeSchedule(
  operation: "Updated" | "Patched",
  {
    key,
    scheduleId,
    name,
    newName,
    taskTemplate,
    targetType,
    workflowId,
    scriptName,
    scriptArgs,
    params,
    requiredParams,
    requires,
    cronExpression,
    intervalMs,
    description,
    taskType,
    tags,
    priority,
    targetAgentId,
    timezone,
    enabled,
    nextRunAt,
    model,
    modelTier,
    profile,
    modelGroup,
    allowCustomModel,
  }: z.infer<typeof updateScheduleInputSchema>,
  requestInfo: RequestInfo,
) {
  return await getStorage().transaction(async () => {
    const restricted = workerWritesRestricted();
    if (!restricted && !requestInfo.agentId) {
      return toolErr('Agent ID not found. Set the "X-Agent-ID" header.');
    }
    // Find the schedule
    const schedule = scheduleId
      ? await getScheduledTaskById(scheduleId)
      : name
        ? await getScheduledTaskByName(name)
        : null;

    if (!schedule) {
      return toolErr("Schedule not found.");
    }

    const caller = requestInfo.agentId ? await getAgentById(requestInfo.agentId) : null;
    if (!restricted && !caller) {
      return toolErr("Agent not found.");
    }

    // With the setting off, the caller is the registered agent, as before.
    const principal: RbacPrincipal =
      restricted || !caller
        ? await writePrincipal(getCurrentRequestAuth(), requestInfo.agentId, "anonymous-agent")
        : { kind: "agent", agentId: caller.id, isLead: caller.isLead };

    if (restricted) {
      if (!canWriteSchedule(principal, schedule, "mcp", { taskType, targetType, targetAgentId })) {
        return toolErr(
          "Changing schedules requires a lead, operator, user, or the owner of a deferral.",
          { data: { reason: "worker_write_restricted" } },
        );
      }
    } else if (
      // A deferral continues its owner's task, in that task's chat thread when
      // it has one (src/scheduler/schedule-task.ts). Only the owner or a lead
      // may change it.
      schedule.taskType === "deferred" &&
      !can({
        principal,
        verb: "schedule.deferral.update.any",
        resource: { kind: "owned", ownerAgentId: schedule.createdByAgentId },
        source: "mcp",
      }).allow
    ) {
      return toolErr(
        `Schedule "${schedule.name}" defers another agent's task. Only that agent or a lead can change it.`,
      );
    }

    // A schedule fires as its creator. Only the creator or a lead picks what it runs.
    if (
      principal.kind === "agent" &&
      changesScheduleTarget(schedule, {
        targetType,
        taskTemplate,
        workflowId,
        scriptName,
        scriptArgs,
        params,
      }) &&
      !can({
        principal,
        verb: "schedule.target.update.any",
        resource: { kind: "owned", ownerAgentId: schedule.createdByAgentId },
        source: "mcp",
      }).allow
    ) {
      return toolErr(
        `Schedule "${schedule.name}" runs as the agent that created it. Only that agent or a lead can change its targetType, taskTemplate, workflowId, scriptName or scriptArgs.`,
        restricted ? { data: { reason: "worker_write_restricted" } } : undefined,
      );
    }

    // Reject updates on completed one-time schedules
    if (schedule.scheduleType === "one_time" && !schedule.enabled && schedule.lastRunAt) {
      return toolErr(
        `One-time schedule "${schedule.name}" has already executed. Create a new one instead.`,
      );
    }

    // Validate new cron expression if provided
    if (cronExpression) {
      try {
        CronExpressionParser.parse(cronExpression, {
          tz: timezone || schedule.timezone || "UTC",
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : "Invalid cron expression";
        return toolErr(`Invalid cron expression: ${message}`);
      }
    }

    // Validate targetAgentId if provided and not null
    if (targetAgentId) {
      const agent = await getAgentById(targetAgentId);
      if (!agent) {
        return toolErr(`Target agent not found: ${targetAgentId}`);
      }
      if (isExtensionAgent(agent)) {
        return toolErr(extensionAgentAssignmentError(agent));
      }
    }

    // Check if new name conflicts with existing
    if (newName && newName !== schedule.name) {
      const existing = await getScheduledTaskByName(newName);
      if (existing) {
        return toolErr(`Schedule with name "${newName}" already exists.`);
      }
    }

    // Cross-field targetType validation — merge patch over existing
    const mergedTargetType = targetType ?? schedule.targetType;
    const mergedTaskTemplate = taskTemplate !== undefined ? taskTemplate : schedule.taskTemplate;
    const mergedWorkflowId = workflowId !== undefined ? workflowId : schedule.workflowId;
    const mergedScriptName = scriptName !== undefined ? scriptName : schedule.scriptName;

    if (mergedTargetType === "agent-task" && !mergedTaskTemplate) {
      return toolErr("taskTemplate is required when targetType is 'agent-task'.");
    }
    if (mergedTargetType === "workflow") {
      if (!mergedWorkflowId) {
        return toolErr("workflowId is required when targetType is 'workflow'.");
      }
      if (!(await getWorkflow(mergedWorkflowId))) {
        return toolErr(`Workflow not found: ${mergedWorkflowId}`);
      }
    }
    if (mergedTargetType === "script") {
      if (!mergedScriptName) {
        return toolErr("scriptName is required when targetType is 'script'.");
      }
      if (!(await getScript({ name: mergedScriptName, scope: "global" }))) {
        return toolErr(`Script not found: ${mergedScriptName}`);
      }
    }

    try {
      // Build update data
      const updateData: Parameters<typeof updateScheduledTask>[1] = {};

      if (newName !== undefined) updateData.name = newName;
      if (taskTemplate !== undefined) updateData.taskTemplate = taskTemplate;
      if (targetType !== undefined) updateData.targetType = targetType;
      if (workflowId !== undefined) updateData.workflowId = workflowId;
      if (scriptName !== undefined) updateData.scriptName = scriptName;
      if (scriptArgs !== undefined) updateData.scriptArgs = scriptArgs;
      if (params !== undefined) updateData.params = params;
      if (requiredParams !== undefined) updateData.requiredParams = requiredParams;
      if (requires !== undefined) updateData.requires = requires;
      if (cronExpression !== undefined) updateData.cronExpression = cronExpression;
      if (intervalMs !== undefined) updateData.intervalMs = intervalMs;
      if (description !== undefined) updateData.description = description;
      if (taskType !== undefined) updateData.taskType = taskType;
      if (tags !== undefined) updateData.tags = tags;
      if (priority !== undefined) updateData.priority = priority;
      if (targetAgentId !== undefined) updateData.targetAgentId = targetAgentId;
      if (timezone !== undefined) updateData.timezone = timezone;
      if (enabled !== undefined) updateData.enabled = enabled;
      // A move to another agent re-judges the stored model against the new harness.
      const agentChanged = targetAgentId !== undefined && targetAgentId !== schedule.targetAgentId;
      const profileUpdate = await scheduleProfileUpdate(schedule, {
        profile,
        modelGroup,
        model,
        modelTier,
        targetAgentId,
      });
      if (profileUpdate.error !== undefined) return toolErr(profileUpdate.error);
      if (model !== undefined || modelTier !== undefined) {
        const normalizedModel = splitLegacyModelAlias({ model, modelTier });
        // A model the schedule already stores is not re-judged, so an unrelated edit still saves.
        if (normalizedModel.model !== schedule.model || agentChanged) {
          const modelError = await explicitModelErrorForAgent({
            model: normalizedModel.model,
            allowCustomModel: allowCustomModel || normalizedModel.model === schedule.model,
            agentId: targetAgentId ?? schedule.targetAgentId,
          });
          if (modelError) return toolErr(modelError);
        }
        if (model !== undefined) updateData.model = normalizedModel.model ?? null;
        if (modelTier !== undefined || normalizedModel.modelTier) {
          updateData.modelTier = normalizedModel.modelTier ?? null;
        }
      } else if (
        agentChanged &&
        schedule.model &&
        !profileUpdate.fields.profile &&
        !profileUpdate.fields.modelGroup
      ) {
        // Harness only: the stored id already passed the catalog check when it was written.
        const modelError = await explicitModelErrorForAgent({
          model: schedule.model,
          allowCustomModel: true,
          agentId: targetAgentId ?? schedule.targetAgentId,
        });
        if (modelError) return toolErr(modelError);
      }
      Object.assign(updateData, profileUpdate.fields);

      // Recalculate nextRunAt based on schedule type
      if (schedule.scheduleType === "one_time") {
        if (enabled === true && !(nextRunAt ?? schedule.nextRunAt)) {
          return toolErr("Set nextRunAt to enable a one-time schedule without a deadline.");
        }
        if (nextRunAt !== undefined) updateData.nextRunAt = nextRunAt;
      } else {
        if (nextRunAt !== undefined) return toolErr("nextRunAt is only for one-time schedules.");
        // Validate merged timing before recalc — runs BEFORE the enabled===false
        // skip-recalc branch so disabling cannot bypass the invariant.
        const timing = mergeScheduleTiming(
          {
            cronExpression: schedule.cronExpression ?? null,
            intervalMs: schedule.intervalMs ?? null,
          },
          { cronExpression, intervalMs },
        );
        const timingError = validateRecurringTiming(timing);
        if (timingError) {
          return toolErr(
            "At least one of intervalMs or cronExpression must be set for recurring schedules.",
          );
        }

        const needsNextRunRecalc =
          cronExpression !== undefined ||
          intervalMs !== undefined ||
          timezone !== undefined ||
          (enabled === true && !schedule.enabled);

        if (needsNextRunRecalc && enabled !== false) {
          const mergedTimezone = timezone !== undefined ? timezone : schedule.timezone;
          updateData.nextRunAt = calculateNextRun(
            {
              cronExpression: timing.mergedCron,
              intervalMs: timing.mergedInterval,
              timezone: mergedTimezone,
            } as Parameters<typeof calculateNextRun>[0],
            new Date(),
          );
        } else if (enabled === false) {
          updateData.nextRunAt = null;
        }
      }

      const updatedBy =
        (await resolveTaskAuditUserId(requestInfo.auditSourceTaskId, requestInfo.agentId)) ??
        undefined;
      if (key !== undefined) {
        updateData.key = await authorizeAssetKeyWrite(
          key,
          await resolveTaskAuditUserId(requestInfo.sourceTaskId, requestInfo.agentId),
        );
      }
      const effective = await checkScheduleUserWrite(schedule, updateData);
      const updated = await updateScheduledTask(schedule.id, {
        ...effective,
        updatedBy: updatedBy ?? null,
        updatedByAgentId: requestInfo.agentId || null,
      });

      if (!updated) {
        return toolErr("Failed to update schedule.");
      }

      const modelTierDeprecated = modelTierDeprecation(
        modelTier,
        updated.targetAgentId ? (await getAgentById(updated.targetAgentId))?.harnessProvider : null,
      );
      return toolOk(
        `${operation} schedule "${updated.name}". Next run: ${updated.nextRunAt || "disabled"}`,
        {
          data: {
            yourAgentId: requestInfo.agentId,
            schedule: updated,
            ...(modelTierDeprecated ? { modelTierDeprecated } : {}),
          },
        },
      );
    } catch (error) {
      if (error instanceof ManagedAssetError) throw error;
      // The profile or group was deleted between scheduleProfileUpdate and the write.
      if (modelGroupRefError(error)) {
        return toolErr(`Unknown model group "${modelGroup}".`, {
          data: { yourAgentId: requestInfo.agentId },
        });
      }
      if (modelProfileRefError(error) === "missing") {
        return toolErr(`Unknown model profile "${profile}".`, {
          data: { yourAgentId: requestInfo.agentId },
        });
      }
      const message = error instanceof Error ? error.message : "Unknown error";
      return toolErr(`Failed to update schedule: ${message}`, {
        data: { yourAgentId: requestInfo.agentId },
      });
    }
  });
}
