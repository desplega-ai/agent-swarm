import { getAgentById, getTaskById } from "@/be/db";
import { chatThreadOfContextKey } from "@/tasks/context-key";
import { TERMINAL_TASK_STATUSES } from "@/types";
import { isEnvFlagEnabled } from "@/utils/env-flag";
import { workflowEventBus } from "@/workflows/event-bus";
import { trackBackground } from "./background";
import { errorMessage } from "./logger";
import { formatChatTaskTag } from "./relay";
import { getChatInstance } from "./runtime";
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

/** Clear a thread's draft; with `only`, just when that draft is still the current one. */
function clearDraft(threadId: string, only?: ThreadDraft): void {
  const draft = drafts.get(threadId);
  if (!draft || (only && draft !== only)) return;
  if (draft.timer) clearTimeout(draft.timer);
  drafts.delete(threadId);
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
  const now = Date.now();
  if (
    !adapter ||
    !isTelegramNativeStreamingEnabled() ||
    now - draft.progressAt >= DRAFT_IDLE_MAX_MS
  ) {
    clearDraft(threadId, draft);
    return;
  }
  // Another thread of the same chat sent first: wait out the chat's cooldown.
  const chatKey = chatKeyOf(threadId);
  const wait = cooldownLeft(chatKey, now);
  if (wait > 0) {
    schedule(threadId, draft, wait);
    return;
  }
  // Set before any await, so a progress arriving while this call is in flight waits its turn.
  markChatSent(chatKey, now);
  // Taken before the awaits: a newer task in this thread replaces `drafts`' entry, never this one.
  const { taskId, draftId, text } = draft;
  const work = beginWork(taskId);
  try {
    // Backstop for a task that left in_progress without a terminal event (a pause, for one).
    const task = await getTaskById(taskId).catch(() => null);
    if (work.ended || task?.status !== "in_progress") {
      clearDraft(threadId, draft);
      return;
    }
    try {
      await adapter.sendMessageDraft(threadId, draftId, text);
    } catch (error) {
      // A task that ended during the call needs no entry: the terminal event already cleared it.
      if (!work.ended) failedTasks.add(taskId);
      clearDraft(threadId, draft);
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
  let task: Awaited<ReturnType<typeof getTaskById>>;
  let agentName: string | undefined;
  try {
    task = await getTaskById(taskId);
    if (!task || task.status !== "in_progress") return;
    agentName = task.agentId ? (await getAgentById(task.agentId))?.name : undefined;
  } finally {
    pendingWork.delete(read);
  }
  if (read.ended || failedTasks.has(taskId)) return;
  const target = chatThreadOfContextKey(task.contextKey);
  if (target?.adapter !== "telegram") return;
  const adapter = draftAdapter();
  if (!adapter?.isDM(target.threadId)) return;

  const text = `${formatChatTaskTag(task, agentName)}\n${progress.trim()}`.slice(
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
    // the previous task can only clear or fail that task's draft.
    if (previous?.timer) clearTimeout(previous.timer);
    draft = {
      taskId,
      // Non-zero; the same id animates the change from one update to the next.
      draftId: previous?.draftId ?? 1 + Math.floor(Math.random() * 2_147_483_646),
      text,
      progressAt: now,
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
  for (const [threadId, draft] of drafts) {
    if (draft.taskId === taskId) clearDraft(threadId);
  }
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
  for (const threadId of [...drafts.keys()]) clearDraft(threadId);
  for (const work of pendingWork) work.ended = true;
  pendingWork.clear();
  chatSentAt.clear();
  failedTasks.clear();
}

/** State sizes, for tests that check nothing outlives its task. */
export function telegramDraftStateSizes(): {
  drafts: number;
  failedTasks: number;
  pending: number;
} {
  return { drafts: drafts.size, failedTasks: failedTasks.size, pending: pendingWork.size };
}
