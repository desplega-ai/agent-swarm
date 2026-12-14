import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { getStorage } from "@/be/storage";
import { isApiDraining } from "../be/api-drain";
import { canClaim } from "../be/budget-admission";
import {
  type BudgetRefusalContext,
  emitBudgetRefusalSideEffects,
} from "../be/budget-refusal-notify";
import { firstOpenItem, markNudged, userGrantCanEditSwarm } from "../be/checklist";
import {
  claimMentions,
  claimOfferedTask,
  claimTask,
  getAgentHeader,
  getAllChannelActivityCursors,
  getOfferedTasksForAgent,
  getPendingTaskForAgent,
  getTaskAttachments,
  getTaskById,
  getUnassignedTaskIdsForAgent,
  hasCapacity,
  isExtensionAgent,
  recordBudgetRefusalNotification,
  startTask,
  updateAgentStatusFromCapacity,
  upsertChannelActivityCursor,
} from "../be/db";
import { resolveGroupForAgent } from "../be/model-group-resolution";
import { checkProfileForAgent } from "../be/model-profile-check";
import {
  modelTierOverridesDiffer,
  parseModelTierOverridesHeader,
  recordClaimModelResolution,
  setAgentModelTierOverrides,
} from "../be/model-tier-resolution";
import { poolTaskRunsOnHarness } from "../be/model-validation";
import {
  getRuntimeInstanceById,
  isRuntimeInstanceFresh,
  touchRuntimeInstance,
} from "../be/multi-runtime";
import { hasCapability } from "../server";
import { fetchChannelActivity } from "../slack/channel-activity";
import { type TaskModelPinFields, taskModelPin } from "../tasks/model-pin";
import { emitTaskTelemetry, resolveTriggerSurface } from "../telemetry-trigger";
import {
  type Agent,
  type AgentTask,
  AgentTaskSchema,
  BudgetRefusedTriggerSchema,
  ModelProfileCredentialsSchema,
  TaskAttachmentSchema,
} from "../types";
import { ensure } from "../utils/business-use";
import { isLeadChannelMonitoringEnabled } from "../utils/lead-monitor-channels";
import { isMultiRuntimeEnabled } from "../utils/multi-runtime";
import { getRequestAuth, type HttpRequestAuth } from "../utils/request-auth-context";
import { isRuntimePoolsEnabled } from "../utils/runtime-pools-flag";
import { scrubSecrets } from "../utils/secret-scrubber";
import { readsRepoSecrets } from "./config";
import { resolveAppUrl } from "./config-values";
import {
  buildTaskRequestedBy,
  buildTaskThreadParticipants,
  TaskRequestedBySchema,
  TaskThreadParticipantsSchema,
} from "./requested-by";
import { route, runtimeInstanceHeader } from "./route-def";
import { jsonError } from "./utils";

// ─── Budget-refused trigger envelope ────────────────────────────────────────

/**
 * Build the `budget_refused` trigger envelope from a `canClaim` refusal. Lives
 * here (not in budget-admission) because it's the API-shape contract — workers
 * read this on the wire (Phase 4 teaches them how).
 *
 * Phase 5: each refusal site additionally calls
 * `recordBudgetRefusalNotification` (in-txn) and
 * `emitBudgetRefusalSideEffects` (after-commit) to drive the lead follow-up
 * + workflow bus emit. See `src/be/budget-refusal-notify.ts`.
 */
function buildBudgetRefusedTrigger(refusal: {
  cause: "agent" | "global" | "user";
  agentSpend?: number;
  agentBudget?: number;
  globalSpend?: number;
  globalBudget?: number;
  userSpend?: number;
  userBudget?: number;
  resetAt: string;
}): { type: "budget_refused"; [key: string]: unknown } {
  const trigger: { type: "budget_refused"; [key: string]: unknown } = {
    type: "budget_refused",
    cause: refusal.cause,
    resetAt: refusal.resetAt,
  };
  if (refusal.agentSpend !== undefined) trigger.agentSpend = refusal.agentSpend;
  if (refusal.agentBudget !== undefined) trigger.agentBudget = refusal.agentBudget;
  if (refusal.globalSpend !== undefined) trigger.globalSpend = refusal.globalSpend;
  if (refusal.globalBudget !== undefined) trigger.globalBudget = refusal.globalBudget;
  if (refusal.userSpend !== undefined) trigger.userSpend = refusal.userSpend;
  if (refusal.userBudget !== undefined) trigger.userBudget = refusal.userBudget;
  return trigger;
}

// ─── Route Definitions ───────────────────────────────────────────────────────

// Slim attachment projection sent on `task_assigned` triggers — mirrors the
// fields built by `attachmentsForTrigger` below (id, name, mimeType, sizeBytes).
const PollTriggerAttachmentSchema = TaskAttachmentSchema.pick({
  id: true,
  name: true,
  mimeType: true,
  sizeBytes: true,
});

