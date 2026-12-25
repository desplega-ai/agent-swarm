import type { WebClient } from "@slack/web-api";
import {
  abandonSlackOutcomeDelivery,
  bindSlackMessageTimestamp,
  checkDependencies,
  createLogEntry,
  deleteSlackMessageRecord,
  ensureSlackDelegationActivation,
  ensureSlackRenderV2Activation,
  getAgentById,
  getAgentNamesByIds,
  getChildTasks,
  getResolvableDeferralOutcomes,
  getSlackDelegationActivatedAt,
  getSlackMessageByChannelTs,
  getSlackOutcomeMessage,
  getSlackRenderV2ActivatedAt,
  getSlackTasksInThread,
  getSlackTreeMessage,
  getSlackTreeMessageByThread,
  getTaskById,
  getTasksDispatchedFrom,
  isPendingSlackMessage,
  isSettledSlackMessage,
  markSlackDeferralResolved,
  markSlackTreeRendered,
  noteSlackOutcomeDeliveryFailure,
  reserveSlackMessage,
  type SlackConclusionKind,
  type SlackMessageRecord,
  updateSlackMessageRecord,
} from "../be/db";
import {
  getLatestSlackOutcomeGroupHost,
  getSlackOutcomeCardOf,
  getSlackOutcomeGroupOf,
  isMergedSlackMessageTs,
  recordMergedSlackOutcome,
  type SlackOutcomeGroupHost,
} from "../be/db/slack-card-groups";
import { getSlackOutcomeMessages } from "../be/db/slack-messages";
import {
  closeSlackTreeIfSettled,
  getSlackProcessingThreads,
  getSlackThreadsOfTasks,
  type SlackOutcomeWindow,
  slackThreadHasAgentReplyOnTasksSince,
  slackThreadHasBotReplySince,
  slackThreadHasOutcomeWork,
} from "../be/db/slack-trees";
import { requestMemoEpoch, withRequestMemo } from "../be/request-memo";
import { getTaskCitations } from "../be/task-citations";
import { getTaskUiSpec } from "../be/task-ui-spec";
import { runDetached, withSpan } from "../otel";
import { slackContextKey } from "../tasks/context-key";
import { type AgentTask, isPausedOnQuestion } from "../types";
import { taskUiSpecSlackBlocks } from "../ui-spec/slack";
import { ensure } from "../utils/business-use";
import { isEnvFlagEnabled } from "../utils/env-flag";
import { scrubSecrets } from "../utils/secret-scrubber";
import { taskAttachmentDisplayUrl } from "../utils/task-attachment-links";
import {
  renderTaskCitations,
  type TaskCitation,
  taskCitationCaptionItems,
  taskCitationUrls,
  visibleCheckClaims,
} from "../utils/task-citations";
import { TASK_UI_SPEC_UPDATED_EVENT } from "../utils/task-ui-spec";
import { workflowEventBus } from "../workflows/event-bus";
import {
  finalizeSlackMessageReaction,
  finalizeSlackSteerReactions,
  finalizeTerminalSlackReactions,
  type SlackReactionChoice,
} from "./ack";
import { getSlackApp } from "./app";
import { slackAskAncestorId, slackAskOf } from "./ask-chain";
import {
  buildCaptionBlock,
  getTaskLink,
  getTaskUrl,
  MAX_SECTION_LENGTH,
  markdownToSlack,
  splitSlackSectionText,
} from "./blocks";
import { buildAskClosure, type ClosureState, closureState } from "./closure";
import { isSlackReplyFooterEnabled } from "./config";
import { getChannelBlockReason } from "./external-channel";
import { slackFeedbackBlocks } from "./feedback";
import {
  completedStatusIcon,
  iconPrefix,
  reactionName,
  reactionStatusIcon,
  type SlackReactionEvent,
} from "./reaction-shortcode";
import { getAgentDisplayName, getAgentSlackIcon } from "./responses";
import {
  clickableLinks,
  describeLink,
  linkifyBareUrls,
  linkKey,
  reviewedTaskDeliverables,
  slackLink,
} from "./reviewed-deliverables";
import {
  _resetSlackSessionStatusForTests,
  beginSlackStatusTick,
  reconcileSlackSessionStatus,
  type StatusBudget,
} from "./session-status";
import { getSlackOutputAttachments } from "./task-attachments";
import { isAwaitingPerson, isAwaitingWake, isDeferredTask, slackTaskOutput } from "./task-output";
import {
  assertSlackTreeCurrent,
  canPresentSlackTree,
  invalidateSlackTreeOperations,
  isSlackTaskTreeEnabled,
  onSlackTreeInvalidated,
  SlackTreeSuppressed,
  slackTreeGeneration,
  syncSlackTreeVisibility,
} from "./tree-visibility";

const TREE_UPDATE_DEBOUNCE_MS = 500;
const TREE_UPDATE_MIN_INTERVAL_MS = 3_000;
const MAX_SLACK_RETRIES = 3;
const MAX_RETRY_DELAY_MS = 30_000;
const MAX_TITLE_LENGTH = 72;
const MAX_OUTCOME_MARKDOWN_LENGTH = 12_000;
const MAX_TREE_NODE_LINE_LENGTH = 1_000;
const MAX_TREE_PREFIX_LENGTH = 120;
const MAX_TREE_PROGRESS_LENGTH = 60;
const CHILD_CARDS_PER_TICK = 3;
const CHILD_CARDS_PER_ASK = 10;
const CONCLUSION_DIGEST_LENGTH = 300;
const TREE_INDENT = { topLevel: 1, levelStep: 3 } as const;
const FIGURE_SPACE = "\u2007";
const SLACK_RENDER_METADATA_EVENT = "agent_swarm_render_v2";

const treeCreationPromises = new Map<string, Promise<SlackMessageRecord | null>>();
const pendingTreeUpdates = new Map<string, ReturnType<typeof setTimeout>>();
const treeUpdateTails = new Map<string, Promise<void>>();
const lastTreeText = new Map<string, string>();
const lastTreeUpdateAt = new Map<string, number>();
let cachedTeamId: string | undefined;
onSlackTreeInvalidated(() => {
  for (const timer of pendingTreeUpdates.values()) clearTimeout(timer);
  pendingTreeUpdates.clear();
});

type SlackApiResult = Record<string, unknown> & { ok?: boolean; ts?: string; permalink?: string };

type SlackThreadMessage = {
  ts?: string;
  text?: string;
  metadata?: { event_type?: string; event_payload?: Record<string, unknown> };
};

export function isSlackRenderV2Enabled(): boolean {
  return isEnvFlagEnabled("SLACK_RENDER_V2", true);
}

export function isSlackDelegationEnabled(): boolean {
  return isEnvFlagEnabled("SLACK_RENDER_V2_DELEGATION", false);
}

