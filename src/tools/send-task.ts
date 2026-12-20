import { extensionSenderLine, isExtensionActor } from "@desplega/extensions/runtime-operations";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import { isGroupKey, isResourceGroupPrefix } from "@/assets/key";
import { LEAD_SESSION_TASK_TYPE, sourceOfKey } from "@/assets/source-key";
import { AssetKeyAuthorizationError, authorizeAssetKeyWrite } from "@/be/asset-key-auth";
import { resolveTaskAuditUserId } from "@/be/audit-user";
import {
  createTaskExtended,
  extensionAgentAssignmentError,
  findExistingLinearTrackerContextWork,
  getActiveTaskCount,
  getAgentById,
  getLeadAgent,
  getTaskById,
  getUserById,
  hasCapacity,
  isExtensionAgent,
  isLinearTrackerContextKey,
} from "@/be/db";
import { modelGroupRefError, modelProfileRefError, taskProfileError } from "@/be/db/model-profiles";
import { repointTrackerSyncBySwarmId } from "@/be/db-queries/tracker";
import { explicitModelErrorForAgent } from "@/be/model-validation";
import { getStorage } from "@/be/storage";
import { applyPreTaskCreate } from "@/extensions/apply-task-create";
import { extensionActorId } from "@/extensions/principal";
import { can } from "@/rbac";
import { TaskDependencyValidationError } from "@/tasks/errors";
import {
  evaluateFollowUpRedelegation,
  followUpThreadForSourceTask,
} from "@/tasks/follow-up-redelegation-guard";
import { checkSlackRoutingCoherence } from "@/tasks/slack-routing";
import { findDuplicateTask } from "@/tools/task-dedup";
import { ownerCtx, type ToolCtx } from "@/tools/task-tool-ctx";
import {
  createToolRegistrar,
  modelTierDeprecatedOutputSchema,
  modelTierDeprecation,
  requestExtension,
  type SwarmToolResult,
  swarmToolOutputSchema,
  toolErr,
  toolOk,
} from "@/tools/utils";
import {
  type AgentTask,
  AssetKeySchema,
  type CreateTaskOptions,
  FollowUpConfigSchema,
  ModelTierSchema,
  ReasoningEffortSchema,
  RoutingReasonSchema,
  splitLegacyModelAlias,
  TaskDependencyFailurePolicySchema,
  TaskMetadataSchema,
} from "@/types";
import { findJsonSchemaShapeErrors } from "@/workflows/json-schema-validator";
import { isAgentReachable } from "../be/runtime-pools/reachability";
import { looseAgentTaskOutputSchema } from "./get-task-details";

/**
 * Shared by `sendTaskInputSchema` (owner MCP) and `userSendTaskInputSchema`
 * (`/mcp-user`, see src/server-user.ts) so a malformed nested `outputSchema`
 * (e.g. `{ properties: { answer: null } }`) is rejected at ingress on both
 * surfaces instead of reaching `store-progress` completion validation, where
 * the hand-rolled validator would throw reading `null.type`.
 */
export function checkOutputSchemaShape(
  outputSchema: Record<string, unknown> | undefined,
  ctx: z.RefinementCtx,
): void {
  if (outputSchema === undefined) return;
  for (const message of findJsonSchemaShapeErrors(outputSchema)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message, path: ["outputSchema"] });
  }
}

const BACKLOG_OWNER_ERROR =
  "status 'backlog' creates an ownerless task: omit agentId, offerMode and startSession.";

