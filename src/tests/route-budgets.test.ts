/**
 * Statement and response-byte budgets for the hottest API routes.
 *
 * Each route runs once to warm up, then once measured. The measured call counts
 * every SQLite statement the request executes (reads, writes, BEGIN/COMMIT, each
 * run of a reused prepared statement, each statement of a multi-statement exec)
 * and the uncompressed response body bytes. A change that adds a statement or
 * grows a payload past the ceiling fails here, on SQLite, in PR CI. The nightly
 * Postgres commit budget (scripts/e2e/bench-budget.json) still owns commits.
 *
 * Ceilings are the measured value plus 10 percent (at least +1 statement).
 * After an intended change, re-measure with ROUTE_BUDGETS_PRINT=1 bun test
 * src/tests/route-budgets.test.ts and paste the printed values into MEASURED.
 */
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  closeDb,
  completeTask,
  createAgent,
  createSteeringMessage,
  createTaskExtended,
  getDb,
  getDbClient,
  initDb,
  startTask,
  upsertSwarmConfig,
} from "../be/db";
import { withRequestMemo } from "../be/request-memo";
import { handleAgentRegister } from "../http/agents";
import { handleApiKeys } from "../http/api-keys";
import { handleConfig } from "../http/config";
import { handleContext } from "../http/context";
import { handleCore } from "../http/core";
import { handlePoll } from "../http/poll";
import { handleSessions } from "../http/sessions";
import { handleTasks } from "../http/tasks";
import { getPathSegments, parseQueryParams } from "../http/utils";
import { listenOnFreePort } from "./test-net";

type Budget = { statements: number; bytes: number };

/** Measured on main (2026-12-06; /ping and /context re-measured 2026-12-08 after #3991). The ceilings below add the headroom. */
const MEASURED: Record<string, Budget> = {
  "POST /ping": { statements: 3, bytes: 0 },
  "GET /api/poll": { statements: 15, bytes: 16 },
  "GET /api/config/resolved": { statements: 2, bytes: 609 },
  "GET /api/keys/available": { statements: 2, bytes: 212 },
  "GET /api/steering-messages?taskId": { statements: 3, bytes: 266 },
  "GET /api/steering-messages": { statements: 2, bytes: 266 },
  "GET /api/sessions": { statements: 4, bytes: 2449 },
  "GET /api/tasks": { statements: 1, bytes: 1891 },
  "POST /api/tasks/{id}/progress": { statements: 8, bytes: 16 },
  "POST /api/tasks/{id}/context": { statements: 3, bytes: 63 },
  "POST /api/agents": { statements: 6, bytes: 654 },
};

/** Measured plus 10 percent, and at least one more statement. */
const BUDGETS: Record<string, Budget> = Object.fromEntries(
  Object.entries(MEASURED).map(([name, m]) => [
    name,
    {
      statements: Math.max(m.statements + 1, Math.ceil(m.statements * 1.1)),
      bytes: Math.ceil(m.bytes * 1.1),
    },
  ]),
);

const KEY = "route-budgets-key";
const WORKER = "00000000-0000-4000-8000-00000000b0d1";
let server: Server;
let baseUrl: string;
let runningTaskId = "";
const oldKey = process.env.AGENT_SWARM_API_KEY;
/** Negative control: driver work the dispatcher runs inside the next request. */
let inject: (() => unknown) | undefined;

/** The production handler order of src/http/index.ts, cut to the routes under budget. */
async function dispatch(req: IncomingMessage, res: ServerResponse) {
  const segments = getPathSegments(req.url || "");
  const query = parseQueryParams(req.url || "");
  const agentId = req.headers["x-agent-id"] as string | undefined;
  const extra = inject;
  inject = undefined;
  await extra?.();
  if (await handleCore(req, res, agentId, KEY)) return;
  const handlers = [
    () => handleAgentRegister(req, res, segments, agentId),
    () => handlePoll(req, res, segments, query, agentId),
    () => handleContext(req, res, segments, query, agentId),
    () => handleTasks(req, res, segments, query, agentId),
    () => handleConfig(req, res, segments, query),
    () => handleApiKeys(req, res, segments, query),
    () => handleSessions(req, res, segments, query, agentId),
  ];
  for (const handler of handlers) if (await handler()) return;
  res.writeHead(404).end();
}

type Route = { name: string; method: string; path: () => string; body?: () => unknown };

