import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { closeDb, createAgent, getDbClient, initDb } from "../be/db";
import { attachDemotionEvidence } from "../be/memory/demotion-evidence";
import { rowToCandidate, SqliteMemoryStore } from "../be/memory/providers/sqlite-store";
import { applyRating, ExplicitSelfDuplicateError } from "../be/memory/raters/store";
import type { RatingEvent } from "../be/memory/raters/types";

const TEST_DB_PATH = "./test-memory-rater-store.sqlite";

describe("applyRating", () => {
  const agentA = "aaaa0000-0000-4000-8000-000000000001";
  const taskId = "00000000-0000-4000-8000-000000001234";
  const taskIdAlt = "00000000-0000-4000-8000-000000abcdef";
  let store: SqliteMemoryStore;

  beforeAll(async () => {
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        await unlink(TEST_DB_PATH + suffix);
      } catch {}
    }
    initDb(TEST_DB_PATH);
    await createAgent({ id: agentA, name: "Test Agent A", isLead: false, status: "idle" });
    // Real agent_tasks rows so the memory_rating.taskId FK passes.
    const insertTaskSql = `INSERT INTO agent_tasks (id, agentId, task, status, source, createdAt, lastUpdatedAt)
       VALUES (?, ?, ?, 'in_progress', 'mcp', ?, ?)`;
    const nowIso = new Date().toISOString();
    await getDbClient().run(insertTaskSql, [taskId, agentA, "test task", nowIso, nowIso]);
    await getDbClient().run(insertTaskSql, [taskIdAlt, agentA, "test task alt", nowIso, nowIso]);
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
    // Reset memory_rating between tests so the partial unique index for
    // explicit-self doesn't leak between cases.
    await getDbClient().run("DELETE FROM memory_rating");
    // Reset Beta posteriors to (1,1) so each test starts from the prior.
    await getDbClient().run("UPDATE agent_memory SET alpha = 1.0, beta = 1.0");
  });

  async function makeMemory(name: string): Promise<{ id: string }> {
    const memory = await store.store({
      agentId: agentA,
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

  async function countRatings(memoryId: string): Promise<number> {
    const row = await getDbClient().get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM memory_rating WHERE memoryId = ?",
      [memoryId],
    );
    return row?.n ?? 0;
  }

  test("batch of mixed signals applies in one transaction", async () => {
    const a = await makeMemory("a");
    const b = await makeMemory("b");
    const result = await applyRating([
      { memoryId: a.id, signal: 1, weight: 1, source: "rater-x" },
      { memoryId: b.id, signal: -0.5, weight: 1, source: "rater-x" },
    ]);
    expect(result.applied).toBe(2);
    expect(await readPosterior(a.id)).toEqual({ alpha: 2, beta: 1 });
    expect(await readPosterior(b.id)).toEqual({ alpha: 1, beta: 1.5 });
  });

  test("commutativity: parallel applies sum to deterministic posterior", async () => {
    const m = await makeMemory("hot");
    const events: RatingEvent[] = Array.from({ length: 20 }, () => ({
      memoryId: m.id,
      signal: 1,
      weight: 0.1,
      source: "rater-x",
    }));
    await Promise.all(events.map((e) => applyRating([e])));
    const post = await readPosterior(m.id);
    expect(post.alpha).toBeCloseTo(1 + 20 * 0.1, 5);
    expect(post.beta).toBe(1);
    expect(await countRatings(m.id)).toBe(20);
  });

  test("partial batch: invalid events rejected, valid ones applied", async () => {
    const a = await makeMemory("a-part");
    const b = await makeMemory("b-part");
    const result = await applyRating([
      { memoryId: a.id, signal: 1, weight: 1, source: "test" },
      { memoryId: b.id, signal: 5, weight: 1, source: "test" }, // out of range
      { memoryId: a.id, signal: -0.5, weight: 0.5, source: "test" },
    ]);
    expect(result.applied).toBe(2);
    expect(result.rejected).toHaveLength(1);
    expect(await readPosterior(a.id)).toEqual({ alpha: 2, beta: 1.25 });
    expect(await readPosterior(b.id)).toEqual({ alpha: 1, beta: 1 });
  });

  test("explicit-self duplicate raises ExplicitSelfDuplicateError", async () => {
    const m = await makeMemory("explicit");
    const event: RatingEvent = {
      memoryId: m.id,
      signal: 1,
      weight: 1,
      source: "explicit-self",
    };

    // First write succeeds.
    expect((await applyRating([event], { taskId })).applied).toBe(1);

    // Second write hits the partial unique index.
    await expect(applyRating([event], { taskId })).rejects.toThrow(ExplicitSelfDuplicateError);

    // Posterior moved exactly once.
    expect(await readPosterior(m.id)).toEqual({ alpha: 2, beta: 1 });
  });

  test("attachDemotionEvidence sums explicit-self and LLM mass for net-negative rows only", async () => {
    const wrong = await makeMemory("wrong");
    const liked = await makeMemory("liked");
    await applyRating(
      [
        { memoryId: wrong.id, signal: -1, weight: 1, source: "explicit-self" },
        { memoryId: wrong.id, signal: -0.5, weight: 0.8, source: "llm" },
        { memoryId: wrong.id, signal: 0.5, weight: 0.8, source: "llm" },
        { memoryId: wrong.id, signal: -1, weight: 0.25, source: "implicit-citation" },
        { memoryId: liked.id, signal: 1, weight: 1, source: "llm" },
      ],
      { taskId },
    );
    const load = async (id: string) =>
      rowToCandidate(
        (await getDbClient().get<Parameters<typeof rowToCandidate>[0]>(
          "SELECT * FROM agent_memory WHERE id = ?",
          [id],
        ))!,
        0.9,
      );
    const [w, l] = await attachDemotionEvidence([await load(wrong.id), await load(liked.id)]);
    expect(w!.demotionEvidence).toEqual({
      selfAlpha: 0,
      selfBeta: 1,
      llmAlpha: 0.4,
      llmBeta: 0.4,
      llmCount: 2,
    });
    // alpha > beta: never demotable, so never looked up.
    expect(l!.demotionEvidence).toBeUndefined();
  });
});
