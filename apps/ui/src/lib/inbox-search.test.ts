import { describe, expect, test } from "bun:test";
import { hasWords, searchWords, wordPattern } from "../../../../src/utils/search-words";
import type { InboxItem } from "../api/types";
import { inOrder, searchTexts } from "./inbox-search";
import { splitMatches } from "./session-search";

const question: InboxItem = {
  id: "approval:1",
  seeds: ["approval:1"],
  lane: "blocking",
  source: "workflow",
  title: "PR stalled",
  why: "Two checks failed",
  agent: { id: "a1", name: "Nova" },
  asker: { kind: "workflow", id: "w1", name: "pr-watch" },
  about: {
    kind: "pull-request",
    ref: "gitlab|acme/shop#208",
    title: "Second payment provider",
    url: null,
    state: "open",
  },
  at: "2026-01-01T00:00:00.000Z",
  main: null,
  approval: { id: "1", workflowRunId: null },
  failedTaskId: null,
  sessionCount: 0,
  marks: [],
  snoozeUntil: null,
  closedReason: null,
};

const readable = (text: string | null) => text ?? "";

describe("the search of the inbox", () => {
  const texts = searchTexts(question, readable, "GitLab");
  test.each([
    ["pay stalled", true],
    ["  STALLED   Pay ", true],
    ["208", true],
    ["#208", true],
    ["shop!208", true],
    ["acme/shop#208", true],
    ["nova checks", true],
    ["pr-watch", true],
    ["gitlab second", true],
    // Not at the start of a word.
    ["ment", false],
    ["08", false],
    ["pay robin", false],
    // Signs only separate words.
    ["pay.*", true],
    ["50%", false],
  ])("%j finds it: %j", (query, isFound) => {
    expect(hasWords(searchWords(query), texts)).toBe(isFound);
  });

  test("in Later, the reason finds it too", () => {
    const later = { ...question, lane: null, snoozeUntil: "2026-01-02T09:00:00.000Z" };
    expect(hasWords(["back", "checks"], searchTexts(later, readable, "GitLab"))).toBe(true);
  });

  test("letters of all languages make a word", () => {
    expect(hasWords(["ca", "más"], ["Más café"])).toBe(true);
    expect(hasWords(["s", "é"], ["Más café"])).toBe(false);
  });

  test("two answers of the server are one list, and what grew since then is one thing", () => {
    const left = (day: number, ...seeds: string[]): InboxItem => ({
      ...question,
      id: seeds[0]!,
      seeds,
      ended: { how: "done", at: `2026-01-0${day}T09:00:00.000Z`, by: "You", answer: null },
    });
    const answer = [left(4, "task:4", "task:2"), left(1, "task:1")];
    const loaded = [left(3, "task:3"), left(2, "task:2"), left(1, "task:1")];
    const ids = inOrder([...answer, ...loaded]).map(({ id }) => id);
    expect(ids).toEqual(["task:4", "task:3", "task:1"]);
  });

  const marked = (title: string, query: string) =>
    splitMatches(title, searchWords(query), wordPattern)
      .map(({ text, match }) => (match ? `[${text}]` : text))
      .join("");
  test.each([
    ["Repay the payment of the shop", "shop pay", "Repay the [pay]ment of the [shop]"],
    ["Payment", "pay payment", "[Payment]"],
    ["shop#208", "208", "shop#[208]"],
    ["Repay", "pay", "Repay"],
    ["Repay", "", "Repay"],
  ])("in %j, %j marks %j", (title, query, result) => {
    expect(marked(title, query)).toBe(result);
  });
});
