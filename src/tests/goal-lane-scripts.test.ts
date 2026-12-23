import { describe, expect, test } from "bun:test";
import goalActions from "../be/seed-scripts/catalog/goal-actions";
import goalOracle from "../be/seed-scripts/catalog/goal-oracle";
import goalTick from "../be/seed-scripts/catalog/goal-tick";

const APP = "goals-app";
const LEAD = "11111111-1111-4111-8111-111111111111";
const WORKER = "22222222-2222-4222-8222-222222222222";
const GOAL = "33333333-3333-4333-8333-333333333333";
const HITL = "44444444-4444-4444-8444-444444444444";
const GONE = "55555555-5555-4555-8555-555555555555";
const taskId = (i: number) => `66666666-6666-4666-8666-${String(i).padStart(12, "0")}`;

type Row = Record<string, unknown>;
type Script = { id: string; name: string; scope: "agent" | "global"; scopeId: string | null };

/** The tool-bridge envelopes ctx.swarm returns: success, a toolErr refusal, an HTTP failure. */
const ok = (data: unknown) => ({ success: true, status: 200, data: { success: true, data } });
const refused = (message: string) => ({
  success: false,
  status: 200,
  data: { success: false, message },
  message,
});

const GLOBALS: Script[] = ["goal-tick", "goal-actions", "goal-oracle"].map((name) => ({
  id: `script-${name}`,
  name,
  scope: "global",
  scopeId: null,
}));

/**
 * An in-memory Goals app behind ctx.swarm. Only the Goals scripts are global (a fresh
 * install); `scripts` adds check scripts. The goal-tick run acts as LEAD.
 */
