import { describe, expect, test } from "bun:test";
import type { CommentEntry, CommentListEntry } from "../agent-fs/types";
import {
  type FilterFacts,
  filterThreads,
  searchNeedle,
  threadMatchesSearch,
} from "./thread-filter";
import type { ThreadSwarmState } from "./thread-status";

let seq = 0;

function comment(overrides: Partial<CommentEntry> = {}): CommentEntry {
  seq++;
  return {
    id: `c${seq}`,
    path: "docs/a.md",
    body: "A comment",
    author: "u-ann",
    resolved: false,
    replyCount: 0,
    createdAt: "2026-09-30T10:00:00.000Z",
    updatedAt: "2026-09-30T10:00:00.000Z",
    ...overrides,
  };
}

function thread(
  overrides: Partial<CommentEntry> = {},
  replies: CommentEntry[] = [],
): CommentListEntry {
  return { ...comment(overrides), replyCount: replies.length, replies };
}

const NAMES: Record<string, string> = {
  "u-ann": "Ann Lee",
  "u-bob": "Bob Chen",
  "u-swarm": "Swarm",
};
const authorName = (entry: CommentEntry) => entry.authorDisplayName || NAMES[entry.author] || "";

describe("threadMatchesSearch", () => {
  const t = thread(
    {
      body: "Tighten this intro",
      quote: { exact: "The goal of this introduction", prefix: "", suffix: "" },
    },
    [comment({ author: "u-bob", body: "Platform goes first" })],
  );

  test("matches the comment text, case-insensitive", () => {
    expect(threadMatchesSearch(t, searchNeedle("TIGHTEN"), authorName)).toBe(true);
  });
});

describe("filterThreads and countByFilter", () => {
  const a = thread({ body: "@swarm add a cost risk" });
  const b = thread({ body: "Who owns the invites?", author: "u-bob" });
  const c = thread({ body: "Cost looks fine", author: "u-bob" });
  const facts: FilterFacts = {
    me: "u-ann",
    states: new Map<string, ThreadSwarmState>([[a.id, { kind: "unsent" }]]),
  };

  test("keeps the threads that match both the search and the filter, in order", () => {
    expect(filterThreads([a, b, c], { needle: "cost", filter: "all" }, facts, authorName)).toEqual([
      a,
      c,
    ]);
    expect(
      filterThreads([a, b, c], { needle: "cost", filter: "unsent" }, facts, authorName),
    ).toEqual([a]);
    expect(filterThreads([a, b, c], { needle: "", filter: "all" }, facts, authorName)).toEqual([
      a,
      b,
      c,
    ]);
  });
});
