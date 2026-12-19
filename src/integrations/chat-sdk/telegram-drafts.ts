import { getAgentById, getTaskById } from "@/be/db";
import { chatThreadOfContextKey } from "@/tasks/context-key";
import { TERMINAL_TASK_STATUSES } from "@/types";
import { isEnvFlagEnabled } from "@/utils/env-flag";
import { stripInvalidTaskCitations } from "@/utils/task-citations";
import { workflowEventBus } from "@/workflows/event-bus";
import { trackBackground } from "./background";
import { errorMessage } from "./logger";
import { formatChatTaskTag } from "./relay";
import { getChatInstance } from "./runtime";
import { telegramTaskTagEnabled } from "./telegram-settings";
import { getChatSdkTestHooks } from "./test-hooks";

/**
 * Live progress previews in Telegram private chats, as native message drafts
 * (Bot API `sendMessageDraft`). A draft is never a message: the relay's final
 * post replaces it, so the answer itself is unchanged. Off by default.
 */
export const TELEGRAM_NATIVE_STREAMING_FLAG = "TELEGRAM_NATIVE_STREAMING_ENABLED";

export function isTelegramNativeStreamingEnabled(): boolean {
  return isEnvFlagEnabled(TELEGRAM_NATIVE_STREAMING_FLAG, false);
}

/** Telegram drops a draft 30 s after its last update, so renew it before that. */
const DRAFT_RENEW_MS = 20_000;
/** At most one draft update per chat this often, under Telegram's per-chat rate limit. */
const DRAFT_MIN_INTERVAL_MS = 1_500;
/** Stop renewing when the task has stored no progress for this long. */
const DRAFT_IDLE_MAX_MS = 15 * 60 * 1000;
/** Telegram's text limit. */
const TELEGRAM_TEXT_LIMIT = 4096;

/** The two calls `SwarmTelegramAdapter` (adapters.ts) adds or exposes. */
interface DraftAdapter {
  isDM(threadId: string): boolean;
  sendMessageDraft(threadId: string, draftId: number, text: string): Promise<void>;
}

interface ThreadDraft {
  taskId: string;
  draftId: number;
  text: string;
  progressAt: number;
  timer?: ReturnType<typeof setTimeout>;
  /** The draft of another task this one replaced in the thread: it shows again if this task's draft stops first. */
  behind?: ThreadDraft;
}

/** A progress read or draft call in flight for a task. A terminal event marks it ended. */
interface PendingWork {
  taskId: string;
  ended: boolean;
}

/** One draft per chat thread (a private chat, or one of its topics): the latest progress of a task in it. */
const drafts = new Map<string, ThreadDraft>();
/**
 * Last draft call per chat. Kept after a thread's draft ends, so the next task
 * or another topic of the same chat waits out the cooldown. Entries older than
 * the cooldown are dropped on the next call.
 */
const chatSentAt = new Map<string, number>();
/** Tasks whose draft call failed: no more drafts for them; the final answer still posts. */
const failedTasks = new Set<string>();
const pendingWork = new Set<PendingWork>();
/** The newest progress read per task: an older read still pending when it starts draws nothing. */
const latestReads = new Map<string, PendingWork>();

function draftAdapter(): DraftAdapter | undefined {
  const adapter = getChatInstance("telegram")?.getAdapter("telegram") as
    | Partial<DraftAdapter>
    | undefined;
  return typeof adapter?.sendMessageDraft === "function" && typeof adapter.isDM === "function"
    ? (adapter as DraftAdapter)
    : undefined;
}

function minIntervalMs(): number {
  return getChatSdkTestHooks().draftMinIntervalMs ?? DRAFT_MIN_INTERVAL_MS;
}

/** The chat a thread belongs to: `telegram:<chat>[:<topic>]` or `telegram:biz:<conn>:<chat>`. */
function chatKeyOf(threadId: string): string {
  const parts = threadId.split(":");
  return parts[1] === "biz" ? parts.slice(1, 4).join(":") : (parts[1] ?? threadId);
}

function cooldownLeft(chatKey: string, now: number): number {
  return Math.max(0, (chatSentAt.get(chatKey) ?? 0) + minIntervalMs() - now);
}

function markChatSent(chatKey: string, now: number): void {
  const cooldown = minIntervalMs();
  for (const [key, at] of chatSentAt) {
    if (now - at >= cooldown) chatSentAt.delete(key);
  }
  chatSentAt.set(chatKey, now);
}