export const sendTaskInputSchema = z
  .object({
    // Plain string, NOT .uuid(): agents may join with custom IDs (AGENT_ID env /
    // join-swarm agentId), so a UUID filter would reject legitimate agents.
    agentId: z
      .string()
      .optional()
      .describe("The agent to assign/offer task to. Omit to create unassigned task for pool."),
    routingReason: RoutingReasonSchema.optional().describe(
      "Why this agent was selected. Required when agentId is supplied; omit for pool routing.",
    ),
    routingNote: z
      .string()
      .max(200)
      .optional()
      .describe(
        "Why this worker fits the task. Required when agentId is supplied: at least 10 characters after trimming whitespace, maximum 200 characters. Optional for implicit parent or pool routing.",
      ),
    task: z.string().min(1).describe("The task description to send."),
    key: AssetKeySchema.optional().describe(
      "Logical namespace key. Child tasks inherit their parent namespace when provided.",
    ),
    offerMode: z
      .boolean()
      .default(false)
      .describe("If true, offer the task instead of direct assign (agent must accept/reject)."),
    status: z
      .enum(["backlog"])
      .optional()
      .describe(
        "Initial status. 'backlog' parks the task with no owner: no agent can claim it from the pool until task-action from_backlog moves it there. Omit agentId and offerMode; no auto-route to the parent's worker.",
      ),
    taskType: z
      .string()
      .max(50)
      .optional()
      .describe("Task type (e.g., 'bug', 'feature', 'review')."),
    tags: z
      .array(z.string())
      .optional()
      .describe("Tags for filtering (e.g., ['urgent', 'frontend'])."),
    requiredCapabilities: z
      .array(z.string())
      .optional()
      .describe("Capabilities required for pool routing."),
    leadOnly: z
      .boolean()
      .default(false)
      .describe(
        "Structured authorization constraint for merge or other privileged work. Only Lead agents may be assigned, offered, or claim it; never inferred from task text.",
      ),
    priority: z.number().int().min(0).max(100).optional().describe("Priority 0-100 (default: 50)."),
    dependsOn: z
      .array(z.uuid())
      .max(1000)
      .refine((arr) => new Set(arr).size <= 100, {
        message: "Task cannot declare more than 100 unique dependencies.",
      })
      .optional()
      .describe("Task IDs this task depends on (max 100 unique IDs)."),
    onDependencyFailed: TaskDependencyFailurePolicySchema.optional().describe(
      "Policy when a task in dependsOn fails or is cancelled: 'cascade' (default) cascade-fails this task; 'hold' leaves this task open so reopening and completing the failed dependency can unblock it.",
    ),
    parentTaskId: z
      .uuid()
      .optional()
      .describe(
        "Parent task ID for session continuity. Child task will resume the parent's Claude session. Auto-routes to the same worker unless agentId is explicitly provided.",
      ),
    startSession: z
      .boolean()
      .optional()
      .describe(
        "For Leads: start a new dashboard session for the current task's requester. Supply a use-case group key. The root queues for the calling Lead. Omit agentId, offerMode, parentTaskId, taskType, and Slack routing fields.",
      ),
    dir: z
      .string()
      .min(1)
      .startsWith("/")
      .optional()
      .describe(
        "Working directory (absolute path) for the agent to start in. If the directory doesn't exist, falls back to the default working directory.",
      ),
    vcsRepo: z
      .string()
      .optional()
      .describe(
        "VCS repo identifier (e.g., 'desplega-ai/agent-swarm' for GitHub or 'group/project' for GitLab). Links the task to a registered repo for workspace context.",
      ),
    model: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe("Concrete model id for the assignee's harness. Prefer profile."),
    modelTier: ModelTierSchema.optional().describe(
      "Deprecated: pass modelGroup \"<tier>\" (the tier's group) or profile \"<harness>-<tier>\" (same model) instead. Portable model tier for this task: 'smol', 'regular', 'smart', or 'ultra'. Resolved at claim time through the model group named after the tier, else the seeded <harness>-<tier> profile of the assignee's harness. Legacy model shortnames map as haiku→smol, sonnet→regular, opus→smart, fable→ultra.",
    ),
    allowCustomModel: z
      .boolean()
      .optional()
      .describe("Accept a model id the catalog does not list."),
    effort: ReasoningEffortSchema.optional().describe(
      "Reasoning effort; default is the assignee's.",
    ),
    profile: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe("Model profile (list-model-profiles). Exclusive with model; effort wins."),
    modelGroup: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        "Model group name: ordered profiles, first runnable member wins. Exclusive with model and profile.",
      ),
    allowDuplicate: z
      .boolean()
      .default(false)
      .describe(
        "If true, skip duplicate detection and create the task even if a similar one exists. Does not bypass the follow-up re-delegation guard; see allowRedelegation.",
      ),
    allowRedelegation: z
      .boolean()
      .default(false)
      .describe(
        "Only matters when you call send-task from a follow-up task in a Slack thread. Such a dispatch is blocked when it repeats a task already completed in that thread (same-work rule, unless a task there was cancelled or failed after that completion), or when you already dispatched 10 tasks into the thread in the last 6 hours (loop-cap rule). Set true to dispatch anyway; the override is logged. Use it only for deliberate re-runs or long chains, never to retry a block you have not read.",
      ),
    slackChannelId: z.string().optional().describe("Slack channel for progress updates."),
    slackThreadTs: z.string().optional().describe("Slack thread ts; with slackChannelId."),
    slackUserId: z.string().optional().describe("Slack requester id."),
    overrideSlackContext: z
      .boolean()
      .default(false)
      .describe(
        "Route Slack updates to slackChannelId+slackThreadTs that differ from the parent. Audited.",
      ),
    requestedByUserId: z
      .string()
      .regex(/^[a-f0-9]{32}$/, "Expected a registry user ID (32 lowercase hexadecimal characters).")
      .optional()
      .describe(
        "Registered requester ID (32 lowercase hexadecimal characters). When omitted, inherited from the caller's current task so the attribution flows through multi-hop delegation automatically. Only lead agents can name a user other than the requester of their current task.",
      ),
    followUpConfig: FollowUpConfigSchema.optional().describe(
      "Control the lead follow-up created when this task finishes. A failure creates one unless `disabled: true` is set. A clean completion creates one only when a person waits in a conversation (Slack, email, chat, dashboard session), the task is scheduled, or `onCompleted` is set. Set `onCompleted` whenever a next step depends on the result, for example routing a reviewer after a coder's PR; without it, a clean completion outside a conversation or schedule wakes nobody. `onFailed` adds failure-specific instructions. `disabled: true` suppresses every follow-up, failures included: use it only when you wait for the task inline.",
    ),
    outputSchema: z
      .record(z.string(), z.unknown())
      .optional()
      .describe(
        "Optional JSON Schema the assignee's final output must satisfy. store-progress rejects a completion that does not match. Supported keywords: type, required, properties, enum, const, items. When omitted, the child inherits the schema of its parent task (your current task by default). An empty object {} means no schema: the child stores none and inherits none.",
      ),
    metadata: TaskMetadataSchema.optional().describe(
      "Optional caller-supplied JSON object for harness-agnostic task metadata (for example `{ nativeAgent: 'reviewer' }` to run a prepared native agent on supporting harnesses).",
    ),
  })
  .superRefine((data, ctx) => {
    const hasChannel = !!data.slackChannelId;
    const hasThread = !!data.slackThreadTs;
    if (hasChannel !== hasThread) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "slackChannelId and slackThreadTs must both be set, or both omitted.",
        path: [hasChannel ? "slackThreadTs" : "slackChannelId"],
      });
    }
    if (data.agentId !== undefined && data.routingReason === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "routingReason is required when agentId is supplied.",
        path: ["routingReason"],
      });
    }
    if (data.agentId !== undefined && (data.routingNote?.trim().length ?? 0) < 10) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "routingNote is required when agentId is supplied (at least 10 characters after trim).",
        path: ["routingNote"],
      });
    }
    if (data.status === "backlog" && (data.agentId !== undefined || data.offerMode)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: BACKLOG_OWNER_ERROR,
        path: ["status"],
      });
    }
    checkOutputSchemaShape(data.outputSchema, ctx);
  });

