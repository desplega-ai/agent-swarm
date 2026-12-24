/** The inbox: what waits for you, one thing at a time. */

import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { api } from "@/api/client";
import { useInbox } from "@/api/hooks/use-inbox";
import type { ApprovalRequest, InboxItem } from "@/api/types";
import { FeatureFlagRoute } from "@/components/layout/feature-flag-route";
import { BorderBeam } from "@/components/shared/border-beam";
import type { QuestionFlowValues } from "@/components/shared/question-flow";
import { useKeyboardShortcuts } from "@/components/shared/questions/keyboard";
import { TaskStatusIcon } from "@/components/shared/task-status-icon";
import { useCurrentUser } from "@/contexts/current-user-context";
import { useUserLookup } from "@/hooks/use-user-name";
import { claimedNameFor } from "@/lib/approval-format";
import { isTypingTarget, type ShortcutKeyEvent } from "@/lib/approval-shortcuts";
import { FirstLoad, LoadFailed, NobodyPicked, Zero } from "./inbox-empty";
import { InboxHeader, Stepper } from "./inbox-header";
import { type AnswerDraft, Item } from "./inbox-item";
import { CenterStage } from "./inbox-stage";

const SNAPPY = [0.2, 0, 0, 1] as const;
const RECEIPT_MS = 5_000;

/** The route: the page, and its requests, exist only while the `AS_FF_NEW_INBOX` flag is on. */
export default function InboxPage() {
  return (
    <FeatureFlagRoute flag="NEW_INBOX">
      {/* Full bleed: the header reaches the edges of the page. */}
      <div className="-mx-4 -mb-4 flex min-h-0 flex-1 flex-col border-t md:-mx-6 md:-mb-6">
        <div className="@container/bar relative flex min-h-0 flex-1 flex-col">
          <InboxOfPerson />
        </div>
      </div>
    </FeatureFlagRoute>
  );
}

function InboxOfPerson() {
  const { state, userId } = useCurrentUser();
  if (state === "pending") return <FirstLoad />;
  if (!userId) return <NobodyPicked />;
  return <InboxView key={userId} userId={userId} />;
}

function matchStep(event: ShortcutKeyEvent, { overlayOpen }: { overlayOpen: boolean }) {
  if (event.defaultPrevented || event.isComposing || event.repeat || overlayOpen) return null;
  if (event.metaKey || event.ctrlKey || event.altKey || isTypingTarget(event.target)) return null;
  if (event.key === "j" || event.key === "ArrowDown") return 1;
  if (event.key === "k" || event.key === "ArrowUp") return -1;
  return null;
}

function InboxView({ userId }: { userId: string }) {
  const { data, isError, refetch } = useInbox(userId);
  const [picked, setPicked] = useState<{ id: string; index: number } | null>(null);
  const [receipt, say] = useReceipt();
  /** How far an item moves when it comes and goes. */
  const shift = useReducedMotion() ? 0 : 10;
  /** Answers typed so far: the form unmounts while another item is open. */
  const drafts = useRef(new Map<string, QuestionFlowValues>());

  const items = data?.items ?? [];
  const found = items.findIndex((item) => item.id === picked?.id);
  // The open item left: the next one takes its place.
  const index = found >= 0 ? found : Math.min(picked?.index ?? 0, items.length - 1);
  const selected = items[index];
  const selectedId = selected?.id;
  useEffect(() => {
    if (selectedId) setPicked({ id: selectedId, index });
  }, [selectedId, index]);
  const answeredHere = useAnnounceLeft(items, selected, say);

  const select = (next: number) => {
    const item = items[next];
    if (item) setPicked({ id: item.id, index: next });
  };
  useKeyboardShortcuts(matchStep, (delta) => {
    if (!items[index + delta]) return false;
    select(index + delta);
    return true;
  });

  if (!data) return isError ? <LoadFailed onRetry={() => void refetch()} /> : <FirstLoad />;
  return (
    <>
      {selected ? (
        <InboxHeader>
          <Stepper items={items} truncated={data.truncated} index={index} onSelect={select} />
        </InboxHeader>
      ) : null}
      {isError ? (
        <output className="border-b px-4 py-1.5 text-center text-xs text-muted-foreground">
          Not live: the swarm does not answer. You see the last list it sent.
        </output>
      ) : null}
      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        <AnimatePresence mode="popLayout" initial={false}>
          <motion.div
            key={selected?.id ?? "zero"}
            initial={{ opacity: 0, y: shift }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -shift }}
            transition={{ duration: 0.2, ease: SNAPPY }}
            className="flex min-h-0 min-w-0 flex-1 flex-col"
          >
            {selected ? (
              <OpenItem
                item={selected}
                draft={{
                  values: drafts.current.get(selected.id) ?? {},
                  onChange: (values) => drafts.current.set(selected.id, values),
                }}
                onAnswered={(request) => {
                  answeredHere(selected.id);
                  say(answerText(request), true);
                }}
              />
            ) : (
              <Zero />
            )}
          </motion.div>
        </AnimatePresence>
      </div>
      {receipt}
    </>
  );
}

