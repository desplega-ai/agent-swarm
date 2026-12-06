import { describe, expect, test } from "bun:test";
import { normalizeSessionLogs } from "../src/logs-parser";
import fixture from "./fixtures/cursor-qa-sessions.json";

describe("cursor reader", () => {
  // Real rows from two local cursor e2e sessions: a swarm MCP store-progress
  // call, and a shell call cancelled mid-run.
  test("real persisted rows render with no unknown rows", () => {
    const parsed = normalizeSessionLogs(fixture);
    expect(parsed.gate).toEqual({ total: 48, ok: 48, bad: 0, passed: true });
    expect(parsed.items.some((item) => item.kind === "unknown")).toBe(false);
  });
});
