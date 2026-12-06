/**
 * Worker/API chatter and HTTP edge: fewer requests, statements and bytes with
 * the same behaviour. Statement counts use the PR #3726 spy pattern.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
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
import {
  fetchAgentCancelledTaskIds,
  fetchAgentPendingSteering,
  sharedRead,
} from "../commands/runner";
import { claimHookThrottle } from "../hooks/hook-throttle";
import { handleCore } from "../http/core";
import { acceptsGzip, json, setCorsHeaders } from "../http/utils";
import { listenOnFreePort } from "./test-net";

const key = "perf-worker-chatter-key";
const agentId = crypto.randomUUID();
let server: Server;
let baseUrl: string;
const oldKey = process.env.AGENT_SWARM_API_KEY;
const oldOrigins = process.env.CORS_ALLOWED_ORIGINS;

async function dispatch(req: IncomingMessage, res: ServerResponse) {
  if (req.url?.startsWith("/json/")) {
    // A body of the requested size for the compression cases.
    json(res, { pad: "x".repeat(Number(req.url.slice(6))) });
    return;
  }
  if (req.headers.origin) setCorsHeaders(req, res);
  if (await handleCore(req, res, req.headers["x-agent-id"] as string | undefined, key)) return;
  res.writeHead(404).end();
}

beforeAll(async () => {
  initDb(":memory:");
  process.env.AGENT_SWARM_API_KEY = key;
  process.env.CORS_ALLOWED_ORIGINS = "https://app.agent-swarm.dev";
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
  if (oldOrigins === undefined) delete process.env.CORS_ALLOWED_ORIGINS;
  else process.env.CORS_ALLOWED_ORIGINS = oldOrigins;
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

describe("JSON compression", () => {
  test("gzips a body over 1 KB when the client accepts gzip", async () => {
    const res = await fetch(`${baseUrl}/json/5000`, {
      headers: { "Accept-Encoding": "gzip" },
      decompress: false,
    } as RequestInit);
    expect(res.headers.get("content-encoding")).toBe("gzip");
    expect(res.headers.get("vary")).toContain("Accept-Encoding");
    const raw = Buffer.from(await res.arrayBuffer());
    expect(raw.length).toBeLessThan(5000);
    expect(JSON.parse(gunzipSync(raw).toString()).pad).toHaveLength(5000);
  });

  test("sends small bodies and non-gzip clients plain", async () => {
    const small = await fetch(`${baseUrl}/json/10`, { headers: { "Accept-Encoding": "gzip" } });
    expect(small.headers.get("content-encoding")).toBeNull();
    const plain = await fetch(`${baseUrl}/json/5000`, {
      headers: { "Accept-Encoding": "identity" },
    });
    expect(plain.headers.get("content-encoding")).toBeNull();
    expect(((await plain.json()) as { pad: string }).pad).toHaveLength(5000);
  });

  test("openapi.json shrinks on the wire", async () => {
    const res = await fetch(`${baseUrl}/openapi.json`, {
      headers: { "Accept-Encoding": "gzip" },
      decompress: false,
    } as RequestInit);
    const raw = Buffer.from(await res.arrayBuffer());
    const plain = gunzipSync(raw);
    expect(JSON.parse(plain.toString()).openapi).toBeDefined();
    expect(raw.length).toBeLessThan(plain.length / 5);
  });

  test("acceptsGzip honours q=0 and wildcards", () => {
    expect(acceptsGzip("gzip, deflate, br, zstd")).toBe(true);
    expect(acceptsGzip("br;q=1, gzip;q=0")).toBe(false);
    expect(acceptsGzip("*")).toBe(true);
    expect(acceptsGzip("*;q=0")).toBe(false);
    expect(acceptsGzip("identity")).toBe(false);
    expect(acceptsGzip(undefined)).toBe(false);
  });
});

describe("CORS preflight", () => {
  test("an allowlisted preflight is cacheable for 2 h", async () => {
    const res = await fetch(`${baseUrl}/ping`, {
      method: "OPTIONS",
      headers: {
        Origin: "https://app.agent-swarm.dev",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "authorization",
      },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-max-age")).toBe("7200");
    expect(res.headers.get("access-control-allow-origin")).toBe("https://app.agent-swarm.dev");
  });
});

describe("hook throttle", () => {
  test("allows one call per window per key", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hook-throttle-"));
    try {
      const now = Date.now();
      expect(await claimHookThrottle("activity-a", 5_000, now, dir)).toBe(true);
      expect(await claimHookThrottle("activity-a", 5_000, now + 1_000, dir)).toBe(false);
      expect(await claimHookThrottle("activity-b", 5_000, now + 1_000, dir)).toBe(true);
      expect(await claimHookThrottle("activity-a", 5_000, now + 6_000, dir)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("runner agent-wide reads", () => {
  test("sharedRead runs the read once for every caller", async () => {
    let calls = 0;
    const read = sharedRead(async () => ++calls);
    expect(await Promise.all([read(), read(), read()])).toEqual([1, 1, 1]);
    expect(calls).toBe(1);
  });

  test("one call each returns cancelled IDs and steering for all tasks", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      urls.push(url.pathname + url.search);
      if (url.pathname === "/cancelled-tasks")
        return Response.json({ cancelled: [{ id: "t1" }, { id: "t2" }] });
      return Response.json({ messages: [{ id: "m1", taskId: "t2" }] });
    }) as typeof fetch;
    const ids = await fetchAgentCancelledTaskIds("http://api", "k", agentId, fetchImpl);
    expect([...ids]).toEqual(["t1", "t2"]);
    const steering = await fetchAgentPendingSteering(
      { apiUrl: "http://api", apiKey: "k", agentId },
      fetchImpl,
    );
    expect(steering.map((m) => m.taskId)).toEqual(["t2"]);
    expect(urls).toEqual(["/cancelled-tasks", "/api/steering-messages"]);
  });
});
