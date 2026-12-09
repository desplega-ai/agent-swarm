import { describe, expect, test } from "bun:test";
import { keysToInvalidate, type LiveKeyContext } from "./invalidation";
import type { FileChangedEvent } from "./stream";

const CTX: LiveKeyContext = {
  endpoint: "http://fs.test",
  userId: "user-1",
  orgId: "org-1",
  driveId: "drive-1",
};
const PREFIX = ["agent-fs", "http://fs.test", "user-1", "org-1", "drive-1"];

function fileChanged(path: string, operation: FileChangedEvent["operation"] = "write") {
  return {
    type: "file.changed",
    driveId: "drive-1",
    path,
    version: 2,
    operation,
    actor: "user-2",
    at: "2026-09-30T10:00:00.000Z",
  } satisfies FileChangedEvent;
}

describe("keysToInvalidate", () => {
  test("file.changed: the file's stat, the listing of every folder above it, and the drive's recent changes", () => {
    expect(keysToInvalidate(fileChanged("/a/b/c.md"), CTX)).toEqual([
      [...PREFIX, "stat", "/a/b/c.md"],
      [...PREFIX, "ls", "/"],
      [...PREFIX, "ls", "/a/"],
      [...PREFIX, "ls", "/a/b/"],
      [...PREFIX, "recent"],
    ]);
  });
});
