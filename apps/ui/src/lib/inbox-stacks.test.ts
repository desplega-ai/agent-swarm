import { describe, expect, test } from "bun:test";
import type { InboxItem, InboxThing } from "../api/types";
import {
  type Card,
  cardsOf,
  contentsOf,
  countOf,
  isStack,
  linesOf,
  lineText,
  mutedOf,
  muteOf,
  type Stack,
  stackIdOf,
} from "./inbox-stacks";

const thing = (kind: string, ref: string, title: string | null = null): InboxThing => ({
  kind,
  ref,
  title,
  url: null,
  state: null,
});
const pr = (number: number, title: string | null = null) =>
  thing("pull-request", `github|acme/shop#${number}`, title);

const result = (id: string, over: Partial<InboxItem> = {}): InboxItem => ({
  id: `task:${id}`,
  seeds: [`task:${id}`],
  lane: "review",
  source: "ui",
  title: `Write ${id}`,
  why: `The result of ${id}`,
  agent: { id: "a1", name: "Nova" },
  asker: null,
  at: "2026-01-01T00:00:00.000Z",
  main: null,
  approval: null,
  failedTaskId: null,
  sessionCount: 1,
  marks: [],
  snoozeUntil: null,
  closedReason: null,
  ...over,
});
/** An answer for another tool of the person, or work that an agent started. */
const answer = (id: string, kind: "tool" | "agent" = "tool", over: Partial<InboxItem> = {}) =>
  result(id, { source: "mcp", asker: { kind, id: null, name: null }, ...over });

const workflow = (id: string) => ({ kind: "workflow" as const, id, name: `${id}-watch` });
const options = ["Merge it", "Close"].map((label) => ({ value: label, label }));
const choice = { questionId: "go", type: "single-select" as const, options };
const question = (id: string, title: string, over: Partial<InboxItem> = {}) =>
  result(id, {
    id: `approval:${id}`,
    seeds: [`approval:${id}`],
    lane: "blocking",
    source: "workflow",
    title,
    why: null,
    question: "May it go on?",
    asker: workflow("pr"),
    choice,
    approval: { id, workflowRunId: `run-${id}` },
    ...over,
  });
const stalled = (number: number, over: Partial<InboxItem> = {}) =>
  question(`${number}`, `PR stalled: acme/shop#${number}`, { about: pr(number), ...over });

const list = <T>(count: number, make: (index: number) => T) =>
  Array.from({ length: count }, (_, index) => make(index + 1));
const sizes = (cards: Card[]) => cards.map((card) => linesOf(card).length);
const names = (cards: Card[]) => cards.map(({ title }) => title);
const readable = (text: string | null) => text ?? "";

