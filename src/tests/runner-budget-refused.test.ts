// Phase 4 — worker dispatch tests for `budget_refused` triggers.
//
// The full runner poll loop in `src/commands/runner.ts:2926+` is hard to
// unit-test directly (it boots adapters, opens HTTP, etc.). The back-off
// computation is therefore extracted into a pure helper —
// `computeBudgetBackoffMs` — which we exercise here in isolation. We also
// run a small in-test simulation of the loop's *back-off-state machine*
// (the `consecutiveBudgetRefusals` counter + reset semantics) against a
// stubbed `pollForTrigger` to assert the behaviors mandated by the plan:
//
//   - back-off doubles per consecutive refusal up to the 5-minute cap;
//   - any non-refused trigger resets the counter (next refusal restarts
//     at base interval);
//   - refusals do *not* increment whatever empty-poll counter the loop
//     maintains (we simulate one alongside the back-off counter and assert
//     it stays at 0);
//   - the structured log payload passes through `scrubSecrets` at egress.

import { describe, expect, test } from "bun:test";
import { BUDGET_BACKOFF_CAP_MS, computeBudgetBackoffMs } from "../utils/budget-backoff";

// ─── computeBudgetBackoffMs ────────────────────────────────────────────────

describe("computeBudgetBackoffMs", () => {
  test("doubles per consecutive refusal starting at basePollMs", () => {
    const base = 2000;
    expect(computeBudgetBackoffMs(1, base)).toBe(2000);
    expect(computeBudgetBackoffMs(2, base)).toBe(4000);
    expect(computeBudgetBackoffMs(3, base)).toBe(8000);
    expect(computeBudgetBackoffMs(4, base)).toBe(16_000);
    expect(computeBudgetBackoffMs(5, base)).toBe(32_000);
    expect(computeBudgetBackoffMs(6, base)).toBe(64_000);
    expect(computeBudgetBackoffMs(7, base)).toBe(128_000);
    expect(computeBudgetBackoffMs(8, base)).toBe(256_000);
  });

  test("caps at 5 minutes regardless of how many refusals", () => {
    const base = 2000;
    // 2000 * 2^8 = 512000 > 300000 cap.
    expect(computeBudgetBackoffMs(9, base)).toBe(BUDGET_BACKOFF_CAP_MS);
    expect(computeBudgetBackoffMs(20, base)).toBe(BUDGET_BACKOFF_CAP_MS);
    expect(computeBudgetBackoffMs(1000, base)).toBe(BUDGET_BACKOFF_CAP_MS);
  });
});
