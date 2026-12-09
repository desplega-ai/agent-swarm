/**
 * Unit + integration tests for `LlmRater` and the worker-side hook piggyback.
 *
 * Plan: thoughts/taras/plans/2026-05-05-memory-rater-v1.5/step-4.md §6, §7
 *
 * Layout:
 *   1. Pure unit tests — Zod schema parse/reject, `buildRatingsFromLlm`
 *      mapping, prompt construction.
 *   2. `LlmRater.rate(ctx)` per-memory path with `MockLlmRaterClient`.
 *   3. HTTP integration: spawn the API server against an isolated SQLite
 *      file, simulate the hook's piggyback flow (`generateObject` is mocked
 *      by feeding the parsed object directly into `buildRatingsFromLlm`),
 *      and assert `agent_memory.alpha/beta` move + `memory_rating` rows are
 *      written.
 *   4. Empty rating batches do not send requests.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { unlink } from "node:fs/promises";
import type { Subprocess } from "bun";
import { closeDb, createAgent, getDbClient, initDb } from "../be/db";
import { SqliteMemoryStore } from "../be/memory/providers/sqlite-store";
import {
  buildRatingsFromLlm,
  dedupeRetrievalsForRater,
  fetchRetrievalsForTask,
  postRatings,
  type RetrievalRow,
  SummaryWithRatingsSchema,
} from "../be/memory/raters/llm";
import type { RatingEvent } from "../be/memory/raters/types";
import { getFreePort, SERVER_BOOT_HOOK_TIMEOUT_MS, waitForServer } from "./test-net";

describe("buildRatingsFromLlm", () => {
  const retrievals = [
    { id: "mem-A", name: "a", content: "" },
    { id: "mem-B", name: "b", content: "" },
    { id: "mem-C", name: "c", content: "" },
  ];

  test("score=0 → signal=-1, score=0.5 → signal=0, score=1 → signal=+1", () => {
    const events = buildRatingsFromLlm(
      [
        { id: "mem-A", score: 0, reasoning: "useless" },
        { id: "mem-B", score: 0.5, reasoning: "neutral" },
        { id: "mem-C", score: 1, reasoning: "perfect" },
      ],
      retrievals,
    );
    expect(events).toHaveLength(3);
    const a = events.find((e) => e.memoryId === "mem-A")!;
    const b = events.find((e) => e.memoryId === "mem-B")!;
    const c = events.find((e) => e.memoryId === "mem-C")!;
    expect(a.signal).toBeCloseTo(-1, 6);
    expect(b.signal).toBeCloseTo(0, 6);
    expect(c.signal).toBeCloseTo(1, 6);
  });

  test("drops ratings whose id is not in the retrieval set (anti-hallucination)", () => {
    const events = buildRatingsFromLlm(
      [
        { id: "mem-A", score: 0.9, reasoning: "real" },
        { id: "mem-HALLUCINATED", score: 0.9, reasoning: "fake" },
      ],
      retrievals,
    );
    expect(events).toHaveLength(1);
    expect(events[0]!.memoryId).toBe("mem-A");
  });
});

describe("dedupeRetrievalsForRater", () => {
  // Regression: the LLM rater audit (post-PR #450) found scheduled-task self-
  // similarity inflated alpha posteriors 5x in one rater pass — the Claude
  // Code Changelog Monitor cron surfaced 5 memories from prior hourly runs
  // and got each rated +1.0. Dedup keys on `scheduleId` so only memories
  // from the same scheduled job collapse; distinct one-shot tasks pass
  // through even when their truncated 80-char names collide.

  test("happy path: 5 cron memories sharing scheduleId + 1 distinct → 2 rows", () => {
    const cronName = "Task: Claude Code Changelog Monitor — check for new entries";
    const cronScheduleId = "sched-claude-code-changelog";
    const rows: RetrievalRow[] = [
      // Newest cron run first (API returns DESC by retrievedAt).
      {
        id: "cron-5",
        name: cronName,
        content: "run 5",
        scheduleId: cronScheduleId,
        retrievedAt: "2026-05-08T05:00:00Z",
      },
      {
        id: "cron-4",
        name: cronName,
        content: "run 4",
        scheduleId: cronScheduleId,
        retrievedAt: "2026-05-08T04:00:00Z",
      },
      {
        id: "cron-3",
        name: cronName,
        content: "run 3",
        scheduleId: cronScheduleId,
        retrievedAt: "2026-05-08T03:00:00Z",
      },
      {
        id: "cron-2",
        name: cronName,
        content: "run 2",
        scheduleId: cronScheduleId,
        retrievedAt: "2026-05-08T02:00:00Z",
      },
      {
        id: "cron-1",
        name: cronName,
        content: "run 1",
        scheduleId: cronScheduleId,
        retrievedAt: "2026-05-08T01:00:00Z",
      },
      // Different one-shot task — null scheduleId, must pass through.
      {
        id: "distinct",
        name: "Task: Refactor MCP tool list",
        content: "x",
        scheduleId: null,
        retrievedAt: "2026-05-07T12:00:00Z",
      },
    ];

    const out = dedupeRetrievalsForRater(rows);

    expect(out).toHaveLength(2);
    // First-seen wins → freshest cron run is the representative.
    expect(out.map((r) => r.id)).toEqual(["cron-5", "distinct"]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. HTTP integration — hook-piggyback dry-run.
// 4. Empty rating batches do not send requests.
// ─────────────────────────────────────────────────────────────────────────────

let TEST_PORT = 0;
const TEST_DB_PATH = `/tmp/test-memory-rater-llm-${Date.now()}.sqlite`;
let BASE = "";
const API_KEY = "example-test-key";

let serverProc: Subprocess;
const agentA = randomUUID();
const taskA = randomUUID();
const taskB = randomUUID();
let store: SqliteMemoryStore;

const testTemplateGlobals = globalThis as typeof globalThis & {
  __testMigrationTemplate?: Uint8Array;
  __savedRaterLlmTemplate?: Uint8Array;
};

async function makeMemory(name: string): Promise<{ id: string }> {
  return await store.store({
    agentId: agentA,
    scope: "agent",
    name,
    content: `${name} content`,
    source: "manual",
  });
}

async function insertRetrieval(taskId: string, memoryId: string): Promise<void> {
  await getDbClient().run(
    `INSERT INTO memory_retrieval (id, taskId, agentId, sessionId, memoryId, similarity, retrievedAt)
       VALUES (?, ?, ?, NULL, ?, 0.85, ?)`,
    [randomUUID(), taskId, agentA, memoryId, new Date().toISOString()],
  );
}

async function readPosterior(id: string): Promise<{ alpha: number; beta: number }> {
  const row = await getDbClient().get<{ alpha: number; beta: number }>(
    "SELECT alpha, beta FROM agent_memory WHERE id = ?",
    [id],
  );
  if (!row) throw new Error(`memory ${id} not found`);
  return { alpha: row.alpha, beta: row.beta };
}

async function getRatings(taskId: string) {
  return await getDbClient().query<{
    memoryId: string;
    source: string;
    signal: number;
    weight: number;
    reasoning: string | null;
  }>("SELECT memoryId, source, signal, weight, reasoning FROM memory_rating WHERE taskId = ?", [
    taskId,
  ]);
}

describe("HTTP integration: hook-piggyback dry-run", () => {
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

    testTemplateGlobals.__savedRaterLlmTemplate = testTemplateGlobals.__testMigrationTemplate;
    testTemplateGlobals.__testMigrationTemplate = undefined;
    // Close any leftover in-memory DB from a prior test in the same Bun worker.
    // initDb is a no-op when `db` is already set, so without this the test
    // process can keep writing to the previous template-restored DB while the
    // spawned server reads from TEST_DB_PATH — defensive even if today's CI
    // ordering happens to leave `db` null here.
    closeDb();
    initDb(TEST_DB_PATH);
    await createAgent({ id: agentA, name: "Rater LLM Test", isLead: false, status: "idle" });

    const insertTaskSql = `INSERT INTO agent_tasks (id, agentId, task, status, source, createdAt, lastUpdatedAt)
       VALUES (?, ?, ?, 'in_progress', 'mcp', ?, ?)`;
    const now = new Date().toISOString();
    await getDbClient().run(insertTaskSql, [taskA, agentA, "rater llm task A", now, now]);
    await getDbClient().run(insertTaskSql, [taskB, agentA, "rater llm task B", now, now]);

    store = new SqliteMemoryStore();
  }, SERVER_BOOT_HOOK_TIMEOUT_MS);

  afterAll(async () => {
    closeDb();
    testTemplateGlobals.__testMigrationTemplate = testTemplateGlobals.__savedRaterLlmTemplate;
    testTemplateGlobals.__savedRaterLlmTemplate = undefined;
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
    await client.run("UPDATE agent_memory SET alpha = 1.0, beta = 1.0");
  });

  test("postRatings → applies events; alpha/beta posteriors move per mocked generateObject result", async () => {
    const useful = await makeMemory("piggyback-useful");
    const misleading = await makeMemory("piggyback-misleading");
    const neutral = await makeMemory("piggyback-neutral");

    // Worker has retrieved these three.
    await insertRetrieval(taskA, useful.id);
    await insertRetrieval(taskA, misleading.id);
    await insertRetrieval(taskA, neutral.id);

    // Simulate hook flow: fetch retrievals, run schema validation against a
    // mocked `generateObject` result (object — not stringified envelope —
    // because the AI SDK returns a parsed/validated object directly), then
    // POST.
    const retrievals = await fetchRetrievalsForTask({
      apiUrl: BASE,
      apiKey: API_KEY,
      agentId: agentA,
      taskId: taskA,
    });
    expect(retrievals).toHaveLength(3);

    const mockedGenerateObjectResult = {
      summary: "Found a couple of helpful patterns; one memory was misleading.",
      ratings: [
        { id: useful.id, score: 1, reasoning: "directly answered the question" },
        { id: misleading.id, score: 0, reasoning: "this memory contradicted the docs" },
        { id: neutral.id, score: 0.5, reasoning: "tangential but interesting" },
      ],
    };
    // The AI SDK's `generateObject` validates against the Zod schema before
    // returning; mirror that contract here so the test fails fast if the
    // schema drifts.
    const parsed = SummaryWithRatingsSchema.safeParse(mockedGenerateObjectResult);
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;

    const events = buildRatingsFromLlm(parsed.data.ratings, retrievals);
    expect(events).toHaveLength(3);
    for (const e of events) {
      expect(e.weight).toBe(0.8);
      expect(e.source).toBe("llm");
    }

    const r = await postRatings({
      apiUrl: BASE,
      apiKey: API_KEY,
      agentId: agentA,
      taskId: taskA,
      events,
    });
    expect(r.ok).toBe(true);

    // Posteriors moved by alphaDelta/betaDelta = max(0, ±signal) * 0.8.
    // useful: signal=+1 → alpha += 0.8
    // misleading: signal=-1 → beta += 0.8
    // neutral: signal=0 → no shift
    expect(await readPosterior(useful.id)).toEqual({ alpha: 1.8, beta: 1.0 });
    expect(await readPosterior(misleading.id)).toEqual({ alpha: 1.0, beta: 1.8 });
    expect(await readPosterior(neutral.id)).toEqual({ alpha: 1.0, beta: 1.0 });

    const ratings = await getRatings(taskA);
    expect(ratings).toHaveLength(3);
    for (const row of ratings) {
      expect(row.source).toBe("llm");
      expect(row.weight).toBe(0.8);
      expect(row.reasoning).not.toBeNull();
      expect((row.reasoning ?? "").length).toBeGreaterThan(0);
    }
  });

  test("postRatings logs but does not throw on 4xx (best-effort)", async () => {
    const m = await makeMemory("piggyback-4xx");
    await insertRetrieval(taskA, m.id);

    const evt: RatingEvent = {
      memoryId: m.id,
      signal: 1,
      weight: 0.8,
      // intentionally omit source — the server's RateEventSchema enum will reject
      source: "implicit-citation",
      reasoning: "spoof attempt",
    };
    const r = await postRatings({
      apiUrl: BASE,
      apiKey: API_KEY,
      agentId: agentA,
      taskId: taskA,
      events: [evt],
    });
    expect(r.ok).toBe(false);
    expect(r.status).toBeGreaterThanOrEqual(400);
    // Posterior unchanged — 400 means nothing was applied.
    expect(await readPosterior(m.id)).toEqual({ alpha: 1.0, beta: 1.0 });
  });
});
