import { getTaskById } from "../be/db";
import {
  getTrackerSync,
  repointTrackerSyncBySwarmId,
  updateTrackerSync,
} from "../be/db-queries/tracker";
import { ensureToken } from "../oauth/ensure-token";
import { withUiSpecFallback } from "../ui-spec/fallback";
import { getAppUrl } from "../utils/constants";
import { scrubSecrets } from "../utils/secret-scrubber";
import {
  type ApprovalQuestionLike,
  inlineApprovalChoices,
  inlineApprovalQuestion,
} from "../workflows/approval-inline";
import { workflowEventBus } from "../workflows/event-bus";
import { getLinearClient, resetLinearClient } from "./client";
import {
  releaseProgressActivitySlots,
  takeProgressActivitySlot,
  withLinearRetry,
} from "./rate-limit";
import {
  type AgentSessionPlanStep,
  addAgentSessionExternalUrls,
  endAgentSession,
  postAgentSessionAction,
  postAgentSessionElicitation,
  sessionElicitations,
  taskSessionMap,
  updateAgentSessionPlan,
} from "./sync";

let subscribed = false;

const LOOP_PREVENTION_WINDOW_MS = 5_000;

/**
 * `EventEmitter.emit()` calls listeners synchronously and discards whatever
 * they return, so a rejected async handler is never seen by the emitting side
 * — it escapes to the process-level `unhandledRejection` handler with no
 * subsystem context. These wrappers observe the *complete* handler body,
 * including work that runs before any internal `try` (e.g. `getTrackerSync`)
 * and the `updateTrackerSync` write that runs after it.
 *
 * Each wrapper is created once at module scope so `off()` is passed the exact
 * reference `on()` registered; building them inside `init` would leave the
 * listeners attached after teardown.
 */
function observed(
  eventName: string,
  handler: (data: unknown) => Promise<void>,
): (data: unknown) => void {
  return (data: unknown): void => {
    handler(data).catch((error) => {
      console.error(
        `[Linear Outbound] ${eventName} handler failed:`,
        scrubSecrets(error instanceof Error ? error.message : String(error)),
      );
    });
  };
}

const onTaskCreated = observed("task.created", handleTaskCreated);
const onTaskCompleted = observed("task.completed", handleTaskCompleted);
const onTaskFailed = observed("task.failed", handleTaskFailed);
const onTaskCancelled = observed("task.cancelled", handleTaskCancelled);
const onTaskProgress = observed("task.progress", handleTaskProgress);
const onApprovalCreated = observed("approval.created", handleApprovalCreated);

export function initLinearOutboundSync(): void {
  if (subscribed) return;
  subscribed = true;

  workflowEventBus.on("task.created", onTaskCreated);
  workflowEventBus.on("task.completed", onTaskCompleted);
  workflowEventBus.on("task.failed", onTaskFailed);
  workflowEventBus.on("task.cancelled", onTaskCancelled);
  workflowEventBus.on("task.progress", onTaskProgress);
  workflowEventBus.on("approval.created", onApprovalCreated);
  console.log("[Linear] Outbound sync subscribed to event bus");
}

export function teardownLinearOutboundSync(): void {
  if (!subscribed) return;
  subscribed = false;

  workflowEventBus.off("task.created", onTaskCreated);
  workflowEventBus.off("task.completed", onTaskCompleted);
  workflowEventBus.off("task.failed", onTaskFailed);
  workflowEventBus.off("task.cancelled", onTaskCancelled);
  workflowEventBus.off("task.progress", onTaskProgress);
  workflowEventBus.off("approval.created", onApprovalCreated);
  console.log("[Linear] Outbound sync unsubscribed from event bus");
}

