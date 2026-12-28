import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { api } from "@/api/client";
import { findInboxItem, inboxKey, refreshInbox } from "@/api/hooks/use-inbox";
import { BULK_LIMIT, UNREAD_CURSOR } from "@/api/hooks/use-session-triage";
import type { InboxItem, InboxResponse } from "@/api/types";
import { useStableHandler } from "@/hooks/use-stable-handler";
import { useUserLookup } from "@/hooks/use-user-name";
import { claimedNameFor } from "@/lib/approval-format";
import {
  backText,
  createOutbox,
  type Failure,
  goneText,
  isFromLater,
  nameOf,
  partsByMarks,
} from "@/lib/inbox-acts";
import { NOT_SENT } from "@/lib/inbox-messages";
import { type Card, isMuted, linesOf, stackIdOf } from "@/lib/inbox-stacks";
import { draftOf, writesTo } from "@/lib/session-draft";

/** How long an act waits for Undo, and how long a line stays that only tells something. */
export const WAIT_MS = 5_000;
/** How many acts Z takes back. */
const MAX_STEPS = 20;
/** Calls that go out at the same time. */
const AT_ONCE = 4;

const NOT_BACK = "Not brought back. Try again.";

/** Done, Later or Mute: one write for many things. The server can take it back. */
type Mark = { status: "done" | "dismissed" } | { status: "snoozed"; snoozeUntil: string };

/** One call for each thing. A returned text says what happened, when it is not what the person expects. */
type Send = (item: InboxItem) => Promise<unknown>;

/**
 * The page says `text`, takes the things out, and answers a little later. `card` is where the
 * person did it, when that is a stack. Null: in the list, and the open card has no part in it.
 */
export type Act = (
  items: InboxItem[],
  text: string,
  answer: Mark | Send,
  card?: Card | null,
) => void;

/** Things of an act are in the list again: Undo worked, or their answer did not. */
type OnReturn = (card: Card | null, items: InboxItem[]) => void;
/** Undo worked: this card opens again. */
type OnUndo = (card: Card | null) => void;

/** An act of this visit. */
interface Step {
  /** Without what failed. */
  items: InboxItem[];
  /** Undo opens it again. */
  card: Card | null;
  answer: Mark | Send;
  timer: ReturnType<typeof setTimeout>;
  /** When it goes out. */
  until: number;
  /** Resolves when the server answered. Not there while the act waits. */
  sent?: Promise<void>;
}

export interface Receipt {
  key: number;
  text: string;
  /** To which thing it happened. */
  title?: string;
  tone?: "done" | "error";
  /** This act did not go out yet: Undo takes it back. */
  waits?: Step;
  /** What failed and still waits here. This line stays until the person closes it. */
  back?: InboxItem[];
  /** The first thing of an act that left. Done has it. */
  ended?: InboxItem;
}

/** An item that came back, and why. The key gives it a new form. */
export interface Return {
  key: number;
  error?: string;
}

/**
 * Writes Done, Later, Mute or "back in the queue" to all sessions, approvals and agents of the things.
 * What is back is unread, or it leaves again after a quiet day.
 */
export async function markItems(
  userId: string,
  items: InboxItem[],
  state: Mark | { status: "open" },
) {
  const unread = state.status === "open" && { lastReadAt: UNREAD_CURSOR };
  await api.patchInboxStateBulk({
    userId,
    items: items.flatMap(({ marks }) =>
      marks.map((mark) => ({ ...mark, ...state, ...(mark.itemType === "to_read" && unread) })),
    ),
  });
}

/** The list of a shelf as the server has it now. Without an answer, the last list it sent. */
async function readShelf(queryClient: QueryClient, userId: string, shelf: "queue" | "later") {
  const queryKey = inboxKey(userId, shelf);
  // Not over the query: offline, a query waits for the network.
  const list = await api.fetchInbox(shelf).catch(() => undefined);
  if (list) queryClient.setQueryData<InboxResponse>(queryKey, list);
  return queryClient.getQueryData<InboxResponse>(queryKey)?.items ?? [];
}

/** After a Bring back. Resolves with the queue: Done can have many pages to read again. */
export async function refreshQueue(queryClient: QueryClient, userId: string) {
  void refreshInbox(queryClient);
  const queryKey = inboxKey(userId, "queue");
  await queryClient.refetchQueries({ queryKey }, { cancelRefetch: false });
}

const idsOf = (items: InboxItem[]) => new Set(items.map(({ id }) => id));
const plus = (ids: ReadonlySet<string>) => (before: ReadonlySet<string>) =>
  new Set([...before, ...ids]);
