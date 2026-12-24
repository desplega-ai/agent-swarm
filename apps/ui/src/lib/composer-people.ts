import { useCallback, useMemo } from "react";
import { useVersionGate } from "@/api/hooks/use-feature-gate";
import { useCurrentUser } from "@/contexts/current-user-context";
import { readStoredStrings } from "./composer-citations";
import { composerDraftStorageKey, composerDrafts, useComposerDraft } from "./composer-drafts";
import { mentionedPeople } from "./composer-mentions";
import {
  type MentionSession,
  mentionAccess,
  SESSION_MENTION_SHARE_MIN_VERSION,
} from "./session-sharing";
import { useCan } from "./use-can";

/** The people a composer's message names, and what the send does for them. */
export interface ComposerPeople {
  /** A pick in the "@" list. Only a pick can share: a pasted or seeded link never does. */
  pick: (userId: string) => void;
  /** Sent with the message: these people get edit access. */
  shareWith: string[];
  /** Who will and who won't get access. Null: nothing changes for anyone. */
  notice: string | null;
  clear: () => void;
}

const picksKey = (draftKey: string) => `${draftKey}:people`;

/** Adds picks to a draft: one from the list, or those of a failed send whose text comes back. */
export function addComposerPicks(draftKey: string, userIds: readonly string[] = []) {
  if (userIds.length === 0) return;
  const key = composerDraftStorageKey(picksKey(draftKey));
  const picked = readStoredStrings(composerDrafts.get(key));
  composerDrafts.set(key, JSON.stringify([...new Set([...picked, ...userIds])]));
}

/**
 * Undefined where a message cannot name people: no session (or it still
 * loads), or a server that would drop `shareWithUserIds` without an error.
 */
export function useComposerPeople(
  draftKey: string | undefined,
  text: string,
  session: MentionSession | undefined,
): ComposerPeople | undefined {
  const supported = useVersionGate()(SESSION_MENTION_SHARE_MIN_VERSION);
  const mayShare = useCan("session.share");
  const { userId } = useCurrentUser();
  const { text: stored, clear } = useComposerDraft(draftKey && picksKey(draftKey));
  const pick = useCallback(
    (id: string) => {
      if (draftKey) addComposerPicks(draftKey, [id]);
    },
    [draftKey],
  );
  return useMemo(() => {
    if (!supported || !draftKey || !session) return undefined;
    const access = mentionAccess({
      people: mentionedPeople(text),
      picked: readStoredStrings(stored),
      session,
      viewerId: userId ?? null,
      mayShare,
    });
    return { ...access, pick, clear };
  }, [supported, draftKey, session, text, stored, userId, mayShare, pick, clear]);
}
