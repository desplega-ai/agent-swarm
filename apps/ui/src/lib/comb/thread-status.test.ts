import { describe, expect, test } from "bun:test";
import type { CommentEntry, CommentListEntry } from "../agent-fs/types";
import { swarmThreadStatus } from "./thread-status";

const TASK = "0b8e1f5c-3d2a-4c6b-9e7f-1a2b3c4d5e6f";
const SERVICE = "u-swarm";
let seq = 0;

function comment(overrides: Partial<CommentEntry> = {}): CommentEntry {
  seq++;
  return {
    id: `c${seq}`,
    path: "docs/a.md",
    body: "@swarm fix this",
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

const sent = (task = TASK) =>
  comment({ body: `[comb:sent task=${task}] Sent to the swarm`, author: SERVICE });

describe("swarmThreadStatus", () => {
  test("an open root that was not sent is unsent, with or without @swarm", () => {
    expect(swarmThreadStatus(thread(), SERVICE)).toEqual({ kind: "unsent" });
    expect(swarmThreadStatus(thread({ body: "looks good" }), SERVICE)).toEqual({ kind: "unsent" });
  });

  test("a sent thread carries its task and waits for an answer", () => {
    expect(swarmThreadStatus(thread({}, [sent()]), SERVICE)).toEqual({
      kind: "sent",
      taskId: TASK,
      answered: false,
    });
  });

  test("a marker from someone other than the service account is not a sent reply", () => {
    const fake = comment({ body: `[comb:sent task=${TASK}]`, author: "u-bob" });
    expect(swarmThreadStatus(thread({}, [fake]), SERVICE)).toEqual({ kind: "unsent" });
  });
});
