import { describe, expect, test } from "bun:test";
import { collisions, staleTimings } from "../../scripts/check-scenario-orders";

describe("scenario order check", () => {
  test("the same order from another file collides, from the same file does not", () => {
    const ours = [
      { file: "knowledge-apps-template-refs.ts", order: 556 },
      { file: "x.ts", order: 12 },
    ];
    expect(
      collisions(ours, [
        { file: "knowledge-apps-app-context.ts", order: 556 },
        { file: "x.ts", order: 12 },
      ]),
    ).toEqual([
      {
        order: 556,
        ours: "knowledge-apps-template-refs.ts",
        theirs: "knowledge-apps-app-context.ts",
      },
    ]);
  });

  test("too many landed scenarios without a run time are stale, the branch's own are not", () => {
    const names = Array.from({ length: 20 }, (_, index) => `s${index}`);
    const timed = (count: number) => {
      const times = Object.fromEntries(names.slice(0, count).map((name) => [name, 1]));
      return { postgres: times, sqlite: times };
    };
    expect(staleTimings(names, timed(18), 0)).toBeNull();
    expect(staleTimings(names, timed(17), 0)).toBe(3);
    expect(staleTimings(names, timed(17), 1)).toBeNull();
    expect(staleTimings(names, { ...timed(20), sqlite: {} }, 0)).toBe(20);
  });
});