function fakeSwarm(
  opts: {
    goals?: Row[];
    hitls?: Row[];
    scripts?: Script[];
    getFails?: boolean;
    listRefused?: string[];
    /** 1-based task_send calls that fail. */
    sendFails?: number[];
    /** The approval request row and the goal-ask run, read at call time so a test can move them between ticks. */
    approval?: { status: string; resolvedBy: string | null };
    run?: Row;
    /** Every sent task reads as completed, at $1 each. */
    tasksDone?: boolean;
    /** The goal-ask workflow's operator-set input (default: an approver and a Slack target). */
    askInput?: Row;
  } = {},
) {
  const tables: Record<string, Row[]> = {
    goal: (opts.goals ?? []).map((g) => ({ ...g })),
    goal_event: [],
    hitl: (opts.hitls ?? []).map((h) => ({ ...h })),
  };
  const scripts = [...GLOBALS, ...(opts.scripts ?? [])];
  const scriptRuns: { name: string; scope: string }[] = [];
  const sql: string[] = [];
  const triggers: Row[] = [];
  const slack: Row[] = [];
  const tasks: Row[] = [];
  let n = 0;
  let sends = 0;
  const table = (model: string) => (tables[model] ??= []);
  const swarm: Record<string, (args: never) => Promise<unknown>> = {
    async app_row_get(args: { model: string; rowId: string }) {
      if (opts.getFails)
        return { success: false, status: 503, data: { error: "Service Unavailable" } };
      const row = table(args.model).find((r) => r.id === args.rowId);
      return row ? ok({ row: { ...row } }) : refused("Row not found.");
    },
    async app_rows_list(args: { model: string; equals?: Row }) {
      if (opts.listRefused?.includes(args.model)) return refused("App not found.");
      const rows = table(args.model).filter((r) =>
        Object.entries(args.equals ?? {}).every(([k, v]) => r[k] === v),
      );
      return ok({ rows: rows.map((r) => ({ ...r })), total: rows.length });
    },
    async app_row_patch(args: { model: string; rowId: string; values: Row }) {
      const row = table(args.model).find((r) => r.id === args.rowId);
      if (!row) return refused("Row not found.");
      Object.assign(row, args.values);
      return ok({ row: { ...row } });
    },
    async app_row_create(args: { model: string; values: Row }) {
      const row = {
        id: `${args.model}-${++n}`,
        createdAt: new Date().toISOString(),
        ...args.values,
      };
      table(args.model).push(row);
      return ok({ row: { ...row } });
    },
    async agent_info() {
      return { success: true, status: 200, data: { id: LEAD, isLead: true } };
    },
    async db_query(args: { sql: string; params?: unknown[] }) {
      sql.push(args.sql);
      const p = args.params ?? [];
      const answer = (columns: string[], rows: unknown[][]) => ({
        success: true,
        status: 200,
        data: { dialect: "postgres", columns, rows },
      });
      if (/FROM scripts/i.test(args.sql)) {
        const hits = scripts.filter((s) =>
          /scope = 'agent'/.test(args.sql)
            ? s.name === p[0] && s.scope === "agent" && s.scopeId === p[1]
            : s.name === p[0] && s.scope === "global",
        );
        return answer(
          ["id", "version", "contentHash", "scopeId"],
          hits.map((s) => [
            s.id,
            3,
            `hash-${s.name}-${s.scopeId ?? "global"}`.padEnd(40, "0"),
            s.scopeId,
          ]),
        );
      }
      if (/FROM workflows/i.test(args.sql))
        return answer(
          ["id", "input"],
          [
            [
              "wf-goal-ask",
              opts.askInput ?? { approverUserId: "p".repeat(32), slackTarget: "U123" },
            ],
          ],
        );
      if (/FROM approval_requests/i.test(args.sql)) {
        const a = opts.approval ?? { status: "pending", resolvedBy: null };
        return answer(["id", "status", "resolvedBy"], [["req-1", a.status, a.resolvedBy]]);
      }
      if (/FROM session_costs/i.test(args.sql)) return answer(["usd"], [[p.length]]);
      if (/^SELECT tags FROM agent_tasks/i.test(args.sql)) {
        const at = tasks.findIndex((_, i) => taskId(i + 1) === p[0]);
        return answer(["tags"], at < 0 ? [] : [[tasks[at]!.tags]]);
      }
      if (opts.tasksDone && /FROM agent_tasks WHERE id IN/i.test(args.sql))
        return answer(
          ["id", "agentId", "status", "finishedAt", "output", "failureReason"],
          p.map((id) => [id, WORKER, "completed", "2026-12-01T00:00:00.000Z", "done", null]),
        );
      if (/^select 1 as one$/i.test(args.sql)) return answer(["one"], [[1]]);
      if (/FROM agent_tasks/i.test(args.sql)) return answer(["id", "status"], []);
      if (/FROM agents/i.test(args.sql)) return answer(["id"], [[LEAD]]);
      return answer(["value"], [[5]]);
    },
    async script_run(args: { name: string; scope: string; args: never }) {
      scriptRuns.push({ name: args.name, scope: args.scope });
      if (args.name === "goal-oracle")
        return { success: true, status: 200, data: { result: await goalOracle(args.args, ctx) } };
      return { success: true, status: 200, data: { result: { met: false, reason: "checked" } } };
    },
    async workflow_trigger(args: Row) {
      triggers.push(args);
      return ok({ runId: "run-1" });
    },
    async workflow_getRun() {
      return ok({ run: opts.run ?? null, steps: [] });
    },
    async task_send(args: Row) {
      if (opts.sendFails?.includes(++sends)) return refused("send failed");
      tasks.push(args);
      return ok({ task: { id: taskId(tasks.length) } });
    },
  } as never;
  const ctx = {
    swarm,
    stdlib: {
      async fetch(_url: string, init: { body: string }) {
        slack.push(JSON.parse(init.body));
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, ts: "1.1", channel: "D1" }),
        };
      },
    },
  } as never;
  return { ctx, tables, scriptRuns, sql, triggers, slack, tasks };
}

