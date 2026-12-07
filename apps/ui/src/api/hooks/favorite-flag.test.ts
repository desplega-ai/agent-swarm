import { describe, expect, test } from "bun:test";
import { patchFavoriteFlag } from "./favorite-flag";

describe("patchFavoriteFlag", () => {
  test("flips only the matching row of a list envelope", () => {
    const data = {
      workflows: [
        { id: "w1", favorite: false },
        { id: "w2", favorite: true },
      ],
      total: 2,
    };
    expect(patchFavoriteFlag(data, "w2", false)).toEqual({
      workflows: [
        { id: "w1", favorite: false },
        { id: "w2", favorite: false },
      ],
      total: 2,
    });
    // The snapshot taken for rollback stays untouched.
    expect(data.workflows[1]?.favorite).toBe(true);
  });
});
