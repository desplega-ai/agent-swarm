import type { InboxItem } from "@/api/types";
import {
  messageWithCitations,
  readStoredStrings,
  useComposerCitations,
} from "./composer-citations";
import {
  composerDraftStorageKey,
  composerDrafts,
  composerPicksKey,
  useComposerDraft,
} from "./composer-drafts";
import { needOf } from "./inbox-names";

/** The text, the quotes, and the people picked in the text. */
const keysOf = (root: string) =>
  [`session:${root}`, `session-citations:${root}`, composerPicksKey(`session:${root}`)].map(
    composerDraftStorageKey,
  );

/** The unsent text and quotes of a session. The inbox and the composer of the session share them. */
export function useSessionDraft(root: string) {
  const { text, setText } = useComposerDraft(`session:${root}`);
  const citations = useComposerCitations(root);
  return { text, setText, citations, draft: messageWithCitations(text, citations) };
}

/** The same as one message, for code outside of a component. Empty when nothing waits. */
export function draftOf(root: string): string {
  const [text = "", quotes = ""] = keysOf(root).map((key) => composerDrafts.get(key));
  return messageWithCitations(text, { quotes: readStoredStrings(quotes) });
}

/** In the place of all of it. */
export function setDraft(root: string, message: string) {
  for (const key of keysOf(root)) composerDrafts.set(key, "");
  composerDrafts.set(keysOf(root)[0]!, message);
}

const rootsOf = (item: InboxItem) =>
  item.seeds.flatMap((seed) => /^task:(.+)/.exec(seed)?.[1] ?? []);

/** The session of an item to write to: the one with something not sent, else the newest one. */
export function writesTo(item: InboxItem) {
  const roots = rootsOf(item);
  return roots.find(draftOf) ?? roots[0];
}

/** The card of a result and of a failure has a box for a message. */
export const takesMessage = ({ lane }: InboxItem) => lane === "review" || lane === "problem";

/** A session of it has a message that is not sent. On a question, that is another matter. */
export const hasMessage = (item: InboxItem) =>
  needOf(item) !== "blocking" && rootsOf(item).some(draftOf);
