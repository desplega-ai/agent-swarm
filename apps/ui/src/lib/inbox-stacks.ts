/** What the inbox shows one at a time: single things, and stacks of things with the same answer. */

import type { InboxItem, InboxResponse } from "../api/types";
import { hashText } from "./comb/drafts";
import { markOf, shortRef, sourceOf, titleWithoutRef } from "./inbox-names";
import { plainText } from "./plain-text";

/** With fewer things of one kind, each one has a card of its own. */
const MIN = 3;
/** The results that ask the person for nothing. Two of them are a stack: nobody needs to look. */
const NOTHING = "stack:nothing";
const LANE_ORDER: InboxItem["lane"][] = ["blocking", "problem", "review", "outside"];

/** 3 or more things of one sender that need the same answer. It stands for its lines. */
export interface Stack extends InboxItem {
  lines: InboxItem[];
  /** Its name on the card, where the number is not next to it. */
  heading: string;
  /** What its tile shows. */
  mark: string;
}

export type Card = InboxItem | Stack;

export const isStack = (card: Card): card is Stack => "lines" in card;
export const isStackId = (id: string) => id.startsWith("stack:");
export const linesOf = (card: Card): InboxItem[] => (isStack(card) ? card.lines : [card]);

/**
 * The stack that a thing can be in: a question with one answer to pick, of one workflow, a result
 * that asks for nothing, or a plain one that went to another tool. Null for everything else.
 */
export function stackIdOf(item: InboxItem): string | null {
  const { lane, main, asker, choice, ask } = item;
  // Only a server with a small model knows it.
  if (lane === "review" && ask) return ask.needs ? null : NOTHING;
  if (!asker) return null;
  if (lane === "review" && !main && asker.kind !== "workflow") return `stack:${asker.kind}`;
  if (lane !== "blocking" || asker.kind !== "workflow" || !choice) return null;
  const { type, options } = choice;
  return `stack:${hashText(JSON.stringify([asker.id, titleWithoutRef(item), type, options]))}`;
}

/** "7 pull requests", "38 answers". */
export function countOf(items: InboxItem[]): string {
  const noun = items.every(({ about }) => about?.kind === "pull-request")
    ? "pull request"
    : items.every(({ approval }) => approval)
      ? "question"
      : items.every(({ ask }) => ask && !ask.needs)
        ? "result"
        : items.every(({ lane, asker }) => lane === "review" && asker)
          ? "answer"
          : "thing";
  return `${items.length} ${noun}${items.length === 1 ? "" : "s"}`;
}

/** The name of a stack, and what it is about. */
function textOf(first: InboxItem, lines: InboxItem[]) {
  const { asker } = first;
  const count = countOf(lines);
  if (asker?.kind === "tool")
    return {
      title: "Answers for your other tools",
      heading: `${count} for your other tools`,
      why: "You asked for these outside the dashboard. The answers are there too.",
    };
  if (asker?.kind === "agent") {
    const title = "Started by your agents";
    return { title, heading: title, why: "Agents started these in your name." };
  }
  const shared = titleWithoutRef(first);
  const letters = shared.match(/\p{L}/gu)?.length ?? 0;
  const title = letters < 3 ? (asker?.name ?? "Workflow") : shared;
  const why =
    lines.length === 1 ? `${count} waits for an answer.` : `${count} wait for the same answer.`;
  return { title, heading: title, why };
}

const sameOr = (values: string[], other: string) =>
  values.every((value) => value === values[0]) ? values[0]! : other;

function stackOf(id: string, lines: InboxItem[]): Stack {
  const first = lines[0]!;
  const count = lines.length;
  return {
    ...first,
    ...(id === NOTHING
      ? {
          title: "Nothing to do",
          heading: `${countOf(lines)} ${count === 1 ? "needs" : "need"} nothing from you`,
          why: "They are finished, and none of them asks you for something.",
          asker: null,
        }
      : textOf(first, lines)),
    id,
    // Not the ones of its lines: a line that leaves it must not take its place.
    seeds: [id],
    source: id === NOTHING ? "results" : sameOr(lines.map(sourceOf), "workflow"),
    mark: id === NOTHING ? "results" : sameOr(lines.map(markOf), "question"),
    at: lines.reduce((newest, { at }) => (at > newest ? at : newest), ""),
    // These are of one thing, and each line shows its own.
    main: null,
    sessionCount: 0,
    about: null,
    agent: null,
    approval: null,
    citations: undefined,
    endsAt: null,
    failedTaskId: null,
    lines,
  };
}

/** What ends first is first. All others keep their order after it. */
const endOf = ({ lane, endsAt }: InboxItem) =>
  lane === "blocking" && endsAt ? Date.parse(endsAt) : Number.MAX_SAFE_INTEGER;

