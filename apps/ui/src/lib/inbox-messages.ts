/** Messages that go out from the inbox. */

import { api } from "@/api/client";
import { composerDraftStorageKey, composerDrafts } from "./composer-drafts";
import { addComposerPicks } from "./composer-people";
import { getConfig } from "./config";
import { dashboardUserIdFor } from "./dashboard-user";
import { draftOf, setDraft } from "./session-draft";

export const NOT_SENT = "Not sent. The session has your text.";

interface Message {
  task: string;
  parentTaskId: string;
  requestedByUserId: string;
  /** People named in the text: they get edit access. */
  shareWithUserIds?: string[];
  source: "ui";
}

/** The swarm and the person that a call goes out for. Both can change before it does. */
export const senderNow = () => JSON.stringify([getConfig(), dashboardUserIdFor(getConfig())]);

export async function sendMessage(sender: string, root: string, body: Message) {
  if (senderNow() !== sender) throw new Error(NOT_SENT);
  const { task } = body;
  // The swarm can change before the answer comes: the text goes back to this one.
  const key = composerDraftStorageKey(`session:${root}`);
  // The composer of the session must not show a text that is on its way.
  if (draftOf(root) === task) setDraft(root, "");
  try {
    await api.createTask(body, { lasting: true });
  } catch (error) {
    const text = composerDrafts.get(key);
    if (!text.includes(task)) composerDrafts.set(key, `${task}\n\n${text}`.trim());
    if (senderNow() === sender) addComposerPicks(`session:${root}`, body.shareWithUserIds);
    throw error;
  }
}
