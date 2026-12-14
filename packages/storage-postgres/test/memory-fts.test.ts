import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type MemorySearchFilter, type Storage, sql } from "@desplega/storage";
import {
  createPostgresClient,
  createPostgresStorage,
  type PostgresClient,
  runPostgresMigrations,
} from "../src";
import { createScratchDatabase, type ScratchDatabase } from "./scratch";

// Memory full text on Postgres reads stored documents (migration 386): the
// table memory_fts, written with each memory. The result parity with SQLite is
// in the contract suite; this file proves the parts only Postgres has.

const CHAIN_DIR = join(import.meta.dir, "..", "..", "..", "src", "be", "migrations", "postgres");
const quiet = { log: () => {}, warn: () => {} };
const ALL: MemorySearchFilter = { agentId: "a1", scope: "all", isLead: true, includeExpired: true };

let scratch: ScratchDatabase;
let db: PostgresClient;
let storage: Storage;

/** The chain files before migration 386, as a directory the runner reads. */
function chainBefore386(): string {
  const dir = mkdtempSync(join(tmpdir(), "memory-fts-chain-"));
  for (const file of readdirSync(CHAIN_DIR)) {
    if (/^\d+_.+\.sql$/.test(file) && Number.parseInt(file, 10) < 386) {
      symlinkSync(join(CHAIN_DIR, file), join(dir, file));
    }
  }
  return dir;
}

async function insertMemory(id: string, name: string, content: string): Promise<void> {
  await storage.executor.run(sql`
    INSERT INTO agent_memory (id, "agentId", scope, name, content, source, "createdAt", "accessedAt")
    VALUES (${id}, 'a1', 'agent', ${name}, ${content}, 'manual', statement_timestamp(), statement_timestamp())`);
}

const ids = async (terms: string[]) =>
  (await storage.repos.memory.searchFtsRows(terms, ALL, 50)).map((row) => row.id).sort();

beforeAll(async () => {
  scratch = await createScratchDatabase("memoryfts");
  db = createPostgresClient(scratch.url, { max: 2 });
  storage = createPostgresStorage(db, { vectorSearch: false, queryReader: null });
  const before = chainBefore386();
  try {
    await runPostgresMigrations(db, { migrationsDir: before, ...quiet });
  } finally {
    rmSync(before, { recursive: true, force: true });
  }
  // Rows that exist before the migration, as on a database already in use.
  await insertMemory("old1", "heron notes", "A blue heron waded in.");
  await insertMemory("old2", "blue", "heron nests by the lake");
  await runPostgresMigrations(db, { migrationsDir: CHAIN_DIR, ...quiet });
}, 60_000); // applies the full baseline: a budget, not a retry

afterAll(async () => {
  await db.close();
  await scratch.drop();
});

