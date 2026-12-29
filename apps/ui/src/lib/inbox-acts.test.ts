import { describe, expect, test } from "bun:test";
import type { InboxItem } from "@/api/types";
import { backText, createOutbox, goneText, nameOf, partsByMarks, takenBy } from "./inbox-acts";

const thing = (id: string, marks = 1) =>
  ({
    id,
    title: `Write ${id}`,
    seeds: [],
    marks: Array.from({ length: marks }, (_, i) => ({ itemType: "to_read", itemId: `${id}-${i}` })),
  }) as InboxItem;

test("one write has at most the limit of marks, and a thing is never in two writes", () => {
  const items = [thing("a", 2), thing("b", 2), thing("c", 3), thing("d", 1), thing("e", 1)];
  const parts = partsByMarks(items, 4);
  expect(parts.map((part) => part.map(({ id }) => id).join(""))).toEqual(["ab", "cd", "e"]);
  expect(
    partsByMarks(
      Array.from({ length: 201 }, () => thing("a")),
      200,
    ),
  ).toHaveLength(2);
});

describe("createOutbox", () => {
  /** One call for each part. `ends` answers it, and the one with "c" fails. */
  const setup = (parts: InboxItem[][]) => {
    const outbox = createOutbox(4);
    const ends: (() => void)[] = [];
    const result = outbox.send(
      parts,
      (part) =>
        new Promise((resolve, reject) => {
          const fails = part.some(({ id }) => id === "c");
          ends.push(() => (fails ? reject(new Error("No access")) : resolve(undefined)));
        }),
    );
    return { outbox, ends, result };
  };
  const single = (ids: string) => [...ids].map((id) => [thing(id)]);

  test("a part that fails takes only its own things out of what went out", async () => {
    const [a, b, c, d, e] = [..."abcde"].map((id) => thing(id));
    const { outbox, ends, result } = setup([[a!, b!], [c!, d!], [e!]]);
    for (const end of ends) end();
    expect(await result).toEqual({
      sent: [a!, b!, e!],
      failed: [
        { item: c!, reason: "No access" },
        { item: d!, reason: "No access" },
      ],
      note: undefined,
    });
    await Bun.sleep(0);
    expect(outbox.isBusy()).toBe(false);
  });

  test("sends 4 at a time, and goes on after a call that fails", async () => {
    const { ends } = setup(single("abcdef"));
    expect(ends).toHaveLength(4);
    ends[2]!();
    await Bun.sleep(0);
    expect(ends).toHaveLength(5);
    ends[0]!();
    await Bun.sleep(0);
    expect(ends).toHaveLength(6);
  });

  test("sends all at once when the page can stop", () => {
    const { outbox, ends } = setup(single("abcdefghi"));
    outbox.rush();
    expect(ends).toHaveLength(9);
  });
});

test("a line names one thing, and counts several", () => {
  expect(nameOf([thing("a")])).toBe("Write a");
  expect(nameOf([thing("a"), thing("b")])).toBe("2 things");
  const inLater = { ...thing("c"), snoozeUntil: "2026-01-02T09:00:00.000Z" };
  const waits = { ...thing("d"), lane: "review" } as InboxItem;
  expect(backText(0, [inLater])).toBe("Back in Later");
  expect(backText(0, [inLater, waits])).toBe("Back in the queue");
  expect(backText(6, [waits])).toBe("6 sent. 1 is back");
  expect(backText(5, [waits, inLater])).toBe("5 sent. 2 are back");
  const why = "Robin answered this first.";
  expect(goneText(0, 1, why)).toBe(why);
  expect(goneText(6, 1, why)).toBe("6 sent. Robin answered this first.");
  expect(goneText(4, 3, why)).toBe("4 sent. 3 did not wait any more.");
});

test("each act of the list takes only what it can do something with", () => {
  const on = (id: string, over: Partial<InboxItem>) => ({ ...thing(id), ...over }) as InboxItem;
  const items = [
    on("question", { lane: "blocking", approval: { id: "q", workflowRunId: null } }),
    on("agent", { lane: "blocking" }),
    on("result", { lane: "review" }),
    on("later", { snoozeUntil: "2026-01-02T09:00:00.000Z" }),
    on("closed", { closedReason: "merged" }),
    on("answered", { ended: { how: "answered", by: "You", answer: "Close", at: "" }, marks: [] }),
    on("working", {}),
  ];
  const idsOf = (mayDiscard: boolean) =>
    Object.fromEntries(
      Object.entries(takenBy(items, mayDiscard)).map(([act, taken]) => [
        act,
        taken.map(({ id }) => id),
      ]),
    );
  const taken = {
    done: ["result"],
    later: ["question", "agent", "result"],
    discard: ["question"],
    back: ["later", "closed"],
  };
  expect(idsOf(true)).toEqual(taken);
  expect(idsOf(false)).toEqual({ ...taken, discard: [] });
});
