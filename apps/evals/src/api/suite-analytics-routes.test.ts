import { describe, expect, test } from "bun:test";
import { MAX_PASS_K } from "./suite-analytics.ts";
import { parseSuiteQuery } from "./suite-analytics-routes.ts";

const qs = (s: string) => new URLSearchParams(s);

describe("parseSuiteQuery", () => {
  test("reads suite and the CSV filters like /api/analytics", () => {
    const parsed = parseSuiteQuery(
      "heatmap",
      qs("suite=2.1&harnesses=pi, claude&configs=a,,b,a&efforts=high"),
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.query.suiteVersion).toBe("2.1");
    expect(parsed.query.filter).toEqual({
      harnesses: ["pi", "claude"],
      configIds: ["a", "b"],
      efforts: ["high"],
    });
  });

  test("rejects a suite that is not a plain version string", () => {
    for (const bad of ["../x", "1.0;drop", "a b", "-1", "x".repeat(40)]) {
      const parsed = parseSuiteQuery("frontier", new URLSearchParams({ suite: bad }));
      expect(parsed.ok).toBe(false);
    }
    expect(parseSuiteQuery("frontier", qs("suite=1.0-rc.1")).ok).toBe(true);
  });

  test("k is a leaderboard-only integer in 1..MAX_PASS_K", () => {
    const ok = parseSuiteQuery("leaderboard", qs("k=5"));
    expect(ok.ok && ok.query.k).toBe(5);
    for (const bad of ["0", "1.5", "abc", String(MAX_PASS_K + 1), "-2"]) {
      expect(parseSuiteQuery("leaderboard", new URLSearchParams({ k: bad })).ok).toBe(false);
    }
    // Other views ignore k rather than reject it.
    expect(parseSuiteQuery("frontier", qs("k=0")).ok).toBe(true);
  });

  test("compare needs two different config ids", () => {
    expect(parseSuiteQuery("compare", qs("a=x")).ok).toBe(false);
    expect(parseSuiteQuery("compare", qs("b=x")).ok).toBe(false);
    expect(parseSuiteQuery("compare", qs("a=x&b=x")).ok).toBe(false);
    const ok = parseSuiteQuery("compare", qs("a=x&b=y"));
    expect(ok.ok && [ok.query.a, ok.query.b]).toEqual(["x", "y"]);
  });
});
