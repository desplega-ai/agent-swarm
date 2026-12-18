import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CronExpressionParser } from "cron-parser";
import * as z from "zod";
import { authorizeAssetKeyWrite } from "@/be/asset-key-auth";
import { resolveTaskAuditUserId, resolveTaskGroupKey } from "@/be/audit-user";
import { fileCallerSessionIntoGroup } from "@/be/caller-session-group";
import {
  extensionAgentAssignmentError,
  getAgentById,
  getScheduledTaskByName,
  getWorkflow,
  isExtensionAgent,
} from "@/be/db";
import { modelGroupRefError, modelProfileRefError, taskProfileError } from "@/be/db/model-profiles";
import { explicitModelErrorForAgent } from "@/be/model-validation";
import { assertCanCreateSchedule, createSchedule } from "@/be/resources/schedules";
import { getScript } from "@/be/scripts/db";
import { workerWritesRestricted } from "@/be/worker-write-restriction";
import { writePrincipal } from "@/http/request-principal";
import { calculateNextRun } from "@/scheduler";
import {
  createToolRegistrar,
  modelTierDeprecatedOutputSchema,
  modelTierDeprecation,
  resourceErrorToToolErr,
  swarmToolOutputSchema,
  toolErr,
  toolOk,
} from "@/tools/utils";
import { getCurrentRequestAuth } from "@/utils/request-auth-context";
import {
  AssetKeySchema,
  ModelTierSchema,
  type ProviderName,
  ScheduledTaskTargetTypeSchema,
  splitLegacyModelAlias,
} from "../../types";

const createScheduleInputSchema = z.object({
  key: AssetKeySchema.optional().describe(
    "Logical namespace. Defaults to the calling task's group key when it has one, else shared/schedule:<id>/. An explicit use-case group key also files the calling task's session into that group while the session still has its default key, so the planning session, the schedule and its runs share one key.",
  ),
  name: z.string().min(1).max(100).describe("Unique name for the schedule (e.g., 'daily-cleanup')"),
  taskTemplate: z
    .string()
    .min(1)
    .optional()
    .describe(
      "The task description that will be created each time. Required when targetType is 'agent-task' (the default).",
    ),
  targetType: ScheduledTaskTargetTypeSchema.default("agent-task")
    .optional()
    .describe(
      "Execution target. Use 'workflow' + workflowId when the schedule only starts a workflow; " +
        "use 'script' + scriptName/scriptArgs when it only runs a catalog script; " +
        "use 'agent-task' only when a reasoning agent genuinely needs to be in the loop. " +
        "Do not create an agent-task whose taskTemplate just tells an agent to trigger a workflow or script.",
    ),
  workflowId: z
    .string()
    .uuid()
    .optional()
    .describe("Workflow ID to trigger. Required when targetType is 'workflow'."),
  scriptName: z
    .string()
    .optional()
    .describe("Catalog script name (global scope). Required when targetType is 'script'."),
  scriptArgs: z
    .record(z.string(), z.unknown())
    .optional()
    .describe("JSON args passed to the script. Used when targetType is 'script'."),
  scheduleType: z
    .enum(["recurring", "one_time"])
    .default("recurring")
    .optional()
    .describe("Schedule type: 'recurring' (default) or 'one_time'"),
  cronExpression: z
    .string()
    .optional()
    .describe("Cron expression for recurring schedules (e.g., '0 9 * * *')"),
  intervalMs: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Interval in milliseconds for recurring schedules (e.g., 3600000 for hourly)"),
  delayMs: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Delay in milliseconds for one-time schedules (e.g., 1800000 for 30 min)"),
  runAt: z
    .string()
    .datetime()
    .optional()
    .describe("ISO datetime for one-time schedules (e.g., '2026-03-06T15:00:00Z')"),
  description: z.string().optional().describe("Human-readable description of the schedule"),
  taskType: z.string().max(50).optional().describe("Task type (e.g., 'maintenance', 'report')"),
  tags: z.array(z.string()).optional().describe("Tags to apply to created tasks"),
  priority: z
    .number()
    .int()
    .min(0)
    .max(100)
    .default(50)
    .optional()
    .describe("Task priority 0-100 (default: 50)"),
  targetAgentId: z.string().optional().describe("Agent to assign tasks to (omit for task pool)"),
  timezone: z.string().default("UTC").optional().describe("Timezone for cron schedules"),
  enabled: z
    .boolean()
    .default(true)
    .optional()
    .describe("Whether the schedule is enabled (default: true)"),
  model: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      "Concrete model override for tasks created by this schedule. Interpreted by each assignee's harness/provider and does not switch providers. Prefer `profile` for a named harness + model + effort. The model must run on the assignee's harness (an Anthropic model on a Claude agent, an OpenAI model on a Codex agent); a mismatch is rejected.",
    ),
  modelTier: ModelTierSchema.optional().describe(
    "Deprecated: pass modelGroup \"<tier>\" (the tier's group) or profile \"<harness>-<tier>\" (same model) instead. Portable model tier for tasks created by this schedule: 'smol', 'regular', 'smart', or 'ultra'. Resolved at claim time through the model group named after the tier, else the seeded <harness>-<tier> profile of each assignee's harness.",
  ),
  profile: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      "Model profile name for tasks created by this schedule (see list-model-profiles): a named harness + model + effort, applied when each task is claimed. Must run on the target agent. Exclusive with model and modelTier.",
    ),
  modelGroup: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      "Model group name for tasks created by this schedule (GET /api/model-groups): an ordered list of profiles that may span harnesses. Each fired task runs the first member that runs on the claiming agent and hops to the next one on a provider error. With a target agent, one member must run there. Exclusive with model, modelTier and profile.",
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

