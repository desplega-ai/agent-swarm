/**
 * What a finished result needs from the person. A small model reads each result once, when its task
 * ends. No key, an error or a lost entry only means that the item looks as it does without this.
 */
import { sweepExpiredKv, upsertKv } from "../be/db";
import { isStartedByPerson } from "../be/db/session-visibility";
import { getTaskById } from "../be/db/tasks/read";
import { getSessionRoot } from "../be/session-shares";
import { getStorage } from "../be/storage";
import { getApiKey } from "../utils/api-key";
import { getScriptApiBaseUrl } from "../utils/constants";
import { isEnvFlagEnabled, isNewInboxEnabled } from "../utils/env-flag";
import { generateInboxAsk, type InboxAsk } from "../utils/internal-ai/inbox-ask";
import { TASK_TITLE_TIMEOUT_MS } from "../utils/internal-ai/task-title";
import { scrubSecrets } from "../utils/secret-scrubber";
import { workflowEventBus } from "../workflows/event-bus";
import { publishInboxChanged } from "./realtime";

/**
 * Generic key-value reads and writes are refused: an ask can be from a session that only some people
 * may read. `db-query` shows it, like the result itself. The key is the task.
 */
const NAMESPACE = "inbox-ask";
const KEEP_MS = 30 * 86_400_000;
/** Results read at once. More of them wait. */
const CONCURRENCY = 3;
const TITLE_CHARS = 200;

/** Read at each use, so a change on the Configuration page works without a restart. */
const isOn = () => isNewInboxEnabled() && isEnvFlagEnabled("INBOX_ASK_ENABLED", true);

/** The stored asks of these tasks, by the id of the task. None while it is off. */
export async function asksOf(taskIds: string[]): Promise<ReadonlyMap<string, InboxAsk>> {
  if (taskIds.length === 0 || !isOn()) return new Map();
  const { sessions } = getStorage().repos;
  const rows = await sessions.listLiveKvValues(NAMESPACE, taskIds, Date.now());
  return new Map(rows.map(({ key, value }) => [key, JSON.parse(value) as InboxAsk]));
}

export function startInboxAsks(): () => void {
  const queue: string[] = [];
  let active = 0;
  const pump = () => {
    while (active < CONCURRENCY && queue.length > 0) {
      active++;
      void readResult(queue.shift()!)
        .catch((error) => console.error("[inbox-ask] Failed:", scrubSecrets(String(error))))
        .finally(() => {
          active--;
          pump();
        });
    }
  };
  const onCompleted = (data: unknown) => {
    const { taskId, output } = data as { taskId: string; output?: string };
    if (!output?.trim() || !isOn()) return;
    queue.push(taskId);
    pump();
  };
  workflowEventBus.on("task.completed", onCompleted);
  return () => workflowEventBus.off("task.completed", onCompleted);
}

async function readResult(taskId: string): Promise<void> {
  const rootId = (await getSessionRoot(taskId))?.id;
  const [task, root] = await Promise.all([
    getTaskById(taskId),
    rootId ? getTaskById(rootId) : null,
  ]);
  if (!task?.output || !root?.requestedByUserId || !isStartedByPerson(root)) return;
  // The inbox never shows the answer of a follow-up (`listSessionNewestTasks`).
  if (task.source === "system" && task.taskType === "follow-up") return;

  const startedAt = Date.now();
  const result = await generateInboxAsk({
    title: (root.title?.trim() || root.task).slice(0, TITLE_CHARS).toWellFormed(),
    output: task.output,
    apiUrl: getScriptApiBaseUrl(),
    apiKey: getApiKey(),
    signal: AbortSignal.timeout(TASK_TITLE_TIMEOUT_MS),
  });
  const shortId = taskId.slice(0, 8);
  if (!result.ok) {
    console.log(`[inbox-ask] ${shortId}: no answer (${result.reason})`);
    return;
  }
  // Nothing else removes old entries.
  await sweepExpiredKv(NAMESPACE);
  await upsertKv({
    namespace: NAMESPACE,
    key: taskId,
    value: result.value,
    valueType: "json",
    expiresAt: Date.now() + KEEP_MS,
  });
  // The open pages read the item before the model answered.
  publishInboxChanged();
  // Without the text: it can be from a private session.
  console.log(`[inbox-ask] ${shortId}: via ${result.model} in ${Date.now() - startedAt}ms`);
}