async function handleTaskCreated(data: unknown): Promise<void> {
  const { taskId, source, tags } = data as { taskId: string; source?: string; tags?: string[] };
  if (!taskId) return;

  // The follow-up task an answered elicitation creates continues its AgentSession, as a
  // deferral's wake-up does, so its result is what closes the session.
  if (source === "system" && tags?.includes("hitl")) {
    const followUp = await getTaskById(taskId);
    const elicited = [...sessionElicitations].find(
      ([, e]) => followUp?.parentTaskId && e.taskId === followUp.parentTaskId,
    );
    if (!followUp?.parentTaskId || !elicited) return;
    const [sessionId] = elicited;
    sessionElicitations.delete(sessionId);
    taskSessionMap.delete(followUp.parentTaskId);
    taskSessionMap.set(taskId, sessionId);
    await repointTrackerSyncBySwarmId(followUp.parentTaskId, taskId);
    return;
  }

  // A deferral's wake-up continues its AgentSession, so the final answer closes it.
  if (source === "schedule") {
    const wake = await getTaskById(taskId);
    const sessionId = wake?.parentTaskId && taskSessionMap.get(wake.parentTaskId);
    if (wake?.taskType === "deferred" && wake.parentTaskId && sessionId) {
      taskSessionMap.set(taskId, sessionId);
      taskSessionMap.delete(wake.parentTaskId);
    }
    return;
  }

  // Only post action activities for Linear-sourced tasks that have an AgentSession
  if (source !== "linear") return;

  const sessionId = taskSessionMap.get(taskId);
  if (!sessionId) return;

  postAgentSessionAction(sessionId, "Processing", `Task ${taskId} assigned to agent`).catch(
    (err) => {
      console.error(`[Linear Outbound] Failed to post action activity for task ${taskId}:`, err);
    },
  );
}

// Cap parameter length to avoid oversized Linear GraphQL payloads. Linear renders this in the
// AgentSession panel; 2000 chars is plenty for a progress update.
const PROGRESS_PARAMETER_MAX = 2000;

async function handleTaskProgress(data: unknown): Promise<void> {
  const { taskId, progress } = data as { taskId: string; progress?: string };
  if (!taskId || !progress) return;

  const sessionId = taskSessionMap.get(taskId);
  if (!sessionId) return;

  // Plan and links update on every progress; the activity is throttled below.
  inSessionOrder(sessionId, () => syncProgressToSession(sessionId, progress)).catch((err) => {
    console.error(`[Linear Outbound] Failed to update session plan for task ${taskId}:`, err);
  });

  // Each activity becomes an issue comment: past the per-minute budget the update still
  // reaches the plan, just not as its own comment.
  if (!takeProgressActivitySlot(sessionId)) return;

  // Post as `action` activity (renders as a structured card in Linear's AgentSession panel).
  // Per Linear's agentActivityCreate spec, `action` requires BOTH `action` AND `parameter`;
  // the original bug here was passing `progress` as `action` with `parameter` undefined.
  const parameter = progress.slice(0, PROGRESS_PARAMETER_MAX);
  postAgentSessionAction(sessionId, "Progress update", parameter).catch((err) => {
    console.error(`[Linear Outbound] Failed to post progress action for task ${taskId}:`, err);
  });
}

// sessionId → the plan checklist we last sent. Keyed by session, not task, so a deferral's
// wake-up or an elicitation's follow-up keeps extending the same plan.
const sessionPlans = new Map<string, AgentSessionPlanStep[]>();
// sessionId → URLs already added to the session's externalUrls.
const sessionLinks = new Map<string, Set<string>>();
// sessionId → the tail of its plan/link writes, so a late progress write never lands
// after the final plan.
const sessionWrites = new Map<string, Promise<void>>();
const PLAN_MAX_STEPS = 100;
const PLAN_STEP_MAX = 200;

const PR_URL_RE =
  /https?:\/\/[^\s/]+\/([^\s/]+\/[^\s/]+)\/(?:pull|-\/merge_requests)\/(\d+)(?=[\s)\]>,.;:!?'"`]|$)/g;
const PREVIEW_URL_RE = /preview[^\n]{0,40}?(https?:\/\/[^\s)\]>'"`]+)/gi;