/** Lead threads post the Lead's replies, not its unreplied follow-up results. */
export function isSlackQuietLeadThreadsEnabled(): boolean {
  return isEnvFlagEnabled("SLACK_RENDER_V2_QUIET_LEAD_THREADS", false);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function retryDelayMs(error: unknown, attempt: number): number | null {
  const candidate = error as {
    code?: string;
    retryAfter?: number;
    data?: { error?: string; retry_after?: number };
  };
  if (
    candidate.code !== "slack_webapi_rate_limited_error" &&
    candidate.data?.error !== "ratelimited"
  ) {
    return null;
  }
  const seconds = candidate.retryAfter ?? candidate.data?.retry_after ?? 2 ** attempt;
  return Math.min(Math.max(seconds * 1_000, 0), MAX_RETRY_DELAY_MS);
}

export async function callSlackWithRetry(
  client: WebClient,
  method: string,
  payload: Record<string, unknown>,
  beforeAttempt?: () => void,
): Promise<SlackApiResult> {
  for (let attempt = 0; ; attempt++) {
    beforeAttempt?.();
    try {
      return (await client.apiCall(method, payload)) as SlackApiResult;
    } catch (error) {
      const delay = retryDelayMs(error, attempt);
      if (delay === null || attempt >= MAX_SLACK_RETRIES) throw error;
      console.warn(`[Slack] ${method} rate limited; retrying in ${delay}ms`);
      await sleep(delay);
    }
  }
}

// Outcome delivery can fail for reasons callSlackWithRetry does not retry.
// The attempt count and the give-up live in slack_messages
// (delivery_attempts, delivery_abandoned_at), so a restart cannot re-arm a
// card Slack refuses for good. Only the backoff timer is in memory: a
// restart may retry at once, and the persisted count still ends it.
const OUTCOME_DELIVERY_MAX_ATTEMPTS = 5;
const OUTCOME_DELIVERY_BASE_DELAY_MS = 30_000;
const OUTCOME_DELIVERY_MAX_DELAY_MS = 30 * 60_000;
const outcomeDeliveryNextAttemptAt = new Map<string, number>();
// Task IDs whose outcome row was reserved by noteOutcomeDeliveryFailure
// without ever attempting a Slack call (content/presentation build failed
// before streamOutcomeCard's own reservation). Consumed — and cleared — the
// next time streamOutcomeCard runs for that task. Resets on restart, same as
// outcomeDeliveryNextAttemptAt; worst case that just reverts to today's
// reconciliation behavior for the one row in flight.
const outcomeReservedWithoutAttempt = new Set<string>();
// Answered Lead wake-ups whose trigger reaction this process already settled.
// They keep no outcome row, so nothing else stops a render pass repeating it.
// Oldest first out: an evicted wake-up in a still-open thread settles once more.
const ANSWERED_WAKES_SETTLED_MAX = 1_000;
const answeredWakeReactionsSettled = new Set<string>();
// Lead follow-ups and wake-ups that ended before the outcome window and have no card:
// a render pass finds nothing to do for them, yet re-reads the task and the thread's
// replies on every pass, a few hundred statements in a long thread. Keyed by task id,
// valued by the lastUpdatedAt that was judged, so a reopened task is looked at again.
// shortcut: per process and oldest first out, a restart re-checks each once; a reply that
// lands after the verdict is not seen, upgrade to a column on the task if that matters.
const INERT_OLD_TASKS_MAX = 5_000;
const inertOldTasks = new Map<string, string>();

function markInertOldTask(task: AgentTask): void {
  if (inertOldTasks.size >= INERT_OLD_TASKS_MAX) {
    const [oldest] = inertOldTasks.keys();
    if (oldest !== undefined) inertOldTasks.delete(oldest);
  }
  inertOldTasks.set(task.id, task.lastUpdatedAt);
}

function outcomeDeliveryGate(taskId: string, card: SlackMessageRecord | null): boolean {
  if (card?.deliveryAbandonedAt) return false;
  if ((card?.deliveryAttempts ?? 0) >= OUTCOME_DELIVERY_MAX_ATTEMPTS) return false;
  return Date.now() >= (outcomeDeliveryNextAttemptAt.get(taskId) ?? 0);
}

/**
 * Recovers a card stuck at max attempts without an abandon timestamp — the
 * crash window between noteSlackOutcomeDeliveryFailure (which bumps
 * delivery_attempts) and abandonSlackOutcomeDelivery (which sets
 * delivery_abandoned_at). Without this, outcomeDeliveryGate's attempts check
 * blocks the card forever and it never settles. abandonSlackOutcomeDelivery
 * only returns non-null on the NULL -> set transition, so only the winner
 * posts the give-up warning.
 */
async function reconcileStuckOutcomeDelivery(
  task: AgentTask,
  card: SlackMessageRecord | null,
  statusBudget: StatusBudget | undefined,
): Promise<void> {
  if (!card || card.deliveryAbandonedAt) return;
  if (card.deliveryAttempts < OUTCOME_DELIVERY_MAX_ATTEMPTS) return;
  const lastError = card.deliveryLastError ?? "delivery attempts exhausted";
  const abandoned = await abandonSlackOutcomeDelivery(task.id, lastError);
  outcomeDeliveryNextAttemptAt.delete(task.id);
  if (!abandoned) return;
  console.error(
    `[Slack] Recovered a stuck outcome delivery for task ${task.id} left at ` +
      `${card.deliveryAttempts} attempt(s) without a give-up; surfacing failure and clearing the working indicator`,
  );
  await surfaceOutcomeDeliveryGiveUp(task, lastError, card.deliveryAttempts, statusBudget);
}

/** Reconciles a stuck card (see reconcileStuckOutcomeDelivery), then applies the gate. */
async function checkOutcomeDeliveryGate(
  task: AgentTask,
  card: SlackMessageRecord | null,
  statusBudget: StatusBudget | undefined,
): Promise<boolean> {
  await reconcileStuckOutcomeDelivery(task, card, statusBudget);
  return outcomeDeliveryGate(task.id, card);
}

function noteOutcomeDeliverySuccess(taskId: string): void {
  outcomeDeliveryNextAttemptAt.delete(taskId);
}

async function noteOutcomeDeliveryFailure(
  task: AgentTask,
  error: unknown,
  statusBudget: StatusBudget | undefined,
): Promise<void> {
  const detail = describeSlackError(error);
  // Scrubbed once here so every downstream sink — the two DB writes below and
  // the Slack give-up warning — carries the same redacted text.
  const summary = scrubSecrets(slackErrorSummary(error));
  if (!task.slackChannelId || !task.slackThreadTs) {
    // No channel/thread means delivery can never succeed. Still back off, or
    // the gate (which only blocks on attempts/abandonment) lets this retry
    // at tick cadence forever.
    outcomeDeliveryNextAttemptAt.set(task.id, Date.now() + OUTCOME_DELIVERY_BASE_DELAY_MS);
    return;
  }
  // A failure before the reservation (content build, presentation) has no row
  // yet. Reserve one so the count and the give-up have a place to live.
  if (!(await getSlackOutcomeMessage(task.id))) {
    await reserveSlackMessage({
      contextKey:
        task.contextKey ??
        slackContextKey({ channelId: task.slackChannelId, threadTs: task.slackThreadTs }),
      channelId: task.slackChannelId,
      threadTs: task.slackThreadTs,
      kind: "outcome",
      taskId: task.id,
    });
    // No Slack call was ever attempted for this reservation — the next
    // streamOutcomeCard pass must not try to reconcile it against an
    // unrelated older thread message by presentation text.
    outcomeReservedWithoutAttempt.add(task.id);
  }
  const card = await noteSlackOutcomeDeliveryFailure(task.id, summary);
  const attempts = card?.deliveryAttempts ?? OUTCOME_DELIVERY_MAX_ATTEMPTS;
  const terminal = isTerminalSlackError(error);
  console.error(
    `[Slack] Outcome delivery failed for task ${task.id} (attempt ${attempts}/${OUTCOME_DELIVERY_MAX_ATTEMPTS}${terminal ? ", terminal" : ""}): ` +
      scrubSecrets(
        JSON.stringify({ code: detail.code, messages: detail.messages, message: detail.message }),
      ),
  );
  if (!terminal && attempts < OUTCOME_DELIVERY_MAX_ATTEMPTS) {
    const delay = Math.min(
      OUTCOME_DELIVERY_BASE_DELAY_MS * 2 ** (attempts - 1),
      OUTCOME_DELIVERY_MAX_DELAY_MS,
    );
    outcomeDeliveryNextAttemptAt.set(task.id, Date.now() + delay);
    return;
  }
  const abandoned = await abandonSlackOutcomeDelivery(task.id, summary);
  outcomeDeliveryNextAttemptAt.delete(task.id);
  if (!abandoned) return; // Another tick or process already gave up and warned.
  console.error(
    `[Slack] Giving up on outcome delivery for task ${task.id} after ${attempts} attempt(s)` +
      `${terminal ? " (Slack refused the delivery)" : ""}; surfacing failure and clearing the working indicator`,
  );
  await surfaceOutcomeDeliveryGiveUp(task, summary, attempts, statusBudget);
}

/** Best-effort: post a visible failure notice and clear the "is working" status.
 * Called only by the caller that won the abandon transition, so at most once per card. */
async function surfaceOutcomeDeliveryGiveUp(
  task: AgentTask,
  summary: string,
  attempts: number,
  statusBudget: StatusBudget | undefined,
): Promise<void> {
  const app = getSlackApp();
  if (!app || !task.slackChannelId || !task.slackThreadTs) return;
  try {
    await app.client.apiCall("chat.postMessage", {
      channel: task.slackChannelId,
      thread_ts: task.slackThreadTs,
      text: `⚠️ Couldn't deliver this task's reply after ${attempts} attempt(s) (${summary}). See task ${getTaskLink(task.id)} for the result.`,
    });
  } catch (postError) {
    console.error(
      `[Slack] Give-up notice failed to post for task ${task.id}:`,
      scrubSecrets(postError instanceof Error ? postError.message : String(postError)),
    );
  }
  await clearAssistantStatus(app.client, task.slackChannelId, task.slackThreadTs, statusBudget);
}

/** Re-syncs Slack's native "working" status once an outcome card has landed:
 * cleared when nothing else in the thread is still running, kept while it is.
 * Best-effort and never throws. When the native call is unavailable a DM
 * falls back to clearing the legacy assistant indicator, as it always did.
 * A render tick passes its budget; past it the clear waits for the next tick. */
async function clearAssistantStatus(
  client: WebClient,
  channelId: string,
  threadTs: string,
  statusBudget: StatusBudget | undefined,
): Promise<void> {
  await reconcileSlackSessionStatus({
    client,
    channelId,
    threadTs,
    budget: statusBudget,
    outcomeDelivered: true,
  });
}

/**
 * A Slack timing window from the environment, or `fallback` when the configured
 * value is not a finite number greater than zero. `Number(raw) || fallback` is
 * not enough: it lets a negative or `Infinity` value through, and
 * `closureState` compares elapsed time straight against the window, so a
 * negative one settles or times out a closure on its very first tick instead of
 * waiting out the window.
 */
function positiveEnvNumber(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function slackTreeStallMinutes(): number {
  return positiveEnvNumber(process.env.SLACK_TREE_STALL_MIN, 15);
}

function slackConclusionSettleSeconds(): number {
  return positiveEnvNumber(process.env.SLACK_CONCLUSION_SETTLE_SEC, 10);
}

/**
 * A Lead follow-up that finishes within this long of the previous card's first
 * post edits that card. Slack sends no notification for an edit, so a later
 * one posts its answer as a new reply and the previous card is deleted.
 */
function slackCardMergeWindowMs(): number {
  return positiveEnvNumber(process.env.SLACK_CARD_MERGE_WINDOW_SEC, 120) * 1000;
}

function slackConclusionTimeoutMinutes(): number {
  return positiveEnvNumber(process.env.SLACK_CONCLUSION_TIMEOUT_MIN, 240);
}

function isStalledMember(task: AgentTask, now: Date): boolean {
  if (task.status !== "in_progress") return false;
  const idleMin = (now.getTime() - new Date(task.lastUpdatedAt).getTime()) / 60_000;
  return idleMin >= slackTreeStallMinutes();
}

/**
 * One glyph per task line in the tree, replacing the old `statusIcon`.
 * Blocked detection reuses `checkDependencies` — the same source `get-tasks`
 * `readyOnly` uses — rather than re-deriving it from the tree's own task list,
 * since a dependency can point outside the current Slack thread.
 *
 * A deferral reads ⏳ only while it is parked: once its wake-up settles in
 * `threadTasks`, it falls through to the `completed` it is stored as.
 */
async function taskStateGlyph(
  task: AgentTask,
  now: Date,
  threadTasks: readonly AgentTask[] = [],
): Promise<string> {
  if (isAwaitingWake(task, threadTasks)) return "⏳";
  if (isAwaitingPerson(task, threadTasks)) return "⏸️";
  switch (task.status) {
    case "backlog":
    case "unassigned":
    case "offered":
    case "reviewing":
      return "🕒";
    case "pending": {
      // No dependencies in the thread's snapshot: ready, without re-reading the task row.
      if (!task.dependsOn?.length) return "▶️";
      const { ready } = await checkDependencies(task.id);
      return ready ? "▶️" : "⛔";
    }
    case "in_progress":
      return isStalledMember(task, now) ? "⚠️" : "🔄";
    case "paused":
      return "⏸️";
    case "completed":
      return completedStatusIcon();
    case "failed":
      return "❌";
    case "cancelled":
      return "🚫";
    case "superseded":
      return "↪️";
    case "skipped":
      return reactionStatusIcon("skipped");
    default:
      return "🕒";
  }
}

export function formatV2Duration(start: Date, end: Date): string {
  const totalSeconds = Math.max(0, Math.floor((end.getTime() - start.getTime()) / 1_000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60)
    return seconds === 0 ? `${minutes}m` : `${minutes}m${String(seconds).padStart(2, "0")}s`;
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return remainingMinutes === 0 ? `${hours}h` : `${hours}h${remainingMinutes}m`;
}

function terminalEnd(task: AgentTask, now: Date): Date {
  const end = isTerminalTreeStatus(task.status)
    ? (task.finishedAt ?? task.lastUpdatedAt)
    : undefined;
  return end ? new Date(end) : now;
}

function isTerminalTreeStatus(status: AgentTask["status"]): boolean {
  return ["completed", "failed", "cancelled", "superseded", "skipped"].includes(status);
}

function cleanTaskDescription(task: AgentTask): string {
  if (task.title?.trim()) return task.title.trim();
  let text = task.task
    .replace(/<thread_context>[\s\S]*?<\/thread_context>/g, "")
    .trim()
    .replace(/^\[Thread follow-up[^\]]*\]\s*/i, "")
    .replace(/^[-#*\s]+/, "")
    .trim();
  const firstLine =
    text
      .split(/\n+/)
      .find((line) => line.trim())
      ?.trim() ?? "task";
  text = firstLine.replace(/\s+/g, " ");
  return text.length > MAX_TITLE_LENGTH
    ? `${text.slice(0, MAX_TITLE_LENGTH - 1).trimEnd()}…`
    : text;
}

function truncateTreeLabel(value: string): string {
  const normalized = value.replace(/\s+/g, " ").trim() || "Worker";
  return normalized.length > MAX_TITLE_LENGTH
    ? `${normalized.slice(0, MAX_TITLE_LENGTH - 1).trimEnd()}…`
    : normalized;
}

type RenderNode = { task: AgentTask; children: RenderNode[] };

function buildRenderForest(tasks: AgentTask[]): RenderNode[] {
  const nodes = new Map(tasks.map((task) => [task.id, { task, children: [] as RenderNode[] }]));
  const roots: RenderNode[] = [];
  for (const task of tasks) {
    const node = nodes.get(task.id)!;
    const isAsk = task.source === "slack";
    const parent = task.parentTaskId ? nodes.get(task.parentTaskId) : undefined;
    if (!isAsk && parent) parent.children.push(node);
    else roots.push(node);
  }
  return roots;
}

/** Agent names by id, loaded once per tree render. */
type AgentNames = ReadonlyMap<string, string>;

function renderNodeLabel(node: RenderNode, isAsk: boolean, names: AgentNames): string {
  if (isAsk) return markdownToSlack(cleanTaskDescription(node.task));
  return truncateTreeLabel(
    (node.task.agentId ? names.get(node.task.agentId) : undefined) ?? "Worker",
  );
}

function renderProgress(progress: string | undefined): string | undefined {
  const normalized = markdownToSlack(progress ?? "")
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized) return undefined;
  if (normalized.length <= MAX_TREE_PROGRESS_LENGTH) return `${normalized}…`;
  const boundary = normalized.lastIndexOf(" ", MAX_TREE_PROGRESS_LENGTH);
  const cut = boundary >= MAX_TREE_PROGRESS_LENGTH / 2 ? boundary : MAX_TREE_PROGRESS_LENGTH;
  return `${normalized.slice(0, cut).trimEnd()}…`;
}

/** A skipped row's reason: one line, bounded like progress, no trailing ellipsis. */
function renderSkipReason(reason: string | undefined): string | undefined {
  const normalized = markdownToSlack(reason ?? "")
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized) return undefined;
  if (normalized.length <= MAX_TREE_PROGRESS_LENGTH) return normalized;
  return `${normalized.slice(0, MAX_TREE_PROGRESS_LENGTH - 1).trimEnd()}…`;
}

async function renderNodeLines(
  node: RenderNode,
  depth: number,
  now: Date,
  isAsk: boolean,
  threadTasks: readonly AgentTask[],
  names: AgentNames,
): Promise<string[]> {
  const duration = formatV2Duration(new Date(node.task.createdAt), terminalEnd(node.task, now));
  const indent = FIGURE_SPACE.repeat(
    TREE_INDENT.topLevel + Math.max(0, depth - 1) * TREE_INDENT.levelStep,
  );
  const boundedPrefix =
    indent.length > MAX_TREE_PREFIX_LENGTH
      ? `${indent.slice(0, MAX_TREE_PREFIX_LENGTH - 1)}…`
      : indent;
  let line = `${boundedPrefix}↳ ${iconPrefix(await taskStateGlyph(node.task, now, threadTasks))}${renderNodeLabel(node, isAsk, names)} · ${duration} · ${getTaskLink(node.task.id)}`;
  // A skip posts no outcome card, so its row carries the reason. Editing the
  // tree is silent; it notifies no one.
  const detail =
    node.task.status === "skipped"
      ? renderSkipReason(node.task.failureReason)
      : isTerminalTreeStatus(node.task.status)
        ? undefined
        : renderProgress(node.task.progress);
  const suffix = detail ? ` · ${detail}` : "";
  if (suffix && line.length + suffix.length <= MAX_TREE_NODE_LINE_LENGTH) {
    line += suffix;
  }
  if (line.length > MAX_TREE_NODE_LINE_LENGTH) {
    line = `${line.slice(0, MAX_TREE_NODE_LINE_LENGTH - 1).trimEnd()}…`;
  }
  const lines = [line];
  for (const child of node.children) {
    lines.push(...(await renderNodeLines(child, depth + 1, now, false, threadTasks, names)));
  }
  return lines;
}

function normalizeV2Text(value: string): string {
  return value.trim().replace(/\n{3,}/g, "\n\n");
}

/**
 * True when the work last to end in a settled thread was cancelled, even if the
 * ask itself finished first and only its delegated work was stopped. A tie with
 * any other outcome, or a task with no finish time, reads as not stopped.
 */
function endedByCancel(tasks: AgentTask[]): boolean {
  if (tasks.some((task) => !task.finishedAt)) return false;
  const ends = tasks.map((task) => Date.parse(task.finishedAt!));
  const last = Math.max(...ends);
  return tasks.every((task, index) => ends[index] !== last || task.status === "cancelled");
}

/**
 * The tree's first line, replacing the old constant "🧵 worked for <duration>".
 * A timed-out ask closure outranks a stalled member outranks plain activity —
 * each of those states implies a non-terminal member is still sitting there,
 * so "concluded" here means "the engine gave up waiting", not "nothing left".
 */
function threadHeaderText(tasks: AgentTask[], now: Date, duration: string): string {
  const settleSec = slackConclusionSettleSeconds();
  const timeoutMin = slackConclusionTimeoutMinutes();
  const asks = tasks.filter((task) => task.source === "slack");
  const timedOut = asks.some(
    (ask) =>
      closureState(ask, buildAskClosure(ask, tasks), now, settleSec, timeoutMin) === "timedOut",
  );
  if (timedOut) return `🧵 ⚠️ concluded with unfinished work — ${duration}`;
  if (tasks.some((task) => isStalledMember(task, now))) return `🧵 ⚠️ stalled — ${duration}`;
  if (tasks.some((task) => !isTerminalTreeStatus(task.status)))
    return `🧵 🔄 working — ${duration}`;
  // A parked deferral is stored `completed`, but the ask is not answered yet.
  if (tasks.some((task) => isAwaitingWake(task, tasks))) return `🧵 ⏳ waiting — ${duration}`;
  if (tasks.some((task) => isAwaitingPerson(task, tasks)))
    return `🧵 ⏸️ waiting on a person — ${duration}`;
  if (endedByCancel(tasks)) return `🧵 🚫 stopped — ${duration}`;
  const hasFailure = tasks.some((task) => task.status === "failed");
  return hasFailure
    ? `🧵 ❌ done with failures — ${duration}`
    : `🧵 ${iconPrefix(completedStatusIcon())}done — ${duration}`;
}

export async function renderThreadTree(
  tasks: AgentTask[],
  _outcomeLinks: ReadonlyMap<string, string> = new Map(),
  now = new Date(),
  _triggerLinks: ReadonlyMap<string, string> = new Map(),
): Promise<string> {
  if (tasks.length === 0) return `🧵 🔄 working — 0s`;
  const asks = tasks.filter((task) => task.source === "slack");
  const first = asks[0] ?? tasks[0]!;
  const hasActiveTask = tasks.some((task) => !isTerminalTreeStatus(task.status));
  const threadEnd = hasActiveTask
    ? now
    : tasks.reduce((latest, task) => {
        const end = terminalEnd(task, now);
        return end > latest ? end : latest;
      }, new Date(first.createdAt));
  const threadDuration = formatV2Duration(new Date(first.createdAt), threadEnd);
  const lines = [threadHeaderText(tasks, now, threadDuration)];
  // One narrow read for every label, not a full agent row per node.
  const names = await getAgentNamesByIds(tasks.flatMap((task) => task.agentId ?? []));
  const roots = buildRenderForest(tasks);
  for (const root of roots) {
    lines.push(
      ...(await renderNodeLines(root, 1, now, root.task.source === "slack", tasks, names)),
    );
  }
  const text = normalizeV2Text(lines.join("\n"));
  if (text.length <= MAX_SECTION_LENGTH) return text;

  const header = lines[0]!;
  const recentLines: string[] = [];
  for (let index = tasks.length - 1; index >= 0; index--) {
    const task = tasks[index]!;
    const recentLine = (
      await renderNodeLines({ task, children: [] }, 1, now, task.source === "slack", tasks, names)
    )[0]!;
    const candidateLines = [recentLine, ...recentLines];
    const omitted = index;
    const marker = `… _${omitted} older task${omitted === 1 ? "" : "s"} collapsed_`;
    const candidate = [header, ...(omitted > 0 ? [marker] : []), ...candidateLines].join("\n");
    if (candidate.length > MAX_SECTION_LENGTH) break;
    recentLines.unshift(recentLine);
  }

  const omitted = tasks.length - recentLines.length;
  const marker = `… _${omitted} older task${omitted === 1 ? "" : "s"} collapsed_`;
  return normalizeV2Text([header, ...(omitted > 0 ? [marker] : []), ...recentLines].join("\n"));
}

function treeBlocks(text: string): unknown[] {
  return splitSlackSectionText(text).map((chunk) => ({
    type: "context",
    elements: [{ type: "mrkdwn", text: chunk }],
  }));
}

async function resolvePermalink(client: WebClient, channelId: string, ts: string): Promise<string> {
  const result = await callSlackWithRetry(client, "chat.getPermalink", {
    channel: channelId,
    message_ts: ts,
  });
  if (typeof result.permalink !== "string" || !result.permalink) {
    throw new Error(`Slack did not return a permalink for ${channelId}/${ts}`);
  }
  return result.permalink;
}

async function ensureTreePermalink(
  client: WebClient,
  tree: SlackMessageRecord,
  generation = slackTreeGeneration(),
): Promise<SlackMessageRecord> {
  if (tree.permalink) return tree;
  const result = await callSlackWithRetry(
    client,
    "chat.getPermalink",
    {
      channel: tree.channelId,
      message_ts: tree.ts,
    },
    () => assertSlackTreeCurrent(generation),
  );
  const permalink = result.permalink;
  if (typeof permalink !== "string" || !permalink) throw new Error("Missing tree permalink");
  return (await updateSlackMessageRecord(tree.id, { permalink, touchUpdatedAt: false })) ?? tree;
}

function physicalThreadKey(channelId: string, threadTs: string): string {
  return `${channelId}:${threadTs}`;
}

function isSlackMessageNotFound(error: unknown): boolean {
  return slackErrorCode(error) === "message_not_found";
}

async function findReservedSlackMessage(
  client: WebClient,
  reservation: SlackMessageRecord,
  outcomeMarker?: string,
  beforeAttempt?: () => void,
): Promise<SlackThreadMessage | undefined> {
  let cursor: string | undefined;
  const oldest = Math.max(0, new Date(reservation.createdAt).getTime() / 1_000 - 5);
  do {
    const response = await callSlackWithRetry(
      client,
      "conversations.replies",
      {
        channel: reservation.channelId,
        ts: reservation.threadTs,
        include_all_metadata: true,
        oldest: String(oldest),
        inclusive: true,
        limit: 100,
        ...(cursor ? { cursor } : {}),
      },
      beforeAttempt,
    );
    const messages = Array.isArray(response.messages)
      ? (response.messages as SlackThreadMessage[])
      : [];
    const found = messages.find((message) => {
      if (!message.ts) return false;
      if (outcomeMarker) return message.text?.includes(outcomeMarker) ?? false;
      return (
        message.metadata?.event_type === SLACK_RENDER_METADATA_EVENT &&
        message.metadata.event_payload?.message_id === reservation.id
      );
    });
    if (found) return found;
    const nextCursor = (response.response_metadata as { next_cursor?: unknown } | undefined)
      ?.next_cursor;
    cursor = typeof nextCursor === "string" && nextCursor ? nextCursor : undefined;
  } while (cursor);
  return undefined;
}

async function discardTreeRecord(tree: SlackMessageRecord): Promise<void> {
  const timer = pendingTreeUpdates.get(tree.id);
  if (timer) clearTimeout(timer);
  pendingTreeUpdates.delete(tree.id);
  lastTreeText.delete(tree.id);
  lastTreeUpdateAt.delete(tree.id);
  await deleteSlackMessageRecord(tree.id);
}

async function findThreadTree(
  contextKey: string,
  channelId: string,
  threadTs: string,
): Promise<SlackMessageRecord | null> {
  return (
    (await getSlackTreeMessage(contextKey)) ??
    (await getSlackTreeMessageByThread(channelId, threadTs))
  );
}

async function createThreadTree(
  task: AgentTask,
  generation: number,
): Promise<SlackMessageRecord | null> {
  const guard = () => assertSlackTreeCurrent(generation);
  guard();
  const app = getSlackApp();
  if (!app || !task.slackChannelId || !task.slackThreadTs) return null;
  const contextKey =
    task.contextKey ??
    slackContextKey({
      channelId: task.slackChannelId,
      threadTs: task.slackThreadTs,
    });
  const existing = await findThreadTree(contextKey, task.slackChannelId, task.slackThreadTs);
  if (existing && !isPendingSlackMessage(existing)) return existing;

  const renderedThrough = new Date().toISOString();
  const tasks = await getSlackTasksInThread(task.slackChannelId, task.slackThreadTs);
  const agent = task.agentId ? await getAgentById(task.agentId) : undefined;
  const text = await renderThreadTree(tasks);
  guard();
  const reserved = existing
    ? { record: existing, created: false }
    : await reserveSlackMessage({
        contextKey,
        channelId: task.slackChannelId,
        threadTs: task.slackThreadTs,
        kind: "tree",
        taskId: task.id,
      });
  const reservation = reserved.record;
  const reconciled = reserved.created
    ? undefined
    : await findReservedSlackMessage(app.client, reservation, undefined, guard);
  let remote = reconciled;
  if (!remote) {
    remote = await callSlackWithRetry(
      app.client,
      "chat.postMessage",
      {
        channel: task.slackChannelId,
        thread_ts: task.slackThreadTs,
        text,
        blocks: treeBlocks(text),
        unfurl_links: false,
        unfurl_media: false,
        ...(agent ? { username: getAgentDisplayName(agent), ...getAgentSlackIcon(agent) } : {}),
        metadata: {
          event_type: SLACK_RENDER_METADATA_EVENT,
          event_payload: { message_id: reservation.id, kind: "tree" },
        },
      },
      guard,
    );
  }
  if (typeof remote.ts !== "string" || !remote.ts) {
    throw new Error("Slack did not return a timestamp for the thread tree");
  }
  let record = await bindSlackMessageTimestamp(reservation.id, remote.ts, {
    renderedThrough,
  });
  if (!record) {
    record = await getSlackTreeMessageByThread(task.slackChannelId, task.slackThreadTs);
  }
  if (!record || isPendingSlackMessage(record)) {
    throw new Error("Failed to persist the thread tree timestamp");
  }
  guard();
  if (reconciled) {
    await callSlackWithRetry(
      app.client,
      "chat.update",
      {
        channel: task.slackChannelId,
        ts: remote.ts,
        text,
        blocks: treeBlocks(text),
        unfurl_links: false,
        unfurl_media: false,
      },
      guard,
    );
  }
  record = await ensureTreePermalink(app.client, record, generation);
  lastTreeText.set(record.id, text);
  lastTreeUpdateAt.set(record.id, Date.now());
  return record;
}

/**
 * `statusBudget` is the render tick's shared cap on native status writes; calls
 * from outside a tick (a newly accepted ask) pass none.
 */
export async function ensureSlackThreadPresentation(
  taskIds: string[],
  statusBudget?: StatusBudget,
  reads?: ThreadPassReads,
): Promise<SlackMessageRecord | null> {
  const task =
    reads?.tasks[0] ??
    (await Promise.all(taskIds.map(getTaskById))).find(
      (candidate): candidate is AgentTask => !!candidate,
    );
  if (!task?.slackChannelId || !task.slackThreadTs) return null;
  // Every accepted ask passes through here: start Slack's own "working" state
  // with the tree. A no-op when the thread is already showing it. The native
  // status is not cleared by a bot post and never throws, so it is written
  // while the tree is found or posted instead of before it. allSettled keeps
  // the old guarantee that the status write has finished before a tree
  // failure propagates.
  const [tree] = await Promise.allSettled([
    presentThreadTree(task, taskIds, statusBudget, reads),
    reconcileSlackSessionStatus({
      channelId: task.slackChannelId,
      threadTs: task.slackThreadTs,
      budget: statusBudget,
      loadTasks: reads && (() => passThreadTasks(reads.channelId, reads.threadTs, reads)),
    }),
  ]);
  if (tree.status === "rejected") {
    if (tree.reason instanceof SlackTreeSuppressed) return null;
    throw tree.reason;
  }
  return tree.value;
}

// Kept for callers outside the renderer while they migrate to presentation semantics.
export const ensureSlackThreadTree = ensureSlackThreadPresentation;

async function presentThreadTree(
  task: AgentTask,
  taskIds: string[],
  statusBudget?: StatusBudget,
  reads?: ThreadPassReads,
): Promise<SlackMessageRecord | null> {
  const visibility = passTreeCutoff(reads);
  const generation = slackTreeGeneration();
  const cutoff = await visibility;
  if (!task.slackChannelId || !task.slackThreadTs) return null;
  const tasks = await passThreadTasks(task.slackChannelId, task.slackThreadTs, reads);
  if (isSlackTaskTreeEnabled()) assertSlackTreeCurrent(generation);
  const activatedAt = reads ? reads.activatedAt : await getSlackRenderV2ActivatedAt();
  // Old asks prevent a new tree, but never suppress newer outcomes in the thread.
  if (
    activatedAt &&
    tasks.some((candidate) => candidate.source === "slack" && candidate.createdAt < activatedAt) &&
    !(await getSlackTreeMessageByThread(task.slackChannelId, task.slackThreadTs))
  )
    return null;
  if (!canPresentSlackTree(tasks, cutoff)) {
    const tree = await getSlackTreeMessageByThread(task.slackChannelId, task.slackThreadTs);
    if (tree) await closeSlackTreeIfSettled(tree.id);
    return null;
  }
  return findOrCreateThreadTree(
    task,
    task.slackChannelId,
    task.slackThreadTs,
    taskIds,
    statusBudget,
    generation,
  );
}

async function findOrCreateThreadTree(
  task: AgentTask,
  channelId: string,
  threadTs: string,
  taskIds: string[],
  statusBudget: StatusBudget | undefined,
  generation: number,
): Promise<SlackMessageRecord | null> {
  assertSlackTreeCurrent(generation);
  const contextKey =
    task.contextKey ??
    slackContextKey({
      channelId,
      threadTs,
    });
  const existing = await findThreadTree(contextKey, channelId, threadTs);
  assertSlackTreeCurrent(generation);
  if (existing && !isPendingSlackMessage(existing)) {
    const app = getSlackApp();
    try {
      const resolved = app ? await ensureTreePermalink(app.client, existing, generation) : existing;
      scheduleSlackTreeUpdate(resolved);
      return resolved;
    } catch (error) {
      if (!isSlackMessageNotFound(error)) throw error;
      assertSlackTreeCurrent(generation);
      await discardTreeRecord(existing);
      return ensureSlackThreadTree(taskIds, statusBudget);
    }
  }
  const creationKey = physicalThreadKey(channelId, threadTs);
  const inFlight = treeCreationPromises.get(creationKey);
  if (inFlight) return inFlight;
  const creation = createThreadTree(task, generation).finally(() =>
    treeCreationPromises.delete(creationKey),
  );
  treeCreationPromises.set(creationKey, creation);
  return creation;
}

function scheduleSlackTreeUpdate(
  tree: SlackMessageRecord,
  delayMs = TREE_UPDATE_DEBOUNCE_MS,
): void {
  if (!isSlackTaskTreeEnabled()) return;
  const generation = slackTreeGeneration();
  const existing = pendingTreeUpdates.get(tree.id);
  if (existing) clearTimeout(existing);
  pendingTreeUpdates.set(
    tree.id,
    runDetached(() =>
      setTimeout(
        () => {
          pendingTreeUpdates.delete(tree.id);
          if (generation !== slackTreeGeneration() || !isSlackTaskTreeEnabled()) return;
          void updateThreadTree(tree).catch((error) => {
            if (error instanceof SlackTreeSuppressed) return;
            console.error(
              `[Slack] Failed to run debounced v2 tree update ${tree.id}:`,
              scrubSecrets(String(error)),
            );
          });
        },
        Math.max(0, delayMs),
      ),
    ),
  );
}

async function withTreeUpdateLock<T>(
  channelId: string,
  threadTs: string,
  work: () => Promise<T>,
): Promise<T> {
  const key = physicalThreadKey(channelId, threadTs);
  const previous = treeUpdateTails.get(key) ?? Promise.resolve();
  const run = previous.catch(() => {}).then(work);
  const tail = run.then(
    () => {},
    () => {},
  );
  treeUpdateTails.set(key, tail);
  try {
    return await run;
  } finally {
    if (treeUpdateTails.get(key) === tail) treeUpdateTails.delete(key);
  }
}

async function replaceMissingTree(
  tree: SlackMessageRecord,
  statusBudget: StatusBudget | undefined,
): Promise<SlackMessageRecord | null> {
  await discardTreeRecord(tree);
  const taskIds = (await getSlackTasksInThread(tree.channelId, tree.threadTs)).map(
    (task) => task.id,
  );
  return taskIds.length > 0 ? ensureSlackThreadTree(taskIds, statusBudget) : null;
}

async function updateThreadTree(
  tree: SlackMessageRecord,
  bypassThrottle = false,
  statusBudget?: StatusBudget,
  reads?: ThreadPassReads,
): Promise<boolean> {
  const generation = slackTreeGeneration();
  const result = await withTreeUpdateLock(tree.channelId, tree.threadTs, async () => {
    assertSlackTreeCurrent(generation);
    const cutoff = await passTreeCutoff(reads);
    const app = getSlackApp();
    if (!app) return "unchanged" as const;
    const current = await passThreadTree(tree.channelId, tree.threadTs, reads);
    if (!current || current.id !== tree.id) return "unchanged" as const;
    if (isPendingSlackMessage(current)) return "pending" as const;

    const renderedThrough = new Date().toISOString();
    const tasks = await passThreadTasks(current.channelId, current.threadTs, reads);
    if (tasks.length === 0 || !canPresentSlackTree(tasks, cutoff)) return "unchanged" as const;
    const text = await renderThreadTree(tasks);
    assertSlackTreeCurrent(generation);
    const lastText = lastTreeText.get(current.id);
    const lastUpdate = lastTreeUpdateAt.get(current.id) ?? 0;
    if (text === lastText) {
      await markSlackTreeRendered(current.id, renderedThrough);
      return "unchanged" as const;
    }
    const remaining = TREE_UPDATE_MIN_INTERVAL_MS - (Date.now() - lastUpdate);
    if (remaining > 0 && !bypassThrottle) {
      scheduleSlackTreeUpdate(current, remaining);
      return "throttled" as const;
    }
    try {
      await callSlackWithRetry(
        app.client,
        "chat.update",
        {
          channel: current.channelId,
          ts: current.ts,
          text,
          blocks: treeBlocks(text),
          unfurl_links: false,
          unfurl_media: false,
        },
        () => assertSlackTreeCurrent(generation),
      );
    } catch (error) {
      if (isSlackMessageNotFound(error)) return "missing" as const;
      throw error;
    }
    lastTreeText.set(current.id, text);
    lastTreeUpdateAt.set(current.id, Date.now());
    await markSlackTreeRendered(current.id, renderedThrough);
    return "updated" as const;
  });

  if (result === "missing") {
    assertSlackTreeCurrent(generation);
    await replaceMissingTree(tree, statusBudget);
    return false;
  }
  return result === "updated";
}

function isOutcomeStatus(
  status: AgentTask["status"],
): status is "completed" | "failed" | "cancelled" {
  return status === "completed" || status === "failed" || status === "cancelled";
}

function isAskOutcomeStatus(status: AgentTask["status"]): boolean {
  return isOutcomeStatus(status) || status === "in_progress";
}

function outcomeText(value: string | null | undefined, fallback: string): string {
  return value?.trim() ? value : fallback;
}

// Markdown that only parses at the start of a line: a code fence, a list
// item, a blockquote, a heading, a table row, a thematic break, or an
// indented code block. Put after the status icon, it would render as literal
// text, so the body keeps its own line.
const LINE_START_BLOCK =
  /^(?:`{3}|~{3}|[-*+]\s|\d+[.)]\s|>|#{1,6}\s|\||(?:-{3,}|\*{3,}|_{3,})[ \t]*(?:\r?\n|$)|(?: {4}|\t))/;

/**
 * `✅ The build passed.` — the status icon (and label, when there is one)
 * opens the body's first line instead of standing alone above it. A body
 * that opens with a line-start construct (see `LINE_START_BLOCK`) keeps the
 * blank line so its markdown still renders.
 */
export function withStatusLead(lead: string, body: string): string {
  if (!lead) return body;
  const text = body.replace(/^(?:[ \t]*\r?\n)+/, "");
  if (LINE_START_BLOCK.test(text)) return `${lead}\n\n${body}`;
  return `${lead} ${text.trimStart()}`;
}

async function outcomeContent(task: AgentTask, slackReplySent: boolean): Promise<string> {
  if (task.status === "failed") {
    return withStatusLead("❌ **Failed:**", outcomeText(task.failureReason, "Task failed."));
  }
  if (task.status === "cancelled") {
    return withStatusLead(
      "🚫 **Cancelled:**",
      outcomeText(task.failureReason, "Task was cancelled."),
    );
  }
  // Only a deferral card resolved by a skipped wake-up reaches here: a skip
  // gets no outcome card of its own. The rewrite is an edit, so it is silent.
  if (task.status === "skipped") {
    return withStatusLead(
      `${iconPrefix(reactionStatusIcon("skipped"))}**Skipped:**`,
      outcomeText(task.failureReason, "Task was skipped."),
    );
  }
  // A deferral's output is engine-authored, never posted by hand via
  // slack-reply, so it must not collapse into the "agent completed" summary
  // even when the agent also sent a slack-reply earlier in the same task.
  const isDeferred = isDeferredTask(task);
  if (slackReplySent && task.status === "completed" && !isDeferred) {
    const agentName = task.agentId
      ? ((await getAgentById(task.agentId))?.name ?? "Agent")
      : "Agent";
    return `${iconPrefix(completedStatusIcon())}${agentName} completed`;
  }
  // A deferral is `completed` in the database but unfinished to a human: the
  // work resumes in a wake-up task. Rendering it ✅ told the thread the ask
  // was answered when it was only parked.
  if (isDeferred) {
    return withStatusLead("⏳", outcomeText(await slackTaskOutput(task), "Deferred."));
  }
  return withStatusLead(
    completedStatusIcon(),
    outcomeText(await slackTaskOutput(task), "Task completed."),
  );
}

async function agentDisplayNameFor(task: AgentTask): Promise<string> {
  return task.agentId ? ((await getAgentById(task.agentId))?.name ?? "Agent") : "Agent";
}

/**
 * A delegated (non-ask) task's own result card: `↳ ✅ <agent> — result` or
 * `↳ ❌ <agent> — failed`, per plan section 3.4. Eligibility already limits
 * callers to `completed` / `failed` children, so no cancelled/other branch.
 *
 * `slackReplySent` here is the fresh DB read `streamOutcomeCard` takes right
 * before calling this, not the caller's tick-start snapshot: if `slack-reply`
 * commits between the eligibility check and this call, the full result has
 * already gone out by hand and this card must collapse rather than repeat it,
 * mirroring `outcomeContent`'s slackReplySent branch above.
 */
export async function childOutcomeContent(
  task: AgentTask,
  slackReplySent: boolean,
): Promise<string> {
  const agentName = await agentDisplayNameFor(task);
  if (task.status === "failed") {
    return withStatusLead(
      `↳ ❌ ${agentName} — failed:`,
      outcomeText(task.failureReason, "Task failed."),
    );
  }
  if (slackReplySent && !isDeferredTask(task)) {
    return `↳ ${iconPrefix(completedStatusIcon())}${agentName} completed`;
  }
  if (isDeferredTask(task)) {
    return withStatusLead(
      `↳ ⏳ ${agentName} — deferred:`,
      outcomeText(await slackTaskOutput(task), "Deferred."),
    );
  }
  return withStatusLead(
    `↳ ${iconPrefix(completedStatusIcon())}${agentName} — result:`,
    outcomeText(await slackTaskOutput(task), "Task completed."),
  );
}

// A lead deferred wake continues the human conversation, and so does a worker's
// wake of its own Slack ask: the deferral posted no card, so the wake answers.
// A delegated worker's wake reports through its lead follow-up instead.
async function isSlackContinuation(task: AgentTask): Promise<boolean> {
  if (
    task.source !== "schedule" ||
    task.taskType !== "deferred" ||
    !task.slackChannelId ||
    !task.slackThreadTs ||
    !task.agentId
  ) {
    return false;
  }
  if ((await getAgentById(task.agentId))?.isLead) return true;
  const seen = new Set<string>();
  let current: AgentTask | null = task;
  while (
    current?.source === "schedule" &&
    current.taskType === "deferred" &&
    current.parentTaskId
  ) {
    if (seen.has(current.id)) return false;
    seen.add(current.id);
    current = await getTaskById(current.parentTaskId);
  }
  return current?.source === "slack" && current.agentId === task.agentId;
}

/** Lead review tasks the engine creates when a worker finishes or a session resumes. */
const SLACK_LEAD_FOLLOW_UP_TYPES = new Set(["follow-up", "resume"]);

/** True for a Lead review task the engine created (a worker completion or a session resume). */
function isLeadFollowUpTask(task: AgentTask): boolean {
  return task.source === "system" && SLACK_LEAD_FOLLOW_UP_TYPES.has(task.taskType ?? "");
}

/**
 * A Lead follow-up (worker completion) or resume task in a tree a person
 * started in Slack is "eligible": its output is the answer the thread waits
 * for, so it gets an outcome card like the ask did. Before this, the thread
 * stayed silent until someone asked "status?". A Lead follow-up with Slack
 * context but no Slack ask in its parent or dispatch chain is an "orphan": it posts
 * nothing, and its card is settled so the thread does not wait on it.
 */
async function classifyLeadFollowUp(
  task: AgentTask,
  threadTasks: readonly AgentTask[],
): Promise<"none" | "eligible" | "orphan"> {
  if (
    task.source !== "system" ||
    !SLACK_LEAD_FOLLOW_UP_TYPES.has(task.taskType ?? "") ||
    !task.slackChannelId ||
    !task.slackThreadTs ||
    !task.agentId ||
    !(await getAgentById(task.agentId))?.isLead
  ) {
    return "none";
  }
  return (await slackAskAncestorId(task, threadTasks)) ? "eligible" : "orphan";
}

/**
 * Settles a task's card as abandoned without posting anything, so
 * slackThreadHasOutcomeWork stops counting it and the thread can close.
 */
async function settleOutcomeWithoutCard(task: AgentTask, reason: string): Promise<void> {
  if (!task.slackChannelId || !task.slackThreadTs) return;
  // A bound card is a stream Slack already holds; it keeps its own bounded
  // recovery. A pending one has no bound message, so it is settled here.
  const card = await getSlackOutcomeMessage(task.id);
  if (card && !isPendingSlackMessage(card)) return;
  await reserveSlackMessage({
    contextKey:
      task.contextKey ??
      slackContextKey({ channelId: task.slackChannelId, threadTs: task.slackThreadTs }),
    channelId: task.slackChannelId,
    threadTs: task.slackThreadTs,
    kind: "outcome",
    taskId: task.id,
  });
  await abandonSlackOutcomeDelivery(task.id, reason);
}

/**
 * Gates a new outcome card for a Lead follow-up; every other task passes.
 * No card when the Lead already answered with `slack-reply` (it would repeat
 * that answer), also when it attributed that reply to the task the follow-up
 * reviews, when the delegation child pass owns the card, or when
 * SLACK_BLOCK_EXTERNAL_CHANNELS blocks the channel. A Slack Connect channel
 * follows the same policy as the ask's own card: with the flag off, both post.
 * An external verdict settles the card as abandoned so the thread can close.
 */
async function mayPostLeadFollowUpCard(
  task: AgentTask,
  threadTasks: readonly AgentTask[],
  ownerAskId: ReadonlyMap<string, string>,
  delegationActivatedAt: string | null,
): Promise<boolean> {
  if (task.source !== "system" || !SLACK_LEAD_FOLLOW_UP_TYPES.has(task.taskType ?? "")) {
    return true;
  }
  if ((await getTaskById(task.id))?.slackReplySent ?? task.slackReplySent) {
    // A reservation left by a failed delivery would keep the thread open.
    if (await getSlackOutcomeMessage(task.id)) {
      await settleOutcomeWithoutCard(task, "slack_reply_sent: Lead follow-up not posted");
    }
    return false;
  }
  if (
    task.agentId &&
    task.parentTaskId &&
    task.slackChannelId &&
    task.slackThreadTs &&
    (await slackThreadHasAgentReplyOnTasksSince(
      task.slackChannelId,
      task.slackThreadTs,
      task.createdAt,
      task.agentId,
      [task.parentTaskId],
    ))
  ) {
    // The Lead answered during the follow-up with a slack-reply attributed to
    // the task it reviews, and the reply came without the follow-up as its
    // source task, so slackReplySent stays 0 here. The card would repeat that
    // reply. A reply under the ask or a sibling's task does not count: in a
    // fan-out, every sibling follow-up shares those. The reconcile SQL counts
    // this task as outcome work until its card is settled, so always settle it.
    await settleOutcomeWithoutCard(task, "agent_reply_in_thread: Lead follow-up not posted");
    return false;
  }
  const askId = ownerAskId.get(task.id);
  const ownerAsk = askId ? threadTasks.find((candidate) => candidate.id === askId) : undefined;
  if (
    delegationActivatedAt !== null &&
    ownerAsk &&
    ownerAsk.createdAt >= delegationActivatedAt &&
    isChildCardCandidate(task, delegationActivatedAt)
  ) {
    return false;
  }
  if (
    isSlackQuietLeadThreadsEnabled() &&
    task.taskType === "follow-up" &&
    task.status === "completed" &&
    !isDeferredTask(task)
  ) {
    // A follow-up's output is a note when the Lead did not reply; a resume's output may be the only answer.
    await settleOutcomeWithoutCard(task, "quiet_lead_threads: Lead follow-up not posted");
    return false;
  }
  const app = getSlackApp();
  if (!app || !task.slackChannelId || !task.slackThreadTs) return false;
  const blockReason = await getChannelBlockReason(app.client, task.slackChannelId);
  if (blockReason === "external") {
    // "unverified" is not settled: it retries on the next tick.
    await settleOutcomeWithoutCard(task, "external_channel: Lead follow-up not posted");
    return false;
  }
  return blockReason === null;
}

/**
 * True when the task's card would only say "<agent> completed": the agent
 * already answered with `slack-reply`, the task did not defer, and the card
 * has no ui-spec card, sources or links to add. That card notifies the
 * person and tells them nothing, so it is not posted, as for a Lead follow-up.
 */
async function cardOnlyRepeatsSlackReply(task: AgentTask): Promise<boolean> {
  if (task.status !== "completed" || isDeferredTask(task)) return false;
  if (!((await getTaskById(task.id))?.slackReplySent ?? task.slackReplySent)) return false;
  if (await outcomeUiSpec(task)) return false;
  const content = await outcomeContent(task, true);
  return (await outcomeCaptionBlocks(task, content)).length === 0;
}

/**
 * A deferral posts no card: its wake-up time is a ceiling, not an estimate,
 * so a "resumes by" line reads as the work being slower than it is. The ask
 * keeps 👀 and the tree shows ⏳ until a wake-up answers with its own card.
 * A card already bound to a Slack message (posted before this rule) is left
 * to the in-place rewrite.
 */
async function skipDeferralCard(
  task: AgentTask,
  card: SlackMessageRecord | null | undefined,
): Promise<boolean> {
  if (!isDeferredTask(task) || (card && !isPendingSlackMessage(card))) return false;
  await settleOutcomeWithoutCard(task, "deferral: card not posted");
  return true;
}

/**
 * True when `task` is a candidate for its own child result card (plan
 * section 3.4, rules 1-4, 3, and part of rule 6). Callers still need the
 * "no finalized outcome row" (rule 5), "slackReplySent" (rule 6) and
 * "flag on" (rule 7) checks, which need a DB read or the tick's flag state.
 */
function isChildCardCandidate(task: AgentTask, delegationActivatedAt: string): boolean {
  return (
    task.source !== "slack" &&
    !(task.source === "schedule" && task.taskType === "deferred") &&
    !!task.slackChannelId &&
    !!task.slackThreadTs &&
    (task.status === "completed" || task.status === "failed") &&
    !isDeferredTask(task) &&
    task.taskType !== "follow-up" &&
    task.taskType !== "reroute-decision" &&
    task.createdAt >= delegationActivatedAt
  );
}

/**
 * True when the delegation pass posts `task`'s own child result card, the
 * same rules `processSlackThread` applies, so other Slack writers (the
 * Sessions mirror) leave that card to it and the thread gets one.
 */
export async function slackDelegationOwnsChildCard(task: AgentTask): Promise<boolean> {
  if (!isSlackRenderV2Enabled() || !isSlackDelegationEnabled()) return false;
  if (!task.slackChannelId || !task.slackThreadTs) return false;
  const delegationActivatedAt = await getSlackDelegationActivatedAt();
  if (!delegationActivatedAt || !isChildCardCandidate(task, delegationActivatedAt)) return false;
  const tasks = await getSlackTasksInThread(task.slackChannelId, task.slackThreadTs);
  const ownerAsk = tasks.find(
    (ask) =>
      ask.source === "slack" && buildAskClosure(ask, tasks).some((member) => member.id === task.id),
  );
  return !!ownerAsk && ownerAsk.createdAt >= delegationActivatedAt;
}

async function taskNeedsDirectOutcome(
  task: AgentTask,
  activatedAt: string,
  leadFollowUp: "none" | "eligible" | "orphan",
): Promise<boolean> {
  if (task.createdAt < activatedAt) return false;
  if (task.source === "slack") return isAskOutcomeStatus(task.status);
  if (!isOutcomeStatus(task.status)) return false;
  return leadFollowUp === "eligible" || (await isSlackContinuation(task));
}

/**
 * One line per output-bearing closure member for the ask conclusion card's
 * "Results" section (plan section 3.4): a permalink line when the member has
 * its own finalized child card, otherwise a truncated digest line. Members
 * whose status never contributes output (running, superseded, lead
 * control-plane follow-up/reroute-decision tasks) are omitted — a superseded
 * task's resume child is itself a closure member and gets its own line.
 */
async function conclusionResultsLines(closure: AgentTask[]): Promise<string[]> {
  const lines: string[] = [];
  for (const member of closure) {
    if (member.taskType === "follow-up" || member.taskType === "reroute-decision") continue;
    if (!isOutcomeStatus(member.status)) continue;
    const glyph = await taskStateGlyph(member, new Date());
    const agentName = await agentDisplayNameFor(member);
    const card = await getSlackOutcomeMessage(member.id);
    if (card?.permalink) {
      lines.push(`↳ ${iconPrefix(glyph)}${agentName} — [result](${card.permalink})`);
      continue;
    }
    // A deferral's line keeps its ⏳ but not its wake-up time.
    const raw = isDeferredTask(member)
      ? ""
      : outcomeText(
          member.status === "failed" ? member.failureReason : await slackTaskOutput(member),
          "",
        );
    const digest =
      raw.length > CONCLUSION_DIGEST_LENGTH
        ? `${raw.slice(0, CONCLUSION_DIGEST_LENGTH).trimEnd()}…`
        : raw;
    // Resolve member indices before combining outputs; never truncate a rendered link.
    const citedDigest = renderTaskCitations(
      digest,
      await getTaskCitations(member.id),
      "slack",
      false,
    );
    const label = digest ? `${agentName} — ${citedDigest}` : agentName;
    lines.push(`↳ ${iconPrefix(glyph)}${label} ${getTaskLink(member.id)}`);
  }
  return lines;
}

/** One line per non-terminal closure member, for a timed-out conclusion card. */
async function conclusionTimeoutLines(ask: AgentTask, closure: AgentTask[]): Promise<string[]> {
  const lines: string[] = [];
  for (const member of [ask, ...closure]) {
    if (isTerminalTreeStatus(member.status)) continue;
    const glyph = await taskStateGlyph(member, new Date());
    lines.push(`↳ ${iconPrefix(glyph)}${getTaskLink(member.id)}`);
  }
  return lines;
}

/**
 * The ask's deferred conclusion card content (plan section 3.4). A closure
 * with no delegated members reads identically to today's card; a timed-out
 * closure gets the unfinished-work header and the non-terminal member list.
 */
async function askConclusionContent(
  task: AgentTask,
  closure: AgentTask[],
  state: Extract<ClosureState, "settled" | "timedOut">,
  slackReplySent: boolean,
): Promise<string> {
  const body =
    state === "timedOut" && !isOutcomeStatus(task.status)
      ? "⏳ **Still in progress**"
      : await outcomeContent(task, slackReplySent);
  if (closure.length === 0 && state !== "timedOut") return body;

  const resultsLines = await conclusionResultsLines(closure);
  const sections = [body];
  if (resultsLines.length > 0) sections.push(`**Results**\n${resultsLines.join("\n")}`);
  if (state === "timedOut") {
    sections.unshift("⚠️ **Concluded with unfinished work**");
    const unfinishedLines = await conclusionTimeoutLines(task, closure);
    if (unfinishedLines.length > 0) sections.push(unfinishedLines.join("\n"));
  }
  return sections.join("\n\n");
}

/** Reaction gate mapping (plan section 3.5): a cancel is not a failure. */
/**
 * The reaction for an ask's conclusion. `settled` maps onto the operator-
 * configurable `completed` / `failed` events; `timedOut` has no configurable
 * event, so it sends the fixed built-in `warning` shortcode with no event and
 * therefore no `invalid_name` config fallback.
 */
function conclusionReactionChoice(
  state: Extract<ClosureState, "settled" | "timedOut">,
  ask: AgentTask,
  closure: AgentTask[],
): SlackReactionChoice {
  if (state === "timedOut") return { name: "warning" };
  const event: SlackReactionEvent = [ask, ...closure].some((member) => member.status === "failed")
    ? "failed"
    : "completed";
  return { name: reactionName(event), event };
}

/** Observability signals from plan section 3.10, emitted after a successful finalize. */
async function recordSlackDelivery(
  task: AgentTask,
  outcome: SlackMessageRecord,
  kind: "child_outcome" | "conclusion" | "conclusion_timeout",
): Promise<void> {
  await createLogEntry({
    eventType: "slack_delivery",
    taskId: task.id,
    newValue: kind,
    metadata: {
      channelId: outcome.channelId,
      ts: outcome.ts,
      permalink: outcome.permalink,
    },
  });
  ensure({
    id: kind === "child_outcome" ? "slack.child-outcome.delivered" : "slack.conclusion.delivered",
    flow: "task",
    runId: task.id,
    data: {
      taskId: task.id,
      kind,
    },
  });
}

function linkCaption(url: string, name: string, icon: string): string | undefined {
  return /^https?:\/\//.test(url) ? `${icon} ${slackLink(url, name)}` : undefined;
}

/** The task's own card: its Slack blocks and the text that stands in for them. */
type OutcomeUiSpec = { blocks: unknown[]; fallbackText: string };

/**
 * The card of the task that this outcome card renders, never a parent's or a
 * child's. `null` when `UI_SPEC_ENABLED` is off or the task has no spec.
 * `blocks` is empty when the stored spec no longer converts.
 */
async function outcomeUiSpec(task: AgentTask): Promise<OutcomeUiSpec | null> {
  if (!isEnvFlagEnabled("UI_SPEC_ENABLED", true)) return null;
  const stored = await getTaskUiSpec(task.id);
  if (!stored) return null;
  return { blocks: taskUiSpecSlackBlocks(stored, task.id), fallbackText: stored.fallbackText };
}

/** Slack verdicts on the blocks of a message, as opposed to its text or address. */
const UI_SPEC_BLOCK_REJECTION_CODES = new Set([
  "invalid_blocks",
  "invalid_blocks_format",
  "msg_blocks_too_long",
]);

/**
 * Sends a call with the card blocks, and when Slack refuses those blocks,
 * once more without them, with the card's fallback text under the answer.
 * `send(false)` is the only call when there are no card blocks to send.
 */
async function withUiSpecBlockFallback<T>(
  uiSpec: OutcomeUiSpec | null,
  taskId: string,
  send: (withCard: boolean) => Promise<T>,
): Promise<T> {
  return await withBlockRejectionFallback(
    !!uiSpec?.blocks.length,
    `the card of task ${taskId}; retrying with its fallback text`,
    send,
  );
}

/** Sends with the optional blocks, and once more without them when Slack refuses the blocks. */
async function withBlockRejectionFallback<T>(
  hasBlocks: boolean,
  what: string,
  send: (withBlocks: boolean) => Promise<T>,
): Promise<T> {
  if (!hasBlocks) return await send(false);
  try {
    return await send(true);
  } catch (error) {
    const code = slackErrorCode(error);
    if (!code || !UI_SPEC_BLOCK_REJECTION_CODES.has(code)) throw error;
    console.warn(`[Slack] ${code} for ${what}`);
    return await send(false);
  }
}

/**
 * Slack's 👍/👎 under a final answer (`SLACK_FEEDBACK_BUTTONS`), never under a
 * card whose answer is still to come: a ⏳ deferral, a timeout conclusion, or
 * an ack whose delegated work is still running. The result that later
 * replaces an ack carries the buttons.
 */
async function outcomeFeedbackBlocks(
  task: AgentTask,
  conclusionKind?: SlackConclusionKind,
): Promise<unknown[]> {
  if (conclusionKind === "timeout" || isDeferredTask(task)) return [];
  if (await hasLiveDelegatedWork(task)) return [];
  return slackFeedbackBlocks(task.id);
}

/**
 * True while a task `task` handed to another agent (by parentTaskId or by
 * send-task) is not finished, so its result is still to come. A new Slack
 * ask in the thread and the task's own resumes do not count.
 */
async function hasLiveDelegatedWork(task: AgentTask): Promise<boolean> {
  const children = [
    ...(await getChildTasks(task.id)),
    ...(await getTasksDispatchedFrom([task.id])),
  ];
  return children.some(
    (child) =>
      child.source !== "slack" &&
      child.agentId !== task.agentId &&
      !isTerminalTreeStatus(child.status),
  );
}

/**
 * `send` with the feedback buttons and the task's card. Each time Slack refuses
 * the blocks it drops the buttons first, and only then the card: the card is
 * the outer fallback, so a refusal never costs the card while the buttons stay.
 */
async function withOutcomeBlockFallback<T>(
  uiSpec: OutcomeUiSpec | null,
  feedback: unknown[],
  taskId: string,
  send: (withCard: boolean, withFeedback: boolean) => Promise<T>,
): Promise<T> {
  return await withUiSpecBlockFallback(uiSpec, taskId, (withCard) =>
    withBlockRejectionFallback(
      feedback.length > 0,
      `the feedback buttons of task ${taskId}; retrying without them`,
      (withFeedback) => send(withCard, withFeedback),
    ),
  );
}

/** The answer, with the card's fallback text under it when the card blocks are not sent. */
function withUiSpecFallbackText(
  presentation: string,
  uiSpec: OutcomeUiSpec | null,
  withCard: boolean,
): string {
  if (!uiSpec || withCard || !uiSpec.fallbackText) return presentation;
  return `${presentation}\n\n${uiSpec.fallbackText}`;
}

/**
 * Secondary metadata for an outcome card, as one caption (`context` block)
 * under the answer: the `✓ N checked` count, the other sources, then the
 * primary attachment and a Lead review's worker deliverables. `content` is
 * the unrendered answer, whose `[citation:N]` markers decide which sources
 * count as cited. A URL shows once: a link the answer already carries is
 * left out of the caption, and a source's link is not listed again.
 */
async function outcomeCaptionBlocks(task: AgentTask, content: string): Promise<unknown[]> {
  const moreUrl = getTaskUrl(task.id);
  const citations = await getTaskCitations(task.id);
  // What the card shows, after any cut to the length cap: a link or check past
  // the cut, or one inside code, is not on screen, so the caption keeps it.
  const shown = renderOutcomePresentation(task, content, citations);
  const inline = clickableLinks(shown.presentation);
  const inlineKeys = new Set(inline.map(linkKey));
  // The verified check rides with the footer: footer off, no check on Slack.
  const sources = taskCitationCaptionItems(
    content,
    citations,
    isSlackReplyFooterEnabled(),
    (url) => inlineKeys.has(linkKey(url)),
    shown.drawnClaims,
  );
  const seen = [...inline, ...taskCitationUrls(citations)];
  const attachments = await getSlackOutputAttachments(task.id);
  const primary = attachments.find((item) => item.isPrimary) ?? attachments[0];
  const ownUrl = primary ? taskAttachmentDisplayUrl(primary) : undefined;
  const ownShown = !!ownUrl && !new Set(seen.map(linkKey)).has(linkKey(ownUrl));
  // A Lead review card also lists the reviewed worker's deliverables.
  const reviewed = await reviewedTaskDeliverables(
    task,
    ownUrl ? [...seen, ownUrl] : seen,
    getSlackApp()?.client,
  );
  const links = [
    ...(primary && ownUrl && ownShown ? [{ url: ownUrl, ...describeLink(ownUrl, primary) }] : []),
    ...reviewed.links,
  ];
  const items = links
    .map((link) => linkCaption(link.url, link.label, link.icon))
    .filter((item): item is string => !!item);
  if (reviewed.omitted > 0) {
    const more = `+${reviewed.omitted} more`;
    items.push(reviewed.moreUrl ? `<${reviewed.moreUrl}|${more}>` : more);
  }
  const caption = buildCaptionBlock([...sources, ...items], { moreUrl });
  return caption ? [caption] : [];
}

type MarkdownFence = { character: "`" | "~"; length: number };

function fenceAt(line: string): MarkdownFence | undefined {
  const match = line.match(/^[ \t]{0,3}(`{3,}|~{3,})/);
  if (!match) return undefined;
  const marker = match[1];
  if (!marker) return undefined;
  return { character: marker.startsWith("`") ? "`" : "~", length: marker.length };
}

function closesFence(line: string, fence: MarkdownFence): boolean {
  const pattern = fence.character === "`" ? "`" : "~";
  return new RegExp(`^[ \\t]{0,3}${pattern}{${fence.length},}[ \\t]*$`).test(line);
}

function safeMarkdownBoundary(markdown: string, maxLength: number): number {
  let fence: MarkdownFence | undefined;
  let lastLineBoundary = 0;
  let lastWordBoundary = 0;
  let offset = 0;

  for (const match of markdown.matchAll(/.*(?:\r?\n|$)/g)) {
    const rawLine = match[0];
    if (!rawLine) break;
    const line = rawLine.replace(/\r?\n$/, "");
    const lineEnd = offset + line.length;
    const wasInsideFence = !!fence;

    if (fence) {
      if (closesFence(line, fence)) fence = undefined;
    } else {
      fence = fenceAt(line);
    }

    if (!wasInsideFence && !fence) {
      for (const whitespace of line.matchAll(/\s+/g)) {
        const boundary = offset + (whitespace.index ?? 0);
        if (boundary <= maxLength) lastWordBoundary = boundary;
      }
    }
    if (!fence && lineEnd <= maxLength) lastLineBoundary = lineEnd;
    if (offset > maxLength) break;
    offset += rawLine.length;
  }

  return lastLineBoundary || lastWordBoundary;
}

/** The answer as Markdown, with citation markers resolved and no sources appended. */
async function outcomePresentation(task: AgentTask, content: string): Promise<string> {
  return renderOutcomePresentation(task, content, await getTaskCitations(task.id)).presentation;
}

/**
 * `outcomePresentation`, plus the claims whose inline check survives the cut
 * to the length cap.
 */
function renderOutcomePresentation(
  task: AgentTask,
  content: string,
  citations: TaskCitation[],
): { presentation: string; drawnClaims: Set<string> } {
  const drawn = new Map<string, string>();
  const body = normalizeV2Text(
    renderTaskCitations(
      linkifyBareUrls(content),
      citations,
      "slack",
      false,
      isSlackReplyFooterEnabled(),
      drawn,
    ),
  );
  if (body.length <= MAX_OUTCOME_MARKDOWN_LENGTH)
    return { presentation: body, drawnClaims: new Set(drawn.keys()) };

  const suffix = `\n\n… [View full task output](${getTaskUrl(task.id)})`;
  const boundary = safeMarkdownBoundary(body, MAX_OUTCOME_MARKDOWN_LENGTH - suffix.length);
  const kept = body.slice(0, boundary).trimEnd();
  return { presentation: `${kept}${suffix}`, drawnClaims: visibleCheckClaims(kept, drawn) };
}

function isStreamAlreadyStopped(error: unknown): boolean {
  return slackErrorCode(error) === "message_not_in_streaming_state";
}

async function slackTeamId(client: WebClient): Promise<string | undefined> {
  if (cachedTeamId) return cachedTeamId;
  const auth = await callSlackWithRetry(client, "auth.test", {});
  const teamId = auth.team_id;
  if (typeof teamId === "string" && teamId) cachedTeamId = teamId;
  return cachedTeamId;
}

/**
 * The caption line under an outcome card: `duration · who · task link`. A
 * merged card passes all its tasks: `who` counts the workers under any of
 * them, and the line lists every task link.
 */
async function outcomeFooter(
  members: readonly AgentTask[],
  tasks: AgentTask[],
  duration: string,
): Promise<unknown[]> {
  const task = members[0];
  if (!task || !isSlackReplyFooterEnabled()) return [];
  const memberIds = new Set(members.map((member) => member.id));
  const descendants = [
    ...new Map(
      members
        .flatMap((member) => buildAskClosure(member, tasks))
        .filter((candidate) => !memberIds.has(candidate.id))
        .map((candidate) => [candidate.id, candidate]),
    ).values(),
  ];
  const candidateAgentIds = [
    ...new Set(
      descendants.map((candidate) => candidate.agentId).filter((id): id is string => !!id),
    ),
  ];
  const candidateAgents = await Promise.all(candidateAgentIds.map((id) => getAgentById(id)));
  const nonLeadAgentIds = new Set(
    candidateAgentIds.filter((_, index) => !candidateAgents[index]?.isLead),
  );
  const workerIds = new Set(
    descendants
      .map((candidate) => candidate.agentId)
      .filter((agentId): agentId is string => !!agentId && nonLeadAgentIds.has(agentId)),
  );
  const who =
    workerIds.size > 0
      ? `${workerIds.size} worker${workerIds.size === 1 ? "" : "s"}`
      : task.agentId
        ? (await getAgentById(task.agentId))?.name
        : undefined;
  const links = members.map((member) => getTaskLink(member.id)).join(", ");
  const parts = [duration, who, links].filter(Boolean);
  if (parts.length === 0) return [];
  return [{ type: "context", elements: [{ type: "mrkdwn", text: parts.join(" · ") }] }];
}

export async function streamOutcomeCard(
  task: AgentTask,
  options?: {
    buildContent?: (task: AgentTask, slackReplySent: boolean) => Promise<string>;
    conclusionKind?: SlackConclusionKind;
    /** The render tick's shared cap on native status writes. */
    statusBudget?: StatusBudget;
  },
): Promise<SlackMessageRecord | null> {
  const app = getSlackApp();
  const allowInProgress = options?.conclusionKind === "timeout";
  if (
    !app ||
    !task.slackChannelId ||
    !task.slackThreadTs ||
    (!isOutcomeStatus(task.status) && !(allowInProgress && task.status === "in_progress"))
  )
    return null;
  const existing = await getSlackOutcomeMessage(task.id);
  if (existing && isSettledSlackMessage(existing)) return existing?.finalizedAt ? existing : null;

  const tasks = await getSlackTasksInThread(task.slackChannelId, task.slackThreadTs);
  const duration = formatV2Duration(new Date(task.createdAt), terminalEnd(task, new Date()));
  // Re-read slackReplySent rather than trusting the caller's snapshot: it can flip
  // (via the slack-reply tool) between processSlackRenderV2's task fetch and the
  // Slack round trips in the outer render loop that run before this function is
  // called for the task.
  const slackReplySent = (await getTaskById(task.id))?.slackReplySent ?? task.slackReplySent;
  const content = await (options?.buildContent ?? outcomeContent)(task, slackReplySent);
  const presentation = await outcomePresentation(task, content);
  if (!presentation) throw new Error(`Outcome presentation is empty for task ${task.id}`);
  // Sources, attachments, and the footer are captions under the answer, never
  // part of the streamed text, so notifications carry the answer alone.
  const captions = [
    ...(await outcomeCaptionBlocks(task, content)),
    ...(await outcomeFooter([task], tasks, duration)),
  ];
  // The task's own card goes first in the blocks, under the answer. The
  // streamed text stays the answer alone.
  const uiSpec = await outcomeUiSpec(task);
  const feedback = await outcomeFeedbackBlocks(task, options?.conclusionKind);
  const blocksFor = (withCard: boolean, withFeedback: boolean) => [
    ...(withCard && uiSpec ? uiSpec.blocks : []),
    ...captions,
    ...(withFeedback ? feedback : []),
  ];

  const startPayload: Record<string, unknown> = {
    channel: task.slackChannelId,
    thread_ts: task.slackThreadTs,
    markdown_text: presentation,
  };
  const agent = task.agentId ? await getAgentById(task.agentId) : undefined;
  const persona = agent
    ? { username: getAgentDisplayName(agent), ...getAgentSlackIcon(agent) }
    : {};
  Object.assign(startPayload, persona);
  if (!task.slackChannelId.startsWith("D") && task.slackUserId) {
    const teamId = await slackTeamId(app.client);
    if (teamId) {
      startPayload.recipient_user_id = task.slackUserId;
      startPayload.recipient_team_id = teamId;
    }
  }
  let outcome = existing;
  let reservationWasCreated = false;
  if (!outcome) {
    const reserved = await reserveSlackMessage({
      contextKey:
        task.contextKey ??
        slackContextKey({ channelId: task.slackChannelId, threadTs: task.slackThreadTs }),
      channelId: task.slackChannelId,
      threadTs: task.slackThreadTs,
      kind: "outcome",
      taskId: task.id,
    });
    outcome = reserved.record;
    reservationWasCreated = reserved.created;
  }
  let streamedFreshContent = false;
  let deliveredViaFallback = false;
  if (isPendingSlackMessage(outcome)) {
    // A reservation noteOutcomeDeliveryFailure pre-created without ever
    // attempting a Slack call has nothing to reconcile against — treat it
    // like one this call just created, or it can bind to an unrelated older
    // thread message that happens to share the same presentation text. This
    // in-memory marker is a fast path only: it resets on restart, so it
    // cannot be the sole guard.
    const treatAsFresh = reservationWasCreated || outcomeReservedWithoutAttempt.delete(task.id);
    let reconciled = treatAsFresh
      ? undefined
      : await findReservedSlackMessage(app.client, outcome, presentation);
    if (reconciled?.ts) {
      // The DB, not process memory, is the source of truth for ownership: a
      // message matched by identical presentation text can belong to a
      // different task's already-bound card (e.g. after a restart cleared
      // the marker above). Binding onto it would collide on the
      // (channel_id, ts) unique index on every retry and abandon this
      // task's card for good, so only reconcile onto a ts nothing else owns.
      const claimedBy = await getSlackMessageByChannelTs(outcome.channelId, reconciled.ts);
      if (claimedBy && claimedBy.id !== outcome.id) reconciled = undefined;
    }
    streamedFreshContent = !reconciled;
    let started = reconciled;
    if (!started) {
      try {
        started = await callSlackWithRetry(app.client, "chat.startStream", startPayload);
      } catch (error) {
        // chat.startStream can fail for reasons callSlackWithRetry does not
        // retry (e.g. user_not_found). Without a fallback the agent's answer
        // — already computed above — is dropped entirely. Fall back to a
        // plain chat.postMessage so a streaming-API error never swallows a
        // reply.
        console.error(
          `[Slack] chat.startStream failed for task ${task.id}; falling back to chat.postMessage:`,
          error,
        );
        started = await withOutcomeBlockFallback(
          uiSpec,
          feedback,
          task.id,
          (withCard, withFeedback) => {
            const text = withUiSpecFallbackText(presentation, uiSpec, withCard);
            return callSlackWithRetry(app.client, "chat.postMessage", {
              channel: task.slackChannelId,
              thread_ts: task.slackThreadTs,
              text,
              blocks: [{ type: "markdown", text }, ...blocksFor(withCard, withFeedback)],
              ...persona,
            });
          },
        );
        deliveredViaFallback = true;
      }
    }
    if (typeof started.ts !== "string" || !started.ts) {
      throw new Error("Slack did not return a timestamp for the outcome stream");
    }
    const persisted = await bindSlackMessageTimestamp(outcome.id, started.ts, {
      streamChunksAppended: 1,
    });
    if (!persisted) throw new Error("Failed to persist the outcome stream timestamp");
    outcome = persisted;
  }
  if (!deliveredViaFallback) {
    try {
      await withOutcomeBlockFallback(uiSpec, feedback, task.id, (withCard, withFeedback) =>
        callSlackWithRetry(app.client, "chat.stopStream", {
          channel: task.slackChannelId,
          ts: outcome.ts,
          // chat.stopStream appends markdown_text to the streamed answer.
          ...(uiSpec?.fallbackText && !withCard
            ? { markdown_text: `\n\n${uiSpec.fallbackText}` }
            : {}),
          blocks: blocksFor(withCard, withFeedback),
        }),
      );
    } catch (error) {
      // A process may have stopped the stream before it persisted the final
      // permalink. The message is then a plain message and chat.update below
      // (or the permalink read) still works.
      if (!isStreamAlreadyStopped(error)) throw error;
    }
    if (!streamedFreshContent) {
      // The stream backing this message was started by an earlier pass, whose
      // slackReplySent snapshot may have since changed. The stream is closed
      // now, so chat.update is allowed: overwrite the text and the caption
      // blocks with the freshly computed presentation.
      await withOutcomeBlockFallback(uiSpec, feedback, task.id, (withCard, withFeedback) => {
        const text = withUiSpecFallbackText(presentation, uiSpec, withCard);
        return callSlackWithRetry(app.client, "chat.update", {
          channel: task.slackChannelId,
          ts: outcome.ts,
          text,
          blocks: [{ type: "markdown", text }, ...blocksFor(withCard, withFeedback)],
        });
      });
    }
  }
  // chat.startStream/chat.postMessage posting a new message in the thread is
  // what normally clears Slack's own "is working…" assistant indicator.
  // Clear it explicitly too, so a delivery that only ever fails still
  // doesn't leave the thread stuck spinning.
  // The permalink needs only `outcome.ts`, so it is fetched while the status
  // clears. allSettled keeps the old order of effects: the status write (which
  // never throws) has finished before a permalink failure propagates.
  const [, permalinkResult] = await Promise.allSettled([
    clearAssistantStatus(
      app.client,
      task.slackChannelId,
      task.slackThreadTs,
      options?.statusBudget,
    ),
    resolvePermalink(app.client, task.slackChannelId, outcome.ts),
  ]);
  if (permalinkResult.status === "rejected") throw permalinkResult.reason;
  const permalink = permalinkResult.value;
  return await updateSlackMessageRecord(outcome.id, {
    permalink,
    finalized: true,
    renderedFinishedAt: task.finishedAt ?? undefined,
    conclusionKind: options?.conclusionKind,
  });
}

/**
 * Re-renders a settled outcome message after a script action replaced the
 * task's card. The settled-outcome skip in the thread render never edits it,
 * so this is its own path. Returns whether Slack was called.
 */
async function refreshSlackOutcomeCardWithSnapshot(
  taskId: string,
  options?: { buildContent?: (task: AgentTask, slackReplySent: boolean) => Promise<string> },
): Promise<{ updated: boolean; renderedFinishedAt?: string }> {
  const app = getSlackApp();
  if (!app) return { updated: false };
  const task = await getTaskById(taskId);
  if (!task?.slackChannelId || !task.slackThreadTs) return { updated: false };
  const card = await getSlackOutcomeMessage(task.id);
  if (!card?.ts || !card.finalizedAt || !isSettledSlackMessage(card)) return { updated: false };

  const tasks = await getSlackTasksInThread(task.slackChannelId, task.slackThreadTs);
  // A merged card shows several tasks: re-render all of them, never one alone.
  const group = await getSlackOutcomeGroupOf(card.id);
  if (group) {
    const members = await outcomeGroupMembers(group, tasks);
    const groupTask = members.find((member) => member.id === task.id) ?? task;
    const updated = await updateOutcomeGroupCard(
      app.client,
      task.slackChannelId,
      group,
      members,
      tasks,
    );
    return { updated, renderedFinishedAt: groupTask.finishedAt ?? undefined };
  }
  // A merged row whose host card is gone has no Slack message to edit.
  if (isMergedSlackMessageTs(card.ts)) return { updated: false };
  const duration = formatV2Duration(new Date(task.createdAt), terminalEnd(task, new Date()));
  const content = await (options?.buildContent ?? outcomeContent)(task, task.slackReplySent);
  const presentation = await outcomePresentation(task, content);
  if (!presentation) return { updated: false };
  const captions = [
    ...(await outcomeCaptionBlocks(task, content)),
    ...(await outcomeFooter([task], tasks, duration)),
  ];
  const uiSpec = await outcomeUiSpec(task);
  const feedback = await outcomeFeedbackBlocks(task, card.conclusionKind);
  await withOutcomeBlockFallback(uiSpec, feedback, task.id, (withCard, withFeedback) => {
    const text = withUiSpecFallbackText(presentation, uiSpec, withCard);
    const cardBlocks = withCard && uiSpec ? uiSpec.blocks : [];
    return callSlackWithRetry(app.client, "chat.update", {
      channel: task.slackChannelId,
      ts: card.ts,
      text,
      blocks: [
        { type: "markdown", text },
        ...cardBlocks,
        ...captions,
        ...(withFeedback ? feedback : []),
      ],
    });
  });
  return { updated: true, renderedFinishedAt: task.finishedAt ?? undefined };
}

export async function refreshSlackOutcomeCard(
  taskId: string,
  options?: { buildContent?: (task: AgentTask, slackReplySent: boolean) => Promise<string> },
): Promise<boolean> {
  return (await refreshSlackOutcomeCardWithSnapshot(taskId, options)).updated;
}

/** True when Slack timestamp `a` is later than `b`. Avoids float rounding of the microseconds. */
function isSlackTsAfter(a: string, b: string): boolean {
  const key = (ts: string) => {
    const [seconds = "", micros = ""] = ts.split(".");
    return `${seconds.padStart(12, "0")}.${micros.padEnd(6, "0")}`;
  };
  return key(a) > key(b);
}

/** True when the thread holds any message (a person's, or any bot's) posted after `ts`. */
async function slackThreadHasMessageAfter(
  client: WebClient,
  channelId: string,
  threadTs: string,
  ts: string,
): Promise<boolean> {
  const response = await callSlackWithRetry(client, "conversations.replies", {
    channel: channelId,
    ts: threadTs,
    oldest: ts,
    inclusive: false,
    limit: 20,
  });
  const messages = Array.isArray(response.messages)
    ? (response.messages as SlackThreadMessage[])
    : [];
  return messages.some((message) => !!message.ts && isSlackTsAfter(message.ts, ts));
}

/** The tasks a merged card shows, oldest first: the host's task, then each merged task. */
async function outcomeGroupMembers(
  group: SlackOutcomeGroupHost,
  tasks: readonly AgentTask[],
): Promise<AgentTask[]> {
  const ids = [group.taskId, ...group.mergedTaskIds];
  const members = await Promise.all(
    ids.map(async (id) => tasks.find((task) => task.id === id) ?? (await getTaskById(id))),
  );
  return members.filter((member): member is AgentTask => !!member);
}

/**
 * The text and blocks of a merged card: the answers it shows, in order and
 * separated by a blank line, then their captions, then one footer for the
 * answers shown. A newer Lead follow-up supersedes an older one, so the
 * card shows the ask's own answer (when the card started with it) and the
 * newest follow-up only. A card from a script action (ui spec) shows its
 * fallback text. Null when the text does not fit one markdown block.
 */
async function renderOutcomeGroup(
  members: readonly AgentTask[],
  tasks: AgentTask[],
): Promise<{ text: string; blocks: unknown[]; feedback: unknown[] } | null> {
  // A reverse loop, not findLast: the extension-types bundle targets ES2022.
  let newestFollowUp: AgentTask | undefined;
  for (let i = members.length - 1; i >= 0 && !newestFollowUp; i--) {
    const member = members[i];
    if (member && isLeadFollowUpTask(member)) newestFollowUp = member;
  }
  const shown = members.filter(
    (member) => !isLeadFollowUpTask(member) || member === newestFollowUp,
  );
  const sections: string[] = [];
  const captions: unknown[] = [];
  for (const member of shown) {
    const slackReplySent = (await getTaskById(member.id))?.slackReplySent ?? member.slackReplySent;
    const content = await outcomeContent(member, slackReplySent);
    const presentation = await outcomePresentation(member, content);
    if (!presentation) continue;
    sections.push(withUiSpecFallbackText(presentation, await outcomeUiSpec(member), false));
    captions.push(...(await outcomeCaptionBlocks(member, content)));
  }
  const text = sections.join("\n\n");
  if (!text || text.length > MAX_OUTCOME_MARKDOWN_LENGTH) return null;
  const now = new Date();
  // The footer covers the answers shown, so a superseded follow-up drops out of it too.
  const start = Math.min(...shown.map((member) => Date.parse(member.createdAt)));
  const end = Math.max(...shown.map((member) => terminalEnd(member, now).getTime()));
  const footer = await outcomeFooter(
    shown,
    tasks,
    formatV2Duration(new Date(start), new Date(end)),
  );
  // The votes go to the newest answer shown: the one the card ends with.
  const last = shown.at(-1);
  return {
    text,
    blocks: [{ type: "markdown", text }, ...captions, ...footer],
    feedback: last ? await outcomeFeedbackBlocks(last) : [],
  };
}

/** Edits the host card of `group` to show every task in `members`. Returns whether Slack was called. */
async function updateOutcomeGroupCard(
  client: WebClient,
  channelId: string,
  group: SlackOutcomeGroupHost,
  members: readonly AgentTask[],
  tasks: AgentTask[],
): Promise<boolean> {
  const rendered = await renderOutcomeGroup(members, tasks);
  if (!rendered) return false;
  await withBlockRejectionFallback(
    rendered.feedback.length > 0,
    `the feedback buttons of merged card ${group.ts}; retrying without them`,
    (withFeedback) =>
      callSlackWithRetry(client, "chat.update", {
        channel: channelId,
        ts: group.ts,
        text: rendered.text,
        blocks: [...rendered.blocks, ...(withFeedback ? rendered.feedback : [])],
      }),
  );
  return true;
}

/**
 * The previous card a Lead follow-up replaces, and the tasks that card shows.
 * `interrupted`: another message came after the card, so it is no longer the
 * last thing in the thread and an edit would land out of order.
 */
type LeadFollowUpMergeTarget = {
  group: SlackOutcomeGroupHost;
  members: AgentTask[];
  interrupted: boolean;
};

/**
 * The Lead task whose card a Lead follow-up answers: the task that dispatched
 * the worker it reviews, or, for a resume, the task it resumes. The dispatch
 * edge wins over the worker's parentTaskId, which can point at an older task
 * the worker continues (and from there at an older ask in the thread).
 */
async function leadFollowUpOwner(
  task: AgentTask,
  tasks: readonly AgentTask[],
): Promise<AgentTask | undefined> {
  const load = async (id: string) =>
    tasks.find((candidate) => candidate.id === id) ?? (await getTaskById(id)) ?? undefined;
  const parent = task.parentTaskId ? await load(task.parentTaskId) : undefined;
  if (!parent) return undefined;
  if (parent.agentId === task.agentId) return parent;
  const ownerId = parent.dispatchedByTaskId ?? parent.parentTaskId;
  const owner = ownerId ? await load(ownerId) : undefined;
  return owner?.agentId === task.agentId ? owner : undefined;
}

/**
 * The card a Lead follow-up's answer replaces, so one ask leaves one message:
 * the card of the Lead task that dispatched the work (its ack), or, when that
 * task has no card, the newest card in the thread if it answers the same
 * Slack ask. With two asks running at once in one thread, each result finds
 * its own ack. Null unless all of these are true:
 * - the task is a completed or failed Lead follow-up or resume that did not defer,
 * - that card is from the same agent, completed, not a deferral, conclusion
 *   or delegation child card,
 * - neither task has a ui-spec card.
 * The caller edits the card in place only for a quick, completed follow-up
 * whose card is still the last message (see isQuickLeadFollowUp), because an
 * edit sends no notification. Otherwise the follow-up posts a new reply and
 * the card is deleted (retireCardSkippedByNewReply).
 */
async function leadFollowUpMergeTarget(
  task: AgentTask,
  tasks: AgentTask[],
): Promise<LeadFollowUpMergeTarget | null> {
  if (task.source !== "system" || !SLACK_LEAD_FOLLOW_UP_TYPES.has(task.taskType ?? "")) {
    return null;
  }
  if ((task.status !== "completed" && task.status !== "failed") || isDeferredTask(task)) {
    return null;
  }
  const app = getSlackApp();
  const { agentId, slackChannelId: channelId, slackThreadTs: threadTs } = task;
  if (!app || !agentId || !channelId || !threadTs) return null;
  try {
    const owner = await leadFollowUpOwner(task, tasks);
    const ownerRow = owner ? await getSlackOutcomeMessage(owner.id) : null;
    const ownerCard = ownerRow ? await getSlackOutcomeCardOf(ownerRow.id) : null;
    const host = ownerCard ?? (await getLatestSlackOutcomeGroupHost(channelId, threadTs));
    if (!host || host.conclusionKind) return null;
    const existing = await outcomeGroupMembers(host, tasks);
    const hostTask = existing[0];
    if (
      !hostTask ||
      hostTask.id !== host.taskId ||
      existing.length !== host.mergedTaskIds.length + 1 ||
      hostTask.agentId !== agentId ||
      hostTask.status !== "completed" ||
      isDeferredTask(hostTask) ||
      (await slackDelegationOwnsChildCard(hostTask)) ||
      (await outcomeUiSpec(hostTask)) ||
      (await outcomeUiSpec(task))
    ) {
      return null;
    }
    if (!ownerCard) {
      const ask = await slackAskOf(task, tasks);
      if (!ask || ask !== (await slackAskOf(hostTask, tasks))) return null;
    }
    const interrupted = await slackThreadHasMessageAfter(app.client, channelId, threadTs, host.ts);
    // The newest card is only a guess at the ack: once anything follows it, leave it alone.
    if (!ownerCard && interrupted) return null;
    return { group: host, members: [...existing, task], interrupted };
  } catch (error) {
    console.error(
      `[Slack] Could not check a card merge for task ${task.id}; posting a new card:`,
      scrubSecrets(String(error)),
    );
    return null;
  }
}

/** True when `task` finished within the merge window of `group`'s first post. */
function isQuickLeadFollowUp(task: AgentTask, group: SlackOutcomeGroupHost): boolean {
  const finishedAt = Date.parse(task.finishedAt ?? task.lastUpdatedAt);
  return finishedAt - Date.parse(group.postedAt) < slackCardMergeWindowMs();
}

/**
 * Merges a quick Lead follow-up's answer into the card `target` names.
 * Returns false, with nothing changed, when the merged text does not fit one
 * card or the edit fails: the caller then posts a card as usual. An error
 * after the edit propagates, and the next tick merges again: the edit is
 * idempotent.
 */
async function mergeLeadFollowUpCard(
  task: AgentTask,
  { group, members }: LeadFollowUpMergeTarget,
  tasks: AgentTask[],
  statusBudget: StatusBudget,
): Promise<boolean> {
  const app = getSlackApp();
  const { slackChannelId: channelId, slackThreadTs: threadTs } = task;
  if (!app || !channelId || !threadTs) return false;
  try {
    if (!(await updateOutcomeGroupCard(app.client, channelId, group, members, tasks))) {
      return false;
    }
  } catch (error) {
    console.error(
      `[Slack] Could not merge the card of task ${task.id}; posting a new card:`,
      scrubSecrets(String(error)),
    );
    return false;
  }
  await recordMergedSlackOutcome({
    host: group,
    channelId,
    threadTs,
    taskId: task.id,
    renderedFinishedAt: task.finishedAt ?? undefined,
  });
  await clearAssistantStatus(app.client, channelId, threadTs, statusBudget);
  console.log(
    `[Slack] Merged the card of task ${task.id.slice(0, 8)} into the card of task ${group.taskId.slice(0, 8)}`,
  );
  return true;
}

/**
 * Removes the card a Lead follow-up replaced with a new reply (slow, failed,
 * or no longer last in the thread), once that reply is posted. When Slack
 * refuses the delete, the card is edited down to a pointer at the new reply
 * instead. Best effort: the new reply already carries the answer, so a
 * failure only logs.
 */
async function retireCardSkippedByNewReply(
  task: AgentTask,
  group: SlackOutcomeGroupHost,
): Promise<void> {
  const app = getSlackApp();
  if (!app || !task.slackChannelId) return;
  try {
    await callSlackWithRetry(app.client, "chat.delete", {
      channel: task.slackChannelId,
      ts: group.ts,
    });
    console.log(
      `[Slack] Deleted the card of task ${group.taskId}: the reply of task ${task.id} replaces it`,
    );
    return;
  } catch (error) {
    if (isSlackMessageNotFound(error)) return;
    console.warn(
      `[Slack] Could not delete the card of task ${group.taskId}; pointing it at the reply of task ${task.id} instead:`,
      slackErrorSummary(error),
    );
  }
  const text = task.status === "failed" ? "❌ Failed ↓" : "✅ Done ↓";
  try {
    await callSlackWithRetry(app.client, "chat.update", {
      channel: task.slackChannelId,
      ts: group.ts,
      text,
      blocks: [{ type: "markdown", text }],
    });
  } catch (error) {
    console.error(
      `[Slack] Could not point the card of task ${group.taskId} at the reply of task ${task.id}:`,
      scrubSecrets(String(error)),
    );
  }
}

function onTaskUiSpecUpdated(data: unknown): void {
  const taskId = (data as { taskId?: unknown } | null)?.taskId;
  if (typeof taskId !== "string") return;
  refreshSlackOutcomeCard(taskId).catch((error) =>
    console.error(`[Slack] Failed to refresh the card of task ${taskId}:`, error),
  );
}

/** Render the latest wait or final result into the chain's original card. */
async function resolvedDeferralContent(
  wake: AgentTask,
): Promise<{ uiSpec: OutcomeUiSpec | null; build: (withCard: boolean) => DeferralContent }> {
  const content = await outcomeContent(wake, wake.slackReplySent);
  const presentation = await outcomePresentation(wake, content);
  const captions = await outcomeCaptionBlocks(wake, content);
  const uiSpec = await outcomeUiSpec(wake);
  return {
    uiSpec,
    build: (withCard) => {
      const text = withUiSpecFallbackText(presentation, uiSpec, withCard);
      const card = withCard && uiSpec ? uiSpec.blocks : [];
      return { text, blocks: [{ type: "markdown", text }, ...card, ...captions] };
    },
  };
}

type DeferralContent = { text: string; blocks: unknown[] };

/** A continuation uses the first retained, usable deferral card in its chain. */
async function isAnsweredByDeferralCard(
  task: AgentTask,
  threadTasks: readonly AgentTask[],
): Promise<boolean> {
  const seen = new Set<string>();
  let current = task;
  while ((await isSlackContinuation(current)) && current.parentTaskId && !seen.has(current.id)) {
    seen.add(current.id);
    const deferred = threadTasks.find((candidate) => candidate.id === current.parentTaskId);
    if (!deferred?.deferredAt) return false;
    const card = await getSlackOutcomeMessage(deferred.id);
    if (card) {
      return !!card.finalizedAt && !isPendingSlackMessage(card) && !card.deferralAbandonedAt;
    }
    current = deferred;
  }
  return false;
}

/**
 * Slack codes that describe Slack's own state, not the request. A retry can
 * succeed. Every other code is a verdict on the request: `message_not_found`,
 * `channel_not_found`, `cant_update_message`, `msg_too_long`, `user_not_found`
 * and `streaming_state_conflict` all answer identically on the next tick.
 */
const TRANSIENT_SLACK_ERROR_CODES = new Set([
  // Slack documents both spellings for chat.stopStream: ratelimited elsewhere,
  // rate_limited here. https://docs.slack.dev/reference/methods/chat.stopStream/#errors
  "ratelimited",
  "rate_limited",
  "internal_error",
  "service_unavailable",
  "fatal_error",
  "request_timeout",
  // The external-channel guard could not classify the channel; Slack may answer next time.
  "external_channel_unverified",
]);

export function slackErrorCode(error: unknown): string | undefined {
  const code = (error as { data?: { error?: string } })?.data?.error;
  return typeof code === "string" && code.length > 0 ? code : undefined;
}

export function isTerminalSlackError(error: unknown): boolean {
  const code = slackErrorCode(error);
  return code !== undefined && !TRANSIENT_SLACK_ERROR_CODES.has(code);
}

/** Slack's verdict in one JSON-safe record, for logs and delivery_last_error. */
export function describeSlackError(error: unknown): {
  code?: string;
  messages: string[];
  message: string;
} {
  const candidate = error as {
    message?: string;
    data?: { error?: string; response_metadata?: { messages?: unknown } };
  };
  const raw = candidate?.data?.response_metadata?.messages;
  const messages = Array.isArray(raw) ? raw.filter((m): m is string => typeof m === "string") : [];
  return {
    code: slackErrorCode(error),
    messages,
    message: error instanceof Error ? error.message : String(error),
  };
}

function slackErrorSummary(error: unknown): string {
  const detail = describeSlackError(error);
  const head = detail.code ?? detail.message;
  return detail.messages.length ? `${head}: ${detail.messages.join(" | ")}` : head;
}

/**
 * Deletes a ⏳ deferral card whose wake-up answered with `slack-reply`.
 * Rewritten, the card would only say "<agent> completed" above that reply.
 * A card with a ui-spec card, sources or links is rewritten as before.
 * Returns false, with the card untouched, when it is not deleted.
 */
async function removeDeferralCardAnsweredByReply(
  client: WebClient,
  card: SlackMessageRecord,
  wake: AgentTask,
): Promise<boolean> {
  if (!(await cardOnlyRepeatsSlackReply(wake))) return false;
  try {
    await callSlackWithRetry(client, "chat.delete", { channel: card.channelId, ts: card.ts });
  } catch (error) {
    if (slackErrorCode(error) === "message_not_found") return true;
    console.warn(
      `[Slack] Could not delete answered deferral card ${card.id}; rewriting it instead:`,
      slackErrorSummary(error),
    );
    return false;
  }
  console.log(`[Slack] Deleted deferral card ${card.id}: its wake-up answered in the thread`);
  return true;
}

// Everything else reaching the catch has no Slack verdict attached (a socket
// reset, a DNS blip, a local read that threw), so it is worth retrying — but
// only a bounded number of times. Without a ceiling a card that fails for a
// reason we cannot classify is re-attempted at tick cadence forever.
const DEFERRAL_REFRESH_MAX_ATTEMPTS = 5;
const deferralRefreshAttempts = new Map<string, number>();

/**
 * Rewrite every ⏳ deferral card whose wake-up task has settled, in place.
 *
 * Runs after the tree loop and independently of it: resolution needs only
 * the retained outcome `ts`, so it must not be skipped when the thread has
 * no other pending render work. Re-defers update the same card; the final
 * result marks it resolved (`deferral_resolved_at`). A final result that was
 * already sent with `slack-reply` deletes the card instead.
 *
 * The marker is also burned when Slack refuses the rewrite for good, and when
 * an unclassifiable failure has used up its attempts — a card that can never
 * be rewritten must stop competing for the per-tick row budget with cards
 * that still can. Those are marked abandoned, so the wake-up's answer goes
 * out in its own card on the next tick instead of being lost.
 */
export async function refreshResolvedDeferralCards(): Promise<void> {
  const app = getSlackApp();
  if (!app) return;
  for (const { card, wakeTaskId } of await getResolvableDeferralOutcomes()) {
    try {
      const wake = await getTaskById(wakeTaskId);
      if (!wake) continue;
      if (!(await removeDeferralCardAnsweredByReply(app.client, card, wake))) {
        const content = await resolvedDeferralContent(wake);
        const feedback = await outcomeFeedbackBlocks(wake);
        await withOutcomeBlockFallback(
          content.uiSpec,
          feedback,
          wake.id,
          (withCard, withFeedback) => {
            const built = content.build(withCard);
            return callSlackWithRetry(app.client, "chat.update", {
              channel: card.channelId,
              ts: card.ts,
              text: built.text,
              blocks: [...built.blocks, ...(withFeedback ? feedback : [])],
            });
          },
        );
      }
      if (isDeferredTask(wake)) {
        await updateSlackMessageRecord(card.id, {});
      } else {
        await markSlackDeferralResolved(card.id);
      }
      // The rewrite changes the card, so the thread's tree re-renders next tick.
      markSlackThreadDirty(card.channelId, card.threadTs);
      deferralRefreshAttempts.delete(card.id);
      // The rewrite is the wake-up's outcome, so it settles the ask's reaction.
      if (!isDeferredTask(wake)) await finalizeTerminalSlackReactions([wake]);
    } catch (error) {
      const attempts = (deferralRefreshAttempts.get(card.id) ?? 0) + 1;
      deferralRefreshAttempts.set(card.id, attempts);
      const terminal = isTerminalSlackError(error);
      if (terminal || attempts >= DEFERRAL_REFRESH_MAX_ATTEMPTS) {
        await markSlackDeferralResolved(card.id, { abandoned: true });
        deferralRefreshAttempts.delete(card.id);
        console.error(
          `[Slack] Giving up on deferral card ${card.id} after ${attempts} attempt(s)` +
            `${terminal ? " (Slack refused the rewrite)" : ""}:`,
          error,
        );
        continue;
      }
      console.error(
        `[Slack] Failed to resolve deferral card ${card.id} ` +
          `(attempt ${attempts}/${DEFERRAL_REFRESH_MAX_ATTEMPTS}):`,
        error,
      );
    }
  }
}

type RenderPassContext = {
  activatedAt: string;
  delegationEnabled: boolean;
  delegationActivatedAt: string | null;
  outcomeWindow: SlackOutcomeWindow;
  statusTick: ReturnType<typeof beginSlackStatusTick>;
  /** isSlackTaskTreeEnabled() and syncSlackTreeVisibility() at the start of the pass. */
  treeEnabled: boolean;
  treeCutoff: string | null;
  /** slackTreeGeneration() when treeCutoff was taken: any later visibility transition moves it. */
  treeGeneration: number;
};

/**
 * Reads a render pass already made for one thread, so its tree path reuses them
 * instead of reading them again. Only this process writes the database (the API
 * server owns it), so a write epoch that has not moved means the rows are current.
 */
type ThreadPassReads = SlackThreadAddress &
  Pick<RenderPassContext, "activatedAt" | "treeEnabled" | "treeCutoff" | "treeGeneration"> & {
    tasks: AgentTask[];
    /** requestMemoEpoch("task") taken before `tasks` was read. */
    tasksEpoch: number;
    /** The thread's tree row as the pass read it, and requestMemoEpoch("slack") from before that read. */
    tree: SlackMessageRecord | null;
    treeEpoch: number;
  };

/**
 * The pass's tree visibility, or a fresh read when the flag flipped since (that read also
 * invalidates). The generation check catches an off/on that ends on the same boolean but
 * persisted a new cutoff.
 */
function passTreeCutoff(reads: ThreadPassReads | undefined): Promise<string | null> {
  if (
    reads &&
    reads.treeEnabled === isSlackTaskTreeEnabled() &&
    reads.treeGeneration === slackTreeGeneration()
  ) {
    return Promise.resolve(reads.treeCutoff);
  }
  return syncSlackTreeVisibility();
}

/** The pass's tree row for the thread while no slack_messages write landed since, else a fresh read. */
async function passThreadTree(
  channelId: string,
  threadTs: string,
  reads: ThreadPassReads | undefined,
): Promise<SlackMessageRecord | null> {
  if (
    reads &&
    reads.channelId === channelId &&
    reads.threadTs === threadTs &&
    reads.treeEpoch === requestMemoEpoch("slack")
  ) {
    return reads.tree;
  }
  return getSlackTreeMessageByThread(channelId, threadTs);
}

/** The pass's thread listing while no task write landed since, else a fresh one. */
function passThreadTasks(
  channelId: string,
  threadTs: string,
  reads: ThreadPassReads | undefined,
): Promise<AgentTask[]> {
  if (
    reads &&
    reads.channelId === channelId &&
    reads.threadTs === threadTs &&
    reads.tasksEpoch === requestMemoEpoch("task")
  ) {
    return Promise.resolve(reads.tasks);
  }
  return getSlackTasksInThread(channelId, threadTs);
}

/**
 * Outcome card lookup for one thread's tasks: one IN read, reused until this
 * process writes slack_messages again, then read once more. Replaces one
 * getSlackOutcomeMessage per member per loop.
 */
function threadOutcomeReader(
  taskIds: readonly string[],
): (taskId: string) => Promise<SlackMessageRecord | null> {
  const ids = new Set(taskIds);
  let loaded: { epoch: number; cards: Promise<Map<string, SlackMessageRecord>> } | undefined;
  return async (taskId) => {
    if (!ids.has(taskId)) return getSlackOutcomeMessage(taskId);
    // The epoch is taken before the read starts, so a write during the read forces another.
    const epoch = requestMemoEpoch("slack");
    if (loaded?.epoch !== epoch) loaded = { epoch, cards: getSlackOutcomeMessages(taskIds) };
    return (await loaded.cards).get(taskId) ?? null;
  };
}

/**
 * See SlackOutcomeWindow. A card may post for one conclusion timeout after
 * its task ends, never less than an hour so delivery retries fit. A closure's
 * timeout card fires only after a conclusion timeout of idle time, so its
 * window starts after that.
 */
function slackOutcomeWindow(delegationEnabled: boolean, now = Date.now()): SlackOutcomeWindow {
  const timeoutMs = slackConclusionTimeoutMinutes() * 60_000;
  const windowMs = Math.max(timeoutMs, 60 * 60_000);
  return {
    finishedAfter: new Date(now - windowMs).toISOString(),
    closureActiveAfter: new Date(now - timeoutMs - windowMs).toISOString(),
    delegationEnabled,
  };
}

function endedBefore(task: AgentTask, cutoff: string): boolean {
  return Date.parse(task.finishedAt ?? task.lastUpdatedAt) < Date.parse(cutoff);
}

/** A wake whose answer already reached the thread. Mirrors WAKE_ALREADY_ANSWERED in storage. */
async function isWakeAnsweredByReply(task: AgentTask): Promise<boolean> {
  if (!task.slackChannelId || !task.slackThreadTs || !task.agentId) return false;
  if ((await getTaskById(task.id))?.slackReplySent) return true;
  // A worker's wake answers its own ask; another ask answered in the thread is not its answer.
  if (!(await getAgentById(task.agentId))?.isLead) {
    return slackThreadHasAgentReplyOnTasksSince(
      task.slackChannelId,
      task.slackThreadTs,
      task.createdAt,
      task.agentId,
      task.parentTaskId ? [task.id, task.parentTaskId] : [task.id],
    );
  }
  // A Lead wake counts any bot reply but one owned by another, independent ask.
  return slackThreadHasBotReplySince(
    task.slackChannelId,
    task.slackThreadTs,
    task.createdAt,
    task.id,
  );
}

/** Process outcomes by physical thread, regardless of its optional tree message. */
async function processSlackThread(
  thread: SlackThreadAddress,
  {
    activatedAt,
    delegationEnabled,
    delegationActivatedAt,
    outcomeWindow,
    statusTick,
    treeEnabled,
    treeCutoff,
    treeGeneration,
  }: RenderPassContext,
): Promise<"stop" | "open" | "closed"> {
  if (!isSlackRenderV2Enabled()) return "stop";
  const tasksEpoch = requestMemoEpoch("task");
  const tasks = await getSlackTasksInThread(thread.channelId, thread.threadTs);
  const outcomeOf = threadOutcomeReader(tasks.map((task) => task.id));
  const treeEpoch = requestMemoEpoch("slack");
  const existingTree = await getSlackTreeMessageByThread(thread.channelId, thread.threadTs);
  if (
    !existingTree &&
    !tasks.some(
      (task) =>
        task.source === "slack" &&
        task.createdAt >= activatedAt &&
        (isPausedOnQuestion(task) ||
          !["backlog", "unassigned", "superseded"].includes(task.status)),
    )
  ) {
    return "closed";
  }
  const settleSec = slackConclusionSettleSeconds();
  const timeoutMin = slackConclusionTimeoutMinutes();
  const closuresByAskId = new Map<string, AgentTask[]>();
  const ownerAskId = new Map<string, string>();
  if (delegationEnabled) {
    for (const ask of tasks.filter((candidate) => candidate.source === "slack")) {
      const closure = buildAskClosure(ask, tasks);
      closuresByAskId.set(ask.id, closure);
      for (const member of closure) {
        if (!ownerAskId.has(member.id)) ownerAskId.set(member.id, ask.id);
      }
    }
  }
  const childCardCounts = new Map<string, number>();
  async function childCardCountFor(askId: string): Promise<number> {
    const cached = childCardCounts.get(askId);
    if (cached !== undefined) return cached;
    const closure = closuresByAskId.get(askId) ?? [];
    let count = 0;
    for (const member of closure) {
      if (await outcomeOf(member.id)) count++;
    }
    childCardCounts.set(askId, count);
    return count;
  }

  let outcomeCreated = false;
  // Child cards post before ask conclusions, in two passes over the same
  // tick. Tasks are walked in creation order, so an ask is otherwise
  // visited before the delegated children it owns; if their conclusion
  // ran first, a closure that goes fully terminal within one tick would
  // compute conclusionResultsLines() against children that have no card
  // yet, permanently fall back to digest text, and never self-correct —
  // the conclusion card is immutable once finalized.
  const maybeRefreshReopenedOutcomeCard = async (
    task: AgentTask,
    card: SlackMessageRecord,
    buildContent?: (task: AgentTask, slackReplySent: boolean) => Promise<string>,
  ): Promise<boolean> => {
    const displayedAt = card.renderedFinishedAt ?? card.finalizedAt;
    if (
      !isOutcomeStatus(task.status) ||
      !displayedAt ||
      !task.finishedAt ||
      Date.parse(task.finishedAt) <= Date.parse(displayedAt)
    ) {
      return false;
    }
    try {
      const refreshed = await refreshSlackOutcomeCardWithSnapshot(task.id, { buildContent });
      if (refreshed.updated) {
        await updateSlackMessageRecord(card.id, {
          refinalize: true,
          renderedFinishedAt: refreshed.renderedFinishedAt ?? task.finishedAt,
        });
        await finalizeTerminalSlackReactions([task]);
        outcomeCreated = true;
      }
      return refreshed.updated;
    } catch (error) {
      await noteOutcomeDeliveryFailure(task, error, statusTick.budget);
      return false;
    }
  };

  let childCardsThisTick = 0;
  for (const task of tasks) {
    if (!isSlackRenderV2Enabled()) return "stop";
    if (task.source === "slack") continue;
    const card = await outcomeOf(task.id);
    if (card && isSettledSlackMessage(card)) {
      await maybeRefreshReopenedOutcomeCard(task, card, childOutcomeContent);
      continue;
    }
    if (!card && endedBefore(task, outcomeWindow.finishedAfter)) continue;
    if (!delegationEnabled || delegationActivatedAt === null) continue;
    if (!isChildCardCandidate(task, delegationActivatedAt) || task.slackReplySent) continue;
    const askId = ownerAskId.get(task.id);
    const ownerAsk = askId ? tasks.find((candidate) => candidate.id === askId) : undefined;
    if (!ownerAsk || ownerAsk.createdAt < delegationActivatedAt) continue;
    if (childCardsThisTick >= CHILD_CARDS_PER_TICK) continue;
    if (askId && (await childCardCountFor(askId)) >= CHILD_CARDS_PER_ASK) continue;
    if (!(await checkOutcomeDeliveryGate(task, card, statusTick.budget))) continue;
    try {
      const outcome = await streamOutcomeCard(task, {
        buildContent: childOutcomeContent,
        statusBudget: statusTick.budget,
      });
      if (outcome) {
        noteOutcomeDeliverySuccess(task.id);
        childCardsThisTick++;
        if (askId) childCardCounts.set(askId, (childCardCounts.get(askId) ?? 0) + 1);
        await recordSlackDelivery(task, outcome, "child_outcome");
      }
      outcomeCreated ||= !!outcome;
    } catch (error) {
      await noteOutcomeDeliveryFailure(task, error, statusTick.budget);
    }
  }

  for (const task of tasks) {
    if (!isSlackRenderV2Enabled()) return "stop";
    const leadFollowUp = isOutcomeStatus(task.status)
      ? await classifyLeadFollowUp(task, tasks)
      : "none";
    if (
      leadFollowUp === "orphan" &&
      isOutcomeStatus(task.status) &&
      !task.slackReplySent &&
      task.createdAt >= activatedAt &&
      !endedBefore(task, outcomeWindow.finishedAfter)
    ) {
      // The reconcile SQL cannot walk the parent chain, so it counts this one.
      await settleOutcomeWithoutCard(task, "no_slack_ask: Lead follow-up not posted");
      continue;
    }
    if (!(await taskNeedsDirectOutcome(task, activatedAt, leadFollowUp))) continue;
    const card = await outcomeOf(task.id);
    if (card && isSettledSlackMessage(card)) {
      await maybeRefreshReopenedOutcomeCard(task, card);
      continue;
    }
    // A task that is not a Slack ask, has no card and ended before the window posts none now.
    const mayBeInert =
      !card && task.source !== "slack" && endedBefore(task, outcomeWindow.finishedAfter);
    if (mayBeInert && inertOldTasks.get(task.id) === task.lastUpdatedAt) continue;
    if (await isAnsweredByDeferralCard(task, tasks)) continue;
    // A pending card has no bound Slack message, so its retry would create
    // the first one: it passes the same gate as a new card.
    if (
      (!card || isPendingSlackMessage(card)) &&
      !(await mayPostLeadFollowUpCard(task, tasks, ownerAskId, delegationActivatedAt))
    ) {
      continue;
    }
    const deferByClosure =
      task.source === "slack" &&
      delegationEnabled &&
      delegationActivatedAt !== null &&
      task.createdAt >= delegationActivatedAt;

    if (!deferByClosure) {
      // Before the age cutoff: an answered wake posts no card at any age, but
      // its trigger reaction still settles.
      if (!card && (await isSlackContinuation(task)) && (await isWakeAnsweredByReply(task))) {
        // The reply is the answer; settle the reaction the card would have settled.
        if (!answeredWakeReactionsSettled.has(task.id)) {
          if (answeredWakeReactionsSettled.size >= ANSWERED_WAKES_SETTLED_MAX) {
            const [oldest] = answeredWakeReactionsSettled;
            if (oldest !== undefined) answeredWakeReactionsSettled.delete(oldest);
          }
          answeredWakeReactionsSettled.add(task.id);
          await finalizeTerminalSlackReactions([task]);
        }
        if (mayBeInert) markInertOldTask(task);
        continue;
      }
      // An in-flight card keeps its bounded retries; only a new card is refused.
      if (!card && endedBefore(task, outcomeWindow.finishedAfter)) {
        if (mayBeInert) markInertOldTask(task);
        continue;
      }
      if ((!card || isPendingSlackMessage(card)) && (await cardOnlyRepeatsSlackReply(task))) {
        await settleOutcomeWithoutCard(task, "slack_reply_sent: completed card not posted");
        await finalizeTerminalSlackReactions([task]);
        continue;
      }
      if (await skipDeferralCard(task, card)) continue;
      if (!(await checkOutcomeDeliveryGate(task, card, statusTick.budget))) continue;
      try {
        // shortcut: only a first attempt looks for the previous card, so a retried
        // slow follow-up leaves that card in place; check pending cards too if that shows up.
        const mergeTarget = card ? null : await leadFollowUpMergeTarget(task, tasks);
        if (
          mergeTarget &&
          !mergeTarget.interrupted &&
          task.status === "completed" &&
          isQuickLeadFollowUp(task, mergeTarget.group) &&
          (await mergeLeadFollowUpCard(task, mergeTarget, tasks, statusTick.budget))
        ) {
          noteOutcomeDeliverySuccess(task.id);
          await finalizeTerminalSlackReactions([task]);
          outcomeCreated = true;
          continue;
        }
        const outcome = await streamOutcomeCard(task, { statusBudget: statusTick.budget });
        if (outcome) {
          noteOutcomeDeliverySuccess(task.id);
          await finalizeTerminalSlackReactions([task]);
          // One message per ask: the new reply replaces the card it did not edit.
          if (mergeTarget) await retireCardSkippedByNewReply(task, mergeTarget.group);
        }
        outcomeCreated ||= !!outcome;
      } catch (error) {
        await noteOutcomeDeliveryFailure(task, error, statusTick.budget);
      }
      continue;
    }

    const closure = closuresByAskId.get(task.id) ?? buildAskClosure(task, tasks);
    const quietSince = Math.max(...[task, ...closure].map((m) => Date.parse(m.lastUpdatedAt)));
    if (!card && quietSince < Date.parse(outcomeWindow.closureActiveAfter)) continue;
    if (await skipDeferralCard(task, card)) continue;
    // A conclusion is immutable, so wait until every eligible terminal
    // child has its card. The per-tick cap may leave overflow children
    // uncarded even though the closure itself is otherwise settled.
    let childCardPending = false;
    const existingChildCards = await childCardCountFor(task.id);
    for (const member of closure) {
      if (!isChildCardCandidate(member, delegationActivatedAt!) || member.slackReplySent) continue;
      // Once the per-ask cap is reached, remaining terminal children are
      // represented in the conclusion digest rather than blocking it.
      if (existingChildCards >= CHILD_CARDS_PER_ASK) break;
      const memberCard = await outcomeOf(member.id);
      // The child pass never starts a card past the cutoff, so do not wait
      // for one; an in-flight card is still awaited.
      if (!memberCard && endedBefore(member, outcomeWindow.finishedAfter)) continue;
      if (!memberCard || !isSettledSlackMessage(memberCard)) {
        childCardPending = true;
        break;
      }
    }
    if (childCardPending) continue;
    const state = closureState(task, closure, new Date(), settleSec, timeoutMin);
    if (state === "open") continue;
    if (!(await checkOutcomeDeliveryGate(task, card, statusTick.budget))) continue;
    try {
      const outcome = await streamOutcomeCard(task, {
        buildContent: (_t, slackReplySent) =>
          askConclusionContent(task, closure, state, slackReplySent),
        conclusionKind: state === "timedOut" ? "timeout" : "complete",
        statusBudget: statusTick.budget,
      });
      if (outcome) {
        noteOutcomeDeliverySuccess(task.id);
        const app = getSlackApp();
        if (app && task.slackChannelId && task.slackTriggerMessageTs) {
          const reaction = conclusionReactionChoice(state, task, closure);
          await finalizeSlackMessageReaction(
            app.client,
            task.slackChannelId,
            task.slackTriggerMessageTs,
            reaction.name,
            reaction.event,
          );
          await finalizeSlackSteerReactions([task], () => reaction);
        }
        await recordSlackDelivery(
          task,
          outcome,
          state === "timedOut" ? "conclusion_timeout" : "conclusion",
        );
      }
      outcomeCreated ||= !!outcome;
    } catch (error) {
      await noteOutcomeDeliveryFailure(task, error, statusTick.budget);
    }
  }
  const reads: ThreadPassReads = {
    ...thread,
    activatedAt,
    treeEnabled,
    treeCutoff,
    treeGeneration,
    tasks,
    tasksEpoch,
    tree: existingTree,
    treeEpoch,
  };
  try {
    const tree = await ensureSlackThreadPresentation(
      tasks.map((task) => task.id),
      statusTick.budget,
      reads,
    );
    if (tree) {
      await updateThreadTree(tree, outcomeCreated, statusTick.budget, reads);
      await closeSlackTreeIfSettled(tree.id);
    }
  } catch (error) {
    if (!(error instanceof SlackTreeSuppressed)) {
      console.error("[Slack] Failed to present v2 tree:", scrubSecrets(String(error)));
    }
  }
  await statusTick.reconcile(thread.channelId, thread.threadTs, () =>
    passThreadTasks(thread.channelId, thread.threadTs, reads),
  );
  return (await slackThreadHasOutcomeWork(thread, outcomeWindow)) ? "open" : "closed";
}

/** Task events that can change what a thread's tree or cards should show. */
const SLACK_RENDER_TASK_EVENTS = [
  "task.created",
  "task.completed",
  "task.failed",
  "task.cancelled",
  "task.skipped",
  "task.superseded",
  "task.reopened",
  "task.progress",
] as const;

/** Coalesces a burst of task events into one render of the threads they touch. */
const DIRTY_FLUSH_DEBOUNCE_MS = 500;
/** Re-check cadence for a thread that still owes an outcome card (settle wait, backoff). */
const DIRTY_REVISIT_MS = 3_000;

type SlackThreadAddress = { channelId: string; threadTs: string };

const dirtyTaskIds = new Set<string>();
const dirtyThreads = new Map<string, SlackThreadAddress>();
let renderInFlight: Promise<void> | null = null;
let renderEventsSubscribed = false;
let dirtyFlushTimer: ReturnType<typeof setTimeout> | null = null;
let dirtyFlushAt = 0;

/** Let pending I/O (the Slack socket) run between synchronous SQLite phases. */
function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Arm the dirty-thread flush to run in `delayMs`, unless one is already armed
 * to run sooner. Only armed while task events are subscribed (watcher running).
 */
function scheduleDirtyFlush(delayMs: number): void {
  if (!renderEventsSubscribed) return;
  const at = Date.now() + delayMs;
  if (dirtyFlushTimer && dirtyFlushAt <= at) return;
  if (dirtyFlushTimer) clearTimeout(dirtyFlushTimer);
  dirtyFlushAt = at;
  // Detached: task events fire inside request handlers.
  dirtyFlushTimer = runDetached(() =>
    setTimeout(() => {
      dirtyFlushTimer = null;
      void flushSlackRenderV2DirtyThreads().catch((error) => {
        console.error("[Slack] Event-driven v2 render failed:", error);
      });
    }, delayMs),
  );
}

/** Queue one thread for the event-driven render. */
export function markSlackThreadDirty(
  channelId: string,
  threadTs: string,
  delayMs = DIRTY_FLUSH_DEBOUNCE_MS,
): void {
  dirtyThreads.set(`${channelId}\u0000${threadTs}`, { channelId, threadTs });
  scheduleDirtyFlush(delayMs);
}

function onSlackRenderTaskEvent(data: unknown): void {
  const taskId = (data as { taskId?: unknown } | null)?.taskId;
  if (typeof taskId !== "string") return;
  dirtyTaskIds.add(taskId);
  scheduleDirtyFlush(DIRTY_FLUSH_DEBOUNCE_MS);
}

/**
 * Render a thread shortly after a task event touches it, instead of waiting
 * for the watcher's full reconcile. Started and stopped with the watcher.
 */
export function startSlackRenderV2Events(): void {
  if (renderEventsSubscribed) return;
  for (const event of SLACK_RENDER_TASK_EVENTS) workflowEventBus.on(event, onSlackRenderTaskEvent);
  workflowEventBus.on(TASK_UI_SPEC_UPDATED_EVENT, onTaskUiSpecUpdated);
  renderEventsSubscribed = true;
}

export function stopSlackRenderV2Events(): void {
  invalidateSlackTreeOperations();
  if (!renderEventsSubscribed) return;
  for (const event of SLACK_RENDER_TASK_EVENTS) workflowEventBus.off(event, onSlackRenderTaskEvent);
  workflowEventBus.off(TASK_UI_SPEC_UPDATED_EVENT, onTaskUiSpecUpdated);
  renderEventsSubscribed = false;
  if (dirtyFlushTimer) clearTimeout(dirtyFlushTimer);
  dirtyFlushTimer = null;
}

/**
 * Run `work` unless a render pass is already running. An overlapping call
 * waits for the running pass and does not start its own, so two passes never
 * interleave their Slack writes.
 */
function runExclusive(kind: "dirty" | "reconcile", work: () => Promise<void>): Promise<void> {
  if (renderInFlight) return renderInFlight;
  // Each pass is its own root trace, whoever triggered it.
  const run = runDetached(() =>
    // A pass is detached, so it has no request scope: give it one, or every card
    // re-reads the same agent and task rows.
    withRequestMemo(() =>
      withSpan("slack.render.pass", () => work(), { "slack.render.kind": kind }),
    ),
  ).finally(() => {
    renderInFlight = null;
  });
  renderInFlight = run;
  return run;
}

async function beginRenderPass(): Promise<RenderPassContext> {
  const treeEnabled = isSlackTaskTreeEnabled();
  const visibility = syncSlackTreeVisibility();
  // Taken before the await: a transition queued behind this read moves it, so the
  // cutoff is never reused past one.
  const treeGeneration = slackTreeGeneration();
  const treeCutoff = await visibility;
  const activatedAt = await ensureSlackRenderV2Activation();
  const delegationEnabled = isSlackDelegationEnabled();
  const delegationActivatedAt = delegationEnabled ? await ensureSlackDelegationActivation() : null;
  return {
    activatedAt,
    delegationEnabled,
    delegationActivatedAt,
    outcomeWindow: slackOutcomeWindow(delegationEnabled),
    statusTick: beginSlackStatusTick(),
    treeEnabled,
    treeCutoff,
    treeGeneration,
  };
}

/**
 * Event-driven render: only the threads that task events, deferral rewrites
 * or unfinished outcome work marked. Waits for a running pass instead of
 * overlapping it, then runs if anything is still queued.
 */
export async function flushSlackRenderV2DirtyThreads(): Promise<void> {
  if (!isSlackRenderV2Enabled() || !getSlackApp()) return;
  if (renderInFlight) {
    await renderInFlight;
    if (dirtyTaskIds.size === 0 && dirtyThreads.size === 0) return;
  }
  await runExclusive("dirty", renderDirtyThreads);
}

/**
 * Full reconcile, run on every watcher tick (the safety net behind the
 * event-driven render): active threads and pending outcomes, visible open trees,
 * every deferral card, then the session-status sweep.
 */
export function processSlackRenderV2(): Promise<void> {
  if (!isSlackRenderV2Enabled()) return Promise.resolve();
  return runExclusive("reconcile", reconcileAllThreads);
}

async function reconcileAllThreads(): Promise<void> {
  // A bounded page does not cover queued events; leave them for the dirty flush.
  const context = await beginRenderPass();
  const threads = await getSlackProcessingThreads(
    context.delegationEnabled,
    isSlackTaskTreeEnabled(),
    context.outcomeWindow,
  );
  for (const thread of threads) {
    if ((await processSlackThread(thread, context)) === "stop") return;
    await yieldToEventLoop();
  }

  await refreshResolvedDeferralCards();
  await yieldToEventLoop();
  await context.statusTick.finish();
}

async function renderDirtyThreads(): Promise<void> {
  const taskIds = [...dirtyTaskIds];
  dirtyTaskIds.clear();
  const threads = new Map(dirtyThreads);
  dirtyThreads.clear();
  const touched = await getSlackThreadsOfTasks(taskIds);
  for (const thread of touched.threads) {
    threads.set(`${thread.channelId}\u0000${thread.threadTs}`, thread);
  }
  if (threads.size === 0 && !touched.wakeTouched) return;
  const context = await beginRenderPass();

  for (const thread of threads.values()) {
    if (!isSlackRenderV2Enabled()) return;
    const result = await processSlackThread(thread, context);
    if (result === "stop") return;
    if (result === "open") {
      markSlackThreadDirty(thread.channelId, thread.threadTs, DIRTY_REVISIT_MS);
    }
    await yieldToEventLoop();
  }

  // A settled wake-up can resolve a ⏳ card in a thread it does not belong to.
  if (touched.wakeTouched) await refreshResolvedDeferralCards();
}

export function _resetSlackRenderV2ForTests(): void {
  for (const timer of pendingTreeUpdates.values()) clearTimeout(timer);
  pendingTreeUpdates.clear();
  treeCreationPromises.clear();
  lastTreeText.clear();
  lastTreeUpdateAt.clear();
  treeUpdateTails.clear();
  cachedTeamId = undefined;
  outcomeDeliveryNextAttemptAt.clear();
  outcomeReservedWithoutAttempt.clear();
  answeredWakeReactionsSettled.clear();
  inertOldTasks.clear();
  dirtyTaskIds.clear();
  dirtyThreads.clear();
  renderInFlight = null;
  stopSlackRenderV2Events();
  _resetSlackSessionStatusForTests();
}

/**
 * Exercises the real noteOutcomeDeliveryFailure — the natural triggers for
 * its pre-reservation branch (a DB read throwing before streamOutcomeCard's
 * own reservation) aren't practical to reproduce end-to-end in tests.
 */
export const _noteOutcomeDeliveryFailureForTests = (
  task: AgentTask,
  error: unknown,
): Promise<void> => noteOutcomeDeliveryFailure(task, error, undefined);
