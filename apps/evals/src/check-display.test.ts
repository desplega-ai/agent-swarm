import { describe, expect, test } from "bun:test";
import { isScoredJudgment } from "../ui/src/lib/check-descriptions.ts";

describe("scored check display", () => {
  test("a dimension check with a score is scored; a gate is not", () => {
    expect(isScoredJudgment({ dimension: "correctness", score: 0.67 })).toBe(true);
    expect(isScoredJudgment({ dimension: null, score: 1 })).toBe(false);
    expect(isScoredJudgment({ dimension: "correctness", score: null })).toBe(false);
  });
});
