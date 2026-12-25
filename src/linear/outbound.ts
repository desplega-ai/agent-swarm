import { findContinuationTask, getTaskById } from "../be/db";
import {
  getTrackerSync,
  repointTrackerSyncBySwarmId,
  updateTrackerSync,
} from "../be/db-queries/tracker";
import { ensureToken } from "../oauth/ensure-token";
import { type AgentTask, isPausedOnQuestion, isTerminalTaskStatus } from "../types";
import { withUiSpecFallback } from "../ui-spec/fallback";
import { scrubSecrets } from "../utils/secret-scrubber";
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
  forgetSessionTasks,
  forgetShownElicitation,
  joinSession,
  pendingSessionRequests,
  postAgentSessionAction,
  postNextElicitation,
  replaceSessionMember,
  sessionForTask,
  sessionTasks,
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
const onApprovalResolved = observed("approval.resolved", handleApprovalResolved);

export function initLinearOutboundSync(): void {
  if (subscribed) return;
  subscribed = true;
  subscribedAt = Date.now();

  workflowEventBus.on("task.created", onTaskCreated);
  workflowEventBus.on("task.completed", onTaskCompleted);
  workflowEventBus.on("task.failed", onTaskFailed);
  workflowEventBus.on("task.cancelled", onTaskCancelled);
  workflowEventBus.on("task.progress", onTaskProgress);
  workflowEventBus.on("approval.created", onApprovalCreated);
  workflowEventBus.on("approval.resolved", onApprovalResolved);
  console.log("[Linear] Outbound sync subscribed to event bus");
}

export function teardownLinearOutboundSync(): void {
  if (!subscribed) return;
  subscribed = false;
  // In-memory session state does not outlive the subscription, as after a restart.
  heldResults.clear();
  reportedTasks.clear();
  sessionDecisions.clear();

  workflowEventBus.off("task.created", onTaskCreated);
  workflowEventBus.off("task.completed", onTaskCompleted);
  workflowEventBus.off("task.failed", onTaskFailed);
  workflowEventBus.off("task.cancelled", onTaskCancelled);
  workflowEventBus.off("task.progress", onTaskProgress);
  workflowEventBus.off("approval.created", onApprovalCreated);
  workflowEventBus.off("approval.resolved", onApprovalResolved);
  console.log("[Linear] Outbound sync unsubscribed from event bus");
}

