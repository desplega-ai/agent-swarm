import { describe, expect, test } from "bun:test";
import { AgentFsError } from "../agent-fs/client";
import type { DiffChange } from "../agent-fs/types";
import { canRevert, revertOutcome } from "./review";

describe("canRevert", () => {
  const changed: DiffChange[] = [
    { type: "remove", content: "a", oldLine: 1 },
    { type: "add", content: "b", newLine: 1 },
  ];
  const ready = { changes: changed, currentVersion: 3, to: 3, stale: false };

  test("after a loaded diff with changes, on the current head", () => {
    expect(canRevert(ready)).toBe(true);
  });

  test("not when the head moved on, or is unknown", () => {
    expect(canRevert({ ...ready, currentVersion: 4 })).toBe(false);
    expect(canRevert({ ...ready, currentVersion: undefined })).toBe(false);
  });
});

describe("revertOutcome", () => {
  const conflict = new AgentFsError(
    409,
    "EDIT_CONFLICT",
    "Expected version 3 but file is at version 4",
  );

  test("409 with a newer head that stat already knows", () => {
    expect(revertOutcome(conflict, 4, 3)).toEqual({
      kind: "stale",
      newer: 4,
      message: "Expected version 3 but file is at version 4",
    });
  });
});
