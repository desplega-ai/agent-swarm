import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { closeDb, createAgent, getDbClient, initDb } from "../be/db";
import { expandCandidatesWithGraph } from "../be/memory/graph-expansion";
import { SqliteMemoryStore } from "../be/memory/providers/sqlite-store";
import { rerank } from "../be/memory/reranker";
import { memoryRelevance, renderMemoriesPrompt, SIMILARITY_THRESHOLD } from "../prompts/memories";

const TEST_DB_PATH = "./test-memory-hybrid.sqlite";
const agentId = "aaaa0000-0000-4000-8000-000000000101";

function vector(value: number): Float32Array {
  const embedding = new Float32Array(512);
  embedding[0] = value;
  return embedding;
}

describe("memory hybrid search", () => {
  let store: SqliteMemoryStore;
  let prevHybridFlag: string | undefined;

  beforeAll(async () => {
    prevHybridFlag = process.env.MEMORY_HYBRID_SEARCH;
    process.env.MEMORY_HYBRID_SEARCH = "1";
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        await unlink(TEST_DB_PATH + suffix);
      } catch {}
    }
    initDb(TEST_DB_PATH);
    await createAgent({ id: agentId, name: "Hybrid Test Agent", isLead: false, status: "idle" });
    store = new SqliteMemoryStore();
  });

  afterAll(async () => {
    if (prevHybridFlag === undefined) delete process.env.MEMORY_HYBRID_SEARCH;
    else process.env.MEMORY_HYBRID_SEARCH = prevHybridFlag;
    closeDb();
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        await unlink(TEST_DB_PATH + suffix);
      } catch {}
    }
  });

  test("syncs FTS rows on store and delete", async () => {
    const memory = await store.store({
      agentId,
      scope: "agent",
      name: "lexical row",
      content: "contains frobnicate-token",
      source: "manual",
    });

    const inserted = (
      await getDbClient().get<{ count: number }>(
        "SELECT COUNT(*) AS count FROM memory_fts WHERE memory_id = ?",
        [memory.id],
      )
    )?.count;
    expect(inserted).toBe(1);

    await store.delete(memory.id);
    const deleted = (
      await getDbClient().get<{ count: number }>(
        "SELECT COUNT(*) AS count FROM memory_fts WHERE memory_id = ?",
        [memory.id],
      )
    )?.count;
    expect(deleted).toBe(0);
  });

  test("uses keyword arm for exact terms and dedupes fused results", async () => {
    const exact = await store.store({
      agentId,
      scope: "agent",
      name: "runbook",
      content: "The incident codeword is quasarneedle.",
      source: "manual",
    });
    const semantic = await store.store({
      agentId,
      scope: "agent",
      name: "general note",
      content: "A generic operational note.",
      source: "manual",
    });
    await store.updateEmbedding(exact.id, vector(1), "test");
    await store.updateEmbedding(semantic.id, vector(1), "test");

    const results = await store.search(vector(1), agentId, {
      scope: "agent",
      limit: 10,
      queryText: "quasarneedle",
    });

    expect(results.some((result) => result.id === exact.id)).toBe(true);
    expect(new Set(results.map((result) => result.id)).size).toBe(results.length);
    expect(results.find((result) => result.id === exact.id)?.retrievalSource).toBe("hybrid");
    expect(results.find((result) => result.id === semantic.id)?.retrievalSource).toBe("vec");
  });

  test("falls back to keyword-only search when vector query is unavailable", async () => {
    const exact = await store.store({
      agentId,
      scope: "agent",
      name: "keyword fallback",
      content: "The fallback marker is lexiconneedle.",
      source: "manual",
    });

    const results = await store.search(new Float32Array(0), agentId, {
      scope: "agent",
      limit: 5,
      queryText: "lexiconneedle",
    });

    expect(results.map((result) => result.id)).toContain(exact.id);
    expect(results.find((result) => result.id === exact.id)?.retrievalSource).toBe("fts");
  });
});

