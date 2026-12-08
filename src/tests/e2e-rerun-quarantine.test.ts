import { describe, expect, test } from "bun:test";
import { quarantineProblems } from "../../scripts/e2e/quarantine";
import { failsRun, type ScenarioResult } from "../../scripts/e2e/report";
import { settleRerun } from "../../scripts/e2e/rerun";

const entry = {
  scenario: "auth",
  owner: "picateclas",
  reason: "socket race",
  expires: "2026-11-20",
};

describe("quarantine file", () => {
  test("an expired, unknown or duplicate entry fails the run", () => {
    const known = new Set(["auth", "tasks"]);
    expect(quarantineProblems([entry], known, "2026-11-20")).toEqual([]);
    expect(quarantineProblems([entry], known, "2026-11-21")).toEqual([
      "quarantine for auth expired on 2026-11-20 (owner picateclas): fix the scenario or extend the entry",
    ]);
    expect(quarantineProblems([{ ...entry, scenario: "atuh" }], known, "2026-11-01")).toEqual([
      "quarantine entry atuh matches no scenario",
    ]);
    expect(quarantineProblems([entry, entry], known, "2026-11-01")).toEqual([
      "quarantine lists auth twice",
    ]);
  });
});

describe("rerun", () => {
  const first: ScenarioResult = { name: "a", status: "fail", durationMs: 1000, error: "timeout" };

  test("fail or skip on rerun stays fail with the rerun error", () => {
    for (const status of ["fail", "skip"] as const) {
      const settled = settleRerun(first, { name: "a", status, durationMs: 5, error: "again" });
      expect(settled.status).toBe("fail");
      expect(settled.error).toBe("again");
      expect(failsRun(settled)).toBe(true);
    }
  });

  test("a rerun that could not boot keeps the first failure", () => {
    const settled = settleRerun(first, { error: "API did not boot" });
    expect(settled.status).toBe("fail");
    expect(settled.error).toBe("timeout; rerun did not run: API did not boot");
    expect(settled.attempts).toHaveLength(2);
  });
});
