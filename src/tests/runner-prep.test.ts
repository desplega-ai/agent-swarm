import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deliverySchedule } from "../commands/push-delivery";
import {
  heldTaskCount,
  type RunnerState,
  type RunningTask,
  releaseUnconfirmedSessions,
} from "../commands/runner";
import { createKeyedQueue, dispatchPrep, resolvePrepConcurrency } from "../commands/runner-prep";
import { CHILD_PROCESS_TEST_BUDGET_MS, expectChildOk, runChild } from "./test-proc";

test("prep concurrency defaults to 4, and 1 or an invalid value is sequential", () => {
  for (const value of [undefined, "", " "])
    expect(resolvePrepConcurrency({ RUNNER_PREP_CONCURRENCY: value })).toBe(4);
  for (const value of ["1", "0", "-3", "2.5", "many"])
    expect(resolvePrepConcurrency({ RUNNER_PREP_CONCURRENCY: value })).toBe(1);
  expect(resolvePrepConcurrency({ RUNNER_PREP_CONCURRENCY: " 2 " })).toBe(2);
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

test("an unconfirmed claim prepares and starts nothing", async () => {
  const state = { prepConcurrency: 2, preparingTasks: new Map<string, Promise<void>>() };
  let ran = false;
  await dispatchPrep({
    state,
    locks: createKeyedQueue(),
    taskId: "A",
    claim: async () => null,
    run: async () => {
      ran = true;
    },
    fail: async () => {},
    settled: () => {},
  });
  expect(ran).toBe(false);
  expect(state.preparingTasks.size).toBe(0);
});

test("a registration that commits after the cleanup read is still released", async () => {
  // B's timed-out POST commits only after the first cleanup pass read an empty list.
  const rows = new Map<string, { id: string; taskId: string; runnerSessionId: string }>();
  let reads = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (init?.method === "DELETE") {
      return Response.json({ deleted: rows.delete(url.pathname.split("/").pop()!) });
    }
    const sessions = [...rows.values()];
    if (++reads === 1) rows.set("row-b", { id: "row-b", taskId: "B", runnerSessionId: "run-b" });
    return Response.json({ sessions });
  }) as typeof fetch;
  try {
    const config = { apiUrl: "http://runner.invalid", apiKey: "", agentId: "agent-1" };
    const pending = new Map([["run-b", { taskId: "B", since: Date.now() }]]);
    await releaseUnconfirmedSessions(config, pending);
    expect([rows.size, pending.size]).toEqual([1, 1]);
    await releaseUnconfirmedSessions(config, pending);
    expect([rows.size, pending.size]).toEqual([0, 0]);
    // A row that never commits stops being polled once the window has passed.
    pending.set("run-c", { taskId: "C", since: Date.now() - 2 });
    await releaseUnconfirmedSessions(config, pending, 1);
    expect(pending.size).toBe(0);
  } finally {
    globalThis.fetch = realFetch;
  }
});

// The tests below run the real runner loop (src/tests/fixtures/runner-parallel-prep.ts)
// against a scripted API and record what the provider adapter received.
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

type RunnerResult = {
  end: string;
  trace: string[];
  started: string[];
  spawns: Array<{ taskId: string; adapter: string; iteration: number; model: string }>;
  finished: string[];
  sessions: Record<string, string>;
  swapped?: boolean;
  smolModels: { pi: string; claude: string; codex: string; antigravity: string };
  beforeRecovery?: {
    started: string[];
    sessions: Record<string, string>;
    finished: string[];
  };
  fxModels?: string[];
  aborted?: string[];
  steered?: string[];
};