describe("cardsOf", () => {
  const goals = [question("g1", "Goal: a faster cart"), question("g2", "Goal: fewer late mails")];
  const day = (byAgents: number) => [
    ...list(7, (n) => stalled(n)),
    ...goals.map((goal) => ({ ...goal, asker: workflow("goal") })),
    ...list(38, (n) => answer(`${n}`, n <= byAgents ? "agent" : "tool")),
    ...list(10, (n) => result(`single-${n}`)),
  ];

  test("57 things are 14 cards, and 15 when agents started 3 or more of them", () => {
    expect(sizes(cardsOf(day(0), []))).toEqual([1, 1, 7, ...list(10, () => 1), 38]);
    const cards = cardsOf(day(5), []);
    expect(cards).toHaveLength(15);
    expect(names(cards).slice(-2)).toEqual([
      "Started by your agents",
      "Answers for your other tools",
    ]);
    expect(sizes(cards).slice(-2)).toEqual([5, 33]);
  });

  test("fewer than 3 things are no stack", () => {
    expect(sizes(cardsOf(list(2, stalled), []))).toEqual([1, 1]);
    expect(sizes(cardsOf(list(3, stalled), []))).toEqual([3]);
    // 2 of each sender.
    const mixed = list(4, (n) => answer(`${n}`, n > 2 ? "agent" : "tool"));
    expect(cardsOf(mixed, [])).toHaveLength(4);
  });

  const other = [...options, { value: "wait", label: "Wait" }];
  test.each<[string, (n: number) => InboxItem]>([
    ["two workflows", (n) => stalled(n, { asker: workflow(n > 2 ? "pr" : "goal") })],
    [
      "other answers",
      (n) => stalled(n, { choice: { ...choice, options: n > 2 ? options : other } }),
    ],
    ["titles of their own", (n) => question(`${n}`, `Goal: number ${"i".repeat(n)}`)],
    ["a question without one answer to pick", (n) => stalled(n, { choice: null })],
    ["a failure", (n) => answer(`${n}`, "tool", { lane: "problem" })],
    ["what a person said", (n) => answer(`${n}`, "tool", { lane: "outside" })],
    ["a result in the dashboard", (n) => result(`${n}`)],
    ["a result with a thing to look at", (n) => answer(`${n}`, "tool", { main: pr(n) })],
  ])("no stack: %s", (_name, make) => {
    // 4 things, so 2 and 2 where two kinds are in it.
    expect(sizes(cardsOf(list(4, make), []))).toEqual([1, 1, 1, 1]);
  });

  test("what a result asks for is first, and two that ask for nothing are the last card", () => {
    const asks = (text: string) => ({ ask: { needs: true, text } });
    const nothing = { ask: { needs: false, text: null } };
    const items = [
      result("report", nothing),
      ...list(3, (n) => answer(`${n}`)),
      result("plan"),
      answer("cart", "tool", { ...nothing, main: pr(7) }),
      answer("offer", "tool", asks("Take the first one?")),
      stalled(1),
    ];
    const cards = cardsOf(items, []);
    expect(names(cards)).toEqual([
      "PR stalled: acme/shop#1",
      "Write offer",
      "Write plan",
      "Answers for your other tools",
      "Nothing to do",
    ]);
    expect(cards.at(-1)).toMatchObject({ heading: "2 results need nothing from you", asker: null });
    // One alone is no stack. The open one stays where the person is.
    expect(names(cardsOf(items.slice(0, 1), []))).toEqual(["Write report"]);
    expect(names(cardsOf(items, ["task:report"])).slice(-2)).toEqual([
      "Write report",
      "Write cart",
    ]);
  });

  test("an older server makes no stack, and keeps its order", () => {
    const fields = ["asker", "about", "question", "choice", "endsAt"];
    const items = day(0).map(
      (item) =>
        Object.fromEntries(
          Object.entries(item).filter(([key]) => !fields.includes(key)),
        ) as unknown as InboxItem,
    );
    expect(cardsOf(items, [])).toEqual(items);
  });

  test("the open card stays out of a stack, and an open stack stays until its last line is gone", () => {
    const items = list(4, stalled);
    const open = items[1]!;
    const cards = cardsOf(items, open.seeds);
    expect(cards[0]).toBe(open);
    expect(sizes(cards)).toEqual([1, 3]);
    // With only 2 others, they are single too.
    expect(sizes(cardsOf(items.slice(0, 3), open.seeds))).toEqual([1, 1, 1]);

    const { seeds } = cardsOf(items, [])[0]!;
    expect(sizes(cardsOf([...items, stalled(5)], seeds))).toEqual([5]);
    expect(sizes(cardsOf(items.slice(0, 1), seeds))).toEqual([1]);
    expect(cardsOf(items.slice(0, 1), seeds).every(isStack)).toBe(true);
    expect(cardsOf([], seeds)).toEqual([]);
    expect(seeds).toEqual([stackIdOf(open)!]);
    // A line that is a card of its own now does not have the seed of the open card.
    const failed = answer("1", "tool", { lane: "problem" });
    const [single, stack] = cardsOf([failed, answer("2"), answer("3")], ["stack:tool"]);
    expect(single!.seeds).not.toContain("stack:tool");
    expect(sizes([stack!])).toEqual([2]);
  });

  test("questions come by their end, then agents, then stacks, and the lanes do not mix", () => {
    const endsAt = (day: number) => `2026-01-0${day}T00:00:00.000Z`;
    const agent = result("1", { id: "agent:1", seeds: ["agent:1"], lane: "blocking" });
    const items = [
      ...[3, 1, 2].map((day) => stalled(day, { endsAt: endsAt(day) })),
      question("a", "Waits for ever"),
      question("b", "Ends later", { endsAt: endsAt(9) }),
      question("c", "Ends first", { endsAt: endsAt(4) }),
      { ...agent, title: "Nova waits" },
      result("d", { lane: "problem", title: "Failed" }),
      ...list(3, (n) => answer(`${n}`)),
      result("e", { title: "Newest result" }),
      result("f", { title: "Older result" }),
      result("g", { lane: "outside", title: "Robin commented" }),
    ];
    const cards = cardsOf(items, []);
    expect(names(cards)).toEqual([
      "Ends first",
      "Ends later",
      "Waits for ever",
      "Nova waits",
      "PR stalled",
      "Failed",
      "Newest result",
      "Older result",
      "Answers for your other tools",
      "Robin commented",
    ]);
    expect(linesOf(cards[4]!).map(({ endsAt }) => endsAt)).toEqual([1, 2, 3].map(endsAt));
  });
});

const stackOf = (items: InboxItem[]) => cardsOf(items, []).find(isStack) as Stack;

