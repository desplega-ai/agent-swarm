import { getAgentById, getTaskById } from "@/be/db";
import { chatThreadOfContextKey } from "@/tasks/context-key";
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
  sentAt: number;
  timer?: ReturnType<typeof setTimeout>;
}

/** One draft per chat thread: the latest progress of any task in it. */
const drafts = new Map<string, ThreadDraft>();
/** Tasks whose draft call failed: no more drafts for them; the final answer still posts. */
const failedTasks = new Set<string>();

function draftAdapter(): DraftAdapter | undefined {
  const adapter = getChatInstance("telegram")?.getAdapter("telegram") as
    | Partial<DraftAdapter>
    | undefined;
  return typeof adapter?.sendMessageDraft === "function" && typeof adapter.isDM === "function"
    ? (adapter as DraftAdapter)
    : undefined;
}

function clearDraft(threadId: string): void {
  const draft = drafts.get(threadId);
  if (draft?.timer) clearTimeout(draft.timer);
  drafts.delete(threadId);
}

function schedule(threadId: string, draft: ThreadDraft, delayMs: number): void {
  if (draft.timer) clearTimeout(draft.timer);
  draft.timer = setTimeout(() => trackBackground(sendDraft(threadId), { optional: true }), delayMs);
  draft.timer.unref();
}

async function sendDraft(threadId: string): Promise<void> {
  const draft = drafts.get(threadId);
  if (!draft) return;
  draft.timer = undefined;
  const adapter = draftAdapter();
  if (
    !adapter ||
    !isTelegramNativeStreamingEnabled() ||
    Date.now() - draft.progressAt >= DRAFT_IDLE_MAX_MS
  ) {
    clearDraft(threadId);
    return;
  }
  // Set before the call, so a progress arriving while it is in flight waits its turn.
  draft.sentAt = Date.now();
  try {
    await adapter.sendMessageDraft(threadId, draft.draftId, draft.text);
  } catch (error) {
    failedTasks.add(draft.taskId);
    if (drafts.get(threadId) === draft) clearDraft(threadId);
    console.warn(
      `[chat-sdk] Telegram draft for task ${draft.taskId} failed, final answer only: ${errorMessage(error)}`,
    );
    return;
  }
  // A newer progress may have replaced this draft while the call was in flight.
  if (drafts.get(threadId) === draft && !draft.timer) {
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
  const task = await getTaskById(taskId);
  if (!task || task.status !== "in_progress") return;
  const target = chatThreadOfContextKey(task.contextKey);
  if (target?.adapter !== "telegram") return;
  const adapter = draftAdapter();
  if (!adapter?.isDM(target.threadId)) return;

  const agent = task.agentId ? await getAgentById(task.agentId) : null;
  const text = `${formatChatTaskTag(task, agent?.name)}\n${progress.trim()}`.slice(
    0,
    TELEGRAM_TEXT_LIMIT,
  );
  const now = Date.now();
  const previous = drafts.get(target.threadId);
  const draft: ThreadDraft = previous ?? {
    taskId,
    // Non-zero; the same id animates the change from one update to the next.
    draftId: 1 + Math.floor(Math.random() * 2_147_483_646),
    text,
    progressAt: now,
    sentAt: 0,
  };
  Object.assign(draft, { taskId, text, progressAt: now });
  drafts.set(target.threadId, draft);
  const minIntervalMs = getChatSdkTestHooks().draftMinIntervalMs ?? DRAFT_MIN_INTERVAL_MS;
  schedule(target.threadId, draft, Math.max(0, draft.sentAt + minIntervalMs - now));
}

/** A finished task stops renewing its draft; the relay's post replaces it. */
function onTaskTerminal(data: unknown): void {
  const { taskId } = data as { taskId?: string };
  if (!taskId) return;
  failedTasks.delete(taskId);
  for (const [threadId, draft] of drafts) {
    if (draft.taskId === taskId) clearDraft(threadId);
  }
}

function onTaskProgress(data: unknown): void {
  trackBackground(streamTaskProgressDraft(data), { optional: true });
}

const TERMINAL_EVENTS = ["task.completed", "task.failed", "task.cancelled"] as const;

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
  failedTasks.clear();
}
