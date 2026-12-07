import { describe, expect, test } from "bun:test";
import { runtimeLiveness } from "./runtime-instances";

describe("runtimeLiveness", () => {
  test("an active-but-stale row presents as stale, never as live", () => {
    expect(runtimeLiveness({ status: "active", isLive: false })).toBe("stale");
  });
});
