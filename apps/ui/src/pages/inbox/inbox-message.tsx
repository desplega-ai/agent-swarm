/** Write to the agent from the card. The session shows the same text and quotes. */

import { useQueryClient } from "@tanstack/react-query";
import { useIsPresent } from "motion/react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { toast } from "sonner";
import { useAgents } from "@/api/hooks/use-agents";
import { sessionDetailKey, useSession } from "@/api/hooks/use-sessions";
import type { InboxItem, SessionDetailResponse } from "@/api/types";
import { CiteOutcomeSelection } from "@/components/sessions/cite-outcome-selection";
import { ComposerDock } from "@/components/sessions/composer-dock";
import { KeyHint } from "@/components/shared/questions/keyboard";
import { Button } from "@/components/ui/button";
import { useStableHandler } from "@/hooks/use-stable-handler";
import { OPEN_OVERLAY, overlayBlocks } from "@/lib/approval-shortcuts";
import { useComposerPeople, useMentionSession } from "@/lib/composer-people";
import { forgetFailed, senderNow, sendMessage } from "@/lib/inbox-messages";
import { draftOf, useSessionDraft } from "@/lib/session-draft";
import { isReadOnlyAccess } from "@/lib/session-sharing";
import { sessionComposerTarget } from "@/lib/task-steer";
import { randomUUID } from "@/lib/uuid";
import { useOpenThing } from "./inbox-source";
import type { Act } from "./use-inbox-actions";
import { focusItem } from "./use-inbox-focus";
import { useInboxKeys } from "./use-inbox-keys";

export interface MessageProps {
  item: InboxItem;
  userId: string;
  act: Act;
  /** Says why Done does not take these. */
  onNoDone: (items: InboxItem[]) => void;
  /** The person writes a message, or stops. */
  onWrite: (writes: boolean) => void;
  /** Something is not sent, or nothing any more. */
  onWaits: (waits: boolean) => void;
  /** What happened to the item since then. */
  news?: string;
  /** What the side panel shows of the item. */
  openTab: string | null;
}

