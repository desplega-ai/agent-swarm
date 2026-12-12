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
      if (/FROM workflows/i.test(args.sql)) return answer(["id"], [["wf-goal-ask"]]);
      if (/FROM approval_requests/i.test(args.sql))
        return answer(["id", "status", "resolvedBy"], [["req-1", "pending", null]]);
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
    async task_send(args: Row) {
      tasks.push(args);
      return ok({ task: { id: "task-1" } });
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
  // permissions: login -> collaborator permission; a login without one gets a 404 lookup.
  async function run(reviews: Row[], permissions: Record<string, string> = {}) {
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
          ? reviews
          : path.includes("/files")
            ? [{ filename: "src/app.ts" }]
            : {
                workflow_runs: [
                  {
                    workflow_id: 1,
                    name: "CI",
                    status: "completed",
                    conclusion: "success",
                    created_at: "2026-12-01",
                  },
                ],
              };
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

  test("a COLLABORATOR approval without verified write access routes no merge", async () => {
    for (const permissions of [{}, { taras: "read" }]) {
      const { tasks, gate: g } = await run([approval("COLLABORATOR")], permissions);
      expect(tasks).toEqual([]);
      expect(g.reason).toContain("has no verified write access");
    }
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
