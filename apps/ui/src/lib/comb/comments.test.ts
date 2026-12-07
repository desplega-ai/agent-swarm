import { describe, expect, test } from "bun:test";
import type { CommentListEntry } from "../agent-fs/types";
import {
  COMMENT_PAGE_SIZE,
  commentCombPath,
  commentReadPaths,
  commentWritePath,
  listFileThreads,
} from "./comments";

function thread(
  id: string,
  createdAt: string,
  overrides: Partial<CommentListEntry> = {},
): CommentListEntry {
  return {
    id,
    path: "comb-qa/notes.md",
    body: id,
    author: "u",
    resolved: false,
    replyCount: 0,
    createdAt,
    updatedAt: createdAt,
    replies: [],
    ...overrides,
  };
}

describe("comment paths", () => {
  test("Comb writes the live/ form and reads both stored forms", () => {
    expect(commentWritePath("/comb-qa/notes.md")).toBe("comb-qa/notes.md");
    expect(commentReadPaths("/comb-qa/notes.md")).toEqual([
      "comb-qa/notes.md",
      "/comb-qa/notes.md",
    ]);
    expect(commentCombPath("comb-qa/notes.md")).toBe("/comb-qa/notes.md");
    expect(commentCombPath("/comb-qa/notes.md")).toBe("/comb-qa/notes.md");
    expect(commentCombPath("//comb-qa/notes.md")).toBe("/comb-qa/notes.md");
  });
});

/** `count` threads, newest first, one second apart. */
function threads(prefix: string, count: number, start = Date.UTC(2026, 8, 30)) {
  return Array.from({ length: count }, (_, i) =>
    thread(`${prefix}${i}`, new Date(start - i * 1000).toISOString()),
  );
}

describe("listFileThreads", () => {
  test("pages each path form until a short page", async () => {
    const stored: Record<string, CommentListEntry[]> = {
      "comb-qa/notes.md": threads("a", COMMENT_PAGE_SIZE + 5),
      "/comb-qa/notes.md": threads("b", 3, Date.UTC(2026, 8, 29)),
    };
    const calls: string[] = [];
    const result = await listFileThreads(
      commentReadPaths("/comb-qa/notes.md"),
      async (path, offset, limit) => {
        calls.push(`${path}@${offset}`);
        return stored[path].slice(offset, offset + limit);
      },
    );
    expect(calls.sort()).toEqual([
      "/comb-qa/notes.md@0",
      "comb-qa/notes.md@0",
      "comb-qa/notes.md@200",
    ]);
    expect(result.threads).toHaveLength(COMMENT_PAGE_SIZE + 8);
    expect(result.truncated).toBe(false);
    expect(result.threads[0].id).toBe("a0");
  });
});
