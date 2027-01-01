/**
 * Messages that go out from the inbox, one for each session. Each is saved with its key and its whole
 * body until the server answers. So a page that closes and a lost answer give one task, and not two.
 */

import { api } from "@/api/client";
import { browserStorage, readDraft, writeDraft } from "./comb/drafts";
import { composerDraftStorageKey } from "./composer-drafts";
import { addComposerPicks } from "./composer-people";
import { getConfig } from "./config";
import { dashboardUserIdFor } from "./dashboard-user";
import { draftOf, setDraft } from "./session-draft";

export const NOT_SENT = "Not sent. The session has your text.";

interface Message {
  key: string;
  body: {
    task: string;
    parentTaskId: string;
    requestedByUserId: string;
    /** People named in the text: they get edit access. */
    shareWithUserIds?: string[];
    source: "ui";
  };
  /** The time of the result that it answers. */
  at: string;
  /** The person knows that it failed, and only they send it again. */
  failed?: boolean;
}

const keyOf = (userId: string) => composerDraftStorageKey(`inbox-messages:${userId}`);

const read = (userId: string): Record<string, Message> =>
  JSON.parse(readDraft(browserStorage(), keyOf(userId), Date.now()) || "{}");

function save(userId: string, root: string, message?: Message) {
  const all = JSON.stringify({ ...read(userId), [root]: message });
  writeDraft(browserStorage(), keyOf(userId), all, Date.now());
}

/** The draft of the session has the message again. */
function putBack(root: string, { task, shareWithUserIds }: Message["body"]) {
  if (!draftOf(root).includes(task)) setDraft(root, `${task}\n\n${draftOf(root)}`.trim());
  addComposerPicks(`session:${root}`, shareWithUserIds);
}

/** The swarm and the person that a call goes out for. Both can change before it does. */
export const senderNow = () => JSON.stringify([getConfig(), dashboardUserIdFor(getConfig())]);

/** The answer of the swarm got lost, or a proxy answered: the task can be there. */
const isLost = (error: unknown) =>
  error instanceof TypeError || ((error as { status?: number }).status ?? 0) >= 500;

/** The same text again has the key and the body of its first try: that one can be there already. */
export async function sendMessage(sender: string, root: string, next: Message) {
  const { task, requestedByUserId: userId } = next.body;
  const isHere = () => senderNow() === sender;
  if (!isHere()) throw new Error(NOT_SENT);
  const before = read(userId)[root];
  const { key, body } = before?.body.task === task ? before : next;
  save(userId, root, { ...next, key, body });
  // The composer of the session must not show a text that is on its way.
  if (draftOf(root) === task) setDraft(root, "");
  const send = () => api.createTask(body, { idempotencyKey: key, lasting: true });
  try {
    const { createdAt } = await send().catch(async (error) => {
      if (!isLost(error)) throw error;
      // A page that closes stops here.
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      if (!isHere()) throw error;
      return send();
    });
    if (isHere()) save(userId, root);
    if (createdAt < next.at) return "The agent has this message already.";
  } catch (error) {
    if (!isHere()) throw new Error("Not sent yet. It goes out when you open this inbox again.");
    save(userId, root, { ...next, key, body, failed: true });
    putBack(root, body);
    throw error;
  }
}

/** The person took the text of a failed message away: the same words are a new message now. */
export function forgetFailed(userId: string, root: string) {
  if (read(userId)[root]?.failed && !draftOf(root)) save(userId, root);
}

async function resume(userId: string, root: string, message: Message) {
  const sender = senderNow();
  const session = await api.getSession(root, "core").catch(() => null);
  // The person wrote the next one in the meantime, or left.
  if (senderNow() !== sender || read(userId)[root]?.key !== message.key) return;
  const later = session?.chain.filter(({ createdAt }) => createdAt > message.at) ?? [];
  const isThere = later.some(({ task }) => task === message.body.task);
  // The session went on without it, or nobody knows: it can be wrong now, and the person decides.
  if (!session || (later.length > 0 && !isThere)) {
    // Without an answer, it can be there: the same text keeps its key.
    save(userId, root, session ? undefined : { ...message, failed: true });
    putBack(root, message.body);
    throw new Error(NOT_SENT);
  }
  return sendMessage(sender, root, message);
}

/** Sends what an earlier page left on its way. */
export function resumeMessages(userId: string) {
  return Object.entries(read(userId)).flatMap(([root, message]) => {
    if (!message.failed) return resume(userId, root, message);
    forgetFailed(userId, root);
    return [];
  });
}