const activeGoal = (extra: Row): Row => ({
  id: GOAL,
  title: "Keep p95 under 300ms",
  objective: "p95 latency under 300ms",
  status: "active",
  workMode: "none",
  maxIterations: 3,
  iterCap: "3",
  iterations: 0,
  ...extra,
});
const waitingGoal = (extra: Row = {}): Row => ({
  id: GOAL,
  title: "Keep p95 under 300ms",
  objective: "p95 latency under 300ms",
  status: "waiting_human",
  checkKind: "manual",
  ...extra,
});
const openHitl = (goalId: string): Row => ({
  id: HITL,
  goalId,
  kind: "manual",
  question: "Is this goal met?",
  options: ["met", "continue", "stop"],
  status: "open",
});

describe("goal-tick read failures", () => {
  test("a failed goal read keeps the open question and reports the error", async () => {
    const f = fakeSwarm({ goals: [waitingGoal()], hitls: [openHitl(GOAL)], getFails: true });
    const out = (await goalTick({ lane: { appId: APP } }, f.ctx)) as { asks: Row[] };
    expect(f.tables.hitl[0]).toMatchObject({ status: "open" });
    expect(f.tables.hitl[0]!.decision).toBeUndefined();
    expect(out.asks).toEqual([
      expect.objectContaining({
        hitlId: HITL,
        action: "error",
        reason: expect.stringContaining("503"),
      }),
    ]);
  });

  test("a confirmed missing goal still closes its question", async () => {
    const f = fakeSwarm({ hitls: [openHitl(GONE)] });
    await goalTick({ lane: { appId: APP } }, f.ctx);
    expect(f.tables.hitl[0]).toMatchObject({
      status: "answered",
      decision: "stop",
      answer: expect.stringContaining("deleted"),
    });
  });

  test("a refused goal list fails the tick instead of reporting zero goals", async () => {
    const f = fakeSwarm({ goals: [activeGoal({ checkKind: "manual" })], listRefused: ["goal"] });
    await expect(goalTick({ lane: { appId: APP } }, f.ctx)).rejects.toThrow("goal list failed");
  });
});

describe("goal-tick dashboard links", () => {
  const dmTick = async (appUrl: string) => {
    const f = fakeSwarm({ goals: [waitingGoal()], hitls: [openHitl(GOAL)] });
    await goalTick({ lane: { appId: APP, appUrl, dmUserId: "U123" } }, f.ctx);
    expect(f.slack).toHaveLength(1);
    return String(f.slack[0]!.text);
  };
  const requestTick = async (appUrl: string) => {
    const f = fakeSwarm({ goals: [waitingGoal()], hitls: [openHitl(GOAL)] });
    await goalTick(
      { lane: { appId: APP, appUrl, dmUserId: "U123", personUserId: "p".repeat(32) } },
      f.ctx,
    );
    expect(f.triggers).toHaveLength(1);
    const data = f.triggers[0]!.triggerData as { questions: { description: string }[] };
    expect(Object.keys(data).sort()).toEqual(["goalId", "questions", "title"]);
    return {
      description: data.questions[0]!.description,
      askLine: String(f.tables.goal[0]!.askLine),
    };
  };

  test("no appUrl: the DM and the request carry no link and no guessed host", async () => {
    const text = await dmTick("");
    expect(text).toContain("Keep p95 under 300ms");
    expect(text).not.toMatch(/https?:|agent-swarm\.dev/);
    const req = await requestTick("");
    expect(`${req.description} ${req.askLine}`).not.toMatch(/https?:|agent-swarm\.dev/);
    expect(req.askLine).toContain("Approval requests");
  });

  test("a configured appUrl links the goal page and the request on that host", async () => {
    const base = "https://swarm.example.test";
    const text = await dmTick(`${base}/`);
    expect(text).toContain(`<${base}/apps/${APP}/p/detail?goalId=${GOAL}|Keep p95 under 300ms>`);
    expect(text).not.toContain("agent-swarm.dev");
    const req = await requestTick(base);
    expect(req.description).toContain(`(${base}/apps/${APP}/p/detail?goalId=${GOAL})`);
    expect(req.askLine).toContain(`(${base}/approval-requests/req-1)`);
  });
});