function beginWork(taskId: string): PendingWork {
  const work = { taskId, ended: false };
  pendingWork.add(work);
  return work;
}

/** Clear a thread's draft and the drafts it replaced. Only the current draft has a timer. */
function clearThread(threadId: string): void {
  const draft = drafts.get(threadId);
  if (draft?.timer) clearTimeout(draft.timer);
  drafts.delete(threadId);
}

/** A thread's draft chain without `taskId`'s entries. */
function withoutTask(draft: ThreadDraft | undefined, taskId: string): ThreadDraft | undefined {
  if (!draft) return undefined;
  if (draft.taskId === taskId) return withoutTask(draft.behind, taskId);
  draft.behind = withoutTask(draft.behind, taskId);
  return draft;
}

/**
 * Stop a task's drafts in a thread, queued or current. The draft of another
 * task it replaced takes its place, after the chat's cooldown.
 */
function dropTask(threadId: string, taskId: string): void {
  const current = drafts.get(threadId);
  if (!current) return;
  const next = withoutTask(current, taskId);
  if (next === current) return;
  if (current.timer) clearTimeout(current.timer);
  current.timer = undefined;
  if (!next) {
    drafts.delete(threadId);
    return;
  }
  drafts.set(threadId, next);
  schedule(threadId, next, cooldownLeft(chatKeyOf(threadId), Date.now()));
}

function dropTaskEverywhere(taskId: string): void {
  for (const threadId of [...drafts.keys()]) dropTask(threadId, taskId);
}

/** Another thread of the same chat sent within the cooldown: retry after it and return true. */
function deferForCooldown(threadId: string, draft: ThreadDraft): boolean {
  const wait = cooldownLeft(chatKeyOf(threadId), Date.now());
  if (wait > 0) schedule(threadId, draft, wait);
  return wait > 0;
}

function schedule(threadId: string, draft: ThreadDraft, delayMs: number): void {
  if (draft.timer) clearTimeout(draft.timer);
  draft.timer = setTimeout(
    () => trackBackground(sendDraft(threadId, draft), { optional: true }),
    delayMs,
  );
  draft.timer.unref();
}

async function sendDraft(threadId: string, draft: ThreadDraft): Promise<void> {
  if (drafts.get(threadId) !== draft) return;
  draft.timer = undefined;
  const adapter = draftAdapter();
  if (!adapter || !isTelegramNativeStreamingEnabled()) {
    clearThread(threadId);
    return;
  }
  if (Date.now() - draft.progressAt >= DRAFT_IDLE_MAX_MS) {
    dropTask(threadId, draft.taskId);
    return;
  }
  if (deferForCooldown(threadId, draft)) return;
  // A newer task in this thread replaces `drafts`' entry, never this one.
  const { taskId, draftId } = draft;
  const work = beginWork(taskId);
  try {
    // Backstop for a task that left in_progress without a terminal event (a pause, for one).
    const task = await getTaskById(taskId).catch(() => null);
    // While the read was pending, a terminal event, a newer draft or a failed call may have come.
    if (work.ended || drafts.get(threadId) !== draft) return;
    if (task?.status !== "in_progress") {
      dropTask(threadId, taskId);
      return;
    }
    // Another thread of the chat may have sent during the read too.
    if (deferForCooldown(threadId, draft)) return;
    // This call sends the latest text: a progress that came during the read needs no own call.
    if (draft.timer) clearTimeout(draft.timer);
    draft.timer = undefined;
    // Recorded right before the call, with no await in between, so no other thread of the chat
    // can pass its own cooldown check until the next interval.
    markChatSent(chatKeyOf(threadId), Date.now());
    try {
      await adapter.sendMessageDraft(threadId, draftId, draft.text);
    } catch (error) {
      // A task that ended during the call needs no entry: the terminal event already cleared it.
      if (!work.ended) {
        failedTasks.add(taskId);
        // Its queued drafts go too; a draft of another task it replaced shows again.
        dropTaskEverywhere(taskId);
      }
      console.warn(
        `[chat-sdk] Telegram draft for task ${taskId} failed, final answer only: ${errorMessage(error)}`,
      );
      return;
    }
  } finally {
    pendingWork.delete(work);
  }
  // A newer progress may have replaced this draft, or rescheduled it, while the call was in flight.
  if (!work.ended && drafts.get(threadId) === draft && !draft.timer) {
    schedule(threadId, draft, getChatSdkTestHooks().draftRenewMs ?? DRAFT_RENEW_MS);
  }
}

