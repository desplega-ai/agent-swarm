import { describe, expect, test } from "bun:test";
import {
  buildNightlyReport,
  DEFAULT_PROVIDERS,
  type NightlyReport,
  nightlyMarkdown,
} from "../../scripts/e2e/nightly-report";
import type { E2eResult, HarnessResult } from "../../scripts/e2e/report";

const coverage: E2eResult["coverage"] = {
  routes: { total: 352, covered: 16, percent: 4.5, byGroup: {}, uncovered: [], unknown: [] },
  mcpTools: { total: 114, covered: 4, percent: 3.5, uncovered: [] },
};

function contractResult(ok = true): E2eResult {
  return {
    startedAt: "2026-09-04T03:23:00.000Z",
    durationMs: 5_000,
    sut: { port: 1, dbPath: "/tmp/db", logPath: "/tmp/log" },
    scenarios: [
      { name: "health", status: "pass", durationMs: 2 },
      {
        name: "auth",
        status: ok ? "pass" : "fail",
        durationMs: 17,
        error: ok ? undefined : "boom",
      },
    ],
    harness: [],
    coverage,
    gates: { minRouteCoverage: 3, minToolCoverage: 2, passed: true },
    ok,
  };
}

function leg(provider: string, overrides: Partial<HarnessResult> = {}): HarnessResult {
  const cost = {
    records: 1,
    totalUsd: 0.0123,
    inputTokens: 1000,
    outputTokens: 20,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costSource: "harness",
  };
  return {
    provider: provider === "claude-sdk" ? "claude" : provider,
    transport: provider === "claude-sdk" ? "sdk" : undefined,
    model: `${provider}-model`,
    status: "pass",
    durationMs: 9_000,
    attempts: [{ status: "pass", durationMs: 9_000, cost }],
    cost,
    totalCostUsd: cost.totalUsd,
    ...overrides,
  };
}

function harnessResult(legs: HarnessResult[]): E2eResult {
  return {
    ...contractResult(),
    scenarios: [{ name: "health", status: "pass", durationMs: 2 }],
    harness: legs,
  };
}

const base = {
  providers: DEFAULT_PROVIDERS,
  previous: [] as NightlyReport[],
  runId: "42",
  runUrl: "https://example.test/runs/42",
  sha: "abcdef1234567890",
  generatedAt: "2026-09-04T03:30:00.000Z",
  credentialWarnDays: 3,
};

describe("nightly report", () => {
  test("fails on a missing leg and on a failed leg, with the log tail in details", () => {
    const failed = leg("codex", {
      status: "fail",
      error: "codex task finished with status failed",
      failureKind: "task",
      attempts: [
        {
          status: "fail",
          durationMs: 3_000,
          error: "codex task finished with status failed",
          failureKind: "task",
          logTail: "EACCES: permission denied, open 'AGENTS.md'",
        },
        {
          status: "fail",
          durationMs: 3_000,
          error: "codex task finished with status failed",
          failureKind: "task",
          logTail: "EACCES again",
        },
      ],
      cost: undefined,
      totalCostUsd: 0,
    });
    const report = buildNightlyReport({
      ...base,
      results: [contractResult(), harnessResult([leg("claude")]), harnessResult([failed])],
    });
    expect(report.ok).toBe(false);
    expect(report.missingLegs).toEqual(["claude-sdk", "pi", "opencode", "dsh"]);
    expect(report.warnings).toContain("pi: no result file from the leg.");
    expect(report.warnings).toContain("codex: needed 2 attempts.");
    const markdown = nightlyMarkdown(report, [], DEFAULT_PROVIDERS);
    expect(markdown).toContain("## Nightly E2E: FAIL");
    expect(markdown).toContain("| codex | codex-model | FAIL | 2 |");
    expect(markdown).toContain("| pi | | MISSING |");
    expect(markdown).toContain("codex attempt 1: codex task finished with status failed (task)");
    expect(markdown).toContain("EACCES: permission denied");
    const issue = nightlyMarkdown(report, [], DEFAULT_PROVIDERS, { logTails: false });
    expect(issue).not.toContain("EACCES");
    expect(issue).toContain("Worker log tails for the failed attempts are in the [run summary]");
  });
});
