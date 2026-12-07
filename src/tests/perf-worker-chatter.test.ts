/**
 * Worker/API chatter: fewer statements with the same behaviour. Statement counts
 * use the PR #3726 spy pattern. The HTTP edge (gzip, preflight cache, cancelled
 * IDs, fresh-ping skip) is covered black-box in scripts/e2e/scenarios/
 * http-edge-chatter.ts and platform-edge.ts; what stays here needs a statement
 * spy, a stale `lastUpdatedAt` or an injected drain clock.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { listLiveInFlightTaskIds } from "../be/api-drain";
import {
  closeDb,
  createAgent,
  createContextSnapshot,
  createTaskExtended,
  getAgentById,
  getDbClient,
  getTaskById,
  initDb,
  resetEmptyPollCount,
} from "../be/db";
import { handleCore } from "../http/core";
import { listenOnFreePort } from "./test-net";

const key = "perf-worker-chatter-key";
const agentId = crypto.randomUUID();
let server: Server;
let baseUrl: string;
const oldKey = process.env.AGENT_SWARM_API_KEY;

async function dispatch(req: IncomingMessage, res: ServerResponse) {
  if (await handleCore(req, res, req.headers["x-agent-id"] as string | undefined, key)) return;
  res.writeHead(404).end();
}

beforeAll(async () => {
  initDb(":memory:");
  process.env.AGENT_SWARM_API_KEY = key;
  await createAgent({ id: agentId, name: "Chatter worker", isLead: false, status: "idle" });
  server = createServer((req, res) => {
    void dispatch(req, res).catch(() => res.writeHead(500).end());
  });
  baseUrl = `http://127.0.0.1:${await listenOnFreePort(server)}`;
});

afterAll(async () => {
  if (server?.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
  closeDb();
  if (oldKey === undefined) delete process.env.AGENT_SWARM_API_KEY;
  else process.env.AGENT_SWARM_API_KEY = oldKey;
});

async function countStatements<T>(
  run: () => Promise<T>,
): Promise<{ result: T; count: number; sql: string[] }> {
  const client = getDbClient();
  const spies = [spyOn(client, "query"), spyOn(client, "get"), spyOn(client, "run")];
  try {
    const result = await run();
    const sql = spies.flatMap((spy) => spy.mock.calls.map((call) => String(call[0])));
    return { result, count: sql.length, sql };
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

async function setLastUpdatedAt(iso: string) {
  await getDbClient().run('UPDATE agents SET "lastUpdatedAt" = ? WHERE id = ?', [iso, agentId]);
}

const ping = () =>
  fetch(`${baseUrl}/ping`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "X-Agent-ID": agentId },
  });

describe("POST /ping", () => {
  test("skips the lastUpdatedAt write while the last touch is under 10 s old", async () => {
    const stale = new Date(Date.now() - 60_000).toISOString();
    await setLastUpdatedAt(stale);
    const first = await countStatements(ping);
    expect(first.result.status).toBe(204);
    const touched = (await getAgentById(agentId))?.lastUpdatedAt;
    expect(touched).not.toBe(stale);

    const second = await countStatements(ping);
    expect(second.result.status).toBe(204);
    expect((await getAgentById(agentId))?.lastUpdatedAt).toBe(touched);
    // The fresh ping drops the UPDATE and keeps the read.
    expect(second.count).toBe(first.count - 1);
  });

  test("a 30 s pinger stays live for the drain across a skipped ping", async () => {
    // Touch at T, push-worker ping at T+9 s (skipped as fresh), drain reads at T+31 s,
    // before the next ping at T+39 s: the worker pinged 22 s ago and must read live.
    const task = await createTaskExtended("Drain liveness", { agentId, source: "system" });
    await getDbClient().run("UPDATE agent_tasks SET status = 'in_progress' WHERE id = ?", [
      task.id,
    ]);
    const touchedAt = Date.now() - 9_000;
    await setLastUpdatedAt(new Date(touchedAt).toISOString());
    expect((await ping()).status).toBe(204);
    expect((await getAgentById(agentId))?.lastUpdatedAt).toBe(new Date(touchedAt).toISOString());
    expect(await listLiveInFlightTaskIds(touchedAt + 31_000)).toContain(task.id);
    await getDbClient().run("UPDATE agent_tasks SET status = 'completed' WHERE id = ?", [task.id]);
  });

  test("a status change still writes even when fresh", async () => {
    await getDbClient().run("UPDATE agents SET status = 'offline' WHERE id = ?", [agentId]);
    expect((await ping()).status).toBe(204);
    expect((await getAgentById(agentId))?.status).toBe("idle");
  });
});

describe("resetEmptyPollCount", () => {
  test("leaves a fresh row already at 0 untouched and resets a non-zero count", async () => {
    const fresh = new Date(Date.now() - 1_000).toISOString();
    await getDbClient().run(
      'UPDATE agents SET "emptyPollCount" = 0, "lastUpdatedAt" = ? WHERE id = ?',
      [fresh, agentId],
    );
    await resetEmptyPollCount(agentId);
    expect((await getAgentById(agentId))?.lastUpdatedAt).toBe(fresh);

    await getDbClient().run('UPDATE agents SET "emptyPollCount" = 3 WHERE id = ?', [agentId]);
    await resetEmptyPollCount(agentId);
    const row = await getAgentById(agentId);
    expect(row?.emptyPollCount).toBe(0);
    expect(row?.lastUpdatedAt).not.toBe(fresh);

    const stale = new Date(Date.now() - 60_000).toISOString();
    await setLastUpdatedAt(stale);
    await resetEmptyPollCount(agentId);
    expect((await getAgentById(agentId))?.lastUpdatedAt).not.toBe(stale);
  });
});

describe("context snapshot aggregates", () => {
  test("one statement per snapshot, peaks stay monotonic, window set once", async () => {
    const task = await createTaskExtended("Snapshot task", { agentId, source: "system" });
    const snap = (pct: number, used: number, total: number, eventType = "progress") =>
      createContextSnapshot({
        taskId: task.id,
        agentId,
        sessionId: "s1",
        eventType: eventType as "progress",
        contextPercent: pct,
        contextUsedTokens: used,
        contextTotalTokens: total,
      });
    // One aggregate UPDATE (was one per column: 3 here).
    const first = await countStatements(() => snap(40, 4000, 10_000));
    expect(first.sql.filter((text) => text.includes("UPDATE agent_tasks"))).toHaveLength(1);
    // A snapshot that moves nothing matches no row.
    await snap(20, 2000, 20_000);
    await snap(50, 3000, 20_000, "compaction");
    const row = await getTaskById(task.id);
    expect(row?.peakContextPercent).toBe(50);
    expect(row?.peakContextTokens).toBe(4000);
    expect(row?.contextWindowSize).toBe(10_000);
    expect(row?.compactionCount).toBe(1);
  });
});
