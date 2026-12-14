import { afterAll, beforeAll, describe, expect, type Mock, spyOn, test } from "bun:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ZodType } from "zod";
import {
  closeDb,
  createAgent,
  createTaskExtended,
  getDb,
  getTaskById,
  initDb,
  isSqliteVecAvailable,
  startTask,
} from "../be/db";
import { getEmbeddingProvider, getMemoryStore } from "../be/memory";
import { EMBEDDING_DIMENSIONS, LEARNING_TTL_DAYS } from "../be/memory/constants";
import { registerStoreProgressTool } from "../tools/store-progress";

interface ToolResult {
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
}

const agentId = "dddd0000-0000-4000-8000-000000000b01";

const server = new McpServer({ name: "store-progress-learning", version: "1.0.0" });
registerStoreProgressTool(server);
const tool = (
  server as unknown as {
    _registeredTools: Record<
      string,
      {
        inputSchema: ZodType;
        handler: (args: unknown, meta: unknown) => Promise<ToolResult>;
      }
    >;
  }
)._registeredTools["store-progress"]!;

async function call(args: Record<string, unknown>) {
  return tool.handler(tool.inputSchema.parse(args), {
    sessionId: "store-progress-learning-session",
    requestInfo: { headers: { "x-agent-id": agentId } },
  });
}

async function task(vcsRepo?: string) {
  const row = await createTaskExtended("learning capture", {
    agentId,
    source: "system",
    followUpConfig: { disabled: true },
    ...(vcsRepo ? { vcsRepo } : {}),
  });
  await startTask(row.id);
  return row;
}

interface MemoryRow {
  id: string;
  agentId: string | null;
  key: string;
  name: string;
  scope: string;
  source: string;
  sourceTaskId: string;
  tags: string;
  content: string;
}

function learningRows(taskId: string): MemoryRow[] {
  return getDb()
    .query<MemoryRow, [string]>(
      "SELECT id, agentId, key, name, scope, source, sourceTaskId, tags, content FROM agent_memory WHERE sourceTaskId = ? AND key LIKE '/learnings/%' ORDER BY createdAt",
    )
    .all(taskId);
}

function learningData(result: ToolResult) {
  return result.structuredContent?.learning as
    | {
        status: string;
        key?: string;
        memoryId?: string;
        similarity?: number;
        error?: string;
        noiseFloor?: string;
      }
    | undefined;
}

/** A line-2 rule that lifts a short test title over the noise floor. */
const RULE = "\nWhen this lesson applies, do what it says; the evidence would follow this line.";

function lesson(title: string) {
  return `${title}${RULE}`;
}

function message(result: ToolResult) {
  return String(result.structuredContent?.message);
}

