import { describe, expect, test } from "bun:test";
import { createAdditiveBuffer } from "../tasks/additive-buffer";

/**
 * Helper: wait for a timer-based flush. We use tight timeouts (10-30ms) so
 * tests stay fast — these operate on Bun's event loop, not real time.
 */
function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

describe("createAdditiveBuffer", () => {
  // Debounce windows here are wide (hundreds of ms) on purpose: under
  // `bun test --parallel` on a loaded runner a 5 ms sleep can take 20+ ms, and a
  // 20 ms window then flushes between "rapid" enqueues.
  test("three rapid enqueues coalesce into one flush", async () => {
    const flushes: string[][] = [];
    const buf = createAdditiveBuffer<string>({
      timeoutMs: 200,
      onFlush: (items) => {
        flushes.push([...items]);
      },
      label: "test-coalesce",
    });

    buf.enqueue("k", "a");
    await sleep(5);
    buf.enqueue("k", "b");
    await sleep(5);
    buf.enqueue("k", "c");
    expect(buf.count("k")).toBe(3);

    // Wait for debounce to elapse
    await sleep(500);

    expect(flushes.length).toBe(1);
    expect(flushes[0]).toEqual(["a", "b", "c"]);
    expect(buf.isBuffered("k")).toBe(false);
  });

  test("enqueue resets the timer", async () => {
    const flushes: number[][] = [];
    const buf = createAdditiveBuffer<number>({
      timeoutMs: 300,
      onFlush: (items) => {
        flushes.push([...items]);
      },
    });

    buf.enqueue("k", 1);
    await sleep(150); // 150 < 300, timer would have NOT fired
    buf.enqueue("k", 2); // resets
    await sleep(150); // another 150 < 300
    buf.enqueue("k", 3); // resets again

    expect(flushes.length).toBe(0);
    await sleep(600);
    expect(flushes.length).toBe(1);
    expect(flushes[0]).toEqual([1, 2, 3]);
  });

  test("instantFlush fires immediately with reason='manual'", async () => {
    let seenReason: string | null = null;
    const buf = createAdditiveBuffer<number>({
      timeoutMs: 10_000,
      onFlush: (_items, _key, reason) => {
        seenReason = reason;
      },
    });
    buf.enqueue("k", 1);
    await buf.instantFlush("k");
    expect(seenReason).toBe("manual");
    expect(buf.isBuffered("k")).toBe(false);
  });

  test("onFlush errors are swallowed (logged, buffer still clears)", async () => {
    const buf = createAdditiveBuffer<number>({
      timeoutMs: 10,
      onFlush: () => {
        throw new Error("boom");
      },
    });
    buf.enqueue("k", 1);
    await sleep(40);
    expect(buf.isBuffered("k")).toBe(false);
  });

  test("buffers are independent across keys", async () => {
    const flushes: Record<string, number[][]> = {};
    const buf = createAdditiveBuffer<number>({
      timeoutMs: 20,
      onFlush: (items, key) => {
        const arr = flushes[key] ?? [];
        arr.push([...items]);
        flushes[key] = arr;
      },
    });
    buf.enqueue("a", 1);
    buf.enqueue("b", 10);
    buf.enqueue("a", 2);
    await sleep(50);
    expect(flushes.a).toEqual([[1, 2]]);
    expect(flushes.b).toEqual([[10]]);
  });
});
