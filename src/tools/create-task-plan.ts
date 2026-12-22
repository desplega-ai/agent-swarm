import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import { AssetKeyAuthorizationError, authorizeAssetKeyWrite } from "@/be/asset-key-auth";
import { resolveTaskAuditUserId } from "@/be/audit-user";
import {
  ExtensionAgentAssignmentError,
  extensionAgentAssignmentError,
  getAgentById,
  getTaskById,
  getUserById,
  isAgentEligibleForTask,
  isExtensionAgent,
} from "@/be/db";
import { modelGroupRefError, modelProfileRefError, taskProfileError } from "@/be/db/model-profiles";
import { findAcceptedTaskBatchCreate, type TaskIdempotencyClaim } from "@/be/db/task-idempotency";
import { IdempotencyKeyTakenError, requestFingerprint } from "@/be/db/workflow-idempotency";
import { explicitModelErrorForAgent } from "@/be/model-validation";
import { applyPreTaskCreate } from "@/extensions/apply-task-create";
import { can } from "@/rbac";
import {
  BatchPlanError,
  type CreateTaskPlanArgs,
  createTaskPlanInputSchema,
  executeAtomicBatchPlan,
  finalizePreparedBatchDependencies,
  loadReplayedBatchTasks,
  type PreparedBatchItem,
  validateAndOrderTaskPlan,
  validateExternalDependencies,
} from "@/tasks/batch-plan";
import { TaskRoutingAuthorizationError } from "@/tasks/errors";
import { checkSlackRoutingCoherence } from "@/tasks/slack-routing";
import { ownerCtx, type ToolCtx } from "@/tools/task-tool-ctx";
import {
  createToolRegistrar,
  type SwarmToolResult,
  swarmToolOutputSchema,
  toolErr,
  toolOk,
} from "@/tools/utils";
import { type AgentTask, type CreateTaskOptions, splitLegacyModelAlias } from "@/types";
import { looseAgentTaskOutputSchema } from "./get-task-details";

export const createTaskPlanOutputSchema = swarmToolOutputSchema({
  yourAgentId: z.string().optional(),
  tasks: z.array(looseAgentTaskOutputSchema).optional(),
  keyMap: z.record(z.string(), z.string()).optional(),
  replayed: z.boolean().optional(),
});