/** PR / MR URLs (labelled `owner/repo#N`) and URLs a line calls a preview. */
export function extractSessionLinks(text: string): { label: string; url: string }[] {
  const links = new Map<string, string>();
  for (const m of text.matchAll(PR_URL_RE)) links.set(m[0], `${m[1]}#${m[2]}`);
  for (const m of text.matchAll(PREVIEW_URL_RE)) {
    const url = m[1]!.replace(/[.,;:!?]+$/, "");
    if (!links.has(url)) links.set(url, "Preview");
  }
  return [...links].map(([url, label]) => ({ label, url }));
}

function inSessionOrder(sessionId: string, work: () => Promise<void>): Promise<void> {
  const next = (sessionWrites.get(sessionId) ?? Promise.resolve()).catch(() => {}).then(work);
  sessionWrites.set(sessionId, next);
  return next;
}

async function addNewSessionLinks(sessionId: string, text: string): Promise<void> {
  const seen = sessionLinks.get(sessionId) ?? new Set<string>();
  sessionLinks.set(sessionId, seen);
  const fresh = extractSessionLinks(text).filter((link) => !seen.has(link.url));
  if (fresh.length === 0) return;
  for (const link of fresh) seen.add(link.url);
  await addAgentSessionExternalUrls(sessionId, fresh);
}

/** A progress update becomes the plan's in-progress step; earlier steps are done. */
async function syncProgressToSession(sessionId: string, progress: string): Promise<void> {
  const content = progress.trim().split("\n")[0]!.trim().slice(0, PLAN_STEP_MAX);
  const steps = sessionPlans.get(sessionId) ?? [];
  if (content && steps.at(-1)?.content !== content) {
    for (const step of steps) step.status = "completed";
    steps.push({ content, status: "inProgress" });
    // Linear takes at most 100 steps: drop the oldest finished ones.
    sessionPlans.set(sessionId, steps.slice(-PLAN_MAX_STEPS));
    await updateAgentSessionPlan(sessionId, sessionPlans.get(sessionId)!);
  }
  await addNewSessionLinks(sessionId, progress);
}

/**
 * Before the session ends: the plan's final state (every step done, or the last one
 * canceled) and any PR / preview link in the final text. Never throws: the outcome
 * activity must still post.
 */
async function finishSession(
  sessionId: string,
  text: string,
  outcome: "completed" | "canceled",
): Promise<void> {
  releaseProgressActivitySlots(sessionId);
  const done = inSessionOrder(sessionId, async () => {
    const steps = sessionPlans.get(sessionId);
    sessionPlans.delete(sessionId);
    if (steps?.length) {
      for (const step of steps) step.status = "completed";
      if (outcome === "canceled") steps.at(-1)!.status = "canceled";
      await updateAgentSessionPlan(sessionId, steps);
    }
    await addNewSessionLinks(sessionId, text);
  });
  try {
    await done;
  } catch (err) {
    console.error(`[Linear Outbound] Failed to finish plan/links on session ${sessionId}:`, err);
  }
  sessionLinks.delete(sessionId);
  if (sessionWrites.get(sessionId) === done) sessionWrites.delete(sessionId);
}

/**
 * A Linear-backed task asked a person a question (request-human-input): ask it in the
 * AgentSession as an `elicitation`, so Linear shows the session as waiting on input. The
 * reply comes back as a `prompted` webhook and answers the request (linear/sync.ts).
 */
async function handleApprovalCreated(data: unknown): Promise<void> {
  const { requestId, sourceTaskId, title, questions } = data as {
    requestId?: string;
    sourceTaskId?: string;
    title?: string;
    questions?: ApprovalQuestionLike[];
  };
  const sessionId = sourceTaskId && taskSessionMap.get(sourceTaskId);
  if (!requestId || !sourceTaskId || !sessionId) return;

  const question = inlineApprovalQuestion(questions);
  const url = `${getAppUrl()}/approval-requests/${requestId}`;
  const asked = (questions ?? []).map((q) => q.label).filter(Boolean);
  const body = [
    title ?? "Input needed",
    ...(asked.length > 1 || asked[0] !== title ? asked.map((label) => `- ${label}`) : []),
    "",
    question ? `Reply here, or answer on the dashboard: ${url}` : `Answer on the dashboard: ${url}`,
  ].join("\n");
  // Buttons only for choices that need no typed text; text answers come as a reply.
  const options = question
    ? inlineApprovalChoices(question)
        .filter((c) => c.needsText !== "required")
        .map((c) => ({ label: c.label, value: c.label }))
    : [];

  sessionElicitations.set(sessionId, { requestId, taskId: sourceTaskId });
  await postAgentSessionElicitation(sessionId, body, options);
}

