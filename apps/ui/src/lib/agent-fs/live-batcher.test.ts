import { afterEach, describe, expect, test } from "bun:test";
import { QueryClient, type QueryKey, QueryObserver } from "@tanstack/react-query";
import { createLiveBatcher, type LiveTimers } from "./live-batcher";

const PREFIX = ["agent-fs", "http://fs.test", "user-1", "org-1", "drive-1"];
const STAT_A: QueryKey = [...PREFIX, "stat", "/a.md"];

/** Run every pending promise callback (`setImmediate` is a macrotask). */
function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** A manual clock for the batcher, the watcher, and the fake fetches. */
function fakeClock() {
  let now = 0;
  let nextId = 0;
  const timers = new Map<number, { at: number; callback: () => void }>();
  const clock = {
    get now() {
      return now;
    },
    setTimeout(callback: () => void, ms: number) {
      nextId++;
      timers.set(nextId, { at: now + ms, callback });
      return nextId;
    },
    clearTimeout(handle: unknown) {
      timers.delete(handle as number);
    },
    sleep(ms: number) {
      return new Promise<void>((resolve) => clock.setTimeout(resolve, ms));
    },
    /** Run the timers due within `ms` in time order, and let each one's promise chains settle. */
    async advance(ms: number) {
      const end = now + ms;
      for (;;) {
        await flush();
        let next: [number, { at: number; callback: () => void }] | undefined;
        for (const entry of timers) {
          if (entry[1].at <= end && (!next || entry[1].at < next[1].at)) next = entry;
        }
        if (!next) break;
        timers.delete(next[0]);
        now = next[1].at;
        next[1].callback();
      }
      now = end;
      await flush();
    },
  } satisfies LiveTimers & Record<string, unknown>;
  return clock;
}

/**
 * One mounted `stat` query whose fetch takes 100 ms and returns the server
 * version at the moment the request starts.
 */
function mountQuery() {
  const clock = fakeClock();
  const queryClient = new QueryClient();
  const server = { version: 0 };
  const fetchStarts: number[] = [];
  const observer = new QueryObserver(queryClient, {
    queryKey: STAT_A,
    queryFn: async () => {
      const version = server.version;
      fetchStarts.push(clock.now);
      await clock.sleep(100);
      return version;
    },
  });
  const unsubscribe = observer.subscribe(() => {});
  const batcher = createLiveBatcher({ queryClient, timers: clock });
  cleanups.push(() => {
    batcher.dispose();
    unsubscribe();
    queryClient.clear();
  });
  return {
    clock,
    queryClient,
    server,
    fetchStarts,
    batcher,
    data: () => queryClient.getQueryData<number>(STAT_A),
  };
}

let cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups) cleanup();
  cleanups = [];
});

describe("createLiveBatcher", () => {
  test("refreshes once per batch, 50 ms after its first key", async () => {
    const q = mountQuery();
    await q.clock.advance(100);
    expect(q.fetchStarts).toEqual([0]);

    q.batcher.add([STAT_A]);
    await q.clock.advance(30);
    q.batcher.add([STAT_A]);
    await q.clock.advance(19);
    expect(q.fetchStarts).toEqual([0]);
    await q.clock.advance(1);
    expect(q.fetchStarts).toEqual([0, 150]);
  });

  test("a burst of events does not starve the refresh: the data moves during the burst", async () => {
    const q = mountQuery();
    await q.clock.advance(100);
    expect(q.data()).toBe(0);

    // 20 events, 60 ms apart. Each fetch takes 100 ms.
    const seen: Array<number | undefined> = [];
    for (let version = 1; version <= 20; version++) {
      q.server.version = version;
      q.batcher.add([STAT_A]);
      await q.clock.advance(60);
      seen.push(q.data());
    }
    const steps = seen.filter((value, index) => index > 0 && value !== seen[index - 1]).length;
    expect(steps).toBeGreaterThanOrEqual(8);
    // At the last event the view is at most a few events behind.
    expect(seen.at(-1)).toBeGreaterThanOrEqual(17);

    await q.clock.advance(1000);
    expect(q.data()).toBe(20);
  });
});