/**
 * Show a task's stored progress as the draft of its Telegram private chat.
 * Group chats, other adapters, a failed draft, or the flag off: nothing, and
 * the relay posts the final answer as before.
 */
export async function streamTaskProgressDraft(data: unknown): Promise<void> {
  const { taskId, progress } = data as { taskId?: string; progress?: string };
  if (!taskId || !progress?.trim() || failedTasks.has(taskId)) return;
  if (!isTelegramNativeStreamingEnabled()) return;
  // A terminal event while these reads are pending marks `read` ended: it then draws nothing.
  const read = beginWork(taskId);
  latestReads.set(taskId, read);
  let superseded = false;
  let task: Awaited<ReturnType<typeof getTaskById>>;
  let agentName: string | undefined;
  try {
    task = await getTaskById(taskId);
    if (!task || task.status !== "in_progress") return;
    agentName = task.agentId ? (await getAgentById(task.agentId))?.name : undefined;
  } finally {
    pendingWork.delete(read);
    // A newer progress of the task started its read meanwhile: its text wins, even if it lands first.
    superseded = latestReads.get(taskId) !== read;
    if (!superseded) latestReads.delete(taskId);
  }
  if (read.ended || superseded || failedTasks.has(taskId)) return;
  const target = chatThreadOfContextKey(task.contextKey);
  if (target?.adapter !== "telegram") return;
  const adapter = draftAdapter();
  if (!adapter?.isDM(target.threadId)) return;

  // The same setting that drops the tag from the final answer drops it here.
  const tag = telegramTaskTagEnabled() ? `${formatChatTaskTag(task, agentName)}\n` : "";
  // A draft is a passing preview: drop `[citation:N]` markers, the final answer links them.
  const text = `${tag}${stripInvalidTaskCitations(progress.trim(), [])}`.slice(
    0,
    TELEGRAM_TEXT_LIMIT,
  );
  const now = Date.now();
  const previous = drafts.get(target.threadId);
  let draft: ThreadDraft;
  if (previous?.taskId === taskId) {
    draft = Object.assign(previous, { text, progressAt: now });
  } else {
    // A new task in the thread gets its own entry, so a call still in flight for
    // the previous task can only clear or fail that task's draft. The previous
    // draft waits behind it, in case this task's draft stops first.
    if (previous?.timer) clearTimeout(previous.timer);
    if (previous) previous.timer = undefined;
    draft = {
      taskId,
      // Non-zero; the same id animates the change from one update to the next.
      draftId: previous?.draftId ?? 1 + Math.floor(Math.random() * 2_147_483_646),
      text,
      progressAt: now,
      behind: withoutTask(previous, taskId),
    };
    drafts.set(target.threadId, draft);
  }
  schedule(target.threadId, draft, cooldownLeft(chatKeyOf(target.threadId), now));
}

/** A finished task stops its pending reads and calls and its draft; the relay's post replaces it. */
function onTaskTerminal(data: unknown): void {
  const { taskId } = data as { taskId?: string };
  if (!taskId) return;
  failedTasks.delete(taskId);
  for (const work of pendingWork) {
    if (work.taskId === taskId) work.ended = true;
  }
  dropTaskEverywhere(taskId);
}

function onTaskProgress(data: unknown): void {
  trackBackground(streamTaskProgressDraft(data), { optional: true });
}

/** One event per terminal status, skipped and superseded included (each emits `task.<status>`). */
const TERMINAL_EVENTS = TERMINAL_TASK_STATUSES.map((status) => `task.${status}`);

/** Subscribe to task progress. Idempotent. */
export function startTelegramDraftStreaming(): void {
  stopTelegramDraftStreaming();
  workflowEventBus.on("task.progress", onTaskProgress);
  for (const event of TERMINAL_EVENTS) workflowEventBus.on(event, onTaskTerminal);
}

export function stopTelegramDraftStreaming(): void {
  workflowEventBus.off("task.progress", onTaskProgress);
  for (const event of TERMINAL_EVENTS) workflowEventBus.off(event, onTaskTerminal);
  for (const threadId of [...drafts.keys()]) clearThread(threadId);
  for (const work of pendingWork) work.ended = true;
  pendingWork.clear();
  latestReads.clear();
  chatSentAt.clear();
  failedTasks.clear();
}
