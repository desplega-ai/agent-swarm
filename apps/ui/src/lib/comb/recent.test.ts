import { describe, expect, test } from "bun:test";
import { viewedStorageKey } from "./recent";

describe("recently viewed", () => {
  test("the key is per swarm, per agent-fs user, and per drive", () => {
    const a = viewedStorageKey("https://api.one", "u1", { orgId: "o", driveId: "d1" });
    expect(a).not.toBe(viewedStorageKey("https://api.two", "u1", { orgId: "o", driveId: "d1" }));
    expect(a).not.toBe(viewedStorageKey("https://api.one", "u2", { orgId: "o", driveId: "d1" }));
    expect(a).not.toBe(viewedStorageKey("https://api.one", "u1", { orgId: "o", driveId: "d2" }));
  });
});