async function handleTaskCreated(data: unknown): Promise<void> {
  const { taskId, source, tags } = data as { taskId: string; source?: string; tags?: string[] };
  if (!taskId) return;

  // The follow-up task an answered elicitation creates joins its AgentSession, next to any
  // earlier one still running: the session's tasks stay mapped until the last one finishes
  // and closes it (see closeOrHoldSession).
  if (source === "system" && tags?.includes("hitl")) {
    const parentId = (await getTaskById(taskId))?.parentTaskId;
    const sessionId = parentId && (await sessionForTask(parentId));
    if (!sessionId) return;
    const members = sessionTasks(sessionId);
    await joinSession(taskId, sessionId);
    // The issue's tracker row follows the newest task; it sits on one of the members.
    for (const member of members) await repointTrackerSyncBySwarmId(member, taskId);
    return;
  }

  // A deferral's wake-up continues its AgentSession, so the final answer closes it.
  if (source === "schedule") {
    const wake = await getTaskById(taskId);
    const sessionId = wake?.parentTaskId && (await sessionForTask(wake.parentTaskId));
    if (wake?.taskType === "deferred" && wake.parentTaskId && sessionId) {
      await replaceSessionMember(wake.parentTaskId, taskId, sessionId);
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
  // A 429 retry that wakes after the session ended is dropped, so it never lands after the
  // final response.
  const parameter = progress.slice(0, PROGRESS_PARAMETER_MAX);
  const epoch = sessionEpochs.get(sessionId) ?? 0;
  const isStale = () => (sessionEpochs.get(sessionId) ?? 0) !== epoch;
  postAgentSessionAction(sessionId, "Progress update", parameter, undefined, isStale).catch(
    (err) => {
      console.error(`[Linear Outbound] Failed to post progress action for task ${taskId}:`, err);
    },
  );
}

// sessionId → the plan checklist we last sent. Keyed by session, not task, so a deferral's
// wake-up or an elicitation's follow-up keeps extending the same plan.
const sessionPlans = new Map<string, AgentSessionPlanStep[]>();
// sessionId → links Linear confirmed on the session's externalUrls (`sent`), and links found
// but not confirmed yet (`pending`, url → label), retried on the next write.
const sessionLinks = new Map<string, { sent: Set<string>; pending: Map<string, string> }>();
// sessionId → bumped when the session ends, so a progress retry from before that drops.
const sessionEpochs = new Map<string, number>();
// sessionId → results of the session's tasks that finished while it stayed open, posted
// ahead of the last one in the response that closes it, and the text their links come from.
const heldResults = new Map<string, { texts: string[]; links: string[] }>();
// sessionId → its tasks whose finish was handled, and the tail of those decisions (dropped
// once settled).
const reportedTasks = new Map<string, Set<string>>();
const sessionDecisions = new Map<string, Promise<{ text: string; links: string } | null>>();
// When this process subscribed: a member that finished before it never reports here.
let subscribedAt = 0;
// sessionId → the tail of its plan/link writes, so a late progress write never lands
// after the final plan.
const sessionWrites = new Map<string, Promise<void>>();
const PLAN_MAX_STEPS = 100;
const PLAN_STEP_MAX = 200;

// Ends at the number, so `/files` and `#issuecomment-1` links count as the PR itself.
// Only GitLab nests projects in subgroups; its project path ends at the first `/-/`.
const PR_URL_RE =
  /https?:\/\/[^\s/]+\/(?:([^\s/]+\/[^\s/]+)\/pull|([^\s/]+(?:\/(?!-\/)[^\s/]+)+)\/-\/merge_requests)\/(\d+)(?=[\s)\]>,.;:!?#/'"`]|$)/g;
const PREVIEW_URL_RE = /preview[^\n]{0,40}?(https?:\/\/[^\s)\]>'"`]+)/gi;

/** PR / MR URLs (labelled `owner/repo#N`) and URLs a line calls a preview. */
export function extractSessionLinks(text: string): { label: string; url: string }[] {
  const links = new Map<string, string>();
  for (const m of text.matchAll(PR_URL_RE)) links.set(m[0], `${m[1] ?? m[2]}#${m[3]}`);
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

/** Add new links, plus any an earlier write failed to add; a link counts once Linear confirms. */
async function addNewSessionLinks(sessionId: string, text: string): Promise<void> {
  const links = sessionLinks.get(sessionId) ?? { sent: new Set<string>(), pending: new Map() };
  sessionLinks.set(sessionId, links);
  for (const link of extractSessionLinks(text)) {
    if (!links.sent.has(link.url)) links.pending.set(link.url, link.label);
  }
  if (links.pending.size === 0) return;
  const batch = [...links.pending].map(([url, label]) => ({ label, url }));
  if (!(await addAgentSessionExternalUrls(sessionId, batch))) return;
  for (const { url } of batch) {
    links.sent.add(url);
    links.pending.delete(url);
  }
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
  sessionEpochs.set(sessionId, (sessionEpochs.get(sessionId) ?? 0) + 1);
  await forgetShownElicitation(sessionId).catch((err) => {
    console.error(`[Linear Outbound] Failed to forget the question on session ${sessionId}:`, err);
  });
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
 * Questions go out one at a time, oldest first: a second one waits until the first is
 * answered, so a reply never has to say which question it answers.
 */
async function handleApprovalCreated(data: unknown): Promise<void> {
  const { requestId, sourceTaskId } = data as { requestId?: string; sourceTaskId?: string };
  const sessionId = sourceTaskId && (await sessionForTask(sourceTaskId));
  if (!requestId || !sessionId) return;
  await postNextElicitation(sessionId);
}

/** An answered question (in Linear or on the dashboard) lets the next one go out. */
async function handleApprovalResolved(data: unknown): Promise<void> {
  const { sourceTaskId } = data as { sourceTaskId?: string };
  const sessionId = sourceTaskId && (await sessionForTask(sourceTaskId));
  if (!sessionId) return;
  await postNextElicitation(sessionId);
}

const failedText = (reason?: string | null) =>
  reason?.trim() ? `Task failed.\n\n${reason}` : "Task failed.";
const CANCELLED_TEXT = "Task cancelled.";

/** The text a finished task's PR / preview links come from: its output and its linked PR. */
const linkText = (output?: string | null, vcsUrl?: string | null) =>
  `${output ?? ""}\n${vcsUrl ?? ""}`;

/** A finished session task's result, read from storage so it survives a restart. */
async function storedResult(task: AgentTask): Promise<string | null> {
  if (task.status === "completed")
    return task.output?.trim() ? withUiSpecFallback(task.id, task.output) : null;
  if (task.status === "failed") return failedText(task.failureReason);
  if (task.status === "cancelled") return CANCELLED_TEXT;
  return null;
}

/**
 * A session task finished. While another of the session's tasks has not reported its own
 * finish (it still runs, is deferred, or its handler has not run yet), or, for a completion,
 * a question the session's tasks asked is open, the session stays open and this result waits.
 * A member that finished before this process subscribed (a restart) never reports: its result
 * comes from storage. Otherwise returns the text that closes the session (every held result,
 * then this one) and the link text of every member, held ones included. Null = held. One
 * decision at a time per session, so two tasks finishing together close it once.
 */
function closeOrHoldSession(
  sessionId: string,
  taskId: string,
  text: string | null,
  links: string,
  holdForQuestions: boolean,
): Promise<{ text: string; links: string } | null> {
  const run = (sessionDecisions.get(sessionId) ?? Promise.resolve(null))
    .catch(() => null)
    .then(async () => {
      if (taskSessionMap.get(taskId) !== sessionId) return null;
      const reported = reportedTasks.get(sessionId) ?? new Set<string>();
      reportedTasks.set(sessionId, reported.add(taskId));
      const held = heldResults.get(sessionId) ?? { texts: [], links: [] };
      let open = false;
      for (const other of sessionTasks(sessionId)) {
        if (reported.has(other)) continue;
        const task = await getTaskById(other);
        if (!task) continue;
        // A paused asker reports through its continuation, once that one is in the session.
        const next = isPausedOnQuestion(task) ? await findContinuationTask(other) : undefined;
        if (next && taskSessionMap.get(next.id) === sessionId) {
          reported.add(other);
          continue;
        }
        const finished = task.finishedAt ? Date.parse(task.finishedAt) : Number.NaN;
        if (isTerminalTaskStatus(task.status) && !task.deferredAt && finished < subscribedAt) {
          reported.add(other);
          const result = await storedResult(task);
          if (result) held.texts.push(result);
          held.links.push(linkText(task.output, task.vcsUrl));
        } else open = true;
      }
      if (!open && holdForQuestions) open = (await pendingSessionRequests(sessionId)).length > 0;
      if (open) {
        if (text) held.texts.push(text);
        held.links.push(links);
        heldResults.set(sessionId, held);
        return null;
      }
      heldResults.delete(sessionId);
      reportedTasks.delete(sessionId);
      forgetSessionTasks(sessionId).catch((err) => {
        console.error(`[Linear Outbound] Failed to forget session ${sessionId}'s tasks:`, err);
      });
      return {
        text: [...held.texts, text].filter(Boolean).join("\n\n---\n\n"),
        links: [...held.links, links].join("\n"),
      };
    });
  sessionDecisions.set(sessionId, run);
  const forget = () => {
    if (sessionDecisions.get(sessionId) === run) sessionDecisions.delete(sessionId);
  };
  run.then(forget, forget);
  return run;
}

/** Test hook: whether a close-or-hold decision is still kept for the session. */
export function _hasSessionDecision(sessionId: string): boolean {
  return sessionDecisions.has(sessionId);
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

  // A continuation that joined a session has no tracker row of its own (one row per issue).
  const sync = await getTrackerSync("linear", "task", taskId);
  const sessionId = await sessionForTask(taskId);
  if (!sync && !sessionId) return;

  if (sync && shouldSkipForLoopPrevention(sync)) return;
  const task = await getTaskById(taskId);
  // A deferral posts nothing: its wake-up takes over this sync and its AgentSession.
  if (task?.deferredAt) return;

  // The card text joins the prose before formatLinearOutcomeBody, so the body cap still holds.
  const own = output?.trim() ? await withUiSpecFallback(taskId, output) : null;
  // The PR linked to the task itself (PATCH /api/tasks/{id}/vcs) counts as well as any in the text.
  const links = linkText(output, task?.vcsUrl);
  // A question the session's tasks asked is still open, or another of its tasks still runs:
  // the session stays open, and the last task to finish posts this result with its own.
  const closed = sessionId
    ? await closeOrHoldSession(sessionId, taskId, own, links, true)
    : { text: own, links };
  if (closed === null) {
    console.log(
      `[Linear Outbound] Session ${sessionId} stays open; holding task ${taskId}'s result`,
    );
    return;
  }
  const body = closed.text
    ? formatLinearOutcomeBody(closed.text, taskId)
    : await withUiSpecFallback(taskId, "Task completed.");

  // One comment only. A `response` activity ends the AgentSession and Linear renders it as a
  // comment on the issue, so it carries the output itself. The plain comment below runs only
  // when there is no session to end.
  if (sessionId) {
    await finishSession(sessionId, closed.links, "completed");
    endAgentSession(sessionId, body, "response").catch((err) => {
      console.error(`[Linear Outbound] Failed to end AgentSession for task ${taskId}:`, err);
    });
    console.log(`[Linear Outbound] Posted completion response to AgentSession for task ${taskId}`);
  } else if (sync) {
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

  if (sync) {
    await updateTrackerSync(sync.id, {
      lastSyncOrigin: "swarm",
      lastSyncedAt: new Date().toISOString(),
    });
  }
}

async function handleTaskFailed(data: unknown): Promise<void> {
  const { taskId, failureReason } = data as { taskId: string; failureReason?: string };
  if (!taskId) return;

  const sync = await getTrackerSync("linear", "task", taskId);
  const sessionId = await sessionForTask(taskId);
  if (!sync && !sessionId) return;

  if (sync && shouldSkipForLoopPrevention(sync)) return;

  // Keep the one-line "Task failed." lead: without it a plain fallback comment reads like
  // a normal answer.
  const own = failedText(failureReason);
  const closed = sessionId
    ? await closeOrHoldSession(sessionId, taskId, own, failureReason ?? "", false)
    : { text: own, links: "" };
  if (closed === null) return;
  const body = formatLinearOutcomeBody(closed.text, taskId);

  // One comment only: the `error` activity ends the AgentSession and carries the reason.
  // The plain comment below runs only when there is no session to end.
  if (sessionId) {
    await finishSession(sessionId, closed.links, "canceled");
    endAgentSession(sessionId, body, "error").catch((err) => {
      console.error(`[Linear Outbound] Failed to end AgentSession for task ${taskId}:`, err);
    });
    console.log(`[Linear Outbound] Posted failure error to AgentSession for task ${taskId}`);
  } else if (sync) {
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

  if (sync) {
    await updateTrackerSync(sync.id, {
      lastSyncOrigin: "swarm",
      lastSyncedAt: new Date().toISOString(),
    });
  }
}

async function handleTaskCancelled(data: unknown): Promise<void> {
  const { taskId } = data as { taskId: string };
  if (!taskId) return;

  const sync = await getTrackerSync("linear", "task", taskId);
  const sessionId = await sessionForTask(taskId);
  if (!sync && !sessionId) return;

  if (sync && shouldSkipForLoopPrevention(sync)) return;

  const closed = sessionId
    ? await closeOrHoldSession(sessionId, taskId, CANCELLED_TEXT, "", false)
    : { text: CANCELLED_TEXT, links: "" };
  if (closed === null) return;
  const body = formatLinearOutcomeBody(closed.text, taskId);

  if (sessionId) {
    await finishSession(sessionId, closed.links, "canceled");
    endAgentSession(sessionId, body, "error").catch((err) => {
      console.error(
        `[Linear Outbound] Failed to end AgentSession for cancelled task ${taskId}:`,
        err,
      );
    });
    console.log(`[Linear Outbound] Posted cancellation to AgentSession for task ${taskId}`);
  } else if (sync) {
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

  if (sync) {
    await updateTrackerSync(sync.id, {
      lastSyncOrigin: "swarm",
      lastSyncedAt: new Date().toISOString(),
    });
  }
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