describe("memory full text [postgres]", () => {
  test("migration 386 builds a document for each memory that existed before it", async () => {
    const rows = await storage.executor.query<{ memory_id: string; doc_len: number }>(
      sql`SELECT memory_id, doc_len FROM memory_fts ORDER BY memory_id`,
    );
    // "heron notes" + "A blue heron waded in." is 2 + 5 tokens.
    expect(rows).toEqual([
      { memory_id: "old1", doc_len: 7 },
      { memory_id: "old2", doc_len: 6 },
    ]);
    expect(await ids(["heron"])).toEqual(["old1", "old2"]);
    // A phrase stays inside one field: old2 has "blue" in the name, "heron" in the content.
    expect(await ids(["blue-heron"])).toEqual(["old1"]);
    expect(await storage.repos.memory.ftsTableSchema()).toContain("idx_memory_fts_doc");
  });

  test("the expression index of migration 369 is gone: a memory write runs no to_tsvector", async () => {
    const row = await storage.executor.get<{ n: number }>(
      sql`SELECT COUNT(*)::int AS n FROM pg_indexes WHERE indexname = 'idx_agent_memory_fts'`,
    );
    expect(row?.n).toBe(0);
  });

  test("the FTS row writes follow the memory: insert, replace, delete, and the cascade", async () => {
    const repo = storage.repos.memory;
    await insertMemory("w1", "deploy runbook", "restart the worker pods");
    expect(await ids(["restart"])).toEqual([]);
    await repo.insertFtsRow("w1", "deploy runbook", "restart the worker pods");
    expect(await ids(["restart"])).toEqual(["w1"]);
    // insertFtsRow replaces the document of the old text.
    await repo.insertFtsRow("w1", "deploy runbook", "scale the worker pods");
    expect(await ids(["restart"])).toEqual([]);
    expect(await ids(["scale"])).toEqual(["w1"]);
    // insertMissingFtsRows skips a memory that has its document.
    await repo.insertMissingFtsRows(["w1"]);
    expect(await ids(["scale"])).toEqual(["w1"]);
    const scan = await repo.scanFtsBatch(0, 10);
    expect(scan.map((row) => [row.memoryId, row.orphan])).toEqual([
      ["old1", 0],
      ["old2", 0],
      ["w1", 0],
    ]);
    await repo.deleteMemoriesByIds(["w1"]);
    const left = await storage.executor.get<{ n: number }>(
      sql`SELECT COUNT(*)::int AS n FROM memory_fts WHERE memory_id = 'w1'`,
    );
    expect(left?.n).toBe(0);
  });

  test("a search reads the GIN index of memory_fts and never builds a document of stored text", async () => {
    const plan = await storage.transaction(async () => {
      await storage.executor.run(sql`SET LOCAL enable_seqscan = off`);
      // Explain every statement the search issues.
      const plans: string[] = [];
      const explain = async (text: string, params: never[]) => {
        const rows = await db.query<{ "QUERY PLAN": string }>(`EXPLAIN ${text}`, params);
        plans.push(...rows.map((row) => row["QUERY PLAN"]));
      };
      const reader = {
        query: async <T>(text: string, params: never[]) => {
          await explain(text, params);
          return db.query<T>(text, params);
        },
        get: async <T>(text: string, params: never[]) => {
          await explain(text, params);
          return db.get<T>(text, params);
        },
      };
      await storage.repos.memory.searchFtsRows(["heron", "blue-heron"], ALL, 10, reader);
      return plans.join("\n");
    });
    expect(plan).toContain("idx_memory_fts_doc");
    // to_tsvector runs only on the query terms (bound values), never on a column.
    expect(plan).not.toMatch(/to_tsvector\([^)]*\b(name|content)\b/);
    expect(plan).not.toContain("memory_fts_document");
  });

  test("the search reader runs a READ ONLY transaction, and joins a caller's transaction", async () => {
    const reader = storage.memoryIndexes.searchReader;
    expect(reader).toBeDefined();
    const outside = await reader?.get<{ transaction_read_only: string }>(
      "SHOW transaction_read_only",
      [],
    );
    expect(outside?.transaction_read_only).toBe("on");
    await storage.transaction(async () => {
      await insertMemory("tx1", "pending", "uncommitted kingfisher");
      await storage.repos.memory.insertFtsRow("tx1", "pending", "uncommitted kingfisher");
      const hits = await storage.repos.memory.searchFtsRows(["kingfisher"], ALL, 10, reader);
      expect(hits.map((row) => row.id)).toEqual(["tx1"]);
    });
  });

  test("a term scores only in a document that matches it: a common word and a rare phrase", async () => {
    const repo = storage.repos.memory;
    const add = async (id: string, name: string, content: string) => {
      await insertMemory(id, name, content);
      await repo.insertFtsRow(id, name, content);
    };
    // "alpha" is in most documents (its weight is the floor); "blue-heron" is rare.
    for (let i = 0; i < 12; i++) await add(`common${i}`, "log", `alpha filler entry ${i}`);
    await add("words", "note", "alpha blue");
    await add(
      "phrase",
      "field note",
      "a blue heron waded across the shallow lake at dawn while the mist lifted over reeds, stones, boats and the quiet northern shore",
    );
    try {
      const hits = await repo.searchFtsRows(["alpha", "blue-heron"], ALL, 50);
      const order = hits.map((row) => row.id);
      // The document with the rare phrase ranks above every document without it.
      expect(order.indexOf("phrase")).toBeGreaterThanOrEqual(0);
      expect(order.indexOf("phrase")).toBeLessThan(order.indexOf("words"));
      // "alpha blue" never matched the phrase: it scores as the other alpha-only documents.
      const rank = (id: string) => hits.find((row) => row.id === id)?.rank ?? Number.NaN;
      expect(rank("words")).toBeGreaterThan(rank("phrase"));
      expect(Math.abs(rank("words"))).toBeLessThan(1e-3);
    } finally {
      await repo.deleteMemoriesByIds([
        "words",
        "phrase",
        ...Array.from({ length: 12 }, (_, i) => `common${i}`),
      ]);
    }
  });

  test("analyzed table uses cached pg_stats IDF with a single warm query and floor-term fast path", async () => {
    const repo = storage.repos.memory;
    const batchIds: string[] = [];
    const add = async (id: string, name: string, content: string) => {
      batchIds.push(id);
      await insertMemory(id, name, content);
      await repo.insertFtsRow(id, name, content);
    };
    // 120 rows so pg_class.reltuples >= 100 and pg_stats populates most_common_elems.
    // "commonword" is in 100% of rows (floor IDF), "midword" in 20%, "rareword" in 3 rows.
    for (let i = 0; i < 120; i++) {
      const mid = i % 5 === 0 ? " midword" : "";
      const rare = i < 3 ? " rareword" : "";
      await add(`stats-${i}`, `entry ${i}`, `commonword filler${mid}${rare}`);
    }
    try {
      await storage.executor.run(sql`ANALYZE memory_fts`);

      // Warm up pg_stats and term parse caches.
      const warm = await repo.searchFtsRows(["commonword", "midword", "rareword"], ALL, 10);
      expect(
        warm
          .slice(0, 3)
          .map((r) => r.id)
          .sort(),
      ).toEqual(["stats-0", "stats-1", "stats-2"]);

      // Warm search with limit <= non-floor matches executes 1 SQL statement,
      // no LATERAL COUNT(*) probes, and skips the floor term from the WHERE scan.
      const statements: string[] = [];
      const tracingReader = {
        query: async <T>(text: string, params: never[]) => {
          statements.push(text);
          return db.query<T>(text, params);
        },
        get: async <T>(text: string, params: never[]) => {
          statements.push(text);
          return db.get<T>(text, params);
        },
      };
      const top5 = await repo.searchFtsRows(
        ["commonword", "midword", "rareword"],
        ALL,
        5,
        tracingReader,
      );
      expect(statements).toHaveLength(1);
      expect(statements[0]).not.toContain("LATERAL");
      expect(statements[0]).not.toContain("COUNT(*)");
      expect(
        top5
          .slice(0, 3)
          .map((r) => r.id)
          .sort(),
      ).toEqual(["stats-0", "stats-1", "stats-2"]);

      // When limit exceeds non-floor matches (24 rows), falls back to include floor-only rows.
      const all50 = await repo.searchFtsRows(["commonword", "midword", "rareword"], ALL, 50);
      expect(all50).toHaveLength(50);
      expect(
        all50
          .slice(0, 3)
          .map((r) => r.id)
          .sort(),
      ).toEqual(["stats-0", "stats-1", "stats-2"]);

      // Punctuation-only and duplicate terms handle cleanly.
      expect(await repo.searchFtsRows(["---", ""], ALL, 10)).toEqual([]);
      const dupes = await repo.searchFtsRows(["rareword", "rareword"], ALL, 10);
      expect(dupes.map((r) => r.id).sort()).toEqual(["stats-0", "stats-1", "stats-2"]);
    } finally {
      await repo.deleteMemoriesByIds(batchIds);
    }
  });

  test("ftsTermCache rollover and concurrent eviction preserve current request terms", async () => {
    const repo = storage.repos.memory;
    const batchIds = ["roll-1", "roll-2", "roll-3", "roll-4"];
    for (const id of batchIds) {
      await insertMemory(id, "log", `needle payload ${id}`);
      await repo.insertFtsRow(id, "log", `needle payload ${id}`);
    }
    try {
      // Fresh repository instance starts with an empty ftsTermCache (capacity 4,096).
      const isolated = createPostgresStorage(db, { vectorSearch: false, queryReader: null }).repos
        .memory;

      // Warm exactly 4,096 distinct terms including "needle".
      const warmTerms = ["needle", ...Array.from({ length: 4095 }, (_, i) => `warmterm_${i}`)];
      for (let i = 0; i < warmTerms.length; i += 512) {
        await isolated.searchFtsRows(warmTerms.slice(i, i + 512), ALL, 10);
      }

      // First rollover call: "needle" is cached, "uncachedterm" forces eviction.
      const atRollover = await isolated.searchFtsRows(["needle", "uncachedterm"], ALL, 10);
      expect(atRollover.map((r) => r.id).sort()).toEqual(batchIds);

      // Retry must agree with the rollover call.
      const onRetry = await isolated.searchFtsRows(["needle", "uncachedterm"], ALL, 10);
      expect(onRetry.map((r) => r.id).sort()).toEqual(batchIds);

      // Concurrent eviction while a request is awaiting DB parse for an uncached term.
      const concurrent = createPostgresStorage(db, { vectorSearch: false, queryReader: null }).repos
        .memory;
      for (let i = 0; i < warmTerms.length; i += 512) {
        await concurrent.searchFtsRows(warmTerms.slice(i, i + 512), ALL, 10);
      }
      let releaseParse!: () => void;
      const parseGate = new Promise<void>((resolve) => {
        releaseParse = resolve;
      });
      let parseStarted!: () => void;
      const onParseStarted = new Promise<void>((resolve) => {
        parseStarted = resolve;
      });
      const pausedReader = {
        query: async <T>(text: string, params: never[]) => {
          if (text.includes("phraseto_tsquery")) {
            parseStarted();
            await parseGate;
          }
          return db.query<T>(text, params);
        },
        get: <T>(text: string, params: never[]) => db.get<T>(text, params),
      };
      const inFlight = concurrent.searchFtsRows(
        ["needle", "concurrent_uncached_a"],
        ALL,
        10,
        pausedReader,
      );
      await onParseStarted;
      // Churn the full 4,096-entry cache while the first request is suspended,
      // evicting "needle" from ftsTermCache even under LRU eviction.
      const churnTerms = Array.from({ length: 4096 }, (_, i) => `churnterm_${i}`);
      for (let i = 0; i < churnTerms.length; i += 512) {
        await concurrent.searchFtsRows(churnTerms.slice(i, i + 512), ALL, 10);
      }
      releaseParse();
      const afterConcurrentEviction = await inFlight;
      expect(afterConcurrentEviction.map((r) => r.id).sort()).toEqual(batchIds);
    } finally {
      await repo.deleteMemoriesByIds(batchIds);
    }
  });

  test("floor-term fast path keeps candidate ranking consistent across limits", async () => {
    const repo = storage.repos.memory;
    const batchIds: string[] = [];
    const add = async (id: string, name: string, content: string) => {
      batchIds.push(id);
      await insertMemory(id, name, content);
      await repo.insertFtsRow(id, name, content);
    };
    // 120 analyzed, equal-length memories: 001-008 match only "needle",
    // 009 matches both "needle" and floor term "commonword", 010-120 match only "commonword".
    for (let i = 1; i <= 120; i++) {
      const id = String(i).padStart(3, "0");
      const content =
        i <= 8 ? "needle filler" : i === 9 ? "needle commonword" : "commonword filler";
      await add(id, "log", content);
    }
    try {
      await storage.executor.run(sql`ANALYZE memory_fts`);
      const isolated = createPostgresStorage(db, { vectorSearch: false, queryReader: null }).repos
        .memory;

      // Warm caches.
      await isolated.searchFtsRows(["needle", "commonword"], ALL, 4);

      // Warm limit=4 takes the 1-statement fast path (WHERE filters on "needle"
      // only) while scoring all terms so 009 ranks first.
      const calls: { text: string; params: unknown[] }[] = [];
      const tracingReader = {
        query: async <T>(text: string, params: never[]) => {
          calls.push({ text, params });
          return db.query<T>(text, params);
        },
        get: async <T>(text: string, params: never[]) => {
          calls.push({ text, params });
          return db.get<T>(text, params);
        },
      };
      const top4 = await isolated.searchFtsRows(["needle", "commonword"], ALL, 4, tracingReader);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.text).not.toContain("LATERAL");
      // The WHERE tsquery filters on "needle" only (appears once in score and once in WHERE),
      // while "commonword" appears only in its score tier (never combined in an OR filter).
      expect(calls[0]?.params.filter((p) => p === "('needl')")).toHaveLength(2);
      expect(
        calls[0]?.params.some(
          (p) => typeof p === "string" && p.includes("needl") && p.includes("commonword"),
        ),
      ).toBe(false);
      expect(top4.map((r) => r.id)).toEqual(["009", "001", "002", "003"]);

      // limit=40 falls back to the full OR query and agrees on both order and scores.
      const top40 = await isolated.searchFtsRows(["needle", "commonword"], ALL, 40);
      expect(top40).toHaveLength(40);
      expect(top40.slice(0, 4).map((r) => r.id)).toEqual(["009", "001", "002", "003"]);
      expect(top4.map((r) => r.rank)).toEqual(top40.slice(0, 4).map((r) => r.rank));
    } finally {
      await repo.deleteMemoriesByIds(batchIds);
      await storage.executor.run(sql`ANALYZE memory_fts`);
    }

    // Small/un-analyzed table (< 100 rows, exact-IDF path) also stays consistent across limits.
    const smallIds: string[] = [];
    for (let i = 1; i <= 12; i++) {
      const id = `small-${String(i).padStart(2, "0")}`;
      smallIds.push(id);
      const content =
        i <= 3 ? "needle filler" : i === 4 ? "needle commonword" : "commonword filler";
      await insertMemory(id, "log", content);
      await repo.insertFtsRow(id, "log", content);
    }
    try {
      const smallRepo = createPostgresStorage(db, { vectorSearch: false, queryReader: null }).repos
        .memory;
      const small2 = await smallRepo.searchFtsRows(["needle", "commonword"], ALL, 2);
      const small12 = await smallRepo.searchFtsRows(["needle", "commonword"], ALL, 12);
      expect(small2.map((r) => r.id)).toEqual(["small-04", "small-01"]);
      expect(small12.slice(0, 2).map((r) => r.id)).toEqual(["small-04", "small-01"]);
      expect(small2.map((r) => r.rank)).toEqual(small12.slice(0, 2).map((r) => r.rank));
    } finally {
      await repo.deleteMemoriesByIds(smallIds);
    }
  });
});
