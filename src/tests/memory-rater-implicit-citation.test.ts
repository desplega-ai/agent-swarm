import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { closeDb, createAgent, createSessionLogs, getDbClient, initDb } from "../be/db";
import { SqliteMemoryStore } from "../be/memory/providers/sqlite-store";
import { ImplicitCitationRater } from "../be/memory/raters/implicit-citation";
import { getRetrievalsForTask, recordRetrievals } from "../be/memory/raters/retrieval";
import { applyRating } from "../be/memory/raters/store";
import type { RatingEvent } from "../be/memory/raters/types";

const TEST_DB_PATH = "./test-memory-rater-implicit-citation.sqlite";

// ─────────────────────────────────────────────────────────────────────────────
// Integration tests — DB-backed end-to-end through the same path as
// store-progress.ts §5 fires.
// ─────────────────────────────────────────────────────────────────────────────

describe("retrieval → ImplicitCitationRater → posterior shift", () => {
  const agentId = "aaaa0000-0000-4000-8000-000000000ic1";
  const taskId = "00000000-0000-4000-8000-0000000ic001";
  const taskIdMiss = "00000000-0000-4000-8000-0000000ic002";
  let store: SqliteMemoryStore;

  beforeAll(async () => {
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        await unlink(TEST_DB_PATH + suffix);
      } catch {}
    }
    initDb(TEST_DB_PATH);
    await createAgent({ id: agentId, name: "Citation Test Agent", isLead: false, status: "idle" });
    const insertTaskSql = `INSERT INTO agent_tasks (id, agentId, task, status, source, createdAt, lastUpdatedAt)
       VALUES (?, ?, ?, 'in_progress', 'mcp', ?, ?)`;
    const nowIso = new Date().toISOString();
    await getDbClient().run(insertTaskSql, [
      taskId,
      agentId,
      "test task with citation",
      nowIso,
      nowIso,
    ]);
    await getDbClient().run(insertTaskSql, [
      taskIdMiss,
      agentId,
      "test task without citation",
      nowIso,
      nowIso,
    ]);
    store = new SqliteMemoryStore();
  });

  afterAll(async () => {
    closeDb();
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
    await client.run("DELETE FROM session_logs");
    await client.run("UPDATE agent_memory SET alpha = 1.0, beta = 1.0");
  });

  async function makeMemory(name: string): Promise<{ id: string }> {
    const memory = await store.store({
      agentId,
      scope: "agent",
      name,
      content: `${name} content`,
      source: "manual",
    });
    return { id: memory.id };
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
    return getDbClient().query<{
      memoryId: string;
      source: string;
      signal: number;
      weight: number;
    }>("SELECT memoryId, source, signal, weight FROM memory_rating WHERE taskId = ?", [taskId]);
  }

  test("end-to-end: cited memory shifts alpha by 0.5; uncited memory shifts beta by 0.25", async () => {
    const cited = await makeMemory("cited");
    const uncited = await makeMemory("uncited");

    // 1. Search-time: log the retrievals.
    await recordRetrievals(taskId, agentId, [
      { memoryId: cited.id, similarity: 0.9 },
      { memoryId: uncited.id, similarity: 0.85 },
    ]);

    // 2. During the task: session_logs accumulate text mentioning ONE of them.
    await createSessionLogs({
      taskId,
      sessionId: "session-1",
      iteration: 1,
      cli: "claude",
      lines: [`Looking up memory ${cited.id} for context.`, "Doing the work."],
    });

    // 3. Task completion: simulate the store-progress server-rater fire.
    const retrievals = await getRetrievalsForTask(taskId);
    const retrievedMemoryIds = retrievals.map((r) => r.memoryId);
    const evidenceRows = await getDbClient().query<{ content: string }>(
      "SELECT content FROM session_logs WHERE taskId = ? ORDER BY iteration, lineNumber",
      [taskId],
    );
    const evidence = evidenceRows.map((row) => row.content).join("\n");

    const rater = new ImplicitCitationRater();
    const events = await rater.rate({
      taskId,
      agentId,
      retrievedMemoryIds,
      evidence,
    });
    const stamped: RatingEvent[] = events.map((e) => ({ ...e, source: rater.name }));
    const result = await applyRating(stamped, { taskId });
    expect(result.applied).toBe(2);

    // 4. Posteriors moved as documented.
    expect(await readPosterior(cited.id)).toEqual({ alpha: 1.5, beta: 1.0 });
    expect(await readPosterior(uncited.id)).toEqual({ alpha: 1.0, beta: 1.25 });

    // 5. Audit rows written with `source = 'implicit-citation'`.
    const ratings = await getRatings(taskId);
    expect(ratings).toHaveLength(2);
    for (const r of ratings) {
      expect(r.source).toBe("implicit-citation");
    }
    const citedRow = ratings.find((r) => r.memoryId === cited.id)!;
    const uncitedRow = ratings.find((r) => r.memoryId === uncited.id)!;
    expect(citedRow).toMatchObject({ signal: 1, weight: 0.5 });
    expect(uncitedRow).toMatchObject({ signal: -1, weight: 0.25 });
  });
});
