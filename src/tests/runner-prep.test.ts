import { expect, test } from "bun:test";
import { deliverySchedule } from "../commands/push-delivery";
import { heldTaskCount, type RunnerState, type RunningTask } from "../commands/runner";
import { createKeyedQueue, resolvePrepConcurrency } from "../commands/runner-prep";

test("prep concurrency defaults to sequential and accepts integers above 1", () => {
  for (const value of [undefined, "", "0", "1", "-3", "2.5", "many"])
    expect(resolvePrepConcurrency({ RUNNER_PREP_CONCURRENCY: value })).toBe(1);
  expect(resolvePrepConcurrency({ RUNNER_PREP_CONCURRENCY: " 4 " })).toBe(4);
});

test("same key runs in call order, one at a time, past a rejection", async () => {
  const run = createKeyedQueue();
  const events: string[] = [];
  const step =
    (name: string, ms: number, fail = false) =>
    async () => {
      events.push(`start ${name}`);
      await Bun.sleep(ms);
      events.push(`end ${name}`);
      if (fail) throw new Error(name);
      return name;
    };
  const first = run("repo:/a", step("a1", 30, true));
  const second = run("repo:/a", step("a2", 1));
  const other = run("repo:/b", step("b1", 1));
  await expect(first).rejects.toThrow("a1");
  expect(await second).toBe("a2");
  expect(await other).toBe("b1");
  // b1 ran while a1 held its key; a2 waited for a1 to settle.
  expect(events.indexOf("end b1")).toBeLessThan(events.indexOf("end a1"));
  expect(events.indexOf("start a2")).toBeGreaterThan(events.indexOf("end a1"));
});

test("no key never waits", async () => {
  const run = createKeyedQueue();
  let running = 0;
  let peak = 0;
  const job = async () => {
    running++;
    peak = Math.max(peak, running);
    await Bun.sleep(10);
    running--;
  };
  await Promise.all([run(undefined, job), run(undefined, job), run(undefined, job)]);
  expect(peak).toBe(3);
});

test("tasks in prep count toward the cap, and full prep slots stop claims", () => {
  const state = {
    activeTasks: new Map(
      Array.from({ length: 3 }, (_, i) => [`t${i}`, {} as RunningTask] as const),
    ),
    preparingTasks: new Map([["p0", Promise.resolve()]]),
  } as unknown as RunnerState;
  const schedule = (maxConcurrent: number, prepFull = false) =>
    deliverySchedule({
      mode: "poll",
      push: false,
      work: true,
      activeCount: heldTaskCount(state),
      maxConcurrent,
      prepFull,
      lastPushPingAt: 0,
      pollInterval: 2000,
    }).poll;
  expect(heldTaskCount(state)).toBe(4);
  expect(schedule(4)).toBe(false);
  expect(schedule(5)).toBe(true);
  expect(schedule(5, true)).toBe(false);
});
