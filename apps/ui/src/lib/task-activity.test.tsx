import { describe, expect, test } from "bun:test";
import {
  allTasksTerminal,
  SESSION_SETTLED_POLL_MS,
  sessionRefetchInterval,
  TERMINAL_STATUSES,
} from "./task-activity";

describe("TERMINAL_STATUSES", () => {
  test("excludes in_progress — a running review must not read as terminal", () => {
    expect(TERMINAL_STATUSES.has("in_progress")).toBe(false);
  });
});

describe("allTasksTerminal", () => {
  test("false while the Lead follow-up that carries the answer is still pending", () => {
    expect(
      allTasksTerminal([{ status: "completed" }, { status: "completed" }, { status: "pending" }]),
    ).toBe(false);
  });
});

describe("sessionRefetchInterval", () => {
  test("keeps polling at the settled cadence once every task is terminal, never stops", () => {
    // Tasks can join a settled chain (defer wake-ups, the Lead follow-up), so this must not be `false`.
    const interval = sessionRefetchInterval({
      root: { status: "completed" },
      chain: [{ status: "completed" }],
    });
    expect(interval).toBe(SESSION_SETTLED_POLL_MS);
    expect(typeof interval).toBe("number");
  });
});