/** In a lane, what asks for something is first, and what asks for nothing is last. */
const rankOf = ({ ask }: Card) => (ask ? (ask.needs ? 0 : 2) : 1);

const MUTED = "muted:";
/** The line of a muted workflow. It is not a card: its questions open one by one. */
export const isMuted = (card: Card): card is Stack => card.id.startsWith(MUTED);

export type Workflow = NonNullable<InboxResponse["muted"]>[number];

/** The workflow that asks this question. A failure of a workflow is no question. */
export function workflowOf({ lane, asker }: InboxItem): Workflow | null {
  if (lane !== "blocking" || asker?.kind !== "workflow" || !asker.id) return null;
  return { id: asker.id, name: asker.name };
}

/** The mute of a workflow, with its questions. An act on it writes the mute. */
export function muteOf({ id, name }: Workflow, lines: InboxItem[] = []): Stack {
  const title = name ?? "Workflow";
  return {
    id: `${MUTED}${id}`,
    seeds: [],
    lane: null,
    source: "workflow",
    title,
    heading: title,
    mark: "workflow",
    why: null,
    agent: null,
    at: "",
    main: null,
    approval: null,
    failedTaskId: null,
    sessionCount: 0,
    marks: [{ itemType: "workflow", itemId: id }],
    snoozeUntil: null,
    closedReason: null,
    lines,
  };
}

/**
 * The muted workflows with their questions, what ends first on top. One can have none. The server
 * sends the last mute first, and does not know the ones yet that wait in `hidden`.
 */
export function mutedOf(
  items: InboxItem[],
  muted: Workflow[],
  hidden: ReadonlySet<string>,
): Stack[] {
  const asking = items.flatMap((item) => workflowOf(item) ?? []);
  const waiting = [...hidden]
    .reverse()
    .flatMap((mute) => asking.find(({ id }) => MUTED + id === mute) ?? []);
  const workflows = new Map([...waiting, ...muted].map((workflow) => [workflow.id, workflow]));
  const ordered = [...items].sort((a, b) => endOf(a) - endOf(b));
  return [...workflows.values()].map((workflow) =>
    muteOf(
      workflow,
      ordered.filter((item) => workflowOf(item)?.id === workflow.id),
    ),
  );
}

/**
 * The cards of the queue, lane by lane: single things, and then the stacks. `open` are the seeds of
 * the open card. A thing that is open alone stays alone, and an open stack stays until its last
 * line is gone.
 */
export function cardsOf(items: InboxItem[], open: string[]): Card[] {
  const ordered = [...items].sort((a, b) => endOf(a) - endOf(b));
  const groups = new Map<string, InboxItem[]>();
  for (const item of ordered) {
    const id = stackIdOf(item);
    if (!id || (!open.includes(id) && item.seeds.some((seed) => open.includes(seed)))) continue;
    groups.set(id, [...(groups.get(id) ?? []), item]);
  }
  const stacks = [...groups].flatMap(([id, lines]) =>
    lines.length >= (id === NOTHING ? 2 : MIN) || open.includes(id) ? stackOf(id, lines) : [],
  );
  const stacked = new Set(stacks.flatMap(({ lines }) => lines));
  const cards: Card[] = [...ordered.filter((item) => !stacked.has(item)), ...stacks];
  return cards.sort(
    (a, b) => LANE_ORDER.indexOf(a.lane) - LANE_ORDER.indexOf(b.lane) || rankOf(a) - rankOf(b),
  );
}

/**
 * The number of its pull request and its name, and then the start of its question or answer. A
 * question can start with the title of the pull request, which is its name already.
 */
export function lineText(
  { title, about, why, question }: InboxItem,
  stack: Stack,
  readable: (text: string | null) => string,
): { number: string | null; name: string; text: string } {
  const text = plainText(readable(why || question || null)).trim();
  const number = about ? shortRef(about) : null;
  if (number) {
    const name = about?.title ?? "";
    const rest = name && text.startsWith(name) ? text.slice(name.length) : text;
    return { number, name, text: rest.replace(/^[\s:.,]+/, "") };
  }
  // The name of the stack says nothing about one of its questions.
  if (title === stack.title && text) return { number, name: text, text: "" };
  return { number, name: title, text };
}

/** "shop#197, shop#208 and 5 more". */
export function contentsOf(stack: Stack, readable: (text: string | null) => string): string {
  const names = stack.lines.slice(0, 2).map((line) => {
    const { number, name } = lineText(line, stack, readable);
    return number ?? name;
  });
  const more = stack.lines.length - names.length;
  return `${names.join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}
