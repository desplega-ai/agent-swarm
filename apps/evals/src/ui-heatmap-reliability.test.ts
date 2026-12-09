import { describe, expect, test } from "bun:test";
import {
  FLAG_MIN_CONFIGS,
  type HeatmapAnyRow,
  type ReliabilityConfig,
  type ReliabilityResponse,
  reliabilityRows,
  scenarioHealth,
  type TrendPoint,
  trendLine,
} from "../ui/src/lib/suite-analytics.ts";

function any(o: Partial<HeatmapAnyRow>): HeatmapAnyRow {
  return {
    scenarioId: "s",
    graded: 9,
    passed: 4,
    passRate: 4 / 9,
    configs: 3,
    configsPassing: 2,
    ...o,
  };
}

describe("scenarioHealth: what the any-config row says about a scenario", () => {
  test("no config passes it: broken or too hard", () => {
    expect(scenarioHealth(any({ passed: 0, passRate: 0, configsPassing: 0 }))).toBe(
      "broken-or-hard",
    );
  });

  test("every graded attempt passes: saturated", () => {
    expect(scenarioHealth(any({ passed: 9, passRate: 1, configsPassing: 3 }))).toBe("saturated");
  });

  test("a split result is mixed", () => {
    expect(scenarioHealth(any({}))).toBe("mixed");
  });

  test("fewer configs than the minimum is thin, whatever the colours say", () => {
    const row = any({ configs: FLAG_MIN_CONFIGS - 1, passed: 0, passRate: 0, configsPassing: 0 });
    expect(scenarioHealth(row)).toBe("thin");
    expect(scenarioHealth(undefined)).toBe("thin");
    expect(scenarioHealth(any({ graded: 0, passed: 0, passRate: null }))).toBe("thin");
  });
});

function point(o: Partial<TrendPoint> & { runId: string; createdAt: string }): TrendPoint {
  return {
    runName: null,
    scenarios: 6,
    attempts: 18,
    score: 0.7,
    scoreCi: { lo: 0.6, hi: 0.8 },
    passRate: 0.5,
    ...o,
  };
}

function cfg(id: string, o: Partial<ReliabilityConfig> = {}): ReliabilityConfig {
  return {
    configId: id,
    harness: "claude",
    resolvedModel: "m",
    fullCoverage: true,
    lowN: false,
    attempts: 18,
    passAt1: 0.8,
    curve: [
      { k: 1, passPowK: 0.8, passAtK: 0.8, scenarios: 6 },
      { k: 2, passPowK: 0.6, passAtK: 0.9, scenarios: 6 },
      { k: 3, passPowK: 0.5, passAtK: 0.95, scenarios: 4 },
    ],
    trend: [],
    ...o,
  };
}

function rel(configs: ReliabilityConfig[]): ReliabilityResponse {
  return { suiteVersion: "swarm-evals@1.0", generatedAt: "2026-09-30T00:00:00Z", maxK: 3, configs };
}

describe("reliabilityRows", () => {
  test("ranks by pass^k, then pass@1, and reports the gap repeating costs", () => {
    const { rows } = reliabilityRows(
      rel([
        cfg("steady", {
          passAt1: 0.7,
          curve: [
            { k: 1, passPowK: 0.7, passAtK: 0.7, scenarios: 6 },
            { k: 2, passPowK: 0.65, passAtK: 0.7, scenarios: 6 },
          ],
        }),
        cfg("flaky", { passAt1: 0.9 }),
      ]),
      2,
    );
    expect(rows.map((r) => r.configId)).toEqual(["steady", "flaky"]);
    expect(rows[0]?.gap).toBeCloseTo(0.05);
    expect(rows[1]?.gap).toBeCloseTo(0.3);
  });

  test("a config with no scenario at k repeats waits instead of getting a pass^k of zero", () => {
    const noK3 = cfg("thin", {
      curve: [
        { k: 1, passPowK: 0.8, passAtK: 0.8, scenarios: 6 },
        { k: 2, passPowK: null, passAtK: null, scenarios: 0 },
      ],
    });
    const { rows, waiting } = reliabilityRows(rel([noK3, cfg("ok")]), 2);
    expect(rows.map((r) => r.configId)).toEqual(["ok"]);
    expect(waiting.map((c) => c.configId)).toEqual(["thin"]);
  });
});

describe("trendLine", () => {
  const c = cfg("a", {
    trend: [
      point({ runId: "r2", createdAt: "2026-09-02T00:00:00Z", score: 0.8 }),
      point({ runId: "r1", createdAt: "2026-09-01T00:00:00Z", score: null, passRate: 0.4 }),
      point({
        runId: "r3",
        createdAt: "2026-09-03T00:00:00Z",
        score: 0.75,
        scoreCi: { lo: 0.75, hi: 0.75 },
      }),
    ],
  });

  test("the score line skips runs with no score and carries the band", () => {
    const line = trendLine(c, "score");
    expect(line.points.map((p) => p.point.runId)).toEqual(["r2", "r3"]);
    expect(line.points[0]).toMatchObject({ y: 0.8, lo: 0.6, hi: 0.8 });
  });
});