test("goal-ask without an operator-set approver: no request, a plain DM instead", async () => {
  const f = fakeSwarm({
    goals: [waitingGoal()],
    hitls: [openHitl(GOAL)],
    askInput: { approverUserId: "" },
  });
  await goalTick({ lane: { appId: APP, dmUserId: "U123", personUserId: "p".repeat(32) } }, f.ctx);
  expect(f.triggers).toHaveLength(0);
  expect(f.slack).toHaveLength(1);
  expect(f.tables.goal[0]!.nativeAsk).toMatchObject({ state: "failed" });
});

describe("agent-scope checks use the execution principal", () => {
  const leadCheck: Script = {
    id: "script-lead-check",
    name: "goal-check-p95",
    scope: "agent",
    scopeId: LEAD,
  };

  test("create pins a lead-owned check on an install with only global Goals scripts", async () => {
    const f = fakeSwarm({ scripts: [leadCheck] });
    const values = {
      title: "Keep p95 under 300ms",
      objective: "p95 latency under 300ms",
      checkKind: "script",
      checkSpec: { scriptName: "goal-check-p95", scope: "agent", scopeId: LEAD },
    };
    const res = await goalActions({ op: "create", lane: { appId: APP }, values }, f.ctx);
    expect(res).toMatchObject({
      ok: true,
      checkPin: { scriptName: "goal-check-p95", scope: "agent", scopeId: LEAD },
    });
    // Without an explicit scopeId the pin resolves in the running agent's scope.
    const implicit = { ...values, checkSpec: { scriptName: "goal-check-p95", scope: "agent" } };
    const res2 = await goalActions({ op: "create", lane: { appId: APP }, values: implicit }, f.ctx);
    expect(res2).toMatchObject({ ok: true, checkPin: { scopeId: LEAD } });
    expect(f.tables.goal[1]!.checkSpec).toMatchObject({ scopeId: LEAD });
  });

  test("the tick runs a lead-owned check as itself and records its version", async () => {
    const f = fakeSwarm({
      scripts: [leadCheck],
      goals: [
        activeGoal({
          checkKind: "script",
          checkSpec: { scriptName: "goal-check-p95", scope: "agent", scopeId: LEAD },
          checkPin: {
            scriptName: "goal-check-p95",
            scope: "agent",
            scopeId: LEAD,
            contentHash: "old",
          },
        }),
      ],
    });
    await goalTick({ lane: { appId: APP }, goalId: GOAL }, f.ctx);
    expect(f.scriptRuns).toContainEqual({ name: "goal-check-p95", scope: "agent" });
    expect(f.tables.goal[0]).toMatchObject({
      lastVerdict: "not_met",
      checkVersion: expect.stringMatching(/^goal-check-p95 v3 hash-goal-ch$/),
    });
  });
});