// Score-scale regression: every arm must land on one [0,1] scale before
// rerank, and the injection gate must read that scale, not the boosted
// composite. Before the fix a hybrid hit scored ~0.033 (raw RRF) while a graph
// neighbour scored parentCosine × 0.7, so neighbours outranked the hit that
// surfaced them and an unrelated vec-only query cleared the 0.4 composite gate.
describe("memory search score scale", () => {
  const scaleAgentId = "aaaa0000-0000-4000-8000-000000000102";
  let store: SqliteMemoryStore;
  let prevHybridFlag: string | undefined;
  let exactId: string;
  let siblingId: string;
  let neighborId: string;

  /** Unit vector: `cos` on axis 2 (the query axis), the remainder on `axis`. */
  function mix(cos: number, axis: number): Float32Array {
    const embedding = new Float32Array(512);
    embedding[2] = cos;
    embedding[axis] = Math.sqrt(1 - cos * cos);
    return embedding;
  }

  const queryAxis = mix(1, 3);

  async function searchRanked(queryEmbedding: Float32Array, queryText: string) {
    const candidates = await store.search(queryEmbedding, scaleAgentId, {
      scope: "agent",
      limit: 15,
      queryText,
    });
    const expanded = await expandCandidatesWithGraph(candidates, scaleAgentId, { scope: "agent" });
    return rerank(expanded, { limit: 5 });
  }

  beforeAll(async () => {
    prevHybridFlag = process.env.MEMORY_HYBRID_SEARCH;
    process.env.MEMORY_HYBRID_SEARCH = "1";
    await createAgent({
      id: scaleAgentId,
      name: "Scale Test Agent",
      isLead: false,
      status: "idle",
    });
    store = new SqliteMemoryStore();

    const exact = await store.store({
      agentId: scaleAgentId,
      scope: "agent",
      name: "blockerdigestexactname",
      content: "Daily blocker digest for one specific day.",
      source: "manual",
    });
    const sibling = await store.store({
      agentId: scaleAgentId,
      scope: "agent",
      name: "digest for another day",
      content: "Daily blocker digest for a different day.",
      source: "manual",
    });
    const neighbor = await store.store({
      agentId: scaleAgentId,
      scope: "agent",
      name: "linked follow-up",
      content: "Follow-up linked from the digest.",
      source: "manual",
    });
    exactId = exact.id;
    siblingId = sibling.id;
    neighborId = neighbor.id;
    // The sibling is semantically CLOSER than the exact hit (as dated siblings
    // are in production); only the keyword arm can put the exact name first.
    await store.updateEmbedding(exactId, mix(0.7, 4), "test");
    await store.updateEmbedding(siblingId, mix(0.72, 5), "test");
    await store.updateEmbedding(neighborId, mix(0.2, 6), "test");
    const now = new Date().toISOString();
    await getDbClient().run(
      `INSERT INTO memory_link
         (id, from_memory_id, linkType, targetKind, targetId, strength, resolver, sourceText, metadata, createdAt, updatedAt)
       VALUES (?, ?, 'wikilink', 'memory', ?, 1.0, 'wikilink', 'follow-up', NULL, ?, ?)`,
      [crypto.randomUUID(), exactId, neighborId, now, now],
    );
  });

  afterAll(() => {
    if (prevHybridFlag === undefined) delete process.env.MEMORY_HYBRID_SEARCH;
    else process.env.MEMORY_HYBRID_SEARCH = prevHybridFlag;
  });

  test("a hybrid direct hit clears the injection threshold; its graph neighbour does not", async () => {
    const ranked = await searchRanked(queryAxis, "blockerdigestexactname");
    const exact = ranked.find((r) => r.id === exactId)!;
    const neighbor = ranked.find((r) => r.id === neighborId)!;
    expect(memoryRelevance(exact)).toBeGreaterThan(SIMILARITY_THRESHOLD);
    expect(memoryRelevance(neighbor)).toBeLessThan(SIMILARITY_THRESHOLD);
    const prompt = renderMemoriesPrompt(ranked);
    expect(prompt).toContain(exactId);
    expect(prompt).not.toContain(neighborId);
  });

  test("a vec-only direct hit (no keyword match) clears the injection threshold", async () => {
    const ranked = await searchRanked(mix(0.99, 5), "paraphrasednokeywordmatch");
    const sibling = ranked.find((r) => r.id === siblingId)!;
    expect(sibling.retrievalSource).toBe("vec");
    expect(memoryRelevance(sibling)).toBeGreaterThan(SIMILARITY_THRESHOLD);
  });

  test("negative control: a nonexistent-name query injects nothing", async () => {
    // Best cosine ~0.33, the production level for an unrelated query. The old
    // path returned it raw and rerank's 1.5x manual boost lifted it to ~0.5,
    // over the old 0.4 composite gate.
    const unrelated = new Float32Array(512);
    unrelated[2] = 0.46;
    unrelated[7] = Math.sqrt(1 - 0.46 ** 2);
    const ranked = await searchRanked(unrelated, "blockerdigest-2031-01-01-nonexistent");
    expect(ranked.length).toBeGreaterThan(0);
    for (const r of ranked) expect(memoryRelevance(r)).toBeLessThan(SIMILARITY_THRESHOLD);
    expect(renderMemoriesPrompt(ranked)).toBeNull();
  });
});