export async function createTaskPlanHandler(
  ctx: ToolCtx,
  args: CreateTaskPlanArgs,
): Promise<SwarmToolResult> {
  if (ctx.kind === "owner" && !ctx.agentId) {
    return toolErr('Agent ID not found. The MCP client should define the "X-Agent-ID" header.', {
      data: { yourAgentId: ctx.agentId },
    });
  }

  const creatorAgentId = ctx.kind === "owner" ? ctx.agentId : undefined;
  const sourceTaskId = ctx.kind === "owner" ? ctx.sourceTaskId : undefined;

  const claim: TaskIdempotencyClaim | undefined = args.idempotencyKey
    ? {
        principal: creatorAgentId
          ? `agent:${creatorAgentId}`
          : ctx.kind === "user"
            ? `user:${ctx.userId}`
            : "operator",
        key: args.idempotencyKey,
        fingerprint: requestFingerprint("task.batch_create", {
          parentTaskId: args.parentTaskId,
          tasks: args.tasks,
        }),
      }
    : undefined;

  const replayBatchCreate = async (): Promise<SwarmToolResult | null> => {
    if (!claim) return null;
    const accepted = await findAcceptedTaskBatchCreate(claim);
    if (!accepted) return null;
    if (accepted.fingerprint !== claim.fingerprint) {
      return toolErr(
        "Idempotency key conflict: idempotencyKey was already used for a different task plan.",
        { data: { yourAgentId: creatorAgentId } },
      );
    }
    const replayed = await loadReplayedBatchTasks(accepted.entries);
    if (replayed.missingTaskIds.length > 0) {
      return toolErr("One or more tasks created under this idempotencyKey were deleted.", {
        data: { yourAgentId: creatorAgentId },
      });
    }
    const payload = {
      tasks: replayed.tasks,
      keyMap: replayed.keyMap,
      replayed: true,
    };
    return toolOk(
      `Replayed task plan (${replayed.tasks.length} task(s)) for idempotencyKey "${claim.key}".`,
      {
        data: { yourAgentId: creatorAgentId, ...payload },
        details: JSON.stringify(payload, null, 2),
      },
    );
  };

  const replayedResult = await replayBatchCreate();
  if (replayedResult) return replayedResult;

  const dag = validateAndOrderTaskPlan(args.tasks);
  if (!dag.ok) {
    return toolErr(dag.message, { data: { yourAgentId: creatorAgentId } });
  }

  const readableBy = ctx.kind === "user" ? { userId: ctx.userId } : undefined;
  const extCheck = await validateExternalDependencies(dag.plan.externalDepIds, { readableBy });
  if (!extCheck.ok) {
    return toolErr(extCheck.message, { data: { yourAgentId: creatorAgentId } });
  }

  const trustedUserId =
    ctx.kind === "user" ? ctx.userId : await resolveTaskAuditUserId(sourceTaskId, creatorAgentId);
  const caller = creatorAgentId ? await getAgentById(creatorAgentId) : null;
  const parentCache = new Map<string, AgentTask | null>();
  const preparedByIndex: PreparedBatchItem[] = [];

  for (let i = 0; i < args.tasks.length; i++) {
    const item = args.tasks[i]!;
    const label = item.key ? `tasks[${i}] ("${item.key}")` : `tasks[${i}]`;

    // Defense in depth for direct TypeScript callers bypassing schema parsing.
    if (item.agentId !== undefined && item.routingReason === undefined) {
      return toolErr(`${label}: routingReason is required when agentId is supplied.`, {
        data: { yourAgentId: creatorAgentId },
      });
    }
    if (item.agentId !== undefined && (item.routingNote?.trim().length ?? 0) < 10) {
      return toolErr(
        `${label}: routingNote is required when agentId is supplied (at least 10 characters after trim).`,
        { data: { yourAgentId: creatorAgentId } },
      );
    }
    if (item.offerMode && !item.agentId) {
      return toolErr(`${label}: offerMode requires agentId.`, {
        data: { yourAgentId: creatorAgentId },
      });
    }
    if (
      ctx.kind === "owner" &&
      item.agentId !== undefined &&
      item.agentId === ctx.agentId &&
      ctx.requestInfo?.callOrigin !== "script-sdk"
    ) {
      return toolErr(`${label}: Cannot send a task to yourself.`, {
        data: { yourAgentId: creatorAgentId },
      });
    }

    const requestedByUserId =
      ctx.kind === "user" ? (trustedUserId ?? undefined) : item.requestedByUserId;
    if (creatorAgentId && requestedByUserId && requestedByUserId !== trustedUserId) {
      const decision = can({
        principal: { kind: "agent", agentId: creatorAgentId, isLead: caller?.isLead ?? false },
        verb: "task.requester.assign",
        resource: { kind: "none" },
        source: "mcp",
      });
      if (!decision.allow) {
        return toolErr(
          `${label}: Only lead agents can set requestedByUserId to anyone but the requester of your current task. Omit it to inherit that requester.`,
          { data: { yourAgentId: creatorAgentId } },
        );
      }
    }
    if (ctx.kind === "owner" && requestedByUserId && !(await getUserById(requestedByUserId))) {
      return toolErr(`${label}: requestedByUserId must identify an existing registered user.`, {
        data: { yourAgentId: creatorAgentId },
      });
    }

    const explicitParentTaskId = item.parentTaskId ?? args.parentTaskId;
    const effectiveParentTaskId = explicitParentTaskId ?? sourceTaskId;
    let effectiveParentTask: AgentTask | null = null;
    if (effectiveParentTaskId) {
      if (!parentCache.has(effectiveParentTaskId)) {
        parentCache.set(effectiveParentTaskId, await getTaskById(effectiveParentTaskId));
      }
      effectiveParentTask = parentCache.get(effectiveParentTaskId) ?? null;
      if (explicitParentTaskId && !effectiveParentTask) {
        return toolErr(`${label}: Parent task "${explicitParentTaskId}" not found.`, {
          data: { yourAgentId: creatorAgentId },
        });
      }
    }

    if (ctx.kind === "owner" && creatorAgentId && effectiveParentTask) {
      const decision = can({
        principal: { kind: "agent", agentId: creatorAgentId, isLead: caller?.isLead ?? false },
        verb: "task.parent.attach",
        resource: {
          kind: "task",
          taskId: effectiveParentTask.id,
          requestedByUserId: effectiveParentTask.requestedByUserId,
          creatorAgentId: effectiveParentTask.creatorAgentId,
          agentId: effectiveParentTask.agentId,
        },
        source: "mcp",
      });
      if (!decision.allow) {
        return toolErr(
          `${label}: You don't have context for parent task ${effectiveParentTask.id}. Only its assignee, its creator, or a lead can create a child task under it.`,
          { data: { yourAgentId: creatorAgentId } },
        );
      }
    }
    if (effectiveParentTask?.routingAffinityInvalid) {
      return toolErr(`${label}: Cannot continue a task with an invalid routing affinity.`, {
        data: { yourAgentId: creatorAgentId },
      });
    }

    if (!item.overrideSlackContext) {
      const routingCheck = checkSlackRoutingCoherence({
        explicit: {
          channelId: item.slackChannelId,
          threadTs: item.slackThreadTs,
          userId: item.slackUserId,
        },
        parent: effectiveParentTask,
        inheritedContextKey: effectiveParentTask?.contextKey,
      });
      if (routingCheck.verdict !== "ok") {
        const msg =
          routingCheck.verdict === "partial-unit"
            ? `${label}: Slack routing rejected: ${routingCheck.detail}`
            : `${label}: Slack routing mismatch: you passed ${routingCheck.field}="${routingCheck.got}" but the ${routingCheck.expectedSource} task says "${routingCheck.expected}". Omit the three Slack fields to inherit them from the parent as a unit, or pass overrideSlackContext: true if cross-channel routing is deliberate.`;
        return toolErr(msg, { data: { yourAgentId: creatorAgentId } });
      }
    }

    let assetKey: string | undefined;
    try {
      const requestedKey = item.assetKey ?? effectiveParentTask?.key;
      assetKey = requestedKey
        ? await authorizeAssetKeyWrite(requestedKey, trustedUserId)
        : undefined;
    } catch (error) {
      const message =
        error instanceof AssetKeyAuthorizationError
          ? error.message
          : error instanceof Error
            ? error.message
            : String(error);
      return toolErr(`${label}: ${message}`, { data: { yourAgentId: creatorAgentId } });
    }

    const effectiveLeadOnly =
      Boolean(item.leadOnly) || effectiveParentTask?.routingAffinity?.leadOnly === true;
    const effectiveCapabilities = item.requiredCapabilities?.length
      ? [
          ...new Set([
            ...(effectiveParentTask?.routingAffinity?.leadOnly
              ? (effectiveParentTask.routingAffinity.capabilities ?? [])
              : []),
            ...item.requiredCapabilities,
          ]),
        ]
      : effectiveParentTask?.routingAffinity?.leadOnly
        ? (effectiveParentTask.routingAffinity.capabilities ?? [])
        : [];
    const routingAffinity =
      effectiveLeadOnly || effectiveCapabilities.length > 0
        ? { leadOnly: effectiveLeadOnly, capabilities: effectiveCapabilities }
        : undefined;

    const targetAgentId = item.agentId;
    if (targetAgentId) {
      const targetAgent = await getAgentById(targetAgentId);
      if (!targetAgent) {
        return toolErr(`${label}: Agent with ID "${targetAgentId}" not found.`, {
          data: { yourAgentId: creatorAgentId },
        });
      }
      if (isExtensionAgent(targetAgent)) {
        return toolErr(`${label}: ${extensionAgentAssignmentError(targetAgent)}`, {
          data: { yourAgentId: creatorAgentId },
        });
      }
      if (routingAffinity && !isAgentEligibleForTask(targetAgent, { routingAffinity })) {
        return toolErr(
          routingAffinity.leadOnly
            ? `${label}: Lead-only task requires a Lead agent; "${targetAgent.name}" is not a Lead.`
            : `${label}: Agent "${targetAgent.name}" does not satisfy the task's requiredCapabilities.`,
          { data: { yourAgentId: creatorAgentId } },
        );
      }
    }

    const normalizedModel = splitLegacyModelAlias({
      model: item.model,
      modelTier: item.modelTier,
    });
    const modelError = await explicitModelErrorForAgent({
      model: normalizedModel.model,
      allowCustomModel: item.allowCustomModel,
      agentId: targetAgentId,
    });
    if (modelError) {
      return toolErr(`${label}: ${modelError}`, { data: { yourAgentId: creatorAgentId } });
    }
    const profileError = await taskProfileError({
      profile: item.profile,
      model: normalizedModel.model,
      modelTier: normalizedModel.modelTier,
      modelGroup: item.modelGroup,
      agentId: targetAgentId,
      vcsRepo: item.vcsRepo || effectiveParentTask?.vcsRepo,
    });
    if (profileError) {
      return toolErr(`${label}: ${profileError}`, { data: { yourAgentId: creatorAgentId } });
    }

    const externalItemDeps = (item.dependsOn ?? []).filter(
      (dep): dep is string => typeof dep === "string",
    );
    const requestedTaskOptions: CreateTaskOptions = {
      key: assetKey,
      agentId: item.offerMode ? undefined : targetAgentId,
      offeredTo: item.offerMode ? targetAgentId : undefined,
      creatorAgentId,
      requestedByUserId,
      source: "mcp",
      sourceTaskId,
      dispatchedByTaskId: sourceTaskId,
      taskType: item.taskType,
      tags: item.tags,
      priority: item.priority,
      dependsOn: externalItemDeps,
      onDependencyFailed: item.onDependencyFailed,
      dir: item.dir,
      parentTaskId: effectiveParentTaskId,
      vcsRepo: item.vcsRepo,
      model: normalizedModel.model,
      modelTier: normalizedModel.modelTier,
      effort: item.effort,
      profile: item.profile,
      modelGroup: item.modelGroup,
      slackChannelId: item.slackChannelId,
      slackThreadTs: item.slackThreadTs,
      slackUserId: item.slackUserId,
      overrideSlackContext: item.overrideSlackContext,
      followUpConfig: item.followUpConfig,
      inheritParentFollowUpConfig: item.taskType === "resume",
      metadata: item.metadata,
      inheritParentMetadata: item.taskType === "resume",
      outputSchema: item.outputSchema,
      routingReason: targetAgentId ? item.routingReason : undefined,
      routingSource: targetAgentId ? "declared" : undefined,
      routingNote: targetAgentId ? item.routingNote : undefined,
      routingAffinity,
    };

    const preCreate = await applyPreTaskCreate({
      description: item.task,
      options: requestedTaskOptions,
      origin: "mcp",
      requestInfo: ctx.kind === "owner" ? ctx.requestInfo : undefined,
      allowCustomModel: item.allowCustomModel,
    });
    if (preCreate.kind === "blocked") {
      return toolErr(`${label}: ${preCreate.reason}`, {
        data: { yourAgentId: creatorAgentId },
        details: JSON.stringify({ extension: preCreate.extension, taskIndex: i }),
      });
    }

    preparedByIndex.push({
      index: i,
      key: item.key,
      description: preCreate.description,
      options: preCreate.options,
      dependsOn: item.dependsOn ?? [],
    });
  }

  const finalized = await finalizePreparedBatchDependencies(preparedByIndex, dag.plan, {
    readableBy,
  });
  if (!finalized.ok) {
    return toolErr(finalized.message, { data: { yourAgentId: creatorAgentId } });
  }

  try {
    const executed = await executeAtomicBatchPlan({
      preparedByIndex,
      plan: finalized.plan,
      claim,
    });
    const payload = {
      tasks: executed.tasks,
      keyMap: executed.keyMap,
      replayed: false,
    };
    return toolOk(`Created ${executed.tasks.length} task(s) atomically.`, {
      data: { yourAgentId: creatorAgentId, ...payload },
      details: JSON.stringify(payload, null, 2),
    });
  } catch (error) {
    if (error instanceof IdempotencyKeyTakenError) {
      const racedReplay = await replayBatchCreate();
      if (racedReplay) return racedReplay;
    }
    if (error instanceof BatchPlanError) {
      return toolErr(error.message, { data: { yourAgentId: creatorAgentId } });
    }
    if (error instanceof TaskRoutingAuthorizationError) {
      return toolErr(error.message, { data: { yourAgentId: creatorAgentId } });
    }
    if (error instanceof ExtensionAgentAssignmentError) {
      return toolErr(error.message, { data: { yourAgentId: creatorAgentId } });
    }
    if (modelGroupRefError(error)) {
      return toolErr("Unknown model group in task plan.", {
        data: { yourAgentId: creatorAgentId },
      });
    }
    if (modelProfileRefError(error) === "missing") {
      return toolErr("Unknown model profile in task plan.", {
        data: { yourAgentId: creatorAgentId },
      });
    }
    throw error;
  }
}

export const registerCreateTaskPlanTool = (server: McpServer) => {
  createToolRegistrar(server)(
    "create-task-plan",
    {
      title: "Create atomic batch DAG task plan",
      annotations: { destructiveHint: false },
      description:
        "Creates 1-50 dependent tasks atomically in a single transaction with optional symbolic plan keys (key + dependsOn: [{ key }] or existing task UUIDs), strict unknown-key rejection, cycle validation, and plan-level idempotencyKey replay. Omit agentId on a task item to place it in the unassigned pool.",
      inputSchema: createTaskPlanInputSchema,
      outputSchema: createTaskPlanOutputSchema,
    },
    async (args, info, _meta) => createTaskPlanHandler(ownerCtx(info), args),
  );
};