export const sendTaskOutputSchema = swarmToolOutputSchema({
  yourAgentId: z.string().optional(),
  task: looseAgentTaskOutputSchema.optional(),
  modelTierDeprecated: modelTierDeprecatedOutputSchema.optional(),
});

type SendTaskArgs = z.infer<typeof sendTaskInputSchema>;

const TRACKER_OWNERSHIP_TRANSFER_PARENT_STATUSES = new Set([
  "superseded",
  "completed",
  "failed",
  "cancelled",
]);

/**
 * When `send-task` creates a `resume` task whose parent is in a terminal state,
 * move the parent's `tracker_sync` rows (Linear / Jira / GitHub outbound link)
 * onto the new resume child so the re-delegated work keeps its external-tracker
 * completion link. General-correct for any Lead re-delegation of a resume;
 * specifically it completes the DES-523 tracker chain on the gone-agent path:
 * original → R1 (pin) → R1 → original (reaper) → original → R2 (here). No-op for
 * non-resume tasks or when the parent has no tracker_sync rows.
 */
async function transferTrackerSyncToResumeChild(args: {
  parentTaskId?: string;
  taskType?: string;
  child: AgentTask;
}): Promise<void> {
  if (args.taskType !== "resume" || !args.parentTaskId) return;

  const parent = await getTaskById(args.parentTaskId);
  if (!parent || !TRACKER_OWNERSHIP_TRANSFER_PARENT_STATUSES.has(parent.status)) return;

  const repointed = await repointTrackerSyncBySwarmId(parent.id, args.child.id);
  if (repointed > 0) {
    console.log(
      `[send-task] Repointed ${repointed} tracker_sync row(s) from terminal parent ${parent.id.slice(0, 8)} to resume child ${args.child.id.slice(0, 8)}`,
    );
  }
}

/**
 * The `send-task` fields a principal-mode extension may set. It may not set a requester, Slack
 * routing, a session, Lead-only work, an offer, a follow-up, `metadata`, `allowRedelegation`, or
 * `taskType`: the server gives many types special behavior (`resume` inherits the parent's
 * follow-up and metadata, continuation types skip a clean checkout, review types change the prompt).
 */
const EXTENSION_SEND_TASK_FIELDS = new Set([
  "task",
  "agentId",
  "routingReason",
  "routingNote",
  "key",
  "status",
  "tags",
  "requiredCapabilities",
  "priority",
  "dependsOn",
  "onDependencyFailed",
  "parentTaskId",
  "dir",
  "vcsRepo",
  "model",
  "modelTier",
  "allowCustomModel",
  "effort",
  "profile",
  "modelGroup",
  "allowDuplicate",
  "outputSchema",
]);

