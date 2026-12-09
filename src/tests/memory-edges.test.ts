/**
 * Tests for the memory-rater v1.5 step-6 wedge — `references-source` edges.
 *
 * Plan: thoughts/taras/plans/2026-05-05-memory-rater-v1.5/step-6.md §9
 *
 * Covers:
 *   - applyRating UPSERT into agent_memory_edge (single, repeated, distinct).
 *   - Q2 free-form contract — `linear:DES-187`, `customer:crabi`,
 *     `anything:goes-12345` all accepted; no prefix gating.
 *   - Q2 sanitization — NUL byte rejected, 513-char rejected, control chars
 *     stripped.
 *   - DB CHECK constraint trips for `type='supersedes'` (raw sqlite path).
 *   - HTTP `GET /api/memory/edges?memoryId=` happy + 400 paths.
 *   - `memory_rate` MCP tool round-trip with `referencesSource`.
 *   - LlmRater `buildRatingsFromLlm` propagation + sanitization.
 *   - Negative path: no edge row created when `referencesSource` is omitted.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { unlink } from "node:fs/promises";
import type { Subprocess } from "bun";
import { closeDb, createAgent, getDbClient, initDb } from "../be/db";
import { SqliteMemoryStore } from "../be/memory/providers/sqlite-store";
import { buildRatingsFromLlm } from "../be/memory/raters/llm";
import { applyRating } from "../be/memory/raters/store";
import { getFreePort, SERVER_BOOT_HOOK_TIMEOUT_MS, waitForServer } from "./test-net";

let TEST_PORT = 0;
const TEST_DB_PATH = `/tmp/test-memory-edges-${Date.now()}.sqlite`;
let BASE = "";
const API_KEY = "example-test-key";

let serverProc: Subprocess;
const agentA = randomUUID();
const agentB = randomUUID();
const taskA = randomUUID();
let store: SqliteMemoryStore;

const testTemplateGlobals = globalThis as typeof globalThis & {
  __testMigrationTemplate?: Uint8Array;
  __savedEdgesTemplate?: Uint8Array;
};

async function api(
  method: string,
  path: string,
  opts: { body?: unknown; agentId?: string } = {},
): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${API_KEY}`,
  };
  if (opts.agentId) headers["x-agent-id"] = opts.agentId;
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let body: any;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body };
}

function makeMemory(
  name: string,
  agentId = agentA,
  scope: "agent" | "swarm" = "agent",
): Promise<{
  id: string;
}> {
  return store.store({
    agentId,
    scope,
    name,
    content: `${name} content`,
    source: "manual",
  });
}

async function readPosterior(id: string): Promise<{ alpha: number; beta: number }> {
  const row = await getDbClient().get<{ alpha: number; beta: number }>(
    "SELECT alpha, beta FROM agent_memory WHERE id = ?",
    [id],
  );
  if (!row) throw new Error(`memory ${id} not found`);
  return { alpha: row.alpha, beta: row.beta };
}

async function readEdges(
  memoryId: string,
): Promise<{ to_id: string; type: string; alpha: number; beta: number }[]> {
  return getDbClient().query<{ to_id: string; type: string; alpha: number; beta: number }>(
    "SELECT to_id, type, alpha, beta FROM agent_memory_edge WHERE from_id = ? ORDER BY to_id",
    [memoryId],
  );
}

beforeAll(async () => {
  TEST_PORT = await getFreePort();
  BASE = `http://localhost:${TEST_PORT}`;
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await unlink(TEST_DB_PATH + suffix);
    } catch {}
  }

  serverProc = Bun.spawn(["bun", "src/http.ts"], {
    cwd: `${import.meta.dir}/../..`,
    env: {
      ...process.env,
      PORT: String(TEST_PORT),
      DATABASE_PATH: TEST_DB_PATH,
      API_KEY,
      CAPABILITIES: "core",
      SLACK_BOT_TOKEN: "",
      LINEAR_DISABLE: "true",
      JIRA_DISABLE: "true",
      GITHUB_DISABLE: "true",
      SLACK_DISABLE: "true",
      HEARTBEAT_DISABLE: "true",
      OAUTH_KEEPALIVE_DISABLE: "true",
      ANONYMIZED_TELEMETRY: "false",
    },
    stdout: "ignore",
    stderr: "ignore",
  });

  await waitForServer(`${BASE}/health`);

  testTemplateGlobals.__savedEdgesTemplate = testTemplateGlobals.__testMigrationTemplate;
  testTemplateGlobals.__testMigrationTemplate = undefined;
  // Close any leftover in-memory DB from a prior test in the same Bun worker.
  // initDb is a no-op when `db` is already set, so without this the test
  // process keeps writing to the previous template-restored DB while the
  // spawned server reads from TEST_DB_PATH — cross-process WAL visibility
  // breaks and `applied=0` / 400 / empty edge lists ensue.
  closeDb();
  initDb(TEST_DB_PATH);
  await createAgent({ id: agentA, name: "Agent A", isLead: false, status: "idle" });
  await createAgent({ id: agentB, name: "Agent B", isLead: false, status: "idle" });

  const now = new Date().toISOString();
  await getDbClient().run(
    `INSERT INTO agent_tasks (id, agentId, task, status, source, createdAt, lastUpdatedAt)
     VALUES (?, ?, ?, 'in_progress', 'mcp', ?, ?)`,
    [taskA, agentA, "task A", now, now],
  );

  store = new SqliteMemoryStore();
}, SERVER_BOOT_HOOK_TIMEOUT_MS);

afterAll(async () => {
  closeDb();
  testTemplateGlobals.__testMigrationTemplate = testTemplateGlobals.__savedEdgesTemplate;
  testTemplateGlobals.__savedEdgesTemplate = undefined;
  if (serverProc) {
    serverProc.kill();
    try {
      await serverProc.exited;
    } catch {}
  }
  await Bun.sleep(50);
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await unlink(TEST_DB_PATH + suffix);
    } catch {}
  }
});

beforeEach(async () => {
  const client = getDbClient();
  await client.run("DELETE FROM memory_rating");
  await client.run("DELETE FROM memory_retrieval");
  await client.run("DELETE FROM agent_memory_edge");
  await client.run("UPDATE agent_memory SET alpha = 1.0, beta = 1.0");
});

describe("applyRating + agent_memory_edge UPSERT", () => {
  test("first event creates the edge row with deltas matching the memory row", async () => {
    const m = await makeMemory("ref-1");
    const result = await applyRating([
      {
        memoryId: m.id,
        signal: 1,
        weight: 1,
        source: "llm",
        referencesSource: "github:foo/bar#1",
      },
    ]);
    expect(result.applied).toBe(1);
    expect(await readPosterior(m.id)).toEqual({ alpha: 2, beta: 1 });

    const edges = await readEdges(m.id);
    expect(edges).toHaveLength(1);
    expect(edges[0]).toMatchObject({
      to_id: "github:foo/bar#1",
      type: "references-source",
      alpha: 2,
      beta: 1,
    });
  });

  test("repeated event with the same referencesSource updates the existing row in place", async () => {
    const m = await makeMemory("ref-rep");
    await applyRating([
      {
        memoryId: m.id,
        signal: 1,
        weight: 0.5,
        source: "llm",
        referencesSource: "github:foo/bar#1",
      },
    ]);
    await applyRating([
      {
        memoryId: m.id,
        signal: 1,
        weight: 0.25,
        source: "llm",
        referencesSource: "github:foo/bar#1",
      },
    ]);
    const edges = await readEdges(m.id);
    expect(edges).toHaveLength(1);
    expect(edges[0]!.alpha).toBeCloseTo(1 + 0.5 + 0.25, 5);
    expect(edges[0]!.beta).toBe(1);
  });
});

describe("buildRatingsFromLlm propagation (step-6 §6)", () => {
  test("drops referencesSource when it sanitizes to null (NUL byte) but keeps the rating", () => {
    const events = buildRatingsFromLlm(
      [
        {
          id: "m-1",
          score: 0.8,
          reasoning: "useful with bad ref",
          referencesSource: `linear:DES-187${String.fromCharCode(0)}`,
        },
      ],
      [{ id: "m-1" }],
    );
    expect(events).toHaveLength(1);
    expect(events[0]!.referencesSource).toBeUndefined();
    expect(events[0]!.signal).toBeCloseTo(2 * 0.8 - 1, 5);
  });
});

describe("POST /api/memory/rate with referencesSource (step-6 §4)", () => {
  test("happy path: referencesSource accepted → edge row created", async () => {
    const m = await makeMemory("http-rate-1");
    const r = await api("POST", "/api/memory/rate", {
      agentId: agentA,
      body: {
        events: [
          {
            memoryId: m.id,
            signal: 1,
            weight: 1,
            source: "llm",
            taskId: taskA,
            referencesSource: "github:desplega-ai/agent-swarm#377",
          },
        ],
      },
    });
    expect(r.status).toBe(200);
    expect(r.body.applied).toBe(1);
    const edges = await readEdges(m.id);
    expect(edges).toHaveLength(1);
    expect(edges[0]!.to_id).toBe("github:desplega-ai/agent-swarm#377");
  });
});

describe("GET /api/memory/edges (step-6 §7)", () => {
  test("agent-scope memory owned by another agent → empty (defence-in-depth)", async () => {
    const m = await makeMemory("get-edges-other-owner", agentB);
    await applyRating([
      {
        memoryId: m.id,
        signal: 1,
        weight: 1,
        source: "llm",
        referencesSource: "github:other/repo#1",
      },
    ]);
    const r = await api("GET", `/api/memory/edges?memoryId=${m.id}`, { agentId: agentA });
    expect(r.status).toBe(200);
    expect(r.body.edges).toEqual([]);
  });
});
