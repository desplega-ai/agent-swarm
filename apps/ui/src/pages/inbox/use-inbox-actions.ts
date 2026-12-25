import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { api } from "@/api/client";
import { inboxKey, refreshInbox } from "@/api/hooks/use-inbox";
import type { InboxItem, InboxResponse } from "@/api/types";
import { useUserLookup } from "@/hooks/use-user-name";
import { claimedNameFor } from "@/lib/approval-format";

/** Sends an answer. A returned text says what happened, when it is not what the person expects. */
type Send = () => Promise<unknown>;

/** The answer of an item: the page says `text`, takes the item out, and sends it a little later. */
export type Act = (item: InboxItem, text: string, send: Send) => void;

export interface Receipt {
  key: number;
  text: string;
  tone?: "done" | "error";
  /** This answer did not go out yet: Undo takes it back. */
  waits?: { item: InboxItem; send: Send };
  /** An answer that failed: the item that came back. */
  back?: InboxItem;
}

/** An item that came back, and why. The key gives it a new form. */
interface Return {
  key: number;
  error?: string;
}

/** Writes Done, Later or "back in the queue" to all sessions, approvals and agents of an item. */
export async function markItem(
  userId: string,
  item: InboxItem,
  state: { status: "done" | "open" } | { status: "snoozed"; snoozeUntil: string },
) {
  await api.patchInboxStateBulk({
    userId,
    items: item.marks.map((mark) => ({ ...mark, ...state })),
  });
}

/** The queue as the server has it now. Without an answer, the last list it sent. */
async function readQueue(queryClient: QueryClient, userId: string): Promise<InboxItem[]> {
  const queryKey = inboxKey(userId, "queue");
  await queryClient
    .fetchQuery({ queryKey, queryFn: () => api.fetchInbox("queue"), staleTime: 0 })
    .catch(() => {});
  return queryClient.getQueryData<InboxResponse>(queryKey)?.items ?? [];
}

/**
 * Answers with Undo. An item leaves at once, and its answer goes out after 5 seconds, with the next
 * answer, or when the page closes. An answer that fails brings its item back.
 */
export function useInboxActions(userId: string) {
  const queryClient = useQueryClient();
  const whyLeft = useWhyLeft();
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const [returns, setReturns] = useState<ReadonlyMap<string, Return>>(new Map());
  const [receipts, setReceipts] = useState<Receipt[]>([]);
  /** The same as `receipts`, for code that runs between two renders. */
  const lines = useRef<Receipt[]>([]);
  const keys = useRef(0);
  const sending = useRef(0);
  const open = useRef(true);

  const actions = useMemo(() => {
    const unhide = (item: InboxItem) =>
      setHidden((before) => new Set([...before].filter((id) => id !== item.id)));
    const comeBack = (item: InboxItem, error?: string) => {
      keys.current += 1;
      const entry = { key: keys.current, error };
      setReturns((before) => new Map(before).set(item.id, entry));
      unhide(item);
    };
    const setLines = (next: Receipt[]) => {
      lines.current = next;
      setReceipts(next);
    };
    const waiting = () => lines.current.find((line) => line.waits);
    const show = (line: Omit<Receipt, "key">) => {
      keys.current += 1;
      setLines([...lines.current, { ...line, key: keys.current }]);
    };
    /** Takes a line away. An answer that still waited in it goes out. */
    const close = (receipt: Receipt | undefined) => {
      if (!receipt || !lines.current.includes(receipt)) return;
      setLines(lines.current.filter((line) => line !== receipt));
      if (receipt.waits) void deliver(receipt.waits.item, receipt.waits.send);
    };
    const deliver = async (item: InboxItem, send: Send) => {
      sending.current += 1;
      try {
        const text = await send();
        // A read that started before the write would show the item again for a moment.
        await queryClient.cancelQueries({ queryKey: ["inbox"] });
        const queueKey = inboxKey(userId, "queue");
        queryClient.setQueryData<InboxResponse>(
          queueKey,
          (queue) => queue && { ...queue, items: queue.items.filter(({ id }) => id !== item.id) },
          // The rest of the list is as old as before: only an answer of the server makes it new.
          { updatedAt: queryClient.getQueryState(queueKey)?.dataUpdatedAt },
        );
        unhide(item);
        if (typeof text === "string") show({ text });
      } catch (error) {
        // `fetch` throws a TypeError when nothing answers, with a text for developers.
        const reason =
          error instanceof TypeError || !(error instanceof Error)
            ? "Not sent. Try again."
            : error.message;
        if (!open.current) {
          toast.error(`${item.title}: ${reason}`);
          return;
        }
        const queue = await readQueue(queryClient, userId);
        if (queue.some(({ id }) => id === item.id)) {
          comeBack(item, reason);
          show({ text: "Back in the queue", tone: "error", back: item });
        } else {
          unhide(item);
          show({ text: (item.approval && (await whyLeft(item.approval.id))) || reason });
        }
      } finally {
        sending.current -= 1;
        void refreshInbox(queryClient);
      }
    };
    return {
      act: ((item, text, send) => {
        // One answer waits at a time: the one before goes out now.
        close(waiting());
        setHidden((before) => new Set(before).add(item.id));
        show({ text, tone: "done", waits: { item, send } });
      }) satisfies Act as Act,
      say: (text: string, tone?: Receipt["tone"]) => {
        // A key that is pressed again says the same: one line is enough, and its time starts again.
        close(lines.current.find((line) => line.text === text));
        show({ text, tone });
      },
      close,
      /** Takes the last answer back, and returns its item. */
      undo: () => {
        const receipt = waiting();
        if (!receipt?.waits) return null;
        setLines(lines.current.filter((line) => line !== receipt));
        comeBack(receipt.waits.item);
        return receipt.waits.item;
      },
      /** Sends the answer that waits now. */
      flush: () => close(waiting()),
      /** An answer did not reach the server yet. */
      isOpen: () => waiting() !== undefined || sending.current > 0,
    };
  }, [queryClient, userId, whyLeft]);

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

  return { ...actions, receipts, hidden, returns };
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