// Linear documents no size limit for a comment or an AgentActivity body. 30k chars stays under
// the 32,767 figure other Linear integrations use, and fits any realistic task output.
export const LINEAR_BODY_MAX = 30_000;

/**
 * Build the body of the single Linear comment that carries a task's outcome.
 *
 * The text goes in as-is: no `+++ Title … +++` wrapper (Linear renders that as a
 * collapsed section) and no boilerplate. A body over `LINEAR_BODY_MAX` is cut and ends
 * with a visible note that points at the swarm task for the full text.
 */
export function formatLinearOutcomeBody(text: string, taskId: string): string {
  if (text.length <= LINEAR_BODY_MAX) return text;

  const dashboardUrl = (process.env.SWARM_DASHBOARD_URL || process.env.APP_URL)?.replace(
    /\/+$/,
    "",
  );
  const where = dashboardUrl ? `${dashboardUrl}/tasks/${taskId}` : `swarm task \`${taskId}\``;
  const note = (shown: number) =>
    `\n\n---\n_Truncated: showing ${shown} of ${text.length} characters. Full text: ${where}_`;
  const shown = LINEAR_BODY_MAX - note(LINEAR_BODY_MAX).length;
  return `${text.slice(0, shown).trimEnd()}${note(shown)}`;
}

async function handleTaskCompleted(data: unknown): Promise<void> {
  const { taskId, output } = data as { taskId: string; output?: string };
  if (!taskId) return;

  const sync = await getTrackerSync("linear", "task", taskId);
  if (!sync) return;

  if (shouldSkipForLoopPrevention(sync)) return;
  const task = await getTaskById(taskId);
  // A deferral posts nothing: its wake-up takes over this sync and its AgentSession.
  if (task?.deferredAt) return;

  const sessionId = taskSessionMap.get(taskId);
  // The card text joins the prose before formatLinearOutcomeBody, so the body cap still holds.
  const body = output?.trim()
    ? formatLinearOutcomeBody(await withUiSpecFallback(taskId, output), taskId)
    : await withUiSpecFallback(taskId, "Task completed.");

  // One comment only. A `response` activity ends the AgentSession and Linear renders it as a
  // comment on the issue, so it carries the output itself. The plain comment below runs only
  // when there is no session to end.
  if (sessionId) {
    // The PR linked to the task itself (PATCH /api/tasks/{id}/vcs) counts as well as any in the text.
    await finishSession(sessionId, `${output ?? ""}\n${task?.vcsUrl ?? ""}`, "completed");
    endAgentSession(sessionId, body, "response").catch((err) => {
      console.error(`[Linear Outbound] Failed to end AgentSession for task ${taskId}:`, err);
    });
    taskSessionMap.delete(taskId);
    console.log(`[Linear Outbound] Posted completion response to AgentSession for task ${taskId}`);
  } else {
    // No session — fall back to issue comment
    try {
      await ensureToken("linear");
      resetLinearClient(); // Clear cached client so it picks up refreshed token
      const client = await getLinearClient();
      if (!client) {
        console.log("[Linear Outbound] No Linear client available, skipping sync for", taskId);
        return;
      }
      await withLinearRetry(() => client.createComment({ issueId: sync.externalId, body }));
      console.log(`[Linear Outbound] Posted completion comment for task ${taskId}`);
    } catch (error) {
      console.error(
        `[Linear Outbound] Failed to sync task completion for ${taskId}:`,
        error instanceof Error ? error.message : error,
      );
    }
  }

  await updateTrackerSync(sync.id, {
    lastSyncOrigin: "swarm",
    lastSyncedAt: new Date().toISOString(),
  });
}