describe("goal-tick only runs checks the operator allowed", () => {
  const tick = async (goal: Row, lane: Row = {}, scripts: Script[] = []) => {
    const f = fakeSwarm({ goals: [activeGoal(goal)], scripts });
    await goalTick({ lane: { appId: APP, ...lane }, goalId: GOAL }, f.ctx);
    return f;
  };

  test("a goal row naming a mutating catalog script is refused, never run", async () => {
    const f = await tick({
      checkKind: "script",
      checkSpec: { scriptName: "complete-task", args: { taskId: "x" } },
    });
    expect(f.scriptRuns.map((r) => r.name)).not.toContain("complete-task");
    expect(f.tables.goal[0]).toMatchObject({
      lastVerdict: "error",
      lastReason: expect.stringContaining("complete-task is not allowed"),
    });
  });

  test("an agent check owned by another agent is refused", async () => {
    const workerCheck: Script = {
      id: "w",
      name: "goal-check-p95",
      scope: "agent",
      scopeId: WORKER,
    };
    const f = await tick(
      {
        checkKind: "script",
        checkSpec: { scriptName: "goal-check-p95", scope: "agent", scopeId: WORKER },
      },
      {},
      [workerCheck],
    );
    expect(f.scriptRuns.map((r) => r.name)).not.toContain("goal-check-p95");
    expect(f.tables.goal[0]!.lastReason).toContain("belongs to agent 22222222");
  });

  test("a refused foreign check keeps its pin and version and logs no version change", async () => {
    // Both agents own a goal-check-latency; the goal is pinned to the worker's copy.
    const scripts: Script[] = [
      { id: "lead-lat", name: "goal-check-latency", scope: "agent", scopeId: LEAD },
      { id: "worker-lat", name: "goal-check-latency", scope: "agent", scopeId: WORKER },
    ];
    const pin = {
      scriptName: "goal-check-latency",
      scope: "agent",
      scopeId: WORKER,
      contentHash: "worker-hash-0000000000000000000000000000",
    };
    const f = await tick(
      {
        checkKind: "script",
        checkSpec: { scriptName: "goal-check-latency", scope: "agent", scopeId: WORKER },
        checkPin: pin,
        checkVersion: "goal-check-latency v7 worker-hash-",
      },
      {},
      scripts,
    );
    expect(f.scriptRuns.map((r) => r.name)).not.toContain("goal-check-latency");
    expect(f.tables.goal[0]).toMatchObject({
      lastVerdict: "error",
      lastReason: expect.stringContaining("belongs to agent 22222222"),
      checkPin: pin,
      checkVersion: "goal-check-latency v7 worker-hash-",
    });
    const events = f.tables.goal_event!;
    expect(events.map((e) => e.kind)).not.toContain("check-changed");
    const check = events.find((e) => e.kind === "check");
    expect(check).toBeDefined();
    expect(check).not.toHaveProperty("checkVersion");
  });

  test("the checkScripts input allows a listed name", async () => {
    const f = await tick(
      { checkKind: "script", checkSpec: { scriptName: "mission-check" } },
      { checkScripts: "other, mission-check" },
    );
    expect(f.scriptRuns).toContainEqual({ name: "mission-check", scope: "global" });
  });

  test("sql checks stay off unless the sqlChecks input is on", async () => {
    const goal = {
      checkKind: "sql",
      checkSpec: { sql: "SELECT count(*) FROM users", op: ">=", threshold: 1 },
    };
    const off = await tick(goal);
    expect(off.sql.some((s) => s.includes("FROM users"))).toBe(false);
    expect(off.tables.goal[0]).toMatchObject({
      lastVerdict: "error",
      lastReason: expect.stringContaining("sql checks are off"),
    });
    const on = await tick(goal, { sqlChecks: "on" });
    expect(on.sql.some((s) => s.includes("FROM users"))).toBe(true);
    expect(on.tables.goal[0]!.lastVerdict).toBe("met");
  });
});