const PollTaskOfferedTriggerSchema = z.object({
  type: z.literal("task_offered"),
  taskId: z.string(),
  task: AgentTaskSchema,
  requestedBy: TaskRequestedBySchema.optional(),
  threadParticipants: TaskThreadParticipantsSchema.optional(),
});

const PollTaskAssignedTriggerSchema = z.object({
  type: z.literal("task_assigned"),
  taskId: z.string(),
  // Surface that started the whole task chain (root task's source, mapped to
  // the telemetry catalog). Workers tag their session telemetry with it.
  triggerSurface: z.string().optional(),
  task: AgentTaskSchema.extend({
    attachments: z.array(PollTriggerAttachmentSchema),
    // The claimed profile's pooled-key allowlist. Trigger only, not stored on the task.
    credentialAllowlist: ModelProfileCredentialsSchema.optional(),
  }),
  requestedBy: TaskRequestedBySchema.optional(),
  checklistNudge: z
    .object({
      itemId: z.string(),
      kind: z.string(),
      label: z.string(),
      // Absent without APP_URL: a relative link is dead in Slack or Telegram.
      href: z.string().optional(),
    })
    .optional(),
  threadParticipants: TaskThreadParticipantsSchema.optional(),
  // Set on a Lead task that is a person's ask: the runner adds the
  // `task.workflow_suggest` pointer to the task prompt.
  workflowSuggest: z.literal(true).optional(),
});

// `budget_refused` reuses the canonical `BudgetRefusedTriggerSchema` entity
// (src/types.ts) — it was already defined as the wire shape for this exact
// `/api/poll` trigger back in Phase 3, mirrored by `buildBudgetRefusedTrigger`
// below.

const PollUnreadMentionsTriggerSchema = z.object({
  type: z.literal("unread_mentions"),
  mentionsCount: z.number(),
  claimedChannels: z.array(z.string()),
});

const PollChannelActivityTriggerSchema = z.object({
  type: z.literal("channel_activity"),
  count: z.number(),
  messages: z.array(
    z.object({
      channelId: z.string(),
      channelName: z.string().optional(),
      ts: z.string(),
      user: z.string(),
      text: z.string(),
    }),
  ),
  cursorUpdates: z.array(z.object({ channelId: z.string(), ts: z.string() })),
});

const PollTriggerSchema = z.discriminatedUnion("type", [
  PollTaskOfferedTriggerSchema,
  PollTaskAssignedTriggerSchema,
  BudgetRefusedTriggerSchema,
  PollUnreadMentionsTriggerSchema,
  PollChannelActivityTriggerSchema,
]);

const pollResponseSchema = z.object({
  trigger: PollTriggerSchema.nullable(),
});

const pollTriggers = route({
  method: "get",
  path: "/api/poll",
  pattern: ["api", "poll"],
  summary: "Poll for triggers (tasks, mentions)",
  description:
    "While the API is draining after SIGTERM it dispatches nothing: the answer is `{ trigger: null }` " +
    "and carries `X-Swarm-Draining: 1`, the signal for a worker to hand off in-flight tasks.",
  tags: ["Poll"],
  auth: { apiKey: true, agentId: true },
  headers: runtimeInstanceHeader("poll for work").extend({
    "X-OpenCode-Agent-Selection": z
      .literal("1")
      .optional()
      .describe("This claiming runtime supports worker-local native OpenCode agent selection."),
    "X-Model-Tier-Overrides": z
      .string()
      .optional()
      .describe(
        "URL-encoded JSON {provider: {tier: model}} of the worker's MODEL_TIER_* env overrides. " +
          "Stored on the agent row and applied at claim time (modelSource=worker-env).",
      ),
  }),
  responses: {
    200: { description: "Trigger data or null", schema: pollResponseSchema },
    400: { description: "Missing X-Agent-ID" },
    404: { description: "Agent not found" },
  },
});

// ─── Channel Activity Throttle ──────────────────────────────────────────────

/** The idle-poll probe hit a write: rerun the poll under the write lock. */
const NEEDS_WRITE = Symbol("poll-needs-write");

const CHANNEL_ACTIVITY_INTERVAL_MS = 60_000; // Check at most once per 60s
let lastChannelActivityCheckAt = 0;

/**
 * Slim attachment projection for the `task_assigned` poll trigger — just
 * enough (id, name, mimeType, sizeBytes) for the worker to build a one-shot
 * `/api/fs/tasks/{taskId}/files/{id}/raw` fetch recipe into the dispatch
 * prompt, without shipping the full capabilities/provider blob over poll.
 */
async function attachmentsForTrigger(
  taskId: string,
): Promise<Array<{ id: string; name: string; mimeType?: string; sizeBytes?: number }>> {
  return (await getTaskAttachments(taskId)).map((a) => ({
    id: a.id,
    name: a.name,
    mimeType: a.mimeType,
    sizeBytes: a.sizeBytes,
  }));
}

/** A Lead task that is a person's ask: it has a requester and came from a person-facing surface. */
function isLeadPersonAsk(task: AgentTask, agent: Pick<Agent, "isLead">): boolean {
  return (
    !!agent.isLead &&
    !!task.requestedByUserId &&
    ["ui", "slack", "chat", "comb"].includes(task.source ?? "")
  );
}