/** The box for a message to the session `root`, over the buttons of the card. */
export function MessageAnswer({
  item,
  userId,
  act,
  onNoDone,
  onWrite,
  onWaits,
  news,
  openTab,
  root,
  stage,
  children,
}: MessageProps & {
  root: string;
  /** The scroll area around the card: the text of the card can be cited. */
  stage: HTMLElement | null;
  /** The row of buttons. `send` is there while the person writes, and while something is not sent. */
  children: (buttons: { send: ReactNode; reply: ReactNode }) => ReactNode;
}) {
  const { text, setText, citations, draft } = useSessionDraft(root);
  const [writes, setWrites] = useState(false);
  const box = useRef<HTMLDivElement | null>(null);
  const queryClient = useQueryClient();
  const lead = useAgents().data?.find(({ isLead }) => isLead)?.name ?? "the lead";
  const { data: session } = useSession(writes || draft ? root : undefined, { poll: "background" });
  const people = useComposerPeople(`session:${root}`, text, useMentionSession(session));
  const { open: openSession } = useOpenThing({ kind: "task", ref: root }, { write: true });
  /** Its composer has the same text, and maybe files, which only go out from there. */
  const inSession = openTab === root;
  /** The person writes in the box. With something in it, it also shows without that. */
  const isOn = writes && !inSession;
  const isReadOnly = isReadOnlyAccess(session?.access);
  const waits = draft !== "" && !isReadOnly;
  useEffect(() => onWaits(waits), [waits, onWaits]);
  const setOn = useStableHandler((isOn: boolean) => {
    setWrites(isOn);
    onWrite(isOn);
  });
  // With nothing written, the box does not come back by itself when the session closes.
  const isEmptyThere = inSession && draft === "";
  useEffect(() => {
    if (isEmptyThere) setOn(false);
  }, [isEmptyThere, setOn]);
  const write = () => {
    if (inSession) return openSession();
    forgetFailed(userId, root);
    // A click took the focus a moment ago, and the box did not close yet: it opens again.
    if (isOn) flushSync(() => setWrites(false));
    setOn(true);
  };
  const cite = (quote: string) => {
    write();
    citations.add(quote);
  };
  const leave = () => {
    setOn(false);
    focusItem();
  };
  const isPresent = useIsPresent();
  const send = () => {
    if (inSession) return openSession();
    // The last card keeps the focus on its way out: a second Enter sends nothing more.
    if (isReadOnly || !isPresent) return;
    const [sender, task, shareWithUserIds] = [senderNow(), draftOf(root), people?.shareWith];
    // The parent comes from this read. The one that is here can be from an earlier visit.
    const queryKey = sessionDetailKey(root, userId);
    void queryClient.refetchQueries({ queryKey }, { cancelRefetch: false });
    setOn(false);
    act([item], "Sent", () => {
      const chain = queryClient.getQueryData<SessionDetailResponse>(queryKey)?.chain ?? [];
      const parentTaskId = sessionComposerTarget(chain, root)?.id ?? root;
      const who = { requestedByUserId: userId, shareWithUserIds };
      const body = { task, parentTaskId, ...who, source: "ui" as const };
      return sendMessage(sender, root, { key: randomUUID(), body, at: item.at });
    });
  };
  /** An empty box closes after the click that took the focus: the card gets smaller. */
  const onLeft = () => {
    // A button that is still pressed must not move away.
    if (document.querySelector(":active")) setTimeout(onLeft, 200);
    else if (!box.current || box.current.contains(document.activeElement)) return;
    else if (draftOf(root)) setWrites(false);
    else setOn(false);
  };
  const sayNoDone = waits ? () => onNoDone([item]) : undefined;
  useInboxKeys({ a: waits ? send : undefined, e: sayNoDone, r: write });
  const slack = session?.root.slackThreadTs ? " and the Slack thread" : "";
  // The box still takes letters: without its focus, they would be keys of the page.
  const line = isReadOnly ? `View only. Shared by ${session?.owner?.name ?? "the owner"}.` : news;
  return (
    <>
      {/* The message can wait in another session than the one with this answer. */}
      {stage && isPresent && !isReadOnly && item.id === `task:${root}` ? (
        <CiteOutcomeSelection timeline={stage} onCite={cite} />
      ) : null}
      {(isOn || draft) && !inSession ? (
        <div
          ref={box}
          role="presentation"
          onFocus={() => setOn(true)}
          onBlur={() => setTimeout(onLeft, 200)}
          onKeyDownCapture={(event) => {
            if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
            // The open list of the editor closes first.
            const overlays = [...document.querySelectorAll(OPEN_OVERLAY)];
            if (overlayBlocks(overlays, box.current, event.target)) return;
            event.preventDefault();
            leave();
          }}
        >
          {line ? (
            <p aria-live="polite" className="px-5 pt-3 text-sm text-muted-foreground max-md:px-4">
              {line}
            </p>
          ) : null}
          <ComposerDock
            value={text}
            onChange={setText}
            citations={citations}
            people={people}
            onSubmit={send}
            isPending={false}
            placeholder={isReadOnly ? "" : `Write to ${lead}${slack}…`}
            inputLabel="Your message"
            onAttachmentsChange={() => {
              openSession();
              // Not a line of the page: on a phone, the session covers those.
              toast("Files go in the session. Add it here.", { position: "top-center" });
            }}
            autoFocus={isOn}
            fullWidth
            bare
            className="bg-transparent px-5 pt-3 pb-0 max-md:px-4 max-md:pb-3"
          />
        </div>
      ) : null}
      {children({
        send:
          waits || (isOn && !isReadOnly) ? (
            <>
              {isOn ? (
                <Button size="sm" variant="outline" className="md:hidden" onClick={leave}>
                  Close
                </Button>
              ) : null}
              <Button
                size="sm"
                variant={waits ? "default" : "secondary"}
                // Without a text it does not work yet, and the box keeps the focus.
                aria-disabled={!waits || undefined}
                tabIndex={waits ? undefined : -1}
                onMouseDown={(event) => waits || event.preventDefault()}
                aria-keyshortcuts={isOn ? "Enter" : "A"}
                onClick={waits ? send : undefined}
              >
                {inSession ? "Send in the session" : "Send"}{" "}
                <KeyHint tone={waits ? "inverted" : "default"}>{isOn ? "↵" : "A"}</KeyHint>
              </Button>
            </>
          ) : null,
        reply: (
          <Button size="sm" variant="outline" aria-keyshortcuts="R" onClick={write}>
            Reply <KeyHint>R</KeyHint>
          </Button>
        ),
      })}
    </>
  );
}
