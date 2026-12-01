import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { markCodexChainLostFile } from "../../scripts/e2e/codex-chain-lost";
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
  test("passes when the contract and every leg pass", () => {
    const report = buildNightlyReport({
      ...base,
      results: [
        contractResult(),
        ...DEFAULT_PROVIDERS.map((provider) => harnessResult([leg(provider)])),
      ],
    });
    expect(report.ok).toBe(true);
    expect(report.missingLegs).toEqual([]);
    expect(report.totalCostUsd).toBeCloseTo(0.0738, 6);
    expect(report.warnings).toEqual([]);
    const markdown = nightlyMarkdown(report, [], DEFAULT_PROVIDERS);
    expect(markdown).toContain("## Nightly E2E: PASS");
    expect(markdown).toContain("6/6 harness legs passed");
    expect(markdown).toContain("| claude | claude-model | PASS | 1 |");
    expect(markdown).not.toContain("### Warnings");
  });

  test("a codex chain the cache did not keep fails the nightly even when the task passed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "nightly-chain-lost-"));
    try {
      const path = join(dir, "e2e-results.json");
      await Bun.write(path, JSON.stringify(harnessResult([leg("codex")])));
      const others = DEFAULT_PROVIDERS.filter((provider) => provider !== "codex");
      const build = async () =>
        buildNightlyReport({
          ...base,
          ref: "refs/heads/main",
          results: [
            contractResult(),
            ...others.map((provider) => harnessResult([leg(provider)])),
            (await Bun.file(path).json()) as E2eResult,
          ],
        });
      expect((await build()).ok).toBe(true);

      expect(await markCodexChainLostFile(path)).toBe(true);
      const report = await build();
      expect(report.ok).toBe(false);
      const codex = report.harness.find((candidate) => candidate.provider === "codex");
      expect(codex).toMatchObject({ status: "fail", failureKind: "auth-chain" });
      expect(codex?.attempts.at(-1)).toMatchObject({ status: "fail", failureKind: "auth-chain" });
      expect(nightlyMarkdown(report, [], DEFAULT_PROVIDERS)).toContain("## Nightly E2E: FAIL");
      expect(await markCodexChainLostFile(join(dir, "missing.json"))).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("off main, the codex leg is a SKIP row, not a missing leg", () => {
    const others = DEFAULT_PROVIDERS.filter((provider) => provider !== "codex");
    const results = [contractResult(), ...others.map((provider) => harnessResult([leg(provider)]))];
    const offMain = buildNightlyReport({ ...base, results, ref: "refs/heads/fix/x" });
    expect(offMain.ok).toBe(true);
    expect(offMain.missingLegs).toEqual([]);
    expect(offMain.skippedLegs).toEqual(["codex"]);
    const markdown = nightlyMarkdown(offMain, [], DEFAULT_PROVIDERS);
    expect(markdown).toContain("5/5 harness legs passed · 1 skipped");
    expect(markdown).toContain("| codex | | SKIP | | | | | main only:");

    for (const ref of ["refs/heads/main", undefined]) {
      const report = buildNightlyReport({ ...base, results, ref });
      expect(report.ok).toBe(false);
      expect(report.missingLegs).toEqual(["codex"]);
      expect(report.skippedLegs).toEqual([]);
    }
  });

  test("keeps both Claude transports and fails if either leg is missing or fails", () => {
    const cli = leg("claude", { transport: "cli" });
    const sdk = leg("claude-sdk", {
      status: "fail",
      error: "SDK task failed",
      attempts: [{ status: "fail", durationMs: 1, error: "SDK task failed" }],
      totalCostUsd: 0.02,
    });
    const results = [contractResult(), harnessResult([cli]), harnessResult([sdk])];
    const providers = ["claude", "claude-sdk"];
    for (const ordered of [results, [...results].reverse()]) {
      const report = buildNightlyReport({ ...base, providers, results: ordered });
      expect(report.ok).toBe(false);
      expect(report.harness).toHaveLength(2);
      expect(report.missingLegs).toEqual([]);
      expect(report.totalCostUsd).toBeCloseTo(0.0323, 6);
      const markdown = nightlyMarkdown(report, [], providers);
      expect(markdown).toContain("| claude | claude-model | PASS |");
      expect(markdown).toContain("| claude-sdk | claude-sdk-model | FAIL |");
      expect(markdown).toContain("claude-sdk attempt 1: SDK task failed");
      expect(markdown).toContain("$0.0123 | fail ($0.0200) | $0.0323");
    }
    for (const [present, missing] of [
      [cli, "claude-sdk"],
      [sdk, "claude"],
    ] as const) {
      const report = buildNightlyReport({
        ...base,
        providers,
        results: [contractResult(), harnessResult([present])],
      });
      expect(report.ok).toBe(false);
      expect(report.missingLegs).toEqual([missing]);
    }
  });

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

  test("warns on a missing cost record, an expiring credential, and a failed contract", () => {
    const codex = leg("codex", { credentialExpiresAt: "2026-09-06T00:00:00.000Z" });
    const opencode = leg("opencode", {
      cost: { ...leg("opencode").cost!, records: 0, totalUsd: 0 },
      totalCostUsd: 0,
    });
    const report = buildNightlyReport({
      ...base,
      results: [contractResult(false), harnessResult([leg("claude"), codex, leg("pi"), opencode])],
    });
    expect(report.ok).toBe(false);
    expect(report.warnings).toContainEqual(
      expect.stringContaining("codex: the seeded OAuth access token expires in 1.9 days"),
    );
    expect(report.warnings).toContain(
      "opencode: the task passed but the API stored no cost record.",
    );
    const markdown = nightlyMarkdown(report, [], DEFAULT_PROVIDERS);
    expect(markdown).toContain("| auth | FAIL | boom |");
    expect(markdown).toContain("| opencode | opencode-model | PASS | 1 | 9.0s | no record |");
  });

  test("a contract job killed mid-run reports the scenarios it got through", () => {
    const partial: E2eResult = {
      ...contractResult(false),
      gates: { minRouteCoverage: 3, minToolCoverage: 2, failures: ["stopped"], passed: false },
      partial: { completed: 2, lastScenario: "auth" },
    };
    const report = buildNightlyReport({
      ...base,
      results: [partial, ...DEFAULT_PROVIDERS.map((provider) => harnessResult([leg(provider)]))],
    });
    expect(report.ok).toBe(false);
    expect(report.contract?.partial).toEqual({ completed: 2, lastScenario: "auth" });
    expect(report.warnings).toContainEqual(
      expect.stringContaining("The contract job stopped after auth (2 scenarios)"),
    );
    expect(report.warnings).not.toContain("Coverage gates failed in the contract job.");
    expect(nightlyMarkdown(report, [], DEFAULT_PROVIDERS)).toContain("| auth | FAIL | boom |");
  });

  test("normalizes a legacy leg without attempts and orders the trend newest first", () => {
    const legacy = {
      provider: "claude",
      model: "m",
      status: "pass",
      durationMs: 1,
    } as HarnessResult;
    const older: NightlyReport = {
      ...buildNightlyReport({
        ...base,
        results: [contractResult(), harnessResult([leg("claude")])],
      }),
      runId: "41",
      runUrl: "https://example.test/runs/41",
      generatedAt: "2026-09-03T03:30:00.000Z",
    };
    const report = buildNightlyReport({
      ...base,
      previous: [older],
      results: [contractResult(), harnessResult([legacy])],
    });
    expect(report.harness[0]?.attempts).toHaveLength(1);
    expect(report.harness[0]?.totalCostUsd).toBe(0);
    const markdown = nightlyMarkdown(report, [older], DEFAULT_PROVIDERS);
    const rows = markdown.split("\n").filter((line) => line.startsWith("| [2026-09-0"));
    expect(rows[0]).toContain("[2026-09-04](https://example.test/runs/42)");
    expect(rows[1]).toContain("[2026-09-03](https://example.test/runs/41)");
    expect(rows[1]).toContain("$0.0123");
  });
});
