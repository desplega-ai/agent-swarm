import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { chunkContent } from "../be/chunking";
import { closeDb, createAgent, getDbClient, initDb } from "../be/db";
import { cosineSimilarity, deserializeEmbedding, serializeEmbedding } from "../be/embedding";
import { SqliteMemoryStore } from "../be/memory/providers/sqlite-store";

const TEST_DB_PATH = "./test-memory.sqlite";

describe("Memory System", () => {
  const agentA = "aaaa0000-0000-4000-8000-000000000001";
  const agentB = "bbbb0000-0000-4000-8000-000000000002";

  let store: SqliteMemoryStore;

  beforeAll(async () => {
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        await unlink(TEST_DB_PATH + suffix);
      } catch {
        // File doesn't exist
      }
    }

    initDb(TEST_DB_PATH);
    store = new SqliteMemoryStore();

    await createAgent({ id: agentA, name: "Agent A", isLead: false, status: "idle" });
    await createAgent({ id: agentB, name: "Agent B", isLead: true, status: "idle" });
  });

  afterAll(async () => {
    closeDb();
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        await unlink(TEST_DB_PATH + suffix);
      } catch {
        // File doesn't exist
      }
    }
  });

  // ==========================================================================
  // Embedding utility tests
  // ==========================================================================

  describe("cosineSimilarity", () => {
    test("identical vectors return 1", () => {
      const a = new Float32Array([1, 2, 3]);
      const b = new Float32Array([1, 2, 3]);
      expect(cosineSimilarity(a, b)).toBeCloseTo(1.0, 5);
    });

    test("zero vectors return 0", () => {
      const a = new Float32Array([0, 0, 0]);
      const b = new Float32Array([1, 2, 3]);
      expect(cosineSimilarity(a, b)).toBe(0);
    });
  });

  describe("serializeEmbedding / deserializeEmbedding", () => {
    test("roundtrip with 512-dim vector", () => {
      const original = new Float32Array(512);
      for (let i = 0; i < 512; i++) {
        original[i] = Math.random() * 2 - 1;
      }
      const buffer = serializeEmbedding(original);
      expect(buffer.length).toBe(512 * 4); // 4 bytes per float32
      const restored = deserializeEmbedding(buffer);
      expect(restored.length).toBe(512);
      for (let i = 0; i < 512; i++) {
        expect(restored[i]).toBeCloseTo(original[i], 5);
      }
    });
  });

  // ==========================================================================
  // Chunking tests
  // ==========================================================================

  describe("chunkContent", () => {
    test("small text returns single chunk", () => {
      const text =
        "Hello, this is a short text that is long enough to pass the minimum chunk size threshold for testing.";
      const chunks = chunkContent(text);
      expect(chunks.length).toBe(1);
      expect(chunks[0]!.chunkIndex).toBe(0);
      expect(chunks[0]!.totalChunks).toBe(1);
      expect(chunks[0]!.content).toBe(text);
    });

    test("splits oversized sections recursively", () => {
      // Create a section longer than MAX_CHUNK_SIZE (2000 chars)
      const longParagraph = "This is a sentence that contributes to a very long paragraph. ".repeat(
        50,
      );
      const chunks = chunkContent(longParagraph);
      expect(chunks.length).toBeGreaterThan(1);

      // All chunks should be reasonably sized
      for (const chunk of chunks) {
        // Allow some slack for overlap
        expect(chunk.content.length).toBeLessThanOrEqual(2200);
      }
    });

    test("hard-splits a long unbroken run and terminates", () => {
      // No separator (space, newline, ". ") in 2600 chars, as in base64 or minified JSON.
      const run = Array.from({ length: 2600 }, (_, i) => String.fromCharCode(97 + (i % 26))).join(
        "",
      );
      const chunks = chunkContent(run);
      expect(chunks.length).toBe(2);
      for (const chunk of chunks) {
        expect(run).toContain(chunk.content);
        expect(chunk.content.length).toBeLessThanOrEqual(2000);
      }
      expect(run.startsWith(chunks[0]!.content)).toBe(true);
      expect(run.endsWith(chunks[1]!.content)).toBe(true);
    });

    test("terminates when an unbroken run follows normal text", () => {
      const chunks = chunkContent(`${"word ".repeat(600)}\n\n${"x".repeat(2500)}`);
      expect(chunks.length).toBeGreaterThan(1);
      const xChars = chunks.reduce((n, c) => n + (c.content.match(/x/g)?.length ?? 0), 0);
      expect(xChars).toBeGreaterThanOrEqual(2500);
    });

    test("keeps sections under MIN_CHUNK_SIZE, packed into shared chunks", () => {
      const preamble = "Report preamble with enough words to stand as its own chunk here.";
      const sections = Array.from({ length: 100 }, (_, i) => `## Lane ${i}\n\nfact-${i} ok`);
      const chunks = chunkContent([preamble, ...sections].join("\n\n"));

      const stored = chunks.map((c) => c.content).join("\n");
      for (let i = 0; i < 100; i++) {
        expect(stored).toContain(`## Lane ${i}\n\nfact-${i} ok`);
      }
      expect(chunks[0]!.content).toBe(preamble);
      expect(chunks.length).toBeLessThan(6);
      for (const chunk of chunks) expect(chunk.content.length).toBeLessThanOrEqual(2000);
    });

    test("chunk indices are sequential", () => {
      const longText = "A ".repeat(3000);
      const chunks = chunkContent(longText);
      for (let i = 0; i < chunks.length; i++) {
        expect(chunks[i].chunkIndex).toBe(i);
        expect(chunks[i].totalChunks).toBe(chunks.length);
      }
    });
  });

  describe("store.updateEmbedding", () => {
    test("stores and retrieves embedding BLOB", async () => {
      const memory = await store.store({
        agentId: agentA,
        scope: "agent",
        name: "Embedding Test",
        content: "Vector storage test",
        source: "manual",
      });

      const unembedded = await getDbClient().get<{ embedding: Buffer | null }>(
        "SELECT embedding FROM agent_memory WHERE id = ?",
        [memory.id],
      );
      expect(unembedded!.embedding).toBeNull();
      const embedding = new Float32Array([0.1, 0.2, 0.3, -0.5]);
      await store.updateEmbedding(memory.id, embedding, "test-model");

      // Read back the raw row to check embedding
      const row = (await getDbClient().get<{ embedding: Buffer | null; embeddingModel: string }>(
        "SELECT embedding, embeddingModel FROM agent_memory WHERE id = ?",
        [memory.id],
      ))!;
      expect(row.embedding).not.toBeNull();
      expect(row.embeddingModel).toBe("test-model");

      const restored = deserializeEmbedding(row.embedding!);
      expect(restored).toEqual(embedding);
    });
  });

  describe("store.search (searchMemoriesByVector)", () => {
    const searchAgentId = "cccc0000-0000-4000-8000-000000000003";
    const searchAgentId2 = "dddd0000-0000-4000-8000-000000000004";

    beforeAll(async () => {
      await createAgent({
        id: searchAgentId,
        name: "Search Agent",
        isLead: false,
        status: "idle",
      });
      await createAgent({
        id: searchAgentId2,
        name: "Search Agent 2",
        isLead: false,
        status: "idle",
      });

      // Create memories with known embeddings (all share a baseline component
      // so pairwise cosine similarity stays above the MIN_SIMILARITY floor).
      // Memory 1: agent scope for searchAgentId
      const m1 = await store.store({
        agentId: searchAgentId,
        scope: "agent",
        name: "Agent Memory 1",
        content: "Agent-scoped content",
        source: "manual",
      });
      await store.updateEmbedding(m1.id, new Float32Array([1, 0.3, 0.3]), "test-model");

      // Memory 2: swarm scope
      const m2 = await store.store({
        agentId: searchAgentId,
        scope: "swarm",
        name: "Swarm Memory 1",
        content: "Swarm-scoped content",
        source: "file_index",
      });
      await store.updateEmbedding(m2.id, new Float32Array([0.3, 1, 0.3]), "test-model");

      // Memory 3: agent scope for OTHER agent
      const m3 = await store.store({
        agentId: searchAgentId2,
        scope: "agent",
        name: "Other Agent Memory",
        content: "Other agent's private memory",
        source: "manual",
      });
      await store.updateEmbedding(m3.id, new Float32Array([0.3, 0.3, 1]), "test-model");
    });

    test("worker sees own agent-scoped + swarm memories", async () => {
      const query = new Float32Array([1, 0.3, 0.3]); // closest to Memory 1
      const results = await store.search(query, searchAgentId, { isLead: false });
      const names = results.map((r) => r.name);

      expect(names).toContain("Agent Memory 1");
      expect(names).toContain("Swarm Memory 1");
      expect(names).not.toContain("Other Agent Memory");
    });

    test("lead sees ALL memories across agents", async () => {
      const query = new Float32Array([0.3, 0.3, 1]); // closest to Memory 3
      const results = await store.search(query, searchAgentId, { isLead: true });
      const names = results.map((r) => r.name);

      expect(names).toContain("Other Agent Memory");
      expect(names).toContain("Agent Memory 1");
      expect(names).toContain("Swarm Memory 1");
    });
  });

  // ==========================================================================
  // Memory Ingestion API tests (POST /api/memory/index simulation)
  // ==========================================================================

  describe("memory ingestion (API logic)", () => {
    const ingestAgent = "1111aaaa-0000-4000-8000-000000000007";

    beforeAll(async () => {
      await createAgent({ id: ingestAgent, name: "Ingest Agent", isLead: false, status: "idle" });
    });

    test("dedup: re-indexing same sourcePath replaces old chunks", async () => {
      const path = "/workspace/personal/memory/dedup-test.md";

      // First indexing
      const m1 = await store.store({
        agentId: ingestAgent,
        content: "Original content",
        name: "dedup-test",
        scope: "agent",
        source: "file_index",
        sourcePath: path,
      });

      // Re-index: delete old + create new
      await store.deleteBySourcePath(path, ingestAgent);
      await store.store({
        agentId: ingestAgent,
        content: "Updated content",
        name: "dedup-test",
        scope: "agent",
        source: "file_index",
        sourcePath: path,
      });

      // Old memory should be gone
      expect(await store.get(m1.id)).toBeNull();

      // New memory should exist
      const memories = (await store.list(ingestAgent, { scope: "agent" })).filter(
        (m) => m.sourcePath === path,
      );
      expect(memories.length).toBe(1);
      expect(memories[0]!.content).toBe("Updated content");
    });
  });
});