const minus = (ids: ReadonlySet<string>) => (before: ReadonlySet<string>) =>
  new Set([...before].filter((id) => !ids.has(id)));

/**
 * Acts with Undo. The things of an act leave at once, and their answers go out after 5 seconds of
 * their own, or when the page hides. What fails comes back. `waiting` is all that waits on the server.
 */
export function useInboxActions(
  userId: string,
  waiting: InboxItem[] | undefined,
  onReturn: OnReturn,
) {
  const queryClient = useQueryClient();
  const whyLeft = useWhyLeft();
  const returned = useStableHandler(onReturn);
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  /** On their way back to the queue. The list has them no more, and the open one stays open. */
  const [returning, setReturning] = useState<ReadonlySet<string>>(new Set());
  /** What Undo brought back last. */
  const [undone, setUndone] = useState<InboxItem[]>([]);
  const [returns, setReturns] = useState<ReadonlyMap<string, Return>>(new Map());
  const [receipts, setReceipts] = useState<Receipt[]>([]);
  const [outbox] = useState(() => createOutbox(AT_ONCE));
  /** The same as `receipts`, for code that runs between two renders. */
  const lines = useRef<Receipt[]>([]);
  /** What Z takes back, the newest last. "back" is a Bring back: Z only stops there. */
  const steps = useRef<(Step | "back")[]>([]);
  const keys = useRef(0);
  const undos = useRef(0);
  const open = useRef(true);

  const actions = useMemo(() => {
    const unhide = (ids: ReadonlySet<string>) => setHidden(minus(ids));
    /** Gives a card a new form. */
    const renew = (id: string, error?: string) => {
      keys.current += 1;
      const entry = { key: keys.current, error };
      setReturns((before) => new Map(before).set(id, entry));
    };
    /** What came back has no reason any more from the time before. */
    const forget = (items: InboxItem[]) => {
      const ids = idsOf(items);
      setReturns((before) => new Map([...before].filter(([id]) => !ids.has(id))));
    };
    const comeBack = (card: Card | null, items: InboxItem[]) => {
      // Their stacks start again too, without an answer: it was for the other lines.
      const stacks = items.flatMap((item) => stackIdOf(item) ?? []);
      for (const id of new Set([...idsOf(items), ...stacks])) renew(id);
      unhide(idsOf(items));
      returned(card, items);
    };
    const setLines = (next: Receipt[]) => {
      lines.current = next;
      setReceipts(next);
    };
    const close = (receipt: Receipt | undefined) =>
      setLines(lines.current.filter((line) => line !== receipt));
    const show = (line: Omit<Receipt, "key">) => {
      keys.current += 1;
      const receipt = { ...line, key: keys.current };
      setLines([...lines.current, receipt]);
      if (!line.waits && !line.back) setTimeout(() => close(receipt), WAIT_MS);
      return receipt;
    };
    /** Changes the one line about all that failed and is back. Without a thing, it goes. */
    const setBack = (change: (before: InboxItem[]) => InboxItem[], sent = 0) => {
      const line = lines.current.find(({ back }) => back?.length);
      const before = line?.back ?? [];
      const back = change(before);
      if (back.length === before.length) return;
      close(line);
      if (back.length === 0) return;
      const text = backText(before.length > 0 ? 0 : sent, back);
      show({ text, title: nameOf(back), tone: "error", back });
    };
    const write = (items: InboxItem[], state: Mark | { status: "open" }) =>
      outbox.send(partsByMarks(items, BULK_LIMIT), (part) => markItems(userId, part, state));
    /** Ends the 5 seconds of an act. */
    const stop = (step: Step) => {
      clearTimeout(step.timer);
      close(lines.current.find((line) => line.waits === step));
    };
    const send = (step: Step) => {
      stop(step);
      step.sent = deliver(step);
    };
    const deliver = async (step: Step) => {
      const { items, answer } = step;
      const { sent, failed, note } =
        typeof answer === "function"
          ? await outbox.send(
              items.map((item) => [item]),
              ([item]) => answer(item!),
            )
          : await write(items, answer);
      step.items = sent;
      if (sent.length === 0) steps.current = steps.current.filter((one) => one !== step);
      if (note) show({ text: note, title: nameOf(sent) });
      if (failed.length > 0) await giveBack(step, failed, sent.length);
      const ids = idsOf(sent);
      const mutes = sent
        .filter(isMuted)
        .map(({ title, marks }) => ({ id: marks[0]!.itemId, name: title }));
      // An old thing can have its answer too: it leaves its shelf.
      for (const shelf of ["queue", "working", "later"] as const) {
        const key = inboxKey(userId, shelf);
        queryClient.setQueryData<InboxResponse>(
          key,
          (list) =>
            list && {
              ...list,
              items: list.items.filter(({ id }) => !ids.has(id)),
              muted: list.muted && [...mutes, ...list.muted],
            },
          // The rest of the list is as old as before: only an answer of the server makes it new.
          { updatedAt: queryClient.getQueryState(key)?.dataUpdatedAt },
        );
      }
      unhide(ids);
      // This also stops a read that started before the write: it would show them again.
      void refreshInbox(queryClient);
    };
    /** What failed comes back with its reason. If it does not wait any more, a line says why. */
    const giveBack = async ({ card, answer }: Step, failed: Failure[], sent: number) => {
      if (!open.current) {
        toast.error(`${nameOf(failed.map(({ item }) => item))}: ${failed[0]!.reason}`);
        return;
      }
      const [queue, later] = await Promise.all([
        readShelf(queryClient, userId, "queue"),
        // A thing from Later can fail before it leaves Later.
        failed.some(({ item }) => isFromLater(item)) ? readShelf(queryClient, userId, "later") : [],
      ]);
      // As they are now: a thing can have left Later before its answer failed.
      const now = new Map([...later, ...queue].map((item) => [item.id, item]));
      const back = failed.flatMap(({ item: { id }, reason }) => {
        const item = now.get(id);
        return item ? [{ item, reason }] : [];
      });
      if (back.length > 0) {
        const items = back.map(({ item }) => item);
        comeBack(card, items);
        for (const { item, reason } of back) renew(item.id, reason);
        setBack((before) => [...before, ...items], sent);
      }
      const gone = failed.filter(({ item }) => !now.has(item.id));
      if (gone.length === 0) return;
      const items = gone.map(({ item }) => item);
      unhide(idsOf(items));
      const [{ item, reason }] = gone as [Failure];
      const why = (item.approval && (await whyLeft(item.approval.id))) || reason;
      // A mute is on no list: only this line says that it failed.
      if (items.some(isMuted))
        show({ text: "Not muted. Try again.", title: nameOf(items), tone: "error" });
      // A message. Done and Later are one write, with their own reason.
      else if (
        typeof answer === "function" &&
        items.some((item) => !item.approval && draftOf(writesTo(item) ?? ""))
      )
        show({ text: NOT_SENT, title: nameOf(items), tone: "error", back: [] });
      else show({ text: goneText(sent, gone.length, why), title: nameOf(items) });
    };
    /** Takes back what the server has already. */
    const reopen = async (step: Step, onUndo: OnUndo) => {
      undos.current += 1;
      const undo = undos.current;
      const line = show({ text: "Bringing back", title: nameOf(step.items) });
      await step.sent;
      const { sent, failed } = await write(step.items, { status: "open" });
      if (failed.length > 0) {
        const items = failed.map(({ item }) => item);
        steps.current.push({ ...step, items });
        show({ text: NOT_BACK, title: nameOf(items), tone: "error" });
      }
      if (sent.length > 0) {
        comeBack(step.card, sent);
        await refreshInbox(queryClient);
      }
      close(line);
      // Z came again: its item opens, and not this one.
      if (sent.length === 0 || undo !== undos.current) return;
      setUndone(sent);
      onUndo(step.card);
    };
    /** An answer that went out stays: the line says where its thing is. */
    const tooLate = async (step: Step) => {
      const text = "Too late to take back.";
      const line = show({ text, title: nameOf(step.items) });
      await step.sent;
      const now = await Promise.all(
        step.items.map(({ id }) => findInboxItem(id, true).catch(() => null)),
      );
      const [ended] = now;
      // One can still wait for other people, or run again. An older server does not know Done.
      if (!ended || now.some((item) => !item?.ended)) return;
      close(line);
      show({ text: `${text} It is in Done.`, title: nameOf(step.items), ended });
    };
    return {
      act: ((items, text, answer, card = items[0]!) => {
        const ids = idsOf(items);
        setBack((back) => back.filter(({ id }) => !ids.has(id)));
        setHidden(plus(ids));
        // The reason of an earlier try goes: it would still show in Later.
        for (const id of ids) renew(id);
        // What is left of a stack starts again.
        if (card && items.length < linesOf(card).length) renew(card.id);
        const step: Step = {
          items,
          card,
          answer,
          timer: setTimeout(() => send(step), WAIT_MS),
          until: Date.now() + WAIT_MS,
        };
        steps.current = [...steps.current, step].slice(-MAX_STEPS);
        show({ text, title: nameOf(items), tone: "done", waits: step });
      }) satisfies Act as Act,
      say: (text: string, tone?: Receipt["tone"]) => {
        // A key that is pressed again says the same: one line is enough, and its time starts again.
        close(lines.current.find((line) => line.text === text));
        show({ text, tone });
      },
      close,
      setBack,
      forget,
      /** Things from Later and Done, and muted questions, go to the queue now. What fails stays. */
      bringBack: async (items: InboxItem[]) => {
        // Z stops here at once.
        steps.current = [...steps.current, "back" as const].slice(-MAX_STEPS);
        const ids = idsOf(items);
        setReturning(plus(ids));
        // A mute can still wait for its 5 seconds, or be on its way: it goes first.
        for (const step of steps.current) {
          if (step === "back" || !step.items.some(({ id }) => ids.has(id))) continue;
          if (!step.sent) send(step);
          await step.sent;
        }
        const { sent, failed } = await write(items, { status: "open" });
        const back = failed.map(({ item }) => item);
        const step = steps.current.lastIndexOf("back");
        if (sent.length === 0 && step >= 0) steps.current.splice(step, 1);
        forget(sent);
        for (const { id } of back) renew(id, NOT_BACK);
        setReturning(minus(idsOf(back)));
        const text = sent.some(isMuted) ? "Unmuted" : "Back in the inbox";
        if (sent.length > 0) show({ text, title: nameOf(sent), tone: "done" });
        if (back.length > 0) show({ text: NOT_BACK, title: nameOf(back), tone: "error" });
        // They show again when the page knows that they wait.
        await refreshQueue(queryClient, userId);
        setReturning(minus(ids));
      },
      /**
       * Takes the newest act back, and then the one before it. False: there is nothing to take back.
       */
      undo: (onUndo: OnUndo) => {
        // An act that waits comes first: its line has the button Undo.
        const waiting = steps.current.filter((step) => step !== "back" && !step.sent);
        const step = waiting.at(-1) ?? steps.current.at(-1);
        if (!step) return false;
        steps.current.splice(steps.current.lastIndexOf(step), 1);
        if (step === "back") {
          show({ text: "This has no Undo." });
        } else if (!step.sent) {
          undos.current += 1;
          stop(step);
          comeBack(step.card, step.items);
          setUndone(step.items);
          onUndo(step.card);
        } else if (typeof step.answer === "function") {
          void tooLate(step);
        } else {
          void reopen(step, onUndo);
        }
      },
      /** Sends all that waits now. */
      flush: () => {
        for (const { waits } of lines.current) if (waits) send(waits);
        outbox.rush();
      },
      /** An answer did not reach the server yet. */
      isOpen: () => lines.current.some(({ waits }) => waits) || outbox.isBusy(),
    };
  }, [queryClient, userId, whyLeft, outbox, returned]);

  useEffect(() => {
    open.current = true;
    // A phone can stop a page in the background at any time, without a word.
    const onVisibility = () => document.visibilityState === "hidden" && actions.flush();
    const onUnload = (event: BeforeUnloadEvent) => {
      if (actions.isOpen()) event.preventDefault();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("beforeunload", onUnload);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("beforeunload", onUnload);
      open.current = false;
      actions.flush();
    };
  }, [actions]);

  useEffect(() => {
    if (!waiting) return;
    const later = queryClient.getQueryData<InboxResponse>(inboxKey(userId, "later"))?.items ?? [];
    const ids = idsOf([...waiting, ...later]);
    actions.setBack((back) => back.filter(({ id }) => ids.has(id)));
  }, [actions, waiting, queryClient, userId]);

  return { ...actions, receipts, hidden, returning, returns, undone };
}

/** Says why an approval does not wait any more: somebody was first, or its time ended. */
export function useWhyLeft() {
  const lookupUser = useUserLookup();
  const lookup = useRef(lookupUser);
  useEffect(() => {
    lookup.current = lookupUser;
  });
  return useCallback(async (approvalId: string): Promise<string | null> => {
    const answer = await api.fetchApprovalRequest(approvalId).catch(() => null);
    if (!answer) return null;
    const { approvalRequest: request } = answer;
    if (request.status === "timeout") return "This request timed out.";
    if (request.status === "cancelled") return "This request was cancelled.";
    if (request.status === "pending") return "This request does not wait for you now.";
    const claimed = claimedNameFor(request, request.resolvedBy);
    const who =
      (request.resolvedBy && lookup.current(request.resolvedBy)?.name) ||
      (claimed && (lookup.current(claimed)?.name ?? claimed)) ||
      "Somebody else";
    return `${who} answered this first.`;
  }, []);
}
