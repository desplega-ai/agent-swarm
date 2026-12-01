import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deliverySchedule, RunnerPushDelivery } from "../commands/push-delivery";
import { heldTaskCount, type RunnerState, type RunningTask } from "../commands/runner";
import {
  createKeyedQueue,
  dispatchPrep,
  resolvePrepConcurrency,
  type SerializeStart,
} from "../commands/runner-prep";
import { ensureFxSettings } from "../providers/fx-adapter";
import type { WorkerRealtimeClient } from "../realtime/worker-client";
import type { WorkerNudge } from "../types";
import type { ResolvedFxRoute } from "../utils/fx-models";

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

/** A runner's dispatch state at RUNNER_PREP_CONCURRENCY=2, with a gate per task. */
function backgroundPrep() {
  const state = { prepConcurrency: 2, preparingTasks: new Map<string, Promise<void>>() };
  const locks = createKeyedQueue();
  const gates = new Map<string, PromiseWithResolvers<void>>();
  const gate = (id: string) => {
    if (!gates.has(id)) gates.set(id, Promise.withResolvers<void>());
    return gates.get(id)!;
  };
  const settled: string[] = [];
  const dispatch = <C>(
    taskId: string,
    parentTaskId: string | undefined,
    claim: () => Promise<C>,
    run: (claimed: C, start: SerializeStart) => Promise<void>,
  ) =>
    dispatchPrep({
      state,
      locks,
      taskId,
      parentTaskId,
      claim,
      run,
      fail: async () => {},
      settled: (key) => settled.push(key),
    });
  return { state, gate, settled, dispatch, all: () => Promise.all(state.preparingTasks.values()) };
}

test("a sibling queued behind its parent's earlier follow-up holds its session row from the claim", async () => {
  const prep = backgroundPrep();
  // The API's orphan sweep resets an in_progress task that has no session row.
  const sessions = new Set<string>();
  const orphans = (claimed: string[]) => claimed.filter((id) => !sessions.has(id));
  const run = (id: string) => async () => {
    await prep.gate(id).promise;
  };
  const claim = (id: string) => async () => {
    sessions.add(id);
  };
  await prep.dispatch("A", "parent", claim("A"), run("A"));
  await prep.dispatch("B", "parent", claim("B"), run("B"));
  // A holds the parent lock, so B waits in the queue: another runtime's sweep must skip it.
  expect(orphans(["A", "B"])).toEqual([]);
  prep.gate("A").resolve();
  prep.gate("B").resolve();
  await prep.all();
  expect(prep.settled).toEqual(["A", "B"]);
  expect(prep.state.preparingTasks.size).toBe(0);
});

test("a task starts with the harness and iteration it was claimed with", async () => {
  const prep = backgroundPrep();
  let harness = "codex";
  let iteration = 0;
  const started: Array<[string, string, number]> = [];
  const dispatch = (id: string) =>
    prep.dispatch(
      id,
      undefined,
      async () => ({ harness, iteration: ++iteration }),
      async (claimed) => {
        await prep.gate(id).promise;
        started.push([id, claimed.harness, claimed.iteration]);
      },
    );
  await dispatch("A");
  await dispatch("B");
  harness = "claude"; // a live harness swap while A and B prepare
  await dispatch("C");
  prep.gate("C").resolve();
  prep.gate("B").resolve();
  prep.gate("A").resolve();
  await prep.all();
  expect(started).toEqual([
    ["C", "claude", 3],
    ["B", "codex", 2],
    ["A", "codex", 1],
  ]);
});

test("overlapping provider startups keep every fx model entry", async () => {
  const home = await mkdtemp(join(tmpdir(), "runner-prep-fx-"));
  try {
    const prep = backgroundPrep();
    const models = ["openai/gpt-5-mini", "deepseek/deepseek-v4.1-flash"];
    const route = (fxModel: string): ResolvedFxRoute => ({
      fxProvider: "openrouter",
      fxModel,
      keyVar: "OPENROUTER_API_KEY",
      model: `openrouter/${fxModel}`,
    });
    let running = 0;
    let peak = 0;
    for (const model of models) {
      await prep.dispatch(
        model,
        undefined,
        async () => model,
        (claimed, start) =>
          start(async () => {
            peak = Math.max(peak, ++running);
            await ensureFxSettings({
              home,
              route: route(claimed),
              contextWindow: 128_000,
              openRouterBaseUrl: "https://openrouter.ai/api/v1",
            });
            running--;
          }),
      );
    }
    await prep.all();
    expect(peak).toBe(1);
    const settings = await Bun.file(join(home, ".fx", "settings.json")).json();
    expect(Object.keys(settings.providers.openrouter.model_metadata).sort()).toEqual(models.sort());
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("a throw in background prep fails only its own task and frees the slot", async () => {
  const state = { prepConcurrency: 2, preparingTasks: new Map<string, Promise<void>>() };
  const failed: Array<[string, string]> = [];
  await dispatchPrep({
    state,
    locks: createKeyedQueue(),
    taskId: "A",
    claim: async () => "codex",
    run: async () => {
      throw new Error("memories unavailable");
    },
    fail: async (claimed, err) => {
      failed.push([claimed, (err as Error).message]);
    },
    settled: () => {},
  });
  await Promise.all(state.preparingTasks.values());
  expect(failed).toEqual([["codex", "memories unavailable"]]);
  expect(state.preparingTasks.size).toBe(0);
});

test("at concurrency 1 prep runs inline and a throw reaches the caller", async () => {
  const state = { prepConcurrency: 1, preparingTasks: new Map<string, Promise<void>>() };
  const run = dispatchPrep({
    state,
    locks: createKeyedQueue(),
    taskId: "A",
    claim: async () => undefined,
    run: async () => {
      throw new Error("inline");
    },
    fail: async () => {},
    settled: () => {},
  });
  await expect(run).rejects.toThrow("inline");
  expect(state.preparingTasks.size).toBe(0);
});

test("a cancel or steer for a task in prep reaches the checks after its session starts", () => {
  let send: (nudge: WorkerNudge) => void = () => {};
  const client = {
    onNudge: (handler: (nudge: WorkerNudge) => void) => {
      send = handler;
    },
    isConnected: () => true,
  } as unknown as WorkerRealtimeClient;
  const delivery = new RunnerPushDelivery(client);
  const preparing = new Map([["B", Promise.resolve()]]);
  send({ kind: "cancel", taskId: "B" } as WorkerNudge);
  send({ kind: "steer", taskId: "B" } as WorkerNudge);
  // The loop keeps delivering while B prepares; each pass reads and clears the nudges.
  for (let pass = 0; pass < 2; pass++) {
    const checks = delivery.checks("push", pass, Number.POSITIVE_INFINITY);
    expect(checks.cancelTaskIds.has("B")).toBe(pass === 0);
    expect(checks.steerTaskIds.has("B")).toBe(pass === 0);
    delivery.holdPrepNudges(checks, preparing);
  }
  delivery.releasePrepNudges("B");
  const started = delivery.checks("push", 2, Number.POSITIVE_INFINITY);
  expect([...started.cancelTaskIds]).toEqual(["B"]);
  expect([...started.steerTaskIds]).toEqual(["B"]);
  // Delivered once.
  delivery.releasePrepNudges("B");
  const later = delivery.checks("push", 3, Number.POSITIVE_INFINITY);
  expect(later.cancelTaskIds.size + later.steerTaskIds.size).toBe(0);
});
