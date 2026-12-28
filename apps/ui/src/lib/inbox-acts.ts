/** The parts of an act in the inbox: what one call takes, how many go at a time, and its words. */

import type { InboxItem } from "@/api/types";
import { shelfOf } from "./inbox-names";
import { countOf } from "./inbox-stacks";
import { hasMessage } from "./session-draft";

/** From Later and Done, a thing goes to the queue again. A question that ended has no marks. */
export const comesBack = (item: InboxItem) =>
  ["later", "done"].includes(shelfOf(item)) && item.marks.length > 0;

/**
 * The things that each act takes. The server ignores Done on a question, and on an agent without
 * keys. A message that is not sent would be forgotten in Done. What works now has no act.
 */
export function takenBy(items: InboxItem[], mayDiscard: boolean) {
  const waiting = items.filter((item) => shelfOf(item) === "queue");
  return {
    done: waiting.filter((item) => item.lane !== "blocking" && !hasMessage(item)),
    later: waiting,
    discard: waiting.filter(({ approval }) => mayDiscard && approval),
    back: items.filter(comesBack),
  };
}
export type Taken = ReturnType<typeof takenBy>;
export type ActName = keyof Taken;

/** Why Done leaves some of these things where they are. Null: no message waits. */
export function unsentText(items: InboxItem[]): string | null {
  const { length } = items.filter(hasMessage);
  if (length > 1) return `${length} messages are not sent. Send or remove them first.`;
  const which = items.length > 1 ? "1" : "Your";
  return length === 1 ? `${which} message is not sent. Send or remove it first.` : null;
}

/** Groups things so that one write has at most `limit` marks. */
export function partsByMarks(items: InboxItem[], limit: number): InboxItem[][] {
  const parts: InboxItem[][] = [];
  let marks = Number.POSITIVE_INFINITY;
  for (const item of items) {
    marks += item.marks.length;
    if (marks > limit) {
      parts.push([]);
      marks = item.marks.length;
    }
    parts.at(-1)!.push(item);
  }
  return parts;
}

/** `fetch` throws a TypeError when nothing answers, with a text for developers. */
const reasonOf = (error: unknown) =>
  error instanceof TypeError || !(error instanceof Error) ? "Not sent. Try again." : error.message;

/** A thing whose call failed, and why. */
export interface Failure {
  item: InboxItem;
  reason: string;
}

/** Sends the calls of all acts in their order, `atOnce` at a time. */
export function createOutbox(atOnce: number) {
  const queue: (() => Promise<void>)[] = [];
  let running = 0;
  const start = (limit: number) => {
    while (queue.length > 0 && running < limit) {
      running += 1;
      void queue.shift()!().finally(() => {
        running -= 1;
        start(atOnce);
      });
    }
  };
  return {
    /** One call for each part. A part that fails takes only its own things out of `sent`. */
    async send(parts: InboxItem[][], call: (part: InboxItem[]) => Promise<unknown>) {
      const failed: Failure[] = [];
      let note: string | undefined;
      const calls = parts.map(
        (part) =>
          new Promise<void>((resolve) => {
            const onSent = (text: unknown) => {
              if (typeof text === "string") note = text;
            };
            const onError = (error: unknown) => {
              failed.push(...part.map((item) => ({ item, reason: reasonOf(error) })));
            };
            queue.push(() => call(part).then(onSent, onError).then(resolve));
          }),
      );
      start(atOnce);
      await Promise.all(calls);
      const sent = parts.flat().filter((item) => !failed.some((one) => one.item === item));
      return { sent, failed, note };
    },
    /** Sends all that waits now, for a page that can stop at any time. */
    rush: () => start(Number.POSITIVE_INFINITY),
    isBusy: () => running > 0,
  };
}

/** One thing has its title, several have their number: "7 pull requests". */
export function nameOf(items: InboxItem[]): string {
  const [first, ...others] = items;
  return first && others.length === 0 ? first.title : countOf(items);
}

/** An act that did not go out as a whole. */
export function backText(sent: number, back: InboxItem[]): string {
  if (sent > 0) return `${sent} sent. ${back.length} ${back.length === 1 ? "is" : "are"} back`;
  return back.every(isFromLater) ? "Back in Later" : "Back in the queue";
}

export const isFromLater = (item: InboxItem) => shelfOf(item) === "later";

/** Things that did not wait any more. For one of them, `why` says what happened. */
export function goneText(sent: number, gone: number, why: string): string {
  const text = gone === 1 ? why : `${gone} did not wait any more.`;
  return sent === 0 ? text : `${sent} sent. ${text}`;
}