describe("goal-tick routes a gate merge only on a person's approval", () => {
  const HEAD = "a".repeat(40);
  const bot = { login: "desplega-bot", type: "User" };
  const gate: Row = {
    id: HITL,
    goalId: GOAL,
    kind: "gate",
    question: "Merge desplega-ai/demo#7?",
    status: "open",
  };
  const green = (id: number): Row => ({
    workflow_id: id,
    name: `CI ${id}`,
    status: "completed",
    conclusion: "success",
    created_at: "2026-12-01",
  });
  // permissions: login -> collaborator permission; a login without one gets a 404 lookup.
  // Lists are served 100 per page, like GitHub.
  async function run(
    reviews: Row[],
    permissions: Record<string, string> = {},
    lists: { files?: Row[]; runs?: Row[] } = {},
  ) {
    const real = globalThis.fetch;
    globalThis.fetch = (async (url: string) => {
      const path = String(url).replace("https://api.github.com", "");
      const login = path.match(/\/collaborators\/([^/]+)\/permission$/)?.[1];
      if (login !== undefined) {
        const permission = permissions[decodeURIComponent(login)];
        return permission
          ? new Response(JSON.stringify({ permission }), { status: 200 })
          : new Response("{}", { status: 404 });
      }
      const page = (all: Row[]) => {
        const p = Number(path.match(/[?&]page=(\d+)/)?.[1] ?? 1);
        return all.slice((p - 1) * 100, p * 100);
      };
      const body = path.endsWith("/pulls/7")
        ? {
            state: "open",
            merged: false,
            head: { sha: HEAD },
            user: bot,
            mergeable: true,
            mergeable_state: "clean",
          }
        : path.includes("/reviews")
          ? page(reviews)
          : path.includes("/files")
            ? page(lists.files ?? [{ filename: "src/app.ts" }])
            : { workflow_runs: page(lists.runs ?? [green(1)]) };
      return new Response(JSON.stringify(body), { status: 200 });
    }) as typeof fetch;
    try {
      const f = fakeSwarm({ goals: [waitingGoal()], hitls: [gate] });
      const out = (await goalTick({ lane: { appId: APP } }, f.ctx)) as { gates: Row[] };
      return { tasks: f.tasks, gate: out.gates[0]! };
    } finally {
      globalThis.fetch = real;
    }
  }

  test("a self-authored approval or an **Approve** body routes no merge", async () => {
    const { tasks, gate: g } = await run([
      {
        state: "COMMENTED",
        body: "**Approve** at aaaaaaa",
        user: bot,
        author_association: "MEMBER",
        commit_id: HEAD,
        submitted_at: "2026-12-02",
      },
      {
        state: "APPROVED",
        body: "",
        user: bot,
        author_association: "MEMBER",
        commit_id: HEAD,
        submitted_at: "2026-12-03",
      },
    ]);
    expect(tasks).toEqual([]);
    expect(g.reason).toContain("not approved by a person other than its author");
  });

  const approval = (association: string) => ({
    state: "APPROVED",
    body: "",
    user: { login: "taras", type: "User" },
    author_association: association,
    commit_id: HEAD,
    submitted_at: "2026-12-02",
  });

  test("an APPROVED review from a non-author with verified write access routes one merge task", async () => {
    const { tasks, gate: g } = await run([approval("MEMBER")], { taras: "write" });
    expect(tasks).toHaveLength(1);
    expect(g.reason).toContain("routed merge task");
  });

  // Blockers past GitHub's first page of 100: each case alone must route no merge.
  const filler = Array.from({ length: 99 }, (_, i) => ({
    state: "COMMENTED",
    body: "note",
    user: { login: `u${i}`, type: "User" },
    author_association: "MEMBER",
    commit_id: HEAD,
    submitted_at: "2026-12-01",
  }));
  const write = { taras: "write" };
  const pageTwo = [
    {
      name: "a change request",
      reviews: () => [
        ...filler,
        approval("MEMBER"),
        { ...approval("MEMBER"), state: "CHANGES_REQUESTED", submitted_at: "2026-12-03" },
      ],
      lists: {},
      why: "not approved",
    },
    {
      name: "a frozen file",
      reviews: () => [...filler, approval("MEMBER")],
      lists: {
        files: [
          ...Array.from({ length: 100 }, (_, i) => ({ filename: `src/f${i}.ts` })),
          { filename: "checks/judge.ts" },
        ],
      },
      why: "edits the judge (checks/judge.ts)",
    },
    {
      name: "a failed workflow",
      reviews: () => [approval("MEMBER")],
      lists: {
        runs: [
          ...Array.from({ length: 100 }, (_, i) => green(i + 1)),
          { ...green(101), conclusion: "failure" },
        ],
      },
      why: "1 failed",
    },
  ];
  for (const c of pageTwo) {
    test(`${c.name} on page two routes no merge`, async () => {
      const { tasks, gate: g } = await run(c.reviews(), write, c.lists);
      expect(tasks).toEqual([]);
      expect(g.reason).toContain(c.why);
    });
  }

  test("a list past 10 pages is not read in full and leaves the gate open", async () => {
    const { tasks, gate: g } = await run([approval("MEMBER")], write, {
      files: Array.from({ length: 1001 }, (_, i) => ({ filename: `src/g${i}.ts` })),
    });
    expect(tasks).toEqual([]);
    expect(g).toMatchObject({
      action: "error",
      reason: expect.stringContaining("more than 10 pages"),
    });
  });

  test("a COLLABORATOR approval without verified write access routes no merge", async () => {
    for (const permissions of [{}, { taras: "read" }]) {
      const { tasks, gate: g } = await run([approval("COLLABORATOR")], permissions);
      expect(tasks).toEqual([]);
      expect(g.reason).toContain("has no verified write access");
    }
  });
});