async function buildChecklistNudge(task: AgentTask, agent: Pick<Agent, "isLead">) {
  const userId = task.requestedByUserId;
  if (!userId || !isLeadPersonAsk(task, agent)) {
    return undefined;
  }
  try {
    return await getStorage().transaction(async () => {
      // RBAC off: the legacy policy lets the Lead edit swarm items.
      const canEditSwarm = (await userGrantCanEditSwarm(userId)) ?? true;
      const item = await firstOpenItem(userId, canEditSwarm);
      if (!item) return undefined;
      await markNudged(item.id, task.id, userId);
      const appUrl = await resolveAppUrl();
      return {
        itemId: item.id,
        kind: item.kind,
        label: item.label,
        ...(appUrl && { href: `${appUrl}${item.href ?? "/"}` }),
      };
    });
  } catch (error) {
    console.warn(
      "[/api/poll] Checklist nudge failed:",
      scrubSecrets(error instanceof Error ? error.message : String(error)),
    );
    return undefined;
  }
}

/**
 * Claim-time model resolution (runbooks/model-tiers.md). Never blocks a claim:
 * a resolution failure leaves the worker on its own local resolution.
 *
 * The trigger's `model` is the task's own pin, not the column: a re-claimed
 * row carries the model its previous session reported, and the worker treats
 * `task.model` as a pin that beats the agent's current MODEL_OVERRIDE. The
 * previous claim record is overwritten for the same reason.
 */
async function claimModelFields(
  task: TaskModelPinFields & {
    id: string;
    profile?: string | null;
    effort?: string | null;
    vcsRepo?: string | null;
  },
  agent: Parameters<typeof recordClaimModelResolution>[1] & { isLead?: boolean },
  auth: HttpRequestAuth | null,
): Promise<Awaited<ReturnType<typeof recordClaimModelResolution>> & { model: string | undefined }> {
  const pin = taskModelPin(task);
  const cleared = {
    model: pin,
    resolvedModel: undefined,
    modelSource: undefined,
    modelAlias: undefined,
    resolvedProfile: undefined,
    credentialAllowlist: undefined,
  };
  try {
    return {
      ...cleared,
      ...(await recordClaimModelResolution({ ...task, model: pin }, agent, {
        includeRepoSecrets: readsRepoSecrets(auth, agent),
      })),
    };
  } catch (error) {
    console.warn(`[/api/poll] model resolution failed for task ${task.id}:`, error);
    return cleared;
  }
}

// ─── Cursor Commit Endpoint ─────────────────────────────────────────────────

const commitCursorsRoute = route({
  method: "post",
  path: "/api/channel-activity/commit-cursors",
  pattern: ["api", "channel-activity", "commit-cursors"],
  summary: "Commit channel activity cursors after successful processing",
  tags: ["Poll"],
  auth: { apiKey: true },
  body: z.object({
    cursorUpdates: z.array(
      z.object({
        channelId: z.string(),
        ts: z.string(),
      }),
    ),
  }),
  responses: {
    200: {
      description: "Cursors committed",
      schema: z.object({ success: z.literal(true), committed: z.number().int().nonnegative() }),
    },
    400: { description: "Invalid request" },
  },
  rbac: { ungated: "lead worker commits its channel-activity cursors; no user flow calls it" },
});

// ─── Handler ─────────────────────────────────────────────────────────────────