async function runRunner(
  scenario: string,
  env: {
    prep?: number;
    maxTasks?: number;
    registration?: string;
    push?: boolean;
    harness?: string;
  },
): Promise<RunnerResult> {
  const directory = mkdtempSync(join(tmpdir(), `runner-parallel-prep-${scenario}-`));
  try {
    expectChildOk(
      await runChild(
        [
          process.execPath,
          join(import.meta.dir, "fixtures/runner-parallel-prep.ts"),
          directory,
          scenario,
        ],
        {
          cwd: directory,
          env: {
            PATH: process.env.PATH,
            HOME: directory,
            SWARM_WORKSPACE_DIR: directory,
            AGENT_ID: "11111111-1111-4111-8111-111111111111",
            API_KEY: "example-fixture-key",
            MCP_BASE_URL: "http://runner.invalid",
            HARNESS_PROVIDER: env.harness ?? "pi",
            CRED_CHECK_DISABLE: "1",
            DATABASE_PATH: ":memory:",
            ANONYMIZED_TELEMETRY: "false",
            ...(env.prep ? { RUNNER_PREP_CONCURRENCY: String(env.prep) } : {}),
            ...(env.maxTasks ? { MAX_CONCURRENT_TASKS: String(env.maxTasks) } : {}),
            FIXTURE_REGISTRATION: env.registration ?? "ok",
            SWARM_DELIVERY_MODE: env.push ? "push" : "poll",
            RUNNER_PUSH_SAFETY_POLL_MS: "600000",
          },
        },
      ),
      `runner ${scenario} fixture`,
    );
    return JSON.parse(readFileSync(join(directory, "result.json"), "utf8")) as RunnerResult;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

for (const prep of [2, 1]) {
  test(
    `prep ${prep}: a claim whose session registration is refused, owned by another poll or unconfirmed never starts`,
    async () => {
      for (const registration of ["refused", "taken", "offline"]) {
        const result = await runRunner("registration", { prep, registration });
        expect(result.end).toBe("done");
        expect(result.started).toEqual([A]);
        // B is left in_progress with no row of ours: orphan recovery requeues it, not a failure.
        expect(result.finished).toEqual([]);
        // offline: B's row committed unacknowledged; the runner releases it once the API answers.
        if (registration === "taken") expect(result.sessions[B]).toBe("second-poll-runner-session");
        else expect(result.sessions[B]).toBeUndefined();
      }
    },
    2 * CHILD_PROCESS_TEST_BUDGET_MS,
  );

  test(
    `prep ${prep}: a confirmed or read-back registration starts the task once, under its own session row`,
    async () => {
      for (const registration of ["ok", "lost-ack"]) {
        const result = await runRunner("registration", { prep, registration });
        expect(result.end).toBe("done");
        // Background prep starts B while A still prepares; sequential prep keeps claim order.
        expect(result.started).toEqual(prep > 1 ? [B, A] : [A, B]);
        const iterationOf = (id: string) => result.spawns.find((s) => s.taskId === id)?.iteration;
        expect([iterationOf(A), iterationOf(B)]).toEqual([1, 2]);
        expect(Object.keys(result.sessions).sort()).toEqual([A, B]);
        expect(result.sessions[B]).not.toBe("second-poll-runner-session");
      }
    },
    2 * CHILD_PROCESS_TEST_BUDGET_MS,
  );
}

test(
  "with one task slot, the default claims the next task only after the current one, as prep 1 does",
  async () => {
    const byDefault = await runRunner("limit", { maxTasks: 1 });
    const sequential = await runRunner("limit", { maxTasks: 1, prep: 1 });
    expect(byDefault.end).toBe("done");
    expect(byDefault.trace).toEqual([
      "claim A",
      "prep A",
      "start A",
      "claim B",
      "prep B",
      "start B",
    ]);
    expect(sequential.trace).toEqual(byDefault.trace);
    // Control: with free slots the same default claims B while A is still in prep.
    const { trace } = await runRunner("limit", { maxTasks: 4 });
    expect(trace.indexOf("claim B")).toBeLessThan(trace.indexOf("start A"));
  },
  2 * CHILD_PROCESS_TEST_BUDGET_MS,
);

test(
  "a harness swap during prep leaves each task on the adapter, harness and iteration it was claimed with",
  async () => {
    const result = await runRunner("pinned", { prep: 2, push: true });
    expect(result.end).toBe("done");
    expect(result.swapped).toBe(true);
    const pi = result.smolModels.pi;
    expect(pi).not.toBe(result.smolModels.claude);
    expect(result.spawns).toEqual([
      { taskId: A, adapter: "pi", iteration: 1, model: pi },
      { taskId: B, adapter: "pi", iteration: 2, model: pi },
    ]);
  },
  CHILD_PROCESS_TEST_BUDGET_MS,
);

test(
  "two provider startups that reach the spawn together keep both fx model entries",
  async () => {
    const result = await runRunner("fx", { prep: 2 });
    expect(result.end).toBe("done");
    expect(result.fxModels).toEqual(["deepseek/deepseek-v4.1-flash", "openai/gpt-5-mini"]);
  },
  CHILD_PROCESS_TEST_BUDGET_MS,
);

test(
  "a cancel and a steer pushed while the task prepares reach its live session",
  async () => {
    const result = await runRunner("nudges", { prep: 2, push: true });
    expect(result.end).toBe("done");
    expect(result.aborted).toEqual([B]);
    expect(result.steered).toEqual([B]);
  },
  CHILD_PROCESS_TEST_BUDGET_MS,
);

test(
  "a harness flip delivered on the claim poll swaps before spawning the claimed task",
  async () => {
    const result = await runRunner("claim-flip", { prep: 1, harness: "codex" });
    expect(result.end).toBe("done");
    expect(result.smolModels.codex).not.toBe(result.smolModels.antigravity);
    expect(result.spawns).toEqual([
      {
        taskId: A,
        adapter: "antigravity",
        iteration: 1,
        model: result.smolModels.antigravity,
      },
    ]);
    expect(result.sessions[A]).toBeDefined();
  },
  CHILD_PROCESS_TEST_BUDGET_MS,
);

test(
  "a claim-time harness flip whose config fetch returns 503 never spawns the stale adapter",
  async () => {
    const result = await runRunner("claim-flip-503", { prep: 1, harness: "codex" });
    expect(result.end).toBe("done");
    expect(result.beforeRecovery).toEqual({
      started: [],
      sessions: {},
      finished: [],
    });
    expect(result.spawns).toEqual([
      {
        taskId: A,
        adapter: "antigravity",
        iteration: 1,
        model: result.smolModels.antigravity,
      },
    ]);
    expect(result.sessions[A]).toBeDefined();
  },
  CHILD_PROCESS_TEST_BUDGET_MS,
);
