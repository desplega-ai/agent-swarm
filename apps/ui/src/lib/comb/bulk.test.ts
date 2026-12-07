import { describe, expect, test } from "bun:test";
import { runLimited } from "./bulk";

describe("runLimited", () => {
  test("runs at most `limit` at once, keeps going after a failure, and reports progress", async () => {
    let running = 0;
    let peak = 0;
    const progress: number[] = [];
    const outcome = await runLimited(
      [1, 2, 3, 4, 5, 6, 7],
      3,
      async (n) => {
        running++;
        peak = Math.max(peak, running);
        await new Promise((resolve) => setTimeout(resolve, 2));
        running--;
        if (n % 3 === 0) throw new Error(`no ${n}`);
      },
      { onProgress: (finished) => progress.push(finished) },
    );
    expect(peak).toBe(3);
    expect(outcome.done).toEqual([1, 2, 4, 5, 7]);
    expect(outcome.failed.map((entry) => entry.item).sort()).toEqual([3, 6]);
    expect(progress).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });
});