type FakeOpts = NonNullable<Parameters<typeof fakeSwarm>[0]>;

describe("goal-tick resumes an rpi dispatch cut between phases", () => {
  test("a failed planning send never sends research twice, and research is counted once", async () => {
    const opts: FakeOpts = {
      goals: [
        activeGoal({
          workMode: "rpi",
          maxIterations: 1,
          iterCap: "1",
          checkKind: "script",
          checkSpec: { scriptName: "goal-check-p95" },
        }),
      ],
      scripts: [{ id: "check", name: "goal-check-p95", scope: "global", scopeId: null }],
      sendFails: [2],
    };
    const f = fakeSwarm(opts);
    const tick = () => goalTick({ lane: { appId: APP } }, f.ctx);
    const research = () => f.tasks.filter((t) => String(t.task).includes("Phase 1/3 research"));
    await tick(); // research sent, the planning send fails
    expect(f.tasks).toHaveLength(1);
    expect(f.tables.goal[0]).toMatchObject({ iterations: 0, inflightTaskIds: [taskId(1)] });
    await tick(); // planning and implementing resume after the saved research task
    expect(research()).toHaveLength(1);
    expect(f.tasks).toHaveLength(3);
    expect(f.tasks[1]!.dependsOn).toEqual([taskId(1)]);
    expect(String(f.tasks[1]!.task)).toContain(`get-task-details ${taskId(1)}`);
    expect(f.tables.goal[0]).toMatchObject({
      iterations: 1,
      inflightTaskIds: [taskId(1), taskId(2), taskId(3)],
    });
    opts.tasksDone = true;
    await tick(); // settles at $1 per task, then maxIterations=1 is used up
    expect(research()).toHaveLength(1);
    expect(f.tasks).toHaveLength(3);
    expect(f.tables.goal[0]!.spentUsd).toBe(3);
  });

  test("a switch to rpi with a counted task in flight sends no phase past maxIterations", async () => {
    const opts: FakeOpts = {
      goals: [
        activeGoal({
          workMode: "task",
          maxIterations: 1,
          iterCap: "1",
          checkKind: "script",
          checkSpec: { scriptName: "goal-check-p95" },
        }),
      ],
      scripts: [{ id: "check", name: "goal-check-p95", scope: "global", scopeId: null }],
    };
    const f = fakeSwarm(opts);
    const tick = () => goalTick({ lane: { appId: APP } }, f.ctx);
    await tick();
    expect(f.tasks).toHaveLength(1);
    expect(f.tables.goal[0]).toMatchObject({ iterations: 1, inflightTaskIds: [taskId(1)] });
    f.tables.goal[0]!.workMode = "rpi";
    await tick(); // the whole task is still in flight: nothing to resume
    expect(f.tasks).toHaveLength(1);
    expect(f.tables.goal[0]).toMatchObject({ iterations: 1, inflightTaskIds: [taskId(1)] });
    opts.tasksDone = true;
    await tick(); // settles, then maxIterations=1 is used up
    expect(f.tasks).toHaveLength(1);
    expect(f.tables.goal[0]!.iterations).toBe(1);
  });
});