/** The item on its line, in the middle of the stage. The things around it come with the timeline. */
function OpenItem({
  item,
  ...props
}: {
  item: InboxItem;
  draft: AnswerDraft;
  onAnswered: (request: ApprovalRequest) => void;
}) {
  const card = useRef<HTMLElement | null>(null);
  useEffect(() => {
    // The focus is on the item that leaves, or was: a keyboard and a screen reader go on from here.
    const focused = document.activeElement;
    if (focused === document.body || focused?.closest("article"))
      card.current?.focus({ preventScroll: true });
  }, []);
  return (
    <CenterStage target={card} label={item.title}>
      <div className="mx-auto flex w-full max-w-[47.5rem] gap-4 px-4 md:px-6">
        <span aria-hidden className="mt-5 flex size-6 shrink-0 items-center justify-center">
          <span className="flex size-5 items-center justify-center rounded-full border-2 border-primary bg-background">
            <span className="size-2 rounded-full bg-primary" />
          </span>
        </span>
        <article
          ref={card}
          tabIndex={-1}
          aria-label={item.title}
          className="relative flex min-w-0 flex-1 flex-col gap-5 self-start rounded-xl border border-primary/40 bg-card p-5 shadow-md outline-none"
        >
          {/* The same light as on a question that waits for you. */}
          <BorderBeam />
          {/* Ties the card to its mark on the line. */}
          <span aria-hidden className="absolute top-[31px] -left-4 h-0.5 w-4 bg-primary/40" />
          <Item item={item} {...props} />
        </article>
      </div>
    </CenterStage>
  );
}

/** One short line at the bottom right that says what happened. It goes away by itself. */
function useReceipt(): [ReactNode, (text: string, done?: boolean) => void] {
  const [receipt, setReceipt] = useState<{ key: number; text: string; done: boolean } | null>(null);
  useEffect(() => {
    if (!receipt) return;
    const timer = setTimeout(() => setReceipt(null), RECEIPT_MS);
    return () => clearTimeout(timer);
  }, [receipt]);
  const show = useCallback(
    (text: string, done = false) => setReceipt({ key: Date.now(), text, done }),
    [],
  );
  const line = (
    <output className="pointer-events-none absolute right-4 bottom-4 z-20 max-md:left-4 md:w-80">
      {receipt ? (
        <motion.div
          key={receipt.key}
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.18, ease: SNAPPY }}
          className="flex min-h-10 items-center gap-2 rounded-lg border border-foreground/15 bg-popover px-3 py-2 text-sm shadow-lg"
        >
          {receipt.done ? <TaskStatusIcon variant="done" className="size-4 shrink-0" /> : null}
          <span className="min-w-0 flex-1 font-medium">{receipt.text}</span>
        </motion.div>
      ) : null}
    </output>
  );
  return [line, show];
}

function answerText(request: ApprovalRequest): string {
  if (request.status === "pending") return "Answered. Other people must answer too.";
  if (request.status === "rejected") return "Rejected";
  return request.questions.some(({ type }) => type === "approval") ? "Approved" : "Answered";
}

/**
 * Says why the open approval left when this page did not answer it: a teammate was first, or its
 * time ended. Returns the function that marks an item as answered here.
 */
function useAnnounceLeft(
  items: InboxItem[],
  selected: InboxItem | undefined,
  announce: (text: string) => void,
) {
  const lookupUser = useUserLookup();
  const answered = useRef(new Set<string>());
  const open = useRef(selected);
  useEffect(() => {
    const left = open.current;
    open.current = selected;
    if (!left?.approval || items.some(({ id }) => id === left.id)) return;
    if (answered.current.has(left.id)) return;
    api.fetchApprovalRequest(left.approval.id).then(
      ({ approvalRequest: request }) => {
        if (request.status === "timeout") return announce("This request timed out.");
        if (request.status === "cancelled") return announce("This request was cancelled.");
        if (request.status === "pending")
          return announce("This request does not wait for you now.");
        const claimed = claimedNameFor(request, request.resolvedBy);
        const who =
          (request.resolvedBy && lookupUser(request.resolvedBy)?.name) ||
          (claimed && (lookupUser(claimed)?.name ?? claimed)) ||
          "Somebody else";
        announce(`${who} answered this first.`);
      },
      // The item left in any case. Without an answer, nothing to say.
      () => {},
    );
  }, [items, selected, announce, lookupUser]);
  return useCallback((id: string) => void answered.current.add(id), []);
}
