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

/** The session of an item to write to: the one with something not sent, else the newest one. */
export function writesTo(item: InboxItem) {
  const roots = item.seeds.flatMap((seed) => /^task:(.+)/.exec(seed)?.[1] ?? []);
  return roots.find(draftOf) ?? roots[0];
}