export async function sendTaskHandler(ctx: ToolCtx, args: SendTaskArgs): Promise<SwarmToolResult> {
  const {
    agentId,
    routingReason,
    routingNote,
    task,
    key,
    offerMode,
    status,
    taskType,
    tags,
    requiredCapabilities,
    leadOnly,
    priority,
    dependsOn,
    onDependencyFailed,
    dir,
    parentTaskId,
    startSession,
    vcsRepo,
    model,
    modelTier,
    allowCustomModel,
    effort,
    profile,
    modelGroup,
    allowDuplicate,
    allowRedelegation,
    slackChannelId,
    slackThreadTs,
    slackUserId,
    overrideSlackContext,
    requestedByUserId: inputRequestedByUserId,
    followUpConfig,
    outputSchema,
    metadata,
  } = args;
  const userLead = ctx.kind === "user" ? await getLeadAgent() : null;
  if (ctx.kind === "user" && (!userLead || !(await isAgentReachable(userLead)))) {
    return toolErr("No online Lead is available. Start or register a Lead before sending a task.");
  }

  const requestedAgentId = ctx.kind === "user" ? userLead!.id : agentId;
  const requestedRoutingReason = ctx.kind === "user" ? "skill" : routingReason;
  const requestedRoutingNote =
    ctx.kind === "user"
      ? "User MCP ingress assigns new work to the Lead for delegation."
      : routingNote;
  const requestedOfferMode = ctx.kind === "user" ? false : offerMode;
  const requestedLeadOnly = ctx.kind === "user" ? false : leadOnly;
  const requestedCapabilities = ctx.kind === "user" ? undefined : requiredCapabilities;
  const requestedAllowDuplicate = ctx.kind === "user" ? false : allowDuplicate;
  const requestedAllowRedelegation = ctx.kind === "user" ? false : allowRedelegation;
  const requestedOverrideSlackContext = ctx.kind === "user" ? false : overrideSlackContext;

  // Defense in depth for direct TypeScript callers that bypass MCP schema parsing.
  if (requestedAgentId !== undefined && requestedRoutingReason === undefined) {
    return toolErr("routingReason is required when agentId is supplied.");
  }
  if (requestedAgentId !== undefined && (requestedRoutingNote?.trim().length ?? 0) < 10) {
    return toolErr(
      "routingNote is required when agentId is supplied (at least 10 characters after trim).",
    );
  }
  const backlog = status === "backlog";
  if (backlog && (requestedAgentId !== undefined || requestedOfferMode || startSession)) {
    return toolErr(BACKLOG_OWNER_ERROR);
  }
  // A principal-mode extension sends as itself and is the task's creator. It sets only
  // EXTENSION_SEND_TASK_FIELDS, and a parent or a dependency must be its own task.
  const extension =
    ctx.kind === "owner" && ctx.requestInfo ? requestExtension(ctx.requestInfo) : undefined;
  if (extension) {
    const refused = Object.entries(args)
      .filter(([, value]) => value !== undefined && value !== false)
      .map(([field]) => field)
      .filter((field) => !EXTENSION_SEND_TASK_FIELDS.has(field));
    const foreign = [];
    for (const id of new Set(dependsOn ?? [])) {
      const dependency = await getTaskById(id);
      if (!isExtensionActor(dependency?.creatorAgentId, extension.extensionId)) foreign.push(id);
    }
    if (refused.length > 0 || foreign.length > 0) {
      return toolErr(
        refused.length > 0
          ? `Forbidden: an extension cannot set ${refused.join(", ")}.`
          : `Forbidden: an extension can depend only on its own tasks, not ${foreign.join(", ")}.`,
        { data: { code: "forbidden" } },
      );
    }
  }
  if (ctx.kind === "owner" && !ctx.agentId && !extension) {
    return toolErr('Agent ID not found. The MCP client should define the "X-Agent-ID" header.', {
      data: { yourAgentId: ctx.agentId },
    });
  }

  const creatorAgentId = extension
    ? extensionActorId(extension)
    : ctx.kind === "owner"
      ? ctx.agentId
      : undefined;
  const sourceTaskId = ctx.kind === "owner" ? ctx.sourceTaskId : undefined;
  if (startSession && !creatorAgentId) {
    return toolErr("Only Lead agents can start a dashboard session.");
  }
  if (
    startSession &&
    (agentId ||
      offerMode ||
      parentTaskId ||
      taskType ||
      slackChannelId ||
      slackThreadTs ||
      slackUserId)
  ) {
    return toolErr(
      "startSession requires omitting agentId, offerMode, parentTaskId, taskType, and Slack routing fields.",
    );
  }
  if (!startSession && taskType === LEAD_SESSION_TASK_TYPE) {
    return toolErr("Use startSession to start a dashboard session.");
  }
  const trustedUserId =
    ctx.kind === "user" ? ctx.userId : await resolveTaskAuditUserId(sourceTaskId, creatorAgentId);
  const requestedByUserId =
    ctx.kind === "user" || startSession ? (trustedUserId ?? undefined) : inputRequestedByUserId;

  // An agent may pass the requester of its own current task, which is what omitting the field
  // inherits. Naming anyone else is the lead's call: workers share one swarm key, so a
  // self-declared requester would let any worker attribute work, and its cost, to another user.
  if (
    creatorAgentId &&
    (startSession || (requestedByUserId && requestedByUserId !== trustedUserId))
  ) {
    const caller = await getAgentById(creatorAgentId);
    const decision = can({
      principal: { kind: "agent", agentId: creatorAgentId, isLead: caller?.isLead ?? false },
      verb: "task.requester.assign",
      resource: { kind: "none" },
      source: "mcp",
    });
    if (!decision.allow) {
      return toolErr(
        startSession
          ? "Only Lead agents can start a dashboard session."
          : "Only lead agents can set requestedByUserId to anyone but the requester of your current task. Omit it to inherit that requester.",
        { data: { yourAgentId: creatorAgentId } },
      );
    }
  }
  if (
    startSession &&
    (!trustedUserId || (inputRequestedByUserId && inputRequestedByUserId !== trustedUserId))
  ) {
    return toolErr("startSession requires the registered requester of your current task.");
  }

  if (ctx.kind === "owner" && requestedByUserId && !(await getUserById(requestedByUserId))) {
    return toolErr("requestedByUserId must identify an existing registered user.", {
      data: { yourAgentId: creatorAgentId },
    });
  }

  // The guard stops an agent session from handing work back to itself. A script runs as its
  // owner (a scheduled script as the schedule's creator), so a Lead-owned poller that files
  // work for the Lead is legitimate. The bridge marks script calls `script-sdk`; a caller that
  // spoofs it can only send itself a task, which grants nothing it could not already do.
  if (
    ctx.kind === "owner" &&
    !extension &&
    requestedAgentId === ctx.agentId &&
    ctx.requestInfo?.callOrigin !== "script-sdk"
  ) {
    return toolErr("Cannot send a task to yourself, are you drunk?", {
      data: { yourAgentId: ctx.agentId },
    });
  }

  const effectiveVcsRepo = vcsRepo;
  const normalizedModel = splitLegacyModelAlias({ model, modelTier });

  // A new dashboard session is a root even when it was started from a running task.
  const effectiveParentTaskId = startSession ? undefined : (parentTaskId ?? sourceTaskId);
  const effectiveParentTask = effectiveParentTaskId
    ? await getTaskById(effectiveParentTaskId)
    : null;
  // The child inherits the parent's contextKey (its Slack or chat thread) and requester, and
  // thread-scoped tools trust that binding. An agent can only build on a parent it owns or
  // created; otherwise a worker could mint access to a foreign thread.
  if (ctx.kind === "owner" && creatorAgentId && effectiveParentTask) {
    const caller = extension ? null : await getAgentById(creatorAgentId);
    const decision = can({
      principal: extension ?? {
        kind: "agent",
        agentId: creatorAgentId,
        isLead: caller?.isLead ?? false,
      },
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
        `You don't have context for parent task ${effectiveParentTask.id}. Only its assignee, its creator, or a lead can create a child task under it.`,
        { data: { yourAgentId: creatorAgentId, ...(extension ? { code: "forbidden" } : {}) } },
      );
    }
  }
  if (effectiveParentTask?.routingAffinityInvalid) {
    return toolErr("Cannot continue a task with an invalid routing affinity.", {
      data: { yourAgentId: creatorAgentId },
    });
  }
  // A public continuation cannot accidentally declassify its parent before
  // createTaskExtended performs the authoritative merge.
  const effectiveLeadOnly =
    ctx.kind === "user"
      ? false
      : requestedLeadOnly || effectiveParentTask?.routingAffinity?.leadOnly === true;

  // Slack-routing coherence guard: reject a hand-typed slackChannelId/slackThreadTs
  // that disagrees with the parent task or the contextKey this child will inherit.
  // A mismatch here silently misroutes a worker's completion summary into the
  // wrong human's Slack DM (see swarm memory
  // dispatch-slack-channel-must-match-parent-context-2026-07-10). Omitting the
  // three Slack fields lets inheritance do the right thing; overrideSlackContext
  // opts into a deliberate cross-channel dispatch.
  if (!requestedOverrideSlackContext) {
    // send-task never passes contextKey explicitly, so the child inherits the
    // parent's contextKey verbatim (createTaskExtended, src/be/db.ts:3556-3558).
    const inheritedContextKey = effectiveParentTask?.contextKey;
    const routingCheck = checkSlackRoutingCoherence({
      explicit: { channelId: slackChannelId, threadTs: slackThreadTs, userId: slackUserId },
      parent: effectiveParentTask,
      inheritedContextKey,
    });
    if (routingCheck.verdict !== "ok") {
      const msg =
        routingCheck.verdict === "partial-unit"
          ? `Slack routing rejected: ${routingCheck.detail}`
          : `Slack routing mismatch: you passed ${routingCheck.field}="${routingCheck.got}" but the ${routingCheck.expectedSource} task says "${routingCheck.expected}". Omit the three Slack fields to inherit them from the parent as a unit (preferred), or pass overrideSlackContext: true if the cross-channel routing is deliberate.`;
      return toolErr(msg, { data: { yourAgentId: creatorAgentId } });
    }
  } else if (slackChannelId || slackThreadTs) {
    console.log(
      `[send-task] slack-context override: creatorAgentId=${creatorAgentId ?? "n/a"} slackChannelId=${slackChannelId ?? "n/a"} slackThreadTs=${slackThreadTs ?? "n/a"} parentTaskId=${effectiveParentTaskId ?? "n/a"}`,
    );
  }

  let assetKey: string | undefined;
  try {
    const requestedKey = key ?? effectiveParentTask?.key;
    assetKey = requestedKey ? await authorizeAssetKeyWrite(requestedKey, trustedUserId) : undefined;
  } catch (error) {
    const message =
      error instanceof AssetKeyAuthorizationError
        ? error.message
        : error instanceof Error
          ? error.message
          : String(error);
    return toolErr(message, { data: { yourAgentId: creatorAgentId } });
  }
  if (
    startSession &&
    (!assetKey || !isGroupKey(assetKey) || sourceOfKey(assetKey) || isResourceGroupPrefix(assetKey))
  ) {
    return toolErr("startSession requires a writable use-case group key.");
  }

  // Auto-route to parent's worker if parentTaskId is set and no explicit agentId
  let effectiveAgentId = startSession ? creatorAgentId : requestedAgentId;
  if (effectiveParentTaskId && !requestedAgentId && !backlog) {
    if (effectiveParentTask?.agentId) {
      effectiveAgentId = effectiveParentTask.agentId;
    }
  }
  // Judge the model against the harness that will actually run it, including the
  // parent auto-route target.
  const modelError = await explicitModelErrorForAgent({
    model: normalizedModel.model,
    allowCustomModel,
    agentId: effectiveAgentId,
  });
  if (modelError) return toolErr(modelError, { data: { yourAgentId: creatorAgentId } });
  const profileError = await taskProfileError({
    profile,
    model: normalizedModel.model,
    modelTier: normalizedModel.modelTier,
    modelGroup,
    agentId: effectiveAgentId,
    // createTaskExtended fills an unset repo from the parent; judge that repo's config.
    vcsRepo: effectiveVcsRepo || effectiveParentTask?.vcsRepo,
  });
  if (profileError) return toolErr(profileError, { data: { yourAgentId: creatorAgentId } });
  const effectiveRoutingReason = startSession
    ? "skill"
    : requestedAgentId !== undefined
      ? requestedRoutingReason
      : effectiveAgentId
        ? "continuity"
        : undefined;
  const effectiveRoutingNote = effectiveRoutingReason ? requestedRoutingNote : undefined;
  const effectiveRoutingSource =
    ctx.kind === "user"
      ? "engine_default"
      : requestedAgentId !== undefined
        ? "declared"
        : effectiveAgentId
          ? "engine_default"
          : undefined;

  const requestedTaskOptions: CreateTaskOptions = {
    key: assetKey,
    agentId: requestedOfferMode ? undefined : effectiveAgentId,
    offeredTo: requestedOfferMode ? effectiveAgentId : undefined,
    creatorAgentId,
    requestedByUserId,
    status,
    source: "mcp",
    sourceTaskId: startSession ? undefined : sourceTaskId,
    // Where this dispatch happened. parentTaskId can point at an earlier task
    // for context continuity; the dashboard groups delegations by this.
    dispatchedByTaskId: sourceTaskId,
    taskType: startSession ? LEAD_SESSION_TASK_TYPE : taskType,
    tags,
    priority,
    dependsOn,
    onDependencyFailed,
    dir,
    parentTaskId: effectiveParentTaskId,
    vcsRepo: effectiveVcsRepo,
    model: normalizedModel.model,
    modelTier: normalizedModel.modelTier,
    effort,
    profile,
    modelGroup,
    slackChannelId,
    slackThreadTs,
    slackUserId,
    overrideSlackContext: requestedOverrideSlackContext,
    followUpConfig,
    // A delegation with parentTaskId is new work and starts without the
    // parent's followUpConfig. A `resume` re-delegation (the reroute-decision
    // template) continues the parent's work, so it keeps it.
    inheritParentFollowUpConfig: taskType === "resume",
    inheritParentMetadata: taskType === "resume",
    outputSchema,
    metadata,
    routingReason: effectiveRoutingReason,
    routingSource: effectiveRoutingSource,
    routingNote: effectiveRoutingNote,
    routingAffinity:
      effectiveLeadOnly || requestedCapabilities?.length
        ? { leadOnly: effectiveLeadOnly, capabilities: requestedCapabilities ?? [] }
        : undefined,
  };
  const preCreate = await applyPreTaskCreate({
    description: task,
    options: requestedTaskOptions,
    origin: "mcp",
    requestInfo: ctx.kind === "owner" ? ctx.requestInfo : undefined,
    allowCustomModel,
  });
  if (preCreate.kind === "blocked") {
    return toolErr(preCreate.reason, {
      data: { yourAgentId: creatorAgentId },
      details: JSON.stringify({ extension: preCreate.extension }),
    });
  }
  // The assignee sees who sent the task, in a first line that the extension cannot remove.
  const taskDescription = extension
    ? `${extensionSenderLine(extension)}\n\n${preCreate.description}`
    : preCreate.description;
  const taskOptions = preCreate.options;
  if (
    ctx.kind === "user" &&
    (taskOptions.agentId !== userLead!.id || taskOptions.offeredTo !== undefined)
  ) {
    return toolErr("A pre.task.create extension cannot change the user task's Lead assignment.");
  }
  if (
    startSession &&
    (taskOptions.agentId !== creatorAgentId ||
      taskOptions.offeredTo !== undefined ||
      taskOptions.creatorAgentId !== creatorAgentId ||
      taskOptions.source !== "mcp" ||
      taskOptions.taskType !== LEAD_SESSION_TASK_TYPE)
  ) {
    return toolErr("A pre.task.create extension cannot change the session's Lead or origin.");
  }

  // The three dedup guards are pure reads, so they run twice: once here as a
  // fast path (keeping this tool's existing early-exit responses), and once
  // inside the write transaction below, where the check is authoritative.
  // Every read in this handler releases the FIFO lock, so two concurrent
  // send-task calls with the same creator and text otherwise both pass the
  // guards and both create a task (no UNIQUE index arbitrates them).
  const evaluateDedupGuards = async (
    logOverride: boolean,
  ): Promise<{
    ok: boolean;
    message: string;
    task?: AgentTask;
  } | null> => {
    const existingTrackerWork = await findExistingLinearTrackerContextWork(
      effectiveParentTask?.contextKey,
      effectiveParentTask?.id,
    );
    if (existingTrackerWork) {
      const msg = `Skipped: Linear tracker contextKey ${effectiveParentTask?.contextKey} already has ${existingTrackerWork.reason === "active_task" ? "active task" : "linked open PR"} ${existingTrackerWork.task.id.slice(0, 8)}.`;
      console.log(`[send-task] ${msg}`);
      return { ok: false, message: msg, task: existingTrackerWork.task };
    }

    // Dedup guard: check for similar recent tasks
    if (!requestedAllowDuplicate && creatorAgentId) {
      const duplicate = await findDuplicateTask({
        taskDescription,
        creatorAgentId: taskOptions.creatorAgentId ?? creatorAgentId,
        targetAgentId: taskOptions.agentId ?? taskOptions.offeredTo,
      });
      if (duplicate) {
        return {
          ok: false,
          message: `Duplicate task detected (matches task ${duplicate.task.id.slice(0, 8)}, ${duplicate.reason}). Skipping. Use allowDuplicate: true to override.`,
        };
      }
    }

    // Guard: prevent re-delegation from follow-up tasks (same-work and
    // loop-cap rules, see src/tasks/follow-up-redelegation-guard.ts).
    // allowRedelegation bypasses both and is logged.
    //
    // NOTE: `taskType === "resume"` (created by createResumeFollowUp on
    // supersede) is intentionally NOT in this guard — a resume IS the legitimate
    // re-dispatch and bypassing the check is correct. Do not add "resume" here.
    const followUpThread = creatorAgentId ? await followUpThreadForSourceTask(sourceTaskId) : null;
    if (followUpThread && creatorAgentId) {
      const blocked = await evaluateFollowUpRedelegation({
        ...followUpThread,
        creatorAgentId,
        taskDescription,
        targetAgentId: taskOptions.agentId ?? taskOptions.offeredTo,
      });
      if (blocked && !requestedAllowRedelegation) {
        return { ok: false, message: blocked.message };
      }
      if (blocked && logOverride) {
        console.log(
          `[send-task] follow-up re-delegation override: rule=${blocked.rule} creatorAgentId=${creatorAgentId} sourceTaskId=${sourceTaskId} thread=${followUpThread.channelId}/${followUpThread.threadTs}`,
        );
      }
    }

    return null;
  };

  const guard = await evaluateDedupGuards(true);
  if (guard) {
    const guardData = {
      yourAgentId: creatorAgentId,
      ...(guard.task ? { task: guard.task } : {}),
    };
    return guard.ok
      ? toolOk(guard.message, { data: guardData })
      : toolErr(guard.message, { data: guardData });
  }

  const created = getStorage().transaction(async () => {
    // Authoritative re-check: the reads above are separated from the INSERT by
    // the whole handler, so only a guard inside this transaction can see a
    // concurrent send-task's committed task.
    const raced = await evaluateDedupGuards(false);
    if (raced) return { success: raced.ok, message: raced.message, task: raced.task };

    // This transaction already checked the tracker key, excluding the caller's
    // lineage. The creation guard would otherwise match work in that lineage.
    // A copy, not a write to taskOptions: a replayed attempt (decision D6) must
    // run its guards on the caller's options.
    const options = isLinearTrackerContextKey(effectiveParentTask?.contextKey)
      ? { ...taskOptions, bypassTrackerContextDedup: true }
      : taskOptions;

    // If no agentId (and no auto-routed agentId), create an unassigned task for the pool
    const targetAgentId = options.offeredTo ?? options.agentId ?? undefined;
    if (!targetAgentId) {
      const newTask = await createTaskExtended(taskDescription, options);
      await transferTrackerSyncToResumeChild({
        parentTaskId: options.parentTaskId,
        taskType: options.taskType,
        child: newTask,
      });

      return {
        success: true,
        message:
          newTask.status === "backlog"
            ? `Created task "${newTask.id}" in the backlog.`
            : `Created unassigned task "${newTask.id}" in the pool.`,
        task: newTask,
      };
    }

    const agent = await getAgentById(targetAgentId);

    if (!agent) {
      return {
        success: false,
        message: `Agent with ID "${targetAgentId}" not found.`,
      };
    }

    if (ctx.kind === "user" && (!agent.isLead || !(await isAgentReachable(agent)))) {
      return {
        success: false,
        message: "The Lead is no longer online. No task was created.",
      };
    }

    if (isExtensionAgent(agent)) {
      return { success: false, message: extensionAgentAssignmentError(agent) };
    }

    if (options.routingAffinity?.leadOnly && !agent.isLead) {
      return {
        success: false,
        message: `Lead-only task requires a Lead agent; "${agent.name}" is not a Lead.`,
      };
    }

    // Dashboard sessions can queue for the Lead. Poll waits for capacity before dispatch.
    if (
      ctx.kind !== "user" &&
      !startSession &&
      !options.offeredTo &&
      !(await hasCapacity(targetAgentId))
    ) {
      const activeCount = await getActiveTaskCount(targetAgentId);
      return {
        success: false,
        message: `Agent "${agent.name}" is at capacity (${activeCount}/${agent.maxTasks ?? 1} tasks). Use offerMode: true to offer the task instead, or wait for a task to complete.`,
      };
    }

    if (options.offeredTo) {
      // Offer the task to the agent (they must accept/reject)
      const newTask = await createTaskExtended(taskDescription, options);
      await transferTrackerSyncToResumeChild({
        parentTaskId: options.parentTaskId,
        taskType: options.taskType,
        child: newTask,
      });

      return {
        success: true,
        message: `Task "${newTask.id}" offered to agent "${agent.name}". They must accept or reject it.`,
        task: newTask,
      };
    }

    // Direct assignment
    const newTask = await createTaskExtended(taskDescription, options);
    await transferTrackerSyncToResumeChild({
      parentTaskId: options.parentTaskId,
      taskType: options.taskType,
      child: newTask,
    });

    return {
      success: true,
      message: `Task "${newTask.id}" sent to agent "${agent.name}".`,
      task: newTask,
    };
  });
  const result = await created.catch((error: unknown) => {
    if (error instanceof TaskDependencyValidationError) {
      return { success: false, message: error.message, task: undefined };
    }
    // The profile or group was deleted between taskProfileError and the insert.
    if (modelGroupRefError(error)) {
      return { success: false, message: `Unknown model group "${modelGroup}".`, task: undefined };
    }
    if (modelProfileRefError(error) !== "missing") throw error;
    return { success: false, message: `Unknown model profile "${profile}".`, task: undefined };
  });

  // modelTier aliases the assignee harness's seeded profile; a pool task has no harness yet.
  const assigneeId = result.task?.agentId ?? result.task?.offeredTo;
  const modelTierDeprecated =
    result.success && modelTier
      ? modelTierDeprecation(
          modelTier,
          assigneeId ? (await getAgentById(assigneeId))?.harnessProvider : null,
        )
      : undefined;
  // Script and extension calls never reach a model context, so they keep the full row.
  // A model wrote the task text in the arguments of this call: its echo, twice per
  // result, was 77% of the result. The slim task keeps the routing outcome. With no
  // `details`, the registrar renders `data` into the text channel.
  const origin = ctx.kind === "owner" ? ctx.requestInfo?.callOrigin : undefined;
  const sent = result.task;
  const data = {
    yourAgentId: creatorAgentId,
    task:
      !sent || origin === "script-sdk" || origin === "extension"
        ? sent
        : {
            id: sent.id,
            agentId: sent.agentId,
            offeredTo: sent.offeredTo,
            status: sent.status,
            parentTaskId: sent.parentTaskId,
            routingReason: sent.routingReason,
            ...(sent.metadata ? { metadata: sent.metadata } : {}),
          },
    ...(modelTierDeprecated ? { modelTierDeprecated } : {}),
  };
  return result.success ? toolOk(result.message, { data }) : toolErr(result.message, { data });
}

export const registerSendTaskTool = (server: McpServer) => {
  createToolRegistrar(server)(
    "send-task",
    {
      title: "Send a task",
      annotations: { destructiveHint: false },
      description:
        "Sends a task to a specific agent, creates an unassigned task for the pool, or offers a task for acceptance. Leads can use startSession to open a new thread in a dashboard use case.",
      inputSchema: sendTaskInputSchema,
      outputSchema: sendTaskOutputSchema,
    },
    async (args, info, _meta) => sendTaskHandler(ownerCtx(info), args),
  );
};