async function handleTaskFailed(data: unknown): Promise<void> {
  const { taskId, failureReason } = data as { taskId: string; failureReason?: string };
  if (!taskId) return;

  const sync = await getTrackerSync("linear", "task", taskId);
  if (!sync) return;

  if (shouldSkipForLoopPrevention(sync)) return;

  const sessionId = taskSessionMap.get(taskId);
  // Keep the one-line "Task failed." lead: without it a plain fallback comment reads like
  // a normal answer.
  const body = failureReason?.trim()
    ? formatLinearOutcomeBody(`Task failed.\n\n${failureReason}`, taskId)
    : "Task failed.";

  // One comment only: the `error` activity ends the AgentSession and carries the reason.
  // The plain comment below runs only when there is no session to end.
  if (sessionId) {
    await finishSession(sessionId, failureReason ?? "", "canceled");
    endAgentSession(sessionId, body, "error").catch((err) => {
      console.error(`[Linear Outbound] Failed to end AgentSession for task ${taskId}:`, err);
    });
    taskSessionMap.delete(taskId);
    console.log(`[Linear Outbound] Posted failure error to AgentSession for task ${taskId}`);
  } else {
    // No session — fall back to issue comment
    try {
      await ensureToken("linear");
      resetLinearClient(); // Clear cached client so it picks up refreshed token
      const client = await getLinearClient();
      if (!client) {
        console.log("[Linear Outbound] No Linear client available, skipping sync for", taskId);
        return;
      }
      await withLinearRetry(() => client.createComment({ issueId: sync.externalId, body }));
      console.log(`[Linear Outbound] Posted failure comment for task ${taskId}`);
    } catch (error) {
      console.error(
        `[Linear Outbound] Failed to sync task failure for ${taskId}:`,
        error instanceof Error ? error.message : error,
      );
    }
  }

  await updateTrackerSync(sync.id, {
    lastSyncOrigin: "swarm",
    lastSyncedAt: new Date().toISOString(),
  });
}

async function handleTaskCancelled(data: unknown): Promise<void> {
  const { taskId } = data as { taskId: string };
  if (!taskId) return;

  const sync = await getTrackerSync("linear", "task", taskId);
  if (!sync) return;

  if (shouldSkipForLoopPrevention(sync)) return;

  const sessionId = taskSessionMap.get(taskId);
  const body = "Task cancelled.";

  if (sessionId) {
    await finishSession(sessionId, "", "canceled");
    endAgentSession(sessionId, body, "error").catch((err) => {
      console.error(
        `[Linear Outbound] Failed to end AgentSession for cancelled task ${taskId}:`,
        err,
      );
    });
    taskSessionMap.delete(taskId);
    console.log(`[Linear Outbound] Posted cancellation to AgentSession for task ${taskId}`);
  } else {
    try {
      await ensureToken("linear");
      resetLinearClient(); // Clear cached client so it picks up refreshed token
      const client = await getLinearClient();
      if (!client) {
        console.log("[Linear Outbound] No Linear client available, skipping sync for", taskId);
        return;
      }
      await withLinearRetry(() =>
        client.createComment({ issueId: sync.externalId, body: "Task cancelled by swarm." }),
      );
      console.log(`[Linear Outbound] Posted cancellation comment for task ${taskId}`);
    } catch (error) {
      console.error(
        `[Linear Outbound] Failed to sync task cancellation for ${taskId}:`,
        error instanceof Error ? error.message : error,
      );
    }
  }

  await updateTrackerSync(sync.id, {
    lastSyncOrigin: "swarm",
    lastSyncedAt: new Date().toISOString(),
  });
}

function shouldSkipForLoopPrevention(sync: {
  lastSyncOrigin: string | null;
  lastSyncedAt: string;
}): boolean {
  if (sync.lastSyncOrigin !== "external") return false;
  const lastSyncTime = new Date(sync.lastSyncedAt).getTime();
  if (Number.isNaN(lastSyncTime)) return false;
  return Date.now() - lastSyncTime < LOOP_PREVENTION_WINDOW_MS;
}