const ROUTES: Route[] = [
  { name: "POST /ping", method: "POST", path: () => "/ping" },
  { name: "GET /api/poll", method: "GET", path: () => "/api/poll" },
  {
    name: "GET /api/config/resolved",
    method: "GET",
    path: () => `/api/config/resolved?agentId=${WORKER}&includeSecrets=true`,
  },
  {
    name: "GET /api/keys/available",
    method: "GET",
    path: () => "/api/keys/available?keyType=ANTHROPIC_API_KEY&totalKeys=3",
  },
  {
    name: "GET /api/steering-messages?taskId",
    method: "GET",
    path: () => `/api/steering-messages?taskId=${runningTaskId}`,
  },
  { name: "GET /api/steering-messages", method: "GET", path: () => "/api/steering-messages" },
  { name: "GET /api/sessions", method: "GET", path: () => "/api/sessions" },
  { name: "GET /api/tasks", method: "GET", path: () => "/api/tasks" },
  {
    name: "POST /api/tasks/{id}/progress",
    method: "POST",
    path: () => `/api/tasks/${runningTaskId}/progress`,
    body: () => ({ progress: "Reading the budget harness" }),
  },
  {
    name: "POST /api/tasks/{id}/context",
    method: "POST",
    path: () => `/api/tasks/${runningTaskId}/context`,
    body: () => ({
      eventType: "progress",
      sessionId: "budget-session",
      contextUsedTokens: 40_000,
      contextTotalTokens: 200_000,
      contextPercent: 20,
      cumulativeInputTokens: 40_000,
      cumulativeOutputTokens: 1_000,
    }),
  },
  {
    name: "POST /api/agents",
    method: "POST",
    path: () => "/api/agents",
    body: () => ({ name: "Budget worker", isLead: false, maxTasks: 3, provider: "claude" }),
  },
];

/**
 * The statements in one SQL string, split on `;` outside quotes and comments.
 * shortcut: a CREATE TRIGGER body over-counts (fails closed); use SQLite's own tail if a hot route ever runs one.
 */
function splitStatements(sql: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i] as string;
    const close = { "'": "'", '"': '"', "`": "`", "[": "]" }[c];
    if (close) i = sql.indexOf(close, i + 1);
    else if (sql.startsWith("--", i)) i = sql.indexOf("\n", i);
    else if (sql.startsWith("/*", i)) i = sql.indexOf("*/", i + 2) + 1 || -1;
    else if (c === ";") {
      out.push(sql.slice(start, i));
      start = i + 1;
    }
    if (i < 0) break; // unterminated: the rest is one statement
  }
  out.push(sql.slice(start));
  return out.filter((stmt) => stmt.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, "").trim());
}

type Patched = Record<string, (...args: unknown[]) => unknown>;

/**
 * Records every statement SQLite executes until `restore()`, on any connection. Statement
 * methods live on the shared native prototype, so a statement prepared before the window
 * (a warm-up, a module cache) still counts on each run; `iterate` counts once, not per row.
 * Database#run and #exec (one native function) take raw SQL, split into its statements.
 */
function recordStatements(): { statements: string[]; restore: () => void } {
  const statements: string[] = [];
  const probe = new Database(":memory:");
  const sample = probe.prepare("SELECT 1");
  const targets: Array<[Patched, string[], (self: unknown, args: unknown[]) => string[]]> = [
    [
      Object.getPrototypeOf((sample as unknown as { native: object }).native) as Patched,
      ["run", "get", "all", "iterate", "values", "raw"],
      (self) => [String(self)],
    ],
    [
      Database.prototype as unknown as Patched,
      ["run", "exec"],
      (_, args) => splitStatements(String(args[0])),
    ],
  ];
  sample.finalize();
  probe.close();
  const restores: Array<() => void> = [];
  for (const [target, methods, sqlOf] of targets) {
    for (const method of methods) {
      const original = target[method] as (...args: unknown[]) => unknown;
      target[method] = function (this: unknown, ...args: unknown[]) {
        statements.push(...sqlOf(this, args));
        return original.apply(this, args);
      };
      restores.push(() => {
        target[method] = original;
      });
    }
  }
  return {
    statements,
    restore: () => {
      for (const restore of restores) restore();
    },
  };
}

/** One request: the statements it executed and its response body bytes. */
async function measure(
  route: Route,
): Promise<{ status: number; statements: string[]; bytes: number }> {
  const recorder = recordStatements();
  try {
    const res = await fetch(`${baseUrl}${route.path()}`, {
      method: route.method,
      headers: {
        Authorization: `Bearer ${KEY}`,
        "X-Agent-ID": WORKER,
        "Content-Type": "application/json",
        "Accept-Encoding": "identity",
      },
      body: route.body ? JSON.stringify(route.body()) : undefined,
    });
    const bytes = (await res.arrayBuffer()).byteLength;
    // The client's busy_timeout toggles around BEGIN IMMEDIATE are connection settings, not work.
    const statements = recorder.statements.filter((sql) => !/^\s*PRAGMA busy_timeout/i.test(sql));
    return { status: res.status, statements, bytes };
  } finally {
    recorder.restore();
  }
}

/** The violations of one measurement; empty when it fits its budget. */
function overBudget(name: string, statements: number, bytes: number): string[] {
  const budget = BUDGETS[name];
  if (!budget) return [`${name}: no budget`];
  const out: string[] = [];
  if (statements > budget.statements)
    out.push(`${name}: ${statements} statements > ceiling ${budget.statements}`);
  if (bytes > budget.bytes) out.push(`${name}: ${bytes} bytes > ceiling ${budget.bytes}`);
  return out;
}

