import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { closeDb, createAgent, getDbClient, initDb } from "../be/db";
import { expandCandidatesWithGraph } from "../be/memory/graph-expansion";
import { storeLinks } from "../be/memory/link-resolver";
import { SqliteMemoryStore } from "../be/memory/providers/sqlite-store";
import { rerank } from "../be/memory/reranker";
import type { MemoryCandidate } from "../be/memory/types";
import type { AgentMemory } from "../types";

const TEST_DB_PATH = "./test-memory-graph-expansion.sqlite";
const agentId = "aaaa0000-0000-4000-8000-000000000201";
const otherAgentId = "aaaa0000-0000-4000-8000-000000000202";
const taskId = "bbbb0000-0000-4000-8000-000000000201";

function vector(dim: number): Float32Array {
  const embedding = new Float32Array(512);
  embedding[dim] = 1;
  return embedding;
}

function asCandidate(
  memory: AgentMemory,
  similarity: number,
  extra: Partial<MemoryCandidate> = {},
): MemoryCandidate {
  return {
    ...memory,
    similarity,
    accessCount: memory.accessCount ?? 0,
    expiresAt: memory.expiresAt ?? null,
    embeddingModel: memory.embeddingModel ?? null,
    alpha: 1.0,
    beta: 1.0,
    ...extra,
  };
}

async function insertLink(
  fromMemoryId: string,
  targetId: string,
  opts: { strength?: number; sourceText?: string } = {},
): Promise<void> {
  const now = new Date().toISOString();
  await getDbClient().run(
    `INSERT INTO memory_link
         (id, from_memory_id, linkType, targetKind, targetId, strength, resolver, sourceText, metadata, createdAt, updatedAt)
       VALUES (?, ?, 'wikilink', 'memory', ?, ?, 'wikilink', ?, NULL, ?, ?)`,
    [
      crypto.randomUUID(),
      fromMemoryId,
      targetId,
      opts.strength ?? 1.0,
      opts.sourceText ?? `[[${targetId}]]`,
      now,
      now,
    ],
  );
}

describe("memory graph expansion", () => {
  let store: SqliteMemoryStore;
  let prevFlag: string | undefined;

  beforeAll(async () => {
    prevFlag = process.env.MEMORY_GRAPH_EXPANSION;
    process.env.MEMORY_GRAPH_EXPANSION = "1";
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        await unlink(TEST_DB_PATH + suffix);
      } catch {}
    }
    initDb(TEST_DB_PATH);
    await createAgent({ id: agentId, name: "Graph Test Agent", isLead: false, status: "idle" });
    await createAgent({
      id: otherAgentId,
      name: "Other Graph Agent",
      isLead: false,
      status: "idle",
    });
    const nowIso = new Date().toISOString();
    await getDbClient().run(
      `INSERT INTO agent_tasks (id, agentId, task, status, source, createdAt, lastUpdatedAt)
         VALUES (?, ?, ?, 'in_progress', 'mcp', ?, ?)`,
      [taskId, agentId, "graph expansion provenance task", nowIso, nowIso],
    );
    store = new SqliteMemoryStore();
  });

  afterAll(async () => {
    if (prevFlag === undefined) delete process.env.MEMORY_GRAPH_EXPANSION;
    else process.env.MEMORY_GRAPH_EXPANSION = prevFlag;
    closeDb();
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        await unlink(TEST_DB_PATH + suffix);
      } catch {}
    }
  });

  test("linked memory surfaces in results it would not reach by similarity alone", async () => {
    // B first so A's wikilink resolves to B's id at storeLinks time.
    const memoryB = await store.store({
      agentId,
      scope: "agent",
      name: "graph-beta-note",
      content: "Completely unrelated lexical territory: sourdough hydration ratios.",
      source: "manual",
    });
    const memoryA = await store.store({
      agentId,
      scope: "agent",
      name: "graph-alpha-note",
      content: "Auth flow gotchas. See also [[graph-beta-note]] for the sequel.",
      source: "manual",
    });
    // A is semantically near the query vector; B is orthogonal (cosine 0 → below MIN_SIMILARITY).
    await store.updateEmbedding(memoryA.id, vector(0), "test");
    await store.updateEmbedding(memoryB.id, vector(1), "test");
    await storeLinks(memoryA.id, agentId, memoryA.content);

    const candidates = await store.search(vector(0), agentId, { scope: "all", limit: 10 });
    expect(candidates.some((c) => c.id === memoryA.id)).toBe(true);
    expect(candidates.some((c) => c.id === memoryB.id)).toBe(false);

    const expanded = await expandCandidatesWithGraph(candidates, agentId, { scope: "all" });
    const neighbor = expanded.find((c) => c.id === memoryB.id);
    expect(neighbor).toBeDefined();
    expect(neighbor!.retrievalSource).toBe("graph");
    expect(neighbor!.recencyDecayApplied).toBe(false);
    const parent = candidates.find((c) => c.id === memoryA.id)!;
    expect(neighbor!.similarity).toBeCloseTo(parent.similarity * 1.0 * 0.7, 6);

    // The reranker keeps the graph hit in the final list (fresh manual memory → decay 1.0).
    const ranked = rerank(expanded, { limit: 10 });
    expect(ranked.some((r) => r.id === memoryB.id && r.retrievalSource === "graph")).toBe(true);
  });

  test("cross-agent agent-scoped neighbor is not leaked (ACL), swarm-scoped is visible", async () => {
    const parent = await store.store({
      agentId,
      scope: "agent",
      name: "graph-acl-parent",
      content: "Parent memory for ACL checks.",
      source: "manual",
    });
    const secret = await store.store({
      agentId: otherAgentId,
      scope: "agent",
      name: "graph-acl-secret",
      content: "Another agent's private memory.",
      source: "manual",
    });
    const shared = await store.store({
      agentId: otherAgentId,
      scope: "swarm",
      name: "graph-acl-shared",
      content: "Another agent's swarm-shared memory.",
      source: "manual",
    });
    await insertLink(parent.id, secret.id);
    await insertLink(parent.id, shared.id);

    const candidates = [asCandidate(parent, 0.8, { retrievalSource: "vec" })];
    const expanded = await expandCandidatesWithGraph(candidates, agentId, { scope: "all" });

    expect(expanded.some((c) => c.id === secret.id)).toBe(false);
    const sharedNeighbor = expanded.find((c) => c.id === shared.id);
    expect(sharedNeighbor).toBeDefined();
    expect(sharedNeighbor!.retrievalSource).toBe("graph");
  });

  test("source filter is preserved — off-filter neighbors are not added", async () => {
    const parent = await store.store({
      agentId,
      scope: "agent",
      name: "graph-srcfilter-parent",
      content: "Parent with manual source.",
      source: "manual",
    });
    const offFilterNeighbor = await store.store({
      agentId,
      scope: "agent",
      name: "graph-srcfilter-neighbor",
      content: "Neighbor with task_completion source.",
      source: "task_completion",
    });
    await insertLink(parent.id, offFilterNeighbor.id);

    const candidates = [asCandidate(parent, 0.8, { retrievalSource: "vec" })];

    // A source-filtered search must not gain off-filter rows via the graph.
    const filtered = await expandCandidatesWithGraph(candidates, agentId, {
      scope: "all",
      source: "manual",
    });
    expect(filtered.some((c) => c.id === offFilterNeighbor.id)).toBe(false);

    // Without the filter the neighbor is reachable.
    const unfiltered = await expandCandidatesWithGraph(candidates, agentId, { scope: "all" });
    expect(unfiltered.some((c) => c.id === offFilterNeighbor.id)).toBe(true);
  });
});