export async function handlePoll(
  req: IncomingMessage,
  res: ServerResponse,
  pathSegments: string[],
  queryParams: URLSearchParams,
  myAgentId: string | undefined,
): Promise<boolean> {
  const runtimeInstanceId = ((h) => (Array.isArray(h) ? h[0] : h))(
    req.headers["x-runtime-instance-id"],
  );
  const modelTierOverrides = parseModelTierOverridesHeader(
    ((h) => (Array.isArray(h) ? h[0] : h))(req.headers["x-model-tier-overrides"]),
  );
  const recordRuntimeTask = async (taskId: string): Promise<void> => {
    if (!isMultiRuntimeEnabled() || !runtimeInstanceId) return;
    await getStorage().repos.runtimePools.setRuntimeTask(runtimeInstanceId, myAgentId!, taskId);
    if (isRuntimePoolsEnabled()) {
      await getStorage().repos.tasks.setTaskRuntimeInstance(taskId, myAgentId!, runtimeInstanceId);
    }
  };
  // Handle cursor commit endpoint
  if (commitCursorsRoute.match(req.method, pathSegments)) {
    const parsed = await commitCursorsRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    for (const { channelId, ts } of parsed.body.cursorUpdates) {
      if (channelId && ts) {
        await upsertChannelActivityCursor(channelId, ts);
      }
    }
    commitCursorsRoute.respond(res, 200, {
      success: true,
      committed: parsed.body.cursorUpdates.length,
    });
    return true;
  }

  if (pollTriggers.match(req.method, pathSegments)) {
    if (!myAgentId) {
      jsonError(res, "Missing X-Agent-ID header", 400);
      return true;
    }

    // Use transaction for consistent reads across all trigger checks
    type PollTriggerResult = {
      trigger: { type: string; [key: string]: unknown } | null;
      // A pool claim for one requester can also notify the lead about another.
      refusalSideEffects?: { context: BudgetRefusalContext; inserted: boolean };
    };
    type PollTxnResult = { error: string; status: number } | PollTriggerResult;
    let runtimeDraining = false;
    let agentHarnessProvider: string | null = null;
    let result: PollTxnResult;
    try {
      // Runs twice at most. The probe pass (`probe: true`) runs in a read-only
      // transaction, so an idle poll never takes the SQLite write lock; at its
      // first would-be write it returns NEEDS_WRITE instead. Only then does the
      // same body run again under BEGIN IMMEDIATE, where every claim and its
      // capacity/budget check stay atomic exactly as before.
      const pollBody = async (probe: boolean): Promise<PollTxnResult | typeof NEEDS_WRITE> => {
        // The write pass runs at READ COMMITTED (see below). Its first statement
        // locks this agent's row, so the write passes of one agent run one at a
        // time: capacity, offers, pending tasks, mentions and runtime rows are
        // all keyed by the agent.
        if (!probe) await getStorage().repos.agents.lockAgent(myAgentId);
        const agent = await getAgentHeader(myAgentId);
        if (!agent) {
          return { error: "Agent not found", status: 404 };
        }
        agentHarnessProvider = agent.harnessProvider ?? null;

        // The worker's parsed MODEL_TIER_* env overrides ride on every poll so
        // claim-time resolution can honor them (no write when unchanged).
        if (modelTierOverrides) {
          if (!probe) await setAgentModelTierOverrides(agent.id, modelTierOverrides);
          else if (await modelTierOverridesDiffer(agent.id, modelTierOverrides)) return NEEDS_WRITE;
        }

        // Extension identities authenticate to the API but never execute
        // work: no offers, no pending assignments, no pool claims.
        if (isExtensionAgent(agent)) {
          return { trigger: null };
        }

        // A process whose runtime has been retired must not be handed work: it
        // would execute alongside whatever replaced it. Dispatch is gated on a
        // live runtime identity rather than on X-Agent-ID alone, which only
        // names the logical agent. Polling is worker activity, so this also
        // refreshes liveness — it cannot revive a retired runtime, since the
        // update only matches one that is still live. The probe skips the
        // touch while the last one is fresh (well inside the stale window).
        if (isMultiRuntimeEnabled()) {
          if (!runtimeInstanceId) return { trigger: null };
          if (probe) {
            if (!(await isRuntimeInstanceFresh(runtimeInstanceId, agent.id))) return NEEDS_WRITE;
          } else if (!(await touchRuntimeInstance(runtimeInstanceId, agent.id))) {
            return { trigger: null };
          }
        }

        if (
          isMultiRuntimeEnabled() &&
          runtimeInstanceId &&
          (await getRuntimeInstanceById(runtimeInstanceId))?.draining
        ) {
          runtimeDraining = true;
          return { trigger: null };
        }

        // A draining API dispatches nothing: offers, assignments and pool claims
        // wait for the next API. Workers learn to hand off from the
        // X-Swarm-Draining header the HTTP pipeline adds (src/be/api-drain.ts).
        if (isApiDraining()) {
          return { trigger: null };
        }

        // Check for offered tasks first (highest priority for both workers and leads)
        // Atomically claim the task for review to prevent duplicate processing.
        // Capacity is checked in the same transaction as the claim: with
        // several runtimes serving one agent these polls run concurrently, and
        // an unguarded claim here would let each of them take a task past the
        // agent's logical limit.
        const offeredTasks = (await hasCapacity(myAgentId))
          ? await getOfferedTasksForAgent(myAgentId)
          : [];
        const firstOfferedTask = offeredTasks[0];
        if (firstOfferedTask) {
          if (probe) return NEEDS_WRITE;
          // Lock the offer before claimOfferedTask re-reads it (READ COMMITTED).
          await getStorage().repos.tasks.lockTask(firstOfferedTask.id);
          const claimedTask = await claimOfferedTask(firstOfferedTask.id, myAgentId);
          if (claimedTask) {
            await recordRuntimeTask(claimedTask.id);
            const offeredRequestedBy = await buildTaskRequestedBy(claimedTask);
            const offeredThread = await buildTaskThreadParticipants(claimedTask);
            return {
              trigger: {
                type: "task_offered",
                taskId: claimedTask.id,
                task: claimedTask,
                ...(offeredRequestedBy && { requestedBy: offeredRequestedBy }),
                ...(offeredThread && { threadParticipants: offeredThread }),
              },
            };
          }
        }

        // Check for pending tasks (assigned directly to this agent)
        // Only return a task if agent has capacity (server-side enforcement)
        if (await hasCapacity(myAgentId)) {
          // The probe also escalates when only an affinity-skip log row is due.
          const pendingProbe = probe ? { skipLogDue: false } : undefined;
          const pendingTask = await getPendingTaskForAgent(myAgentId, pendingProbe, {
            nativeOpencodeAgent: req.headers["x-opencode-agent-selection"] === "1",
          });
          if (pendingProbe && (pendingTask || pendingProbe.skipLogDue)) return NEEDS_WRITE;
          if (pendingTask) {
            // READ COMMITTED: lock the task, then confirm it is still this agent's
            // and unchanged; a concurrent reassignment waits for the next poll.
            const locked = await getStorage().repos.tasks.lockTask(pendingTask.id);
            if (locked?.status !== pendingTask.status || locked.agentId !== myAgentId) {
              return { trigger: null };
            }
            // Budget admission gate (Phase 3). Runs in the same transaction as
            // the capacity check so capacity AND budget gates share atomicity.
            // Phase 5 also records the dedup row + captures the side-effect
            // context here so the after-commit step can notify the lead.
            const admission = await canClaim(myAgentId, new Date(), pendingTask.requestedByUserId);
            if (!admission.allowed) {
              const utcDate = new Date().toISOString().slice(0, 10);
              const dedup = await recordBudgetRefusalNotification({
                taskId: pendingTask.id,
                date: utcDate,
                agentId: myAgentId,
                cause: admission.cause,
                agentSpendUsd: admission.agentSpend,
                agentBudgetUsd: admission.agentBudget,
                globalSpendUsd: admission.globalSpend,
                globalBudgetUsd: admission.globalBudget,
                userSpendUsd: admission.userSpend,
                userBudgetUsd: admission.userBudget,
              });
              return {
                trigger: buildBudgetRefusedTrigger(admission),
                refusalSideEffects: {
                  context: {
                    task: {
                      id: pendingTask.id,
                      task: pendingTask.task,
                      requestedByUserId: pendingTask.requestedByUserId,
                      slackChannelId: pendingTask.slackChannelId,
                      slackThreadTs: pendingTask.slackThreadTs,
                      slackUserId: pendingTask.slackUserId,
                    },
                    agentId: myAgentId,
                    date: utcDate,
                    cause: admission.cause,
                    agentSpendUsd: admission.agentSpend,
                    agentBudgetUsd: admission.agentBudget,
                    globalSpendUsd: admission.globalSpend,
                    globalBudgetUsd: admission.globalBudget,
                    userSpendUsd: admission.userSpend,
                    userBudgetUsd: admission.userBudget,
                    resetAt: admission.resetAt,
                  },
                  inserted: dedup.inserted,
                },
              };
            }

            // Mark task as in_progress immediately to prevent duplicate polling
            const startedTask = (await startTask(pendingTask.id)) ?? pendingTask;
            await recordRuntimeTask(pendingTask.id);
            await updateAgentStatusFromCapacity(myAgentId);

            // Lifecycle announcements go through `afterCommit`, not straight
            // line: they must not claim "this task started" for a claim the
            // transaction can still roll back.
            getStorage().afterCommit(() => {
              ensure({
                id: "started",
                flow: "task",
                runId: pendingTask.id,
                depIds: ["created"],
                data: {
                  taskId: pendingTask.id,
                  agentId: myAgentId,
                  previousStatus: pendingTask.status,
                },
                validator: (data) => data.previousStatus === "pending",
                // biome-ignore lint/correctness/noEmptyPattern: data unused, ctx needed
                filter: ({}, ctx) => ctx.deps.length > 0,
                conditions: [{ timeout_ms: 300_000 }], // 5 min: polling interval + queue wait
              });

              void emitTaskTelemetry("started", {
                taskId: pendingTask.id,
                source: pendingTask.source,
                agentId: myAgentId,
              });
            });

            // Resolve requesting user if available (UNKNOWN sentinel handling
            // lives in buildTaskRequestedBy).
            const assignedRequestedBy = await buildTaskRequestedBy(startedTask);
            const nudge = await buildChecklistNudge(startedTask, agent);
            const assignedThread = await buildTaskThreadParticipants(startedTask);
            // The surface that started the whole chain, so the worker can tag
            // its session events with it (workers cannot read the task tree).
            const assignedTriggerSurface = await resolveTriggerSurface(
              pendingTask.id,
              pendingTask.source,
            );

            return {
              trigger: {
                type: "task_assigned",
                taskId: pendingTask.id,
                triggerSurface: assignedTriggerSurface,
                task: {
                  ...startedTask,
                  ...(await claimModelFields(startedTask, agent, getRequestAuth(req))),
                  status: "in_progress",
                  attachments: await attachmentsForTrigger(pendingTask.id),
                },
                ...(assignedRequestedBy && { requestedBy: assignedRequestedBy }),
                ...(nudge && { checklistNudge: nudge }),
                ...(assignedThread && { threadParticipants: assignedThread }),
                ...(isLeadPersonAsk(pendingTask, agent) && { workflowSuggest: true as const }),
              },
            };
          }
        }

        // Check for unread mentions (internal chat) - all agents can be woken by @mentions
        // Uses atomic claiming via processing_since to prevent duplicate processing.
        // Only idle agents poll, so busy workers won't be interrupted.
        // Gated on the messaging capability: without it the read-messages /
        // post-message tools aren't registered, so an unread_mentions trigger
        // would instruct a missing tool and strand the claimed mentions.
        const claimedChannels = hasCapability("messaging")
          ? await claimMentions(myAgentId, { dryRun: probe })
          : [];
        if (claimedChannels.length > 0) {
          if (probe) return NEEDS_WRITE;
          // Count what this claim took: the inbox summary no longer sees mentions already
          // moved to "processing".
          return {
            trigger: {
              type: "unread_mentions",
              mentionsCount: claimedChannels.reduce((sum, c) => sum + c.mentionsCount, 0),
              claimedChannels: claimedChannels.map((c) => c.channelId), // Include for tracking
            },
          };
        }

        if (agent.isLead) {
          // === LEAD-SPECIFIC TRIGGERS ===
          // NOTE: tasks_finished trigger has been replaced by follow-up task creation
          // in store-progress. When a worker completes/fails a task, a follow-up task
          // is created and assigned to the lead, which is picked up via the normal
          // task_assigned trigger above. This is more reliable and visible than the
          // old poll-based notification approach.
        } else {
          // === WORKER-SPECIFIC TRIGGERS ===

          // Auto-claim: atomically claim an unassigned task for this worker.
          // claimTask() uses an atomic UPDATE WHERE status='unassigned', so only
          // one worker wins if multiple poll simultaneously.
          // This ensures session logs are correctly associated with the real task ID
          // from the start (no reassociation needed).
          //
          // Routing affinity: `getUnassignedTaskIdsForAgent` (not the plain
          // `getUnassignedTaskIds`) pre-filters candidates through
          // `isAgentEligibleForTask`, so an ineligible task is never even
          // offered to the budget gate below or the claim loop.
          if (await hasCapacity(myAgentId)) {
            // A pool task that pins a model this harness cannot run waits for a compatible
            // worker (runbooks/model-tiers.md § Harness compatibility). Filter before the
            // budget gate so an incompatible first candidate never drives a refusal.
            const harness = agent.harnessProvider ?? agent.provider ?? null;
            // A pool task with an explicit `profile` also waits for an agent that passes
            // the profile check, judged on the task repo's config as the worker loads it.
            // Memoized per poll: one check per profile name and repo.
            const profileOk = new Map<string, boolean>();
            const includeRepoSecrets = readsRepoSecrets(getRequestAuth(req), agent);
            const passesProfileCheck = async (
              profile: string,
              vcsRepo: string | null | undefined,
            ): Promise<boolean> => {
              const memoKey = JSON.stringify([profile, vcsRepo ?? null]);
              const cached = profileOk.get(memoKey);
              if (cached !== undefined) return cached;
              const result = await checkProfileForAgent(myAgentId, profile, {
                vcsRepo,
                includeRepoSecrets,
                fallbacks: false,
              });
              const ok = result?.ok !== false;
              profileOk.set(memoKey, ok);
              return ok;
            };
            // A model group task waits, the same way, for an agent with a member that
            // passes; otherwise claim would hard-stop it with [model-group-unavailable].
            const groupOk = new Map<string, boolean>();
            const passesGroupCheck = async (
              group: string,
              vcsRepo: string | null | undefined,
            ): Promise<boolean> => {
              const memoKey = JSON.stringify([group, vcsRepo ?? null]);
              const cached = groupOk.get(memoKey);
              if (cached !== undefined) return cached;
              const ok =
                (await resolveGroupForAgent(group, myAgentId, { vcsRepo, includeRepoSecrets }))
                  .kind !== "none";
              groupOk.set(memoKey, ok);
              return ok;
            };
            // The filter runs inside the paginated scan, so incompatible rows never use up the limit.
            const runsHere = async (task: AgentTask) =>
              (await poolTaskRunsOnHarness(task, harness)) &&
              (task.profile
                ? await passesProfileCheck(task.profile, task.vcsRepo)
                : !task.modelGroup || (await passesGroupCheck(task.modelGroup, task.vcsRepo)));
            const unassignedIds = await getUnassignedTaskIdsForAgent(myAgentId, 5, runsHere);
            // Budget admission gate (Phase 3). Pool path is workers-only —
            // per-agent budgets matter most here, but we still check global.
            // Only run the gate when there's at least one candidate task; an
            // empty pool is "no work", not "refused".
            // Phase 5: dedup row keyed on the FIRST candidate id (the one we
            // would have claimed). That id is stable for the duration of the
            // refusal, and the dedup is per-(task,date) so subsequent same-day
            // refusals on the same lead-candidate are suppressed.
            // Admission per requester: the agent and global caps are the same for
            // every candidate, the user cap is not. If only the first requester
            // is over budget, keep its refusal and try work for another requester.
            const admittedRequesters = new Map<string, boolean>();
            let firstRefusal: PollTriggerResult | undefined;
            if (unassignedIds.length > 0) {
              if (probe) return NEEDS_WRITE;
              const candidateId = unassignedIds[0]!;
              const candidateTask = await getTaskById(candidateId);
              const admission = await canClaim(
                myAgentId,
                new Date(),
                candidateTask?.requestedByUserId,
              );
              admittedRequesters.set(candidateTask?.requestedByUserId ?? "", admission.allowed);
              if (!admission.allowed) {
                const utcDate = new Date().toISOString().slice(0, 10);
                const dedup = await recordBudgetRefusalNotification({
                  taskId: candidateId,
                  date: utcDate,
                  agentId: myAgentId,
                  cause: admission.cause,
                  agentSpendUsd: admission.agentSpend,
                  agentBudgetUsd: admission.agentBudget,
                  globalSpendUsd: admission.globalSpend,
                  globalBudgetUsd: admission.globalBudget,
                  userSpendUsd: admission.userSpend,
                  userBudgetUsd: admission.userBudget,
                });
                firstRefusal = {
                  trigger: buildBudgetRefusedTrigger(admission),
                  refusalSideEffects: candidateTask
                    ? {
                        context: {
                          task: {
                            id: candidateTask.id,
                            task: candidateTask.task,
                            requestedByUserId: candidateTask.requestedByUserId,
                            slackChannelId: candidateTask.slackChannelId,
                            slackThreadTs: candidateTask.slackThreadTs,
                            slackUserId: candidateTask.slackUserId,
                          },
                          agentId: myAgentId,
                          date: utcDate,
                          cause: admission.cause,
                          agentSpendUsd: admission.agentSpend,
                          agentBudgetUsd: admission.agentBudget,
                          globalSpendUsd: admission.globalSpend,
                          globalBudgetUsd: admission.globalBudget,
                          userSpendUsd: admission.userSpend,
                          userBudgetUsd: admission.userBudget,
                          resetAt: admission.resetAt,
                        },
                        inserted: dedup.inserted,
                      }
                    : undefined,
                };
                if (admission.cause !== "user") return firstRefusal;
              }
            }
            // Decision D7: on Postgres this write pass runs at READ COMMITTED, so
            // concurrent polls can claim every candidate of this list first. Then
            // read the pool again (the SERIALIZABLE retry did the same), so a free
            // task does not wait for the next poll. On SQLite the first claim wins:
            // one writer, so the list never goes stale.
            const tried = new Set<string>();
            const candidates = async function* () {
              let batch = unassignedIds;
              // No round cap: keep reading while a read returns an untried ID.
              // Every round tries at least one new ID, so the loop ends at the
              // pool size (and the eligibility scan cap). A fixed cap moved the
              // cutoff: a free task below 25 held ones was never reached.
              while (batch.length > 0) {
                for (const id of batch) {
                  tried.add(id);
                  yield id;
                }
                // Read past the tried IDs: a candidate a concurrent writer
                // still holds stays at the top of the priority order. The read
                // doubles each round, so a long held prefix costs few rounds.
                batch = (
                  await getUnassignedTaskIdsForAgent(
                    myAgentId,
                    tried.size * 2 + 5,
                    (task) =>
                      admittedRequesters.get(task.requestedByUserId ?? "") !== false &&
                      runsHere(task),
                  )
                ).filter((id) => !tried.has(id));
              }
            };
            const requesterAdmitted = async (taskId: string): Promise<boolean> => {
              const requester = (await getTaskById(taskId))?.requestedByUserId;
              const key = requester ?? "";
              let allowed = admittedRequesters.get(key);
              if (allowed === undefined) {
                allowed = (await canClaim(myAgentId, new Date(), requester)).allowed;
                admittedRequesters.set(key, allowed);
              }
              return allowed;
            };
            for await (const candidateId of candidates()) {
              // Over its requester's budget: skip it. The task stays in the pool.
              if (!(await requesterAdmitted(candidateId))) continue;
              const claimed = await claimTask(candidateId, myAgentId);
              if (claimed) {
                await recordRuntimeTask(claimed.id);
                await updateAgentStatusFromCapacity(myAgentId);
                // Post-commit (see the `started` path above): a rolled-back
                // claim must not report the task as claimed.
                getStorage().afterCommit(() => {
                  void emitTaskTelemetry("claimed", {
                    taskId: claimed.id,
                    source: claimed.source,
                    agentId: myAgentId,
                  });
                });
                const claimedRequestedBy = await buildTaskRequestedBy(claimed);
                const claimedThread = await buildTaskThreadParticipants(claimed);
                const claimedTriggerSurface = await resolveTriggerSurface(
                  claimed.id,
                  claimed.source,
                );
                return {
                  refusalSideEffects: firstRefusal?.refusalSideEffects,
                  trigger: {
                    type: "task_assigned",
                    taskId: claimed.id,
                    triggerSurface: claimedTriggerSurface,
                    task: {
                      ...claimed,
                      ...(await claimModelFields(claimed, agent, getRequestAuth(req))),
                      attachments: await attachmentsForTrigger(claimed.id),
                    },
                    ...(claimedRequestedBy && { requestedBy: claimedRequestedBy }),
                    ...(claimedThread && { threadParticipants: claimedThread }),
                  },
                };
              }
              // Claim failed (another worker got it) — try next
            }
            if (firstRefusal) return firstRefusal;
          }
        }

        // No trigger found
        return { trigger: null };
      };
      const probed = await getStorage().transaction(() => pollBody(true), { readOnly: true });
      // The write pass never returns NEEDS_WRITE: every guard above is `if (probe)`.
      // Decision D7 opt-down: on Postgres the write pass runs at READ COMMITTED.
      // Reason: under SERIALIZABLE, concurrent polls retried in 92% of write
      // passes (stress-poll-claim, ledger part 6), because every poll reads the
      // same pool rows. Locks that keep the old invariants: the agent row
      // (one write pass per agent), the offered or pending task row before its
      // claim, and `FOR UPDATE SKIP LOCKED` plus the status guard on the pool
      // claim (a held candidate is skipped, never claimed twice).
      result =
        probed === NEEDS_WRITE
          ? ((await getStorage().transaction(() => pollBody(false), {
              isolation: "read committed",
            })) as PollTxnResult)
          : probed;
    } catch (error) {
      console.error("[/api/poll] Database error:", error);
      jsonError(
        res,
        `Database error occurred while polling for triggers: ${error instanceof Error ? error.message : String(error)}`,
        500,
      );
      return true;
    }

    // Handle error case
    if ("error" in result) {
      jsonError(res, result.error, result.status ?? 500);
      return true;
    }

    // Phase 5: after the refusal txn commits, run side effects (lead
    // follow-up + workflow event bus). Errors here are logged inside the
    // helper; we never let them affect the response the worker sees.
    if (result.refusalSideEffects) {
      await emitBudgetRefusalSideEffects(
        result.refusalSideEffects.context,
        result.refusalSideEffects.inserted,
      );
    }

    // If no trigger found and agent is lead, check for Slack channel activity.
    // This is the lowest-priority trigger, checked AFTER all others.
    // Runs outside the transaction because it requires async Slack API calls.
    // Throttled to avoid Slack API rate limits (~50 calls/min).
    if (
      result.trigger === null &&
      !runtimeDraining &&
      !isApiDraining() &&
      isLeadChannelMonitoringEnabled() &&
      Date.now() - lastChannelActivityCheckAt >= CHANNEL_ACTIVITY_INTERVAL_MS
    ) {
      const agent = await getAgentHeader(myAgentId);
      if (agent?.isLead) {
        lastChannelActivityCheckAt = Date.now();
        try {
          const cursors = await getAllChannelActivityCursors();
          const cursorMap = new Map(cursors.map((c) => [c.channelId, c.lastSeenTs]));

          // Parse optional channel allowlist from env
          const allowedIds = process.env.LEAD_MONITOR_CHANNEL_IDS
            ? process.env.LEAD_MONITOR_CHANNEL_IDS.split(",")
                .map((s) => s.trim())
                .filter(Boolean)
            : undefined;

          const { messages, seedCursors } = await fetchChannelActivity(cursorMap, allowedIds);

          // Commit seed cursors immediately (cold-start initialization, no trigger)
          for (const [channelId, ts] of seedCursors) {
            await upsertChannelActivityCursor(channelId, ts);
          }

          if (messages.length > 0) {
            // Compute cursor updates but DON'T commit them yet.
            // They're included in the trigger payload so the runner can commit
            // them after the lead successfully processes the messages.
            const latestPerChannel = new Map<string, string>();
            for (const msg of messages) {
              const existing = latestPerChannel.get(msg.channelId);
              if (!existing || Number.parseFloat(msg.ts) > Number.parseFloat(existing)) {
                latestPerChannel.set(msg.channelId, msg.ts);
              }
            }

            result = {
              trigger: {
                type: "channel_activity",
                count: messages.length,
                messages: messages.map((m) => ({
                  channelId: m.channelId,
                  channelName: m.channelName,
                  ts: m.ts,
                  user: m.user,
                  text: m.text.slice(0, 500),
                })),
                cursorUpdates: Array.from(latestPerChannel.entries()).map(([channelId, ts]) => ({
                  channelId,
                  ts,
                })),
              },
            };
          }
        } catch (err) {
          console.warn("[/api/poll] Channel activity check failed:", err);
          // Don't fail the poll — just skip this trigger
        }
      }
    }

    // Strip the internal-only `refusalSideEffects` field from the wire
    // response — workers receive only the public trigger envelope.
    const { refusalSideEffects: _omit, ...publicResult } = result as {
      refusalSideEffects?: unknown;
      [key: string]: unknown;
    };
    if (agentHarnessProvider) {
      res.setHeader("X-Agent-Harness-Provider", agentHarnessProvider);
    }
    pollTriggers.respond(res, 200, publicResult as z.infer<typeof pollResponseSchema>);
    return true;
  }

  return false;
}
