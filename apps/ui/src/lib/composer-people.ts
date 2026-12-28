import { useCallback, useMemo } from "react";
import { useVersionGate } from "@/api/hooks/use-feature-gate";
import type { SessionDetailResponse } from "@/api/types";
import { useCurrentUser } from "@/contexts/current-user-context";
import { readStoredStrings } from "./composer-citations";
import {
  composerDraftStorageKey,
  composerDrafts,
  composerPicksKey,
  useComposerDraft,
} from "./composer-drafts";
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

/** Adds picks to a draft: one from the list, or those of a failed send whose text comes back. */
export function addComposerPicks(draftKey: string, userIds: readonly string[] = []) {
  if (userIds.length === 0) return;
  const key = composerDraftStorageKey(composerPicksKey(draftKey));
  const picked = readStoredStrings(composerDrafts.get(key));
  composerDrafts.set(key, JSON.stringify([...new Set([...picked, ...userIds])]));
}

/** What a mention needs to know of a session. Undefined while it loads, and on older servers. */
export function useMentionSession(detail: SessionDetailResponse | undefined) {
  const { owner, shares } = detail ?? {};
  const scheduled = !!detail?.root.scheduleId;
  return useMemo((): MentionSession | undefined => {
    if (!shares) return undefined;
    // Everyone can read a scheduled session, with no share saying so.
    const everyone = scheduled && shares.everyone === "none" ? "read" : shares.everyone;
    return { ownerId: owner?.id ?? null, shares: { ...shares, everyone } };
  }, [owner?.id, shares, scheduled]);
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
  const { text: stored, clear } = useComposerDraft(draftKey && composerPicksKey(draftKey));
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