describe("goal-tick keeps an approved ask pending until its pick is readable", () => {
  const ask = {
    key: `hitl:${HITL}`,
    state: "pending",
    tries: 1,
    at: "2026-12-01T00:00:00.000Z",
    runId: "run-1",
    requestId: "req-1",
    question: { options: [{ value: "stop", label: "Stop it" }] },
  };
  const setup = (run: Row) => {
    const opts: FakeOpts = {
      goals: [waitingGoal({ needsKey: `hitl:${HITL}`, nativeAsk: ask })],
      hitls: [openHitl(GOAL)],
      approval: { status: "approved", resolvedBy: "p".repeat(32) },
      run,
    };
    const f = fakeSwarm(opts);
    const tick = async () =>
      ((await goalTick({ lane: { appId: APP } }, f.ctx)) as { requests: Row[] }).requests;
    return { opts, f, tick };
  };

  test("a tick before the workflow resumes keeps the ask; the next tick applies the stop", async () => {
    const { opts, f, tick } = setup({ status: "waiting", context: {} });
    expect(await tick()).toEqual([expect.objectContaining({ action: "answer not readable yet" })]);
    expect(f.tables.goal[0]!.nativeAsk).toMatchObject({ state: "pending" });
    expect(f.scriptRuns.map((r) => r.name)).not.toContain("goal-actions");
    opts.run = { status: "running", context: { ask: { responses: { pick: "stop" } } } };
    expect(await tick()).toEqual([expect.objectContaining({ action: "answered" })]);
    expect(f.tables.goal[0]!.nativeAsk).toMatchObject({ state: "answered", value: "stop" });
    expect(f.scriptRuns).toContainEqual({ name: "goal-actions", scope: "global" });
  });

  test("a run that ended without a readable pick closes the ask as failed", async () => {
    const { f, tick } = setup({ status: "completed", context: {} });
    expect(await tick()).toEqual([expect.objectContaining({ action: "failed" })]);
    expect(f.tables.goal[0]!.nativeAsk).toMatchObject({ state: "failed" });
  });
});

describe("goal-oracle keeps file oracles inside the lane drive", () => {
  const lane = {
    appId: APP,
    agentFsLiveUrl: "https://fs.example",
    agentFsOrgId: "org",
    agentFsDriveId: "drive",
  };
  function oracleCtx() {
    const urls: string[] = [];
    const ctx = {
      swarm: {},
      stdlib: {
        async fetch(url: string) {
          urls.push(url);
          return { ok: true, status: 200, text: async () => "{}" };
        },
      },
    } as never;
    return { ctx, urls };
  }

  for (const path of ["../other/files/secret", "a/./b", "%2e%2e/x", "..%2fx", "a\\..\\b"]) {
    test(`refuses ${path} before any fetch`, async () => {
      const { ctx, urls } = oracleCtx();
      await expect(goalOracle({ action: "validate", path, lane } as never, ctx)).rejects.toThrow(
        "ORACLE_UNREADABLE",
      );
      const out = await goalOracle(
        {
          action: "evaluate",
          lane,
          goal: { id: GOAL, oracleRef: { path, sha256: "x" } },
          check: {},
        } as never,
        ctx,
      );
      expect(out).toMatchObject({ verdict: "error" });
      expect(urls).toEqual([]);
    });
  }

  test("a plain drive path is fetched under the drive prefix", async () => {
    const { ctx, urls } = oracleCtx();
    await goalOracle({ action: "validate", path: "/goals/my oracle.json", lane } as never, ctx);
    expect(urls).toEqual([
      "https://fs.example/orgs/org/drives/drive/files/goals/my%20oracle.json/raw",
    ]);
  });
});