const originalEmbeddingKey = process.env.EMBEDDING_API_KEY;
const originalOpenAiKey = process.env.OPENAI_API_KEY;
beforeAll(async () => {
  process.env.EMBEDDING_API_KEY = "";
  process.env.OPENAI_API_KEY = "";
  initDb(":memory:");
  await createAgent({ id: agentId, name: "Learner", isLead: false, status: "idle" });
});
afterAll(() => {
  closeDb();
  if (originalEmbeddingKey === undefined) delete process.env.EMBEDDING_API_KEY;
  else process.env.EMBEDDING_API_KEY = originalEmbeddingKey;
  if (originalOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = originalOpenAiKey;
});

describe("store-progress learning", () => {
  test("stores a swarm manual memory under the explicit workstream", async () => {
    const t = await task("desplega-ai/agent-swarm");
    const result = await call({
      taskId: t.id,
      progress: "found the cause",
      learning: {
        text: "SQLite BUSY needs BEGIN IMMEDIATE\nA deferred BEGIN that reads first fails with BUSY_SNAPSHOT.",
        workstream: "DB Runtime",
        tags: ["SQLite", "gotcha", "learning"],
      },
    });

    expect(result.isError).toBeFalsy();
    expect(learningData(result)?.status).toBe("stored");
    expect(message(result)).toContain(
      "Learning stored at /learnings/db-runtime/sqlite-busy-needs-begin-immediate.",
    );
    const [row, ...rest] = learningRows(t.id);
    expect(rest).toHaveLength(0);
    expect(row).toMatchObject({
      agentId,
      key: "/learnings/db-runtime/sqlite-busy-needs-begin-immediate",
      name: "SQLite BUSY needs BEGIN IMMEDIATE",
      scope: "swarm",
      source: "manual",
      sourceTaskId: t.id,
    });
    expect(JSON.parse(row!.tags)).toEqual(["learning", "sqlite", "gotcha"]);
    expect((await getTaskById(t.id))?.progress).toBe("found the cause");
  });

  test("a taken key gets a short suffix instead of failing", async () => {
    const first = await task();
    const second = await task();
    await call({ taskId: first.id, learning: lesson("Same title") });
    const result = await call({
      taskId: second.id,
      learning: `${lesson("Same title")} Second body.`,
    });

    expect(learningData(result)?.status).toBe("stored");
    expect(learningRows(first.id)[0]?.key).toBe("/learnings/general/same-title");
    expect(learningRows(second.id)[0]?.key).toMatch(
      /^\/learnings\/general\/same-title-[0-9a-f]{6}$/,
    );
  });

  test("an exact replay on the same task is skipped", async () => {
    const t = await task();
    await call({ taskId: t.id, learning: lesson("Replay me") });
    const replay = await call({ taskId: t.id, progress: "again", learning: lesson("Replay me") });

    expect(learningData(replay)).toMatchObject({
      status: "replayed",
      key: "/learnings/general/replay-me",
    });
    expect(learningRows(t.id)).toHaveLength(1);
  });

  test("overlapping calls with the same learning store it once", async () => {
    const t = await task();
    const learning = lesson("Concurrent replay");
    const results = await Promise.all([
      call({ taskId: t.id, learning }),
      call({ taskId: t.id, learning }),
    ]);

    expect(learningRows(t.id)).toHaveLength(1);
    expect(results.map((result) => learningData(result)?.status).sort()).toEqual([
      "replayed",
      "stored",
    ]);
  });

  // Synthetic token, built at runtime so no literal credential sits in the repo.
  const token = `ghp_${"abcd1234".repeat(5)}`;
  const kebabToken = token.replace("_", "-");

  test("a secret in the title, workstream or tags never reaches the key or tags", async () => {
    const t = await task();
    const result = await call({
      taskId: t.id,
      learning: {
        text: `${token}${RULE}`,
        workstream: token,
        tags: [token],
      },
    });

    expect(learningData(result)?.status).toBe("stored");
    const [row] = learningRows(t.id);
    for (const field of [row!.key, row!.name, row!.tags, row!.content, learningData(result)?.key]) {
      expect(field).not.toContain(token);
      expect(field).not.toContain(kebabToken);
    }
    expect(row!.content).toContain("[REDACTED:");
  });

  test("a failed learning write leaves the progress write intact", async () => {
    const t = await task();
    getDb().run(
      "CREATE TEMP TRIGGER fail_learning BEFORE INSERT ON agent_memory WHEN NEW.key LIKE '/learnings/%' BEGIN SELECT RAISE(ABORT, 'learning insert refused'); END",
    );
    try {
      const result = await call({
        taskId: t.id,
        progress: "progress survives",
        status: "completed",
        output: "Answer",
        learning: lesson("This write fails"),
      });
      expect(result.isError).toBeFalsy();
      expect(learningData(result)).toMatchObject({ status: "failed" });
      expect(learningData(result)?.error).toContain("learning insert refused");
      expect(message(result)).toContain("Learning not stored:");
    } finally {
      getDb().run("DROP TRIGGER fail_learning");
    }
    const stored = await getTaskById(t.id);
    expect(stored?.progress).toBe("progress survives");
    expect(stored?.status).toBe("completed");
    expect(learningRows(t.id)).toHaveLength(0);
  });

  test("a learning on the completing call is stored", async () => {
    const t = await task();
    const result = await call({
      taskId: t.id,
      status: "completed",
      output: "Answer",
      learning: lesson("Ship on the completing call"),
    });
    expect(learningData(result)?.status).toBe("stored");
    expect((await getTaskById(t.id))?.status).toBe("completed");
  });
});

describe("store-progress learning near-duplicate guard", () => {
  const vectors = new Map<string, Float32Array>();
  let embedSpy: Mock<(text: string) => Promise<Float32Array | null>>;

  /** Unit vector on `axis`, tilted toward `axis + 1` so its cosine to the bare axis is `cos`. */
  function vector(axis: number, cos = 1): Float32Array {
    const v = new Float32Array(EMBEDDING_DIMENSIONS);
    v[axis] = cos;
    v[axis + 1] = Math.sqrt(1 - cos ** 2);
    return v;
  }

  /** Store a learning and give it its embedding now, not in the background. */
  async function seed(text: string, embedding: Float32Array, workstream = "seeded") {
    vectors.set(text, embedding);
    const t = await task();
    const result = await call({ taskId: t.id, learning: { text, workstream } });
    const memoryId = learningData(result)!.memoryId!;
    await getMemoryStore().updateEmbedding(memoryId, embedding, "test-embedding");
    return { task: t, memoryId, key: learningData(result)!.key! };
  }

  beforeAll(() => {
    embedSpy = spyOn(getEmbeddingProvider(), "embed").mockImplementation(
      async (text: string) => vectors.get(text) ?? null,
    );
  });
  afterAll(() => embedSpy.mockRestore());

  test("a near duplicate in another workstream is not stored and rates the existing row", async () => {
    const existing = await seed(lesson("Upsert scripts from file bytes"), vector(10));
    const text = lesson("Byte-exact script upsert from a local file");
    vectors.set(text, vector(10, 0.9));
    const t = await task();
    const result = await call({ taskId: t.id, learning: { text, workstream: "other" } });

    expect(learningData(result)).toMatchObject({
      status: "duplicate",
      memoryId: existing.memoryId,
      key: existing.key,
    });
    expect(learningData(result)?.similarity).toBeCloseTo(0.9, 2);
    expect(message(result)).toContain(`Learning not stored: it matches ${existing.key}`);
    expect(String(result.structuredContent?.nudge)).toContain(`memory-edit that memory instead`);
    expect(String(result.structuredContent?.nudge)).toContain(existing.memoryId);
    expect(learningRows(t.id)).toHaveLength(0);
    const ratings = getDb()
      .query<{ source: string; signal: number; taskId: string }, [string]>(
        "SELECT source, signal, taskId FROM memory_rating WHERE memoryId = ?",
      )
      .all(existing.memoryId);
    expect(ratings).toEqual([{ source: "learning-duplicate", signal: 1, taskId: t.id }]);
  });

  /** A curated swarm memory under `key`, with its embedding written now. */
  async function seedLongterm(key: string, embedding: Float32Array) {
    const memory = await getMemoryStore().store({
      agentId,
      scope: "swarm",
      source: "manual",
      name: key,
      content: `Curated knowledge at ${key}`,
      key,
    });
    await getMemoryStore().updateEmbedding(memory.id, embedding, "test-embedding");
    return memory;
  }

  for (const [label, key, axis] of [
    ["facts", "/longterm/facts/github/enqueue-unstable-pr-merge-queue", 50],
    ["entities", "/longterm/entities/people/someone", 60],
    ["workstreams", "/longterm/workstreams/active/some-workstream", 70],
  ] as const) {
    test(`a near duplicate of a /longterm/${label} memory is not stored`, async () => {
      const existing = await seedLongterm(key, vector(axis));
      const text = lesson(`Merge queue rule ${label}`);
      vectors.set(text, vector(axis, 0.86));
      const t = await task();
      const result = await call({ taskId: t.id, learning: text });

      expect(learningData(result)).toMatchObject({
        status: "duplicate",
        memoryId: existing.id,
        key,
      });
      expect(learningData(result)?.similarity).toBeCloseTo(0.86, 2);
      expect(learningRows(t.id)).toHaveLength(0);
      const ratings = getDb()
        .query<{ source: string }, [string]>("SELECT source FROM memory_rating WHERE memoryId = ?")
        .all(existing.id);
      expect(ratings).toEqual([{ source: "learning-duplicate" }]);
    });
  }

  test("a /longterm duplicate is found behind more than 4096 closer rows outside the prefixes", async () => {
    const existing = await seedLongterm("/longterm/facts/dedup/behind-the-cap", vector(200));
    const text = lesson("Behind the KNN cap");
    const query = vector(200, 0.86);
    vectors.set(text, query);

    // Each noise row is query + a private axis: cosine 0.98 to the query, so
    // all of them outrank the 0.86 /longterm row in the vector index.
    const store = getMemoryStore();
    for (let i = 0; i < 4100; i++) {
      const noise = new Float32Array(EMBEDDING_DIMENSIONS);
      for (let d = 0; d < noise.length; d++) noise[d] = 0.98 * query[d]!;
      noise[300 + (i % 200)] = Math.sqrt(1 - 0.98 ** 2);
      const memory = await store.store({
        agentId,
        scope: "swarm",
        source: "manual",
        name: `noise ${i}`,
        content: `unrelated ${i}`,
        key: `/notes/noise/n-${i}`,
      });
      await store.updateEmbedding(memory.id, noise, "test-embedding");
    }

    const t = await task();
    const result = await call({ taskId: t.id, learning: text });
    expect(learningData(result)).toMatchObject({ status: "duplicate", memoryId: existing.id });
    expect(learningData(result)?.similarity).toBeCloseTo(0.86, 2);
    expect(learningRows(t.id)).toHaveLength(0);
  }, 120_000);

  test("a related learning below the threshold is stored", async () => {
    await seed(lesson("Retry flaky pushes once"), vector(20));
    const text = lesson("Pre-push hooks take five minutes");
    vectors.set(text, vector(20, 0.7));
    const t = await task();
    const result = await call({ taskId: t.id, learning: text });

    expect(learningData(result)?.status).toBe("stored");
    expect(learningRows(t.id)).toHaveLength(1);
  });

  test("a failed search falls through to the normal insert", async () => {
    await seed(lesson("Kebab keys only"), vector(30));
    const text = lesson("Keys are kebab case");
    vectors.set(text, vector(30, 0.95));
    const searchSpy = spyOn(getMemoryStore(), "search").mockRejectedValue(new Error("vec down"));
    try {
      const t = await task();
      const result = await call({ taskId: t.id, progress: "kept", learning: text });
      expect(learningData(result)?.status).toBe("stored");
      expect(learningRows(t.id)).toHaveLength(1);
      expect((await getTaskById(t.id))?.progress).toBe("kept");
    } finally {
      searchSpy.mockRestore();
    }
  });

  describe("without sqlite-vec", () => {
    const originalVecPath = process.env.SQLITE_VEC_EXTENSION_PATH;

    /** A fresh in-memory DB, opened with `vecPath` as the sqlite-vec extension path. */
    async function reopenDb(vecPath: string | undefined) {
      closeDb();
      if (vecPath === undefined) delete process.env.SQLITE_VEC_EXTENSION_PATH;
      else process.env.SQLITE_VEC_EXTENSION_PATH = vecPath;
      initDb(":memory:");
      // The memory store singleton built memory_fts on the first DB only (same
      // DDL as SqliteMemoryStore.ensureFtsTable).
      getDb().run(
        "CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(memory_id UNINDEXED, name, content, tokenize='porter unicode61')",
      );
      await createAgent({ id: agentId, name: "Learner", isLead: false, status: "idle" });
    }

    beforeAll(async () => {
      await reopenDb("/nonexistent/vec.so");
      expect(isSqliteVecAvailable()).toBe(false);
    });
    afterAll(() => reopenDb(originalVecPath));

    test("a near duplicate is still caught, not stored", async () => {
      const existing = await seed(lesson("Pin the worktree path"), vector(220));
      const text = lesson("Worktrees live under the retention root");
      vectors.set(text, vector(220, 0.9));
      const t = await task();
      const result = await call({ taskId: t.id, learning: { text, workstream: "other" } });

      expect(learningData(result)).toMatchObject({
        status: "duplicate",
        memoryId: existing.memoryId,
      });
      expect(learningData(result)?.similarity).toBeCloseTo(0.9, 2);
      expect(learningRows(t.id)).toHaveLength(0);
    });
  });
});

describe("store-progress learning expiry", () => {
  const DAY_MS = 86_400_000;

  function expiryRow(id: string) {
    return getDb()
      .query<{ createdAt: string; expiresAt: string | null }, [string]>(
        "SELECT createdAt, expiresAt FROM agent_memory WHERE id = ?",
      )
      .get(id);
  }

  test(`a new learning expires ${LEARNING_TTL_DAYS} days after it is created`, async () => {
    const t = await task();
    const result = await call({
      taskId: t.id,
      learning: lesson("Learnings age out"),
    });
    const row = expiryRow(learningData(result)!.memoryId!)!;

    expect(row.expiresAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    const days = (Date.parse(row.expiresAt!) - Date.parse(row.createdAt)) / DAY_MS;
    expect(days).toBeGreaterThan(LEARNING_TTL_DAYS - 0.001);
    expect(days).toBeLessThan(LEARNING_TTL_DAYS + 0.001);
  });

  test("a /longterm memory and a non-learning manual memory never expire", async () => {
    const store = getMemoryStore();
    const base = { agentId, scope: "swarm" as const, source: "manual" as const, content: "x" };
    const longterm = await store.store({
      ...base,
      name: "curated",
      key: "/longterm/facts/expiry/curated",
    });
    const manual = await store.store({ ...base, name: "plain manual" });
    const nearMiss = await store.store({ ...base, name: "near miss", key: "/learnings-x/y" });

    for (const memory of [longterm, manual, nearMiss]) {
      expect(memory.expiresAt).toBeNull();
      expect(expiryRow(memory.id)?.expiresAt).toBeNull();
    }
  });

  test("an in-place edit keeps a learning's expiry; a move into /longterm clears it", async () => {
    const t = await task();
    const result = await call({
      taskId: t.id,
      learning: lesson("Edit keeps expiry"),
    });
    const id = learningData(result)!.memoryId!;
    const before = expiryRow(id)!.expiresAt;
    expect(before).not.toBeNull();

    const store = getMemoryStore();
    await store.edit({
      id,
      mode: "exact",
      oldString: "do what it says",
      newString: "still do what it says",
      intent: "test edit",
    });
    expect(expiryRow(id)?.expiresAt).toBe(before);

    await store.edit({
      id,
      mode: "exact",
      newKey: "/longterm/facts/expiry/promoted",
      intent: "promote",
    });
    expect(expiryRow(id)?.expiresAt).toBeNull();
  });

  function expectLearningTtl(expiresAt: string | null | undefined, from: number) {
    expect(expiresAt).not.toBeNull();
    const days = (Date.parse(expiresAt!) - from) / DAY_MS;
    expect(days).toBeGreaterThan(LEARNING_TTL_DAYS - 0.01);
    expect(days).toBeLessThan(LEARNING_TTL_DAYS + 0.01);
  }

  test("a move into /learnings starts the learning TTL on every chunk; a move out ends it", async () => {
    const store = getMemoryStore();
    const base = { agentId, scope: "swarm" as const, source: "manual" as const, name: "doc" };
    const chunks = [
      await store.store({
        ...base,
        content: "c0",
        key: "/notes/expiry/doc",
        chunkIndex: 0,
        totalChunks: 2,
      }),
      await store.store({
        ...base,
        content: "c1",
        key: "/notes/expiry/doc",
        chunkIndex: 1,
        totalChunks: 2,
      }),
    ];
    for (const chunk of chunks) expect(expiryRow(chunk.id)?.expiresAt).toBeNull();

    const movedAt = Date.now();
    const moved = await store.edit({
      id: chunks[1]!.id,
      mode: "exact",
      newKey: "/learnings/expiry/doc",
      intent: "demote to a learning",
    });
    expectLearningTtl(moved.memory.expiresAt, movedAt);
    for (const chunk of chunks) expect(expiryRow(chunk.id)?.expiresAt).toBe(moved.memory.expiresAt);

    const back = await store.edit({
      id: chunks[0]!.id,
      mode: "exact",
      newKey: "/notes/expiry/doc-kept",
      intent: "keep it after all",
    });
    expect(back.memory.expiresAt).toBeNull();
    for (const chunk of chunks) expect(expiryRow(chunk.id)?.expiresAt).toBeNull();
  });

  test("a learning moved out of /learnings past its deadline survives the purge", async () => {
    const t = await task();
    const result = await call({ taskId: t.id, learning: lesson("Moved out") });
    const id = learningData(result)!.memoryId!;
    getDb().run("UPDATE agent_memory SET expiresAt = '2000-01-01T00:00:00.000Z' WHERE id = ?", [
      id,
    ]);

    const store = getMemoryStore();
    await store.edit({ id, mode: "exact", newKey: "/notes/expiry/kept", intent: "keep" });
    await store.purgeExpired();
    expect(expiryRow(id)).toMatchObject({ expiresAt: null });
  });

  test("an expired learning is left out of search and removed by the purge", async () => {
    const t = await task();
    const result = await call({ taskId: t.id, learning: lesson("Expired learning") });
    const id = learningData(result)!.memoryId!;
    const embedding = new Float32Array(EMBEDDING_DIMENSIONS);
    embedding[90] = 1;
    const store = getMemoryStore();
    await store.updateEmbedding(id, embedding, "test-embedding");
    const search = () =>
      store.search(embedding, agentId, { scope: "swarm", keyPrefix: "/learnings/", limit: 50 });
    expect((await search()).map((hit) => hit.id)).toContain(id);

    getDb().run("UPDATE agent_memory SET expiresAt = '2000-01-01T00:00:00.000Z' WHERE id = ?", [
      id,
    ]);
    expect((await search()).map((hit) => hit.id)).not.toContain(id);
    expect(await store.purgeExpired()).toBeGreaterThanOrEqual(1);
    expect(expiryRow(id)).toBeNull();
  });
});

describe("279_backfill_learning_expiry", () => {
  test("sets createdAt + 30 days on learnings without an expiry and touches nothing else", async () => {
    const store = getMemoryStore();
    const base = { agentId, scope: "swarm" as const, source: "manual" as const, content: "y" };
    const legacy = await store.store({
      ...base,
      name: "legacy",
      key: "/learnings/backfill/legacy",
    });
    const preset = await store.store({
      ...base,
      name: "preset",
      key: "/learnings/backfill/preset",
    });
    const longterm = await store.store({ ...base, name: "lt", key: "/longterm/facts/backfill/lt" });
    const manual = await store.store({ ...base, name: "manual" });
    const nearMiss = await store.store({ ...base, name: "near", key: "/learnings-x/backfill" });
    const completion = await store.store({ ...base, name: "tc", source: "task_completion" });

    const db = getDb();
    const createdAt = "2026-10-26T09:15:00.123Z";
    db.run("UPDATE agent_memory SET expiresAt = NULL, createdAt = ? WHERE id = ?", [
      createdAt,
      legacy.id,
    ]);
    db.run("UPDATE agent_memory SET expiresAt = '2099-01-01T00:00:00.000Z' WHERE id = ?", [
      preset.id,
    ]);
    const before = new Map(
      [longterm, manual, nearMiss, completion].map((m) => [
        m.id,
        db
          .query<{ expiresAt: string | null }, [string]>(
            "SELECT expiresAt FROM agent_memory WHERE id = ?",
          )
          .get(m.id)?.expiresAt,
      ]),
    );

    const sql = await Bun.file(
      new URL("../be/migrations/279_backfill_learning_expiry.sql", import.meta.url),
    ).text();
    db.run(sql);

    const expiry = (id: string) =>
      db
        .query<{ expiresAt: string | null }, [string]>(
          "SELECT expiresAt FROM agent_memory WHERE id = ?",
        )
        .get(id)?.expiresAt;
    expect(expiry(legacy.id)).toBe("2026-11-25T09:15:00.123Z");
    expect(expiry(preset.id)).toBe("2099-01-01T00:00:00.000Z");
    for (const [id, value] of before) expect(expiry(id)).toBe(value);
  });
});