describe("a stack", () => {
  test.each([
    ["PR stalled: acme/shop#$", "PR stalled"],
    ["Merge acme/shop#$?", "Merge"],
    ["Is shop!$ ready?", "Is ready?"],
    ["Release acme/shop#$: go?", "Release: go?"],
    ["May the old backups go?", "May the old backups go?"],
    ["acme/shop#$", "pr-watch"],
  ])("%j has the name %j", (title, name) => {
    const items = list(3, (n) => question(`${n}`, title.replace("$", `${n}`)));
    expect(stackOf(items).title).toBe(name);
  });

  test("the reference of an issue is no part of its name", () => {
    const make = (n: number) =>
      question(`${n}`, `Blocked: SHOP-${n}`, { about: thing("issue", `linear|SHOP-${n}`) });
    expect(stackOf(list(3, make)).title).toBe("Blocked");
  });

  test("says what it is about, and shows what its things share", () => {
    const at = (n: number) => `2026-01-0${n}T00:00:00.000Z`;
    const pulls = stackOf(list(3, (n) => stalled(n, { at: at(n) })));
    expect(pulls).toMatchObject({
      why: "3 pull requests wait for the same answer.",
      at: at(3),
      source: "github",
      mark: "github",
    });
    const mixed = stackOf(list(3, (n) => stalled(n, n === 2 ? { about: null } : {})));
    expect(mixed).toMatchObject({
      why: "3 questions wait for the same answer.",
      source: "workflow",
      mark: "question",
    });
    expect(stackOf(list(3, (n) => answer(`${n}`)))).toMatchObject({
      heading: "3 answers for your other tools",
      mark: "mcp",
    });
    expect(stackOf(list(3, (n) => answer(`${n}`, "agent"))).mark).toBe("swarm");
  });

  test("has nothing that belongs to one of its things", () => {
    const main = thing("file", "agent-fs|acme/main/plan.md", "plan.md");
    const [first, ...others] = list(3, stalled);
    const stack = stackOf([{ ...first!, main, sessionCount: 3 }, ...others]);
    expect(stack).toMatchObject({ main: null, about: null, sessionCount: 0 });
  });

  test("a row names the first two things, and counts the others", () => {
    expect(contentsOf(stackOf(list(7, (n) => stalled(n))), readable)).toBe(
      "shop#1, shop#2 and 5 more",
    );
    expect(contentsOf(stackOf(list(3, (n) => answer(`${n}`))), readable)).toBe(
      "Write 1, Write 2 and 1 more",
    );
  });

  test("a line says the title of its pull request once", () => {
    const stack = stackOf(list(3, (n) => stalled(n)));
    const says = (over: Partial<InboxItem>) => lineText(stalled(1, over), stack, readable);
    const about = pr(1, "A faster cart");
    const text = "Why: two checks failed.";
    const line = { number: "shop#1", name: "A faster cart", text };
    expect(says({ about, question: `A faster cart ${text}` })).toEqual(line);
    expect(says({ about, question: text })).toEqual(line);
    expect(says({ question: text })).toEqual({ ...line, name: "" });
    // Without a pull request, what differs is the name.
    expect(says({ about: null, question: text })).toEqual({
      number: null,
      name: "PR stalled: acme/shop#1",
      text,
    });
    expect(says({ about: null, title: "PR stalled", question: text })).toEqual({
      number: null,
      name: text,
      text: "",
    });
  });
});

test("a muted workflow has its questions, what ends first on top, and none of its failures", () => {
  const pr = { id: "pr", name: "pr-watch" };
  const [goal, quiet] = [
    { id: "goal", name: "goal-watch" },
    { id: "quiet", name: null },
  ];
  const items = [
    stalled(1),
    stalled(2, { endsAt: "2026-01-02T00:00:00.000Z" }),
    stalled(3, { lane: "problem" }),
    answer("4"),
    question("5", "Goal: a faster cart", { asker: workflow("goal") }),
  ];
  const idsIn = (muted: (typeof goal | typeof quiet)[], hidden: string[] = []) =>
    mutedOf(items, muted, new Set(hidden)).map(({ title, lines }) => [
      title,
      ...lines.map(({ id }) => id),
    ]);
  expect(idsIn([])).toEqual([]);
  expect(idsIn([quiet, pr])).toEqual([["Workflow"], ["pr-watch", "approval:2", "approval:1"]]);
  // A mute that did not go out yet has the place that it gets from the server: the last is first.
  const goalFirst = [
    ["goal-watch", "approval:5"],
    ["pr-watch", "approval:2", "approval:1"],
  ];
  expect(idsIn([pr], [muteOf(goal).id])).toEqual(goalFirst);
  expect(idsIn([], [muteOf(pr).id, muteOf(goal).id])).toEqual(goalFirst);
  expect(idsIn([goal, pr], [muteOf(goal).id])).toEqual(goalFirst);
});

test("a number has the name of what it counts", () => {
  expect(countOf(list(7, (n) => stalled(n)))).toBe("7 pull requests");
  expect(countOf([stalled(1, { about: null })])).toBe("1 question");
  expect(countOf(list(38, (n) => answer(`${n}`)))).toBe("38 answers");
  expect(countOf([stalled(1), result("1")])).toBe("2 things");
});