export const registerCreateScheduleTool = (server: McpServer) => {
  createToolRegistrar(server)(
    "create-schedule",
    {
      title: "Create Scheduled Task",
      annotations: { destructiveHint: false },
      description:
        "Create a new scheduled task. For recurring: provide cronExpression or intervalMs. For one-time: provide delayMs or runAt with scheduleType 'one_time'.",
      inputSchema: createScheduleInputSchema,
      outputSchema: swarmToolOutputSchema({
        yourAgentId: z.string().optional(),
        schedule: z.looseObject(scheduleDataShape).optional(),
        modelTierDeprecated: modelTierDeprecatedOutputSchema.optional(),
        movedSessionRootId: z.string().optional(),
      }),
    },
    async (
      {
        key,
        name,
        taskTemplate,
        targetType,
        workflowId,
        scriptName,
        scriptArgs,
        scheduleType,
        cronExpression,
        intervalMs,
        delayMs,
        runAt,
        description,
        taskType,
        tags,
        priority,
        targetAgentId,
        timezone,
        enabled,
        model,
        modelTier,
        profile,
        modelGroup,
        allowCustomModel,
      },
      requestInfo,
      _meta,
    ) => {
      if (!workerWritesRestricted() && !requestInfo.agentId) {
        return toolErr('Agent ID not found. Set the "X-Agent-ID" header.');
      }
      const principal = await writePrincipal(
        getCurrentRequestAuth(),
        requestInfo.agentId,
        "anonymous-agent",
      );
      try {
        assertCanCreateSchedule(principal, "mcp");
      } catch (error) {
        const refused = resourceErrorToToolErr(error, { yourAgentId: requestInfo.agentId });
        if (refused) return refused;
        throw error;
      }

      const isOneTime = scheduleType === "one_time";

      // Validate params based on schedule type
      if (isOneTime) {
        if (cronExpression || intervalMs) {
          return toolErr(
            "One-time schedules cannot use cronExpression or intervalMs. Use delayMs or runAt instead.",
          );
        }
        if (!delayMs && !runAt) {
          return toolErr("One-time schedules require either delayMs or runAt.");
        }
        if (delayMs && runAt) {
          return toolErr("Provide either delayMs or runAt, not both.");
        }
        if (runAt && new Date(runAt).getTime() <= Date.now()) {
          return toolErr("runAt must be in the future.");
        }
      } else {
        if (delayMs || runAt) {
          return toolErr(
            "delayMs and runAt are only for one-time schedules. Set scheduleType to 'one_time'.",
          );
        }
        if (!cronExpression && !intervalMs) {
          return toolErr("Either cronExpression or intervalMs must be provided.");
        }
      }

      // Validate cron expression syntax
      if (cronExpression) {
        try {
          CronExpressionParser.parse(cronExpression, { tz: timezone || "UTC" });
        } catch (err) {
          const message = err instanceof Error ? err.message : "Invalid cron expression";
          return toolErr(`Invalid cron expression: ${message}`);
        }
      }

      // Check for duplicate name
      const existing = await getScheduledTaskByName(name);
      if (existing) {
        return toolErr(`Schedule with name "${name}" already exists.`);
      }

      // Validate targetAgentId if provided
      let targetHarness: ProviderName | null | undefined = null;
      if (targetAgentId) {
        const agent = await getAgentById(targetAgentId);
        if (!agent) {
          return toolErr(`Target agent not found: ${targetAgentId}`);
        }
        if (isExtensionAgent(agent)) {
          return toolErr(extensionAgentAssignmentError(agent));
        }
        targetHarness = agent.harnessProvider;
      }

      // Cross-field targetType validation
      const resolvedTargetType = targetType ?? "agent-task";
      if (resolvedTargetType === "agent-task" && !taskTemplate) {
        return toolErr("taskTemplate is required when targetType is 'agent-task'.");
      }
      if (resolvedTargetType === "workflow") {
        if (!workflowId) {
          return toolErr("workflowId is required when targetType is 'workflow'.");
        }
        if (!(await getWorkflow(workflowId))) {
          return toolErr(`Workflow not found: ${workflowId}`);
        }
      }
      if (resolvedTargetType === "script") {
        if (!scriptName) {
          return toolErr("scriptName is required when targetType is 'script'.");
        }
        if (!(await getScript({ name: scriptName, scope: "global" }))) {
          return toolErr(`Script not found: ${scriptName}`);
        }
      }

      const normalizedModel = splitLegacyModelAlias({ model, modelTier });
      const modelError = await explicitModelErrorForAgent({
        model: normalizedModel.model,
        allowCustomModel,
        agentId: targetAgentId,
      });
      if (modelError) return toolErr(modelError);
      const profileError = await taskProfileError({
        profile,
        model,
        modelTier,
        modelGroup,
        agentId: targetAgentId,
      });
      if (profileError) return toolErr(profileError);

      try {
        // Calculate initial nextRunAt
        let nextRunAt: string | undefined;
        if (isOneTime) {
          nextRunAt = delayMs ? new Date(Date.now() + delayMs).toISOString() : runAt!;
        } else if (enabled !== false) {
          const tempSchedule = {
            cronExpression,
            intervalMs,
            timezone: timezone || "UTC",
          } as Parameters<typeof calculateNextRun>[0];
          nextRunAt = calculateNextRun(tempSchedule, new Date());
        }

        // Not the audit task: a schedule fires its tasks as requested by created_by.
        const createdBy =
          (await resolveTaskAuditUserId(requestInfo.sourceTaskId, requestInfo.agentId)) ??
          undefined;
        const resolvedKey =
          key ?? (await resolveTaskGroupKey(requestInfo.sourceTaskId, requestInfo.agentId));
        const assetKey = resolvedKey
          ? await authorizeAssetKeyWrite(resolvedKey, createdBy)
          : undefined;

        const schedule = await createSchedule(
          principal,
          {
            key: assetKey,
            name,
            taskTemplate,
            targetType,
            workflowId,
            scriptName,
            scriptArgs,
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
            createdByAgentId: requestInfo.agentId || undefined,
            model: normalizedModel.model,
            modelTier: normalizedModel.modelTier,
            profile,
            modelGroup,
            scheduleType: scheduleType ?? "recurring",
            createdBy,
          },
          { source: "mcp" },
        );

        const movedSessionRootId =
          key !== undefined && assetKey
            ? await fileCallerSessionIntoGroup({
                sourceTaskId: requestInfo.sourceTaskId,
                agentId: requestInfo.agentId,
                key: assetKey,
                changedBy: createdBy,
              })
            : null;

        const scheduleDesc = isOneTime
          ? `one-time at ${schedule.nextRunAt}`
          : cronExpression || `every ${intervalMs}ms`;
        const modelTierDeprecated = modelTierDeprecation(modelTier, targetHarness);
        const movedNote = movedSessionRootId ? `. This session moved into ${assetKey}.` : "";
        return toolOk(
          `Created schedule "${name}" (${scheduleDesc}). Next run: ${schedule.nextRunAt || "disabled"}${movedNote}`,
          {
            data: {
              yourAgentId: requestInfo.agentId,
              schedule,
              ...(modelTierDeprecated ? { modelTierDeprecated } : {}),
              ...(movedSessionRootId ? { movedSessionRootId } : {}),
            },
          },
        );
      } catch (error) {
        const refused = resourceErrorToToolErr(error, { yourAgentId: requestInfo.agentId });
        if (refused) return refused;
        // The profile or group was deleted between taskProfileError and the insert.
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
        return toolErr(`Failed to create schedule: ${message}`, {
          data: { yourAgentId: requestInfo.agentId },
        });
      }
    },
  );
};