beforeAll(async () => {
  initDb(":memory:");
  process.env.AGENT_SWARM_API_KEY = KEY;
  await createAgent({
    id: WORKER,
    name: "Budget worker",
    isLead: false,
    status: "busy",
    maxTasks: 3,
  });
  // A small fleet: one running and three finished roots, one child, one steer, two configs.
  // No pool task: the budgeted poll is the idle one, which is what almost every poll is.
  const running = await createTaskExtended("Running root task", { agentId: WORKER, source: "api" });
  await startTask(running.id);
  runningTaskId = running.id;
  await createTaskExtended("Child of the running task", {
    agentId: WORKER,
    source: "api",
    parentTaskId: running.id,
  });
  for (let i = 0; i < 3; i++) {
    const done = await createTaskExtended(`Finished root task ${i}`, {
      agentId: WORKER,
      source: "api",
    });
    await startTask(done.id);
    await completeTask(done.id, `Output ${i}`);
  }
  await createSteeringMessage({
    taskId: running.id,
    body: "Budget steer",
    mode: "queue",
    source: "api",
    createdByKind: "system",
  });
  await upsertSwarmConfig({ scope: "global", key: "BUDGET_GLOBAL", value: "1" });
  await upsertSwarmConfig({ scope: "agent", scopeId: WORKER, key: "BUDGET_AGENT", value: "2" });

  server = createServer((req, res) => {
    void withRequestMemo(() => dispatch(req, res)).catch(() => res.writeHead(500).end());
  });
  baseUrl = `http://127.0.0.1:${await listenOnFreePort(server)}`;
});

afterAll(async () => {
  if (server?.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
  closeDb();
  if (oldKey === undefined) delete process.env.AGENT_SWARM_API_KEY;
  else process.env.AGENT_SWARM_API_KEY = oldKey;
});

describe("hot route budgets", () => {
  test("every route stays within its statement and byte ceiling", async () => {
    const violations: string[] = [];
    const printed: string[] = [];
    for (const route of ROUTES) {
      await measure(route); // warm-up: the measured call is a worker's steady state
      const { status, statements, bytes } = await measure(route);
      expect(`${route.name} ${status}`).toMatch(/ (200|201|204)$/);
      printed.push(`  "${route.name}": { statements: ${statements.length}, bytes: ${bytes} },`);
      const over = overBudget(route.name, statements.length, bytes);
      if (over.length)
        violations.push(
          ...over,
          ...statements.map((sql) => `    ${sql.replace(/\s+/g, " ").slice(0, 160)}`),
        );
    }
    if (process.env.ROUTE_BUDGETS_PRINT === "1") console.log(printed.join("\n"));
    expect(violations).toEqual([]);
  });

  /** Each control runs `count` statements inside the request through a different driver path. */
  let held: ReturnType<ReturnType<typeof getDb>["prepare"]> | undefined;
  const controls: Array<{
    name: string;
    count: number;
    warmUp?: () => unknown;
    run: () => unknown;
  }> = [
    {
      name: "DbClient.get",
      count: 20,
      run: async () => {
        for (let i = 0; i < 20; i++) await getDbClient().get("SELECT 1");
      },
    },
    {
      name: "a statement prepared in the request, run 20 times",
      count: 20,
      run: () => {
        const q = getDb().prepare("SELECT 1");
        for (let i = 0; i < 20; i++) q.get();
        q.finalize();
      },
    },
    {
      name: "a statement held from the warm-up request, run 20 times",
      count: 20,
      warmUp: () => {
        held = getDb().prepare("SELECT 1");
      },
      run: () => {
        for (let i = 0; i < 5; i++) held?.get();
        for (let i = 0; i < 5; i++) held?.all();
        for (let i = 0; i < 5; i++) held?.values();
        for (let i = 0; i < 5; i++) for (const _ of held?.iterate() ?? []);
      },
    },
    {
      name: "one exec of 20 statements",
      count: 20,
      run: () => getDb().exec("SELECT 1;".repeat(20)),
    },
    {
      name: "one exec with semicolons inside quotes and comments",
      count: 3,
      run: () =>
        getDb().exec('SELECT \';\'; /* ; */ SELECT "a;b" FROM (SELECT 1 AS "a;b"); -- ;\nSELECT 3'),
    },
  ];

  for (const control of controls) {
    test(`negative control: ${control.name} counts every statement`, async () => {
      const route = ROUTES[0] as Route;
      inject = control.warmUp;
      const baseline = (await measure(route)).statements.length;
      inject = control.run;
      const injected = await measure(route);
      expect(injected.statements.length).toBe(baseline + control.count);
      expect(overBudget(route.name, injected.statements.length, injected.bytes)).toHaveLength(1);
    });
  }
});
