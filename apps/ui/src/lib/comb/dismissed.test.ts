import { describe, expect, test } from "bun:test";
import { dismissedStorageKey } from "./dismissed";

describe("dismissed sends", () => {
  test("one key per swarm, user, and drive", () => {
    const drive = { orgId: "o", driveId: "d" };
    const key = dismissedStorageKey("https://a", "u1", drive);
    expect(key).not.toBe(dismissedStorageKey("https://b", "u1", drive));
    expect(key).not.toBe(dismissedStorageKey("https://a", "u2", drive));
    expect(key).not.toBe(dismissedStorageKey("https://a", "u1", { orgId: "o", driveId: "e" }));
  });
});
