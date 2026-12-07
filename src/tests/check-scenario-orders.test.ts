import { describe, expect, test } from "bun:test";
import { collisions } from "../../scripts/check-scenario-orders";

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
});
