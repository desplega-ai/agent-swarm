import type {
  DbClient,
  DbParam,
  MemoryHealthCountsRow,
  MemoryReadExecutor,
  MemoryRepository,
  MemorySearchIndexes,
  MemoryVectorsState,
} from "@desplega/storage";
import { PostgresClient } from "./client";

/** Session advisory lock of the HNSW build (next to the keys of migrations.ts and boot.ts). */
const VECTOR_INDEX_LOCK_KEY = 7_365_420_304n;

/** A boolean as the driver returns it (true) or as the read codec does (1). */
const isTrue = (value: unknown) => value === true || value === 1;

/**
 * The memory search indexes of the Postgres engine. The chain creates both:
 * full text is the table `memory_fts` (migration 386), which the memory store
 * writes with each memory and which the migration and db-copy fill for
 * existing rows; `memory_vec` (migration 369) is a pgvector table that the
 * memory store writes with each embedding.
 */
export class PostgresMemoryIndexes implements MemorySearchIndexes {
  /**
   * Search statements outside a transaction run in a READ ONLY transaction.
   * A plain statement is a read-write SERIALIZABLE transaction (decision D6),
   * and while one runs Postgres keeps the predicate locks of every
   * serializable transaction that commits. A READ ONLY transaction stops
   * holding them back once no read-write transaction that overlaps its
   * snapshot is still open, which for short API writes is at once. Inside a
   * caller's transaction the statement joins it, to see its own writes.
   */
  readonly searchReader: MemoryReadExecutor;

  constructor(
    private readonly memory: MemoryRepository,
    private readonly vectorSearch: boolean,
    private readonly client: DbClient,
  ) {
    const read = <T>(run: (executor: DbClient) => Promise<T>): Promise<T> =>
      client.inTransaction()
        ? run(client)
        : client.transaction(() => run(client), { readOnly: true });
    this.searchReader = {
      query: <T>(text: string, params: DbParam[]) => read((c) => c.query<T>(text, params)),
      get: <T>(text: string, params: DbParam[]) => read((c) => c.get<T>(text, params)),
    };
  }

  ensureFullText(): { ready: boolean; backfill: boolean } {
    // The store's backfill indexes any memory without a memory_fts row (a
    // document that failed to build when the memory was written). It finds
    // none on a database that migration 386 or db-copy filled.
    return { ready: true, backfill: true };
  }

  ensureVectors(dimensions: number): MemoryVectorsState {
    if (!this.vectorSearch) {
      console.warn("[memory-vec] pgvector extension_loaded=false; retrieval_mode=fallback");
      return { initialized: false, lastPopulate: null };
    }
    console.log(
      `[memory-vec] pgvector extension_loaded=true vector_dimensions=${dimensions} (memory_vec from migration 369)`,
    );
    this.vectorIndexBuild = this.buildVectorIndex(dimensions).catch((error) => {
      console.warn(
        `[memory-vec] HNSW index for ${dimensions} dimensions not built (search stays exact): ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    });
    return { initialized: true, lastPopulate: null };
  }

  /** The background build ensureVectors started (true when it built the index). */
  vectorIndexBuild: Promise<boolean> | null = null;

  /**
   * The HNSW index of the configured dimension, built once in the background:
   * a migration cannot read EMBEDDING_DIMENSIONS. CONCURRENTLY keeps memory
   * writes flowing during the build. An expression index on the cast, partial
   * on the dimension, so memory_vec keeps no fixed dimension; searchVecRows
   * repeats both expressions.
   *
   * CONCURRENTLY cannot run in a transaction, and the API's fenced client runs
   * every plain statement in one: the statements go through
   * `PostgresClient.autocommit`, which holds the write fence for the whole
   * build and checks ownership before each statement: a takeover waits for
   * the statement in flight, and the build stops at the next one.
   * A session lock (tried, never waited on: a waiting statement holds a
   * snapshot the build would wait for) keeps two processes from dropping
   * each other's build. Resolves true when this call built the index.
   */
  async buildVectorIndex(dimensions: number): Promise<boolean> {
    if (!Number.isInteger(dimensions) || dimensions <= 0) return false;
    const name = `idx_memory_vec_hnsw_${dimensions}`;
    const build = async (run: (text: string) => Promise<Record<string, unknown>[]>) => {
      const [state] = await run(
        `SELECT i.indisvalid AS valid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
          WHERE c.relname = '${name}'`,
      );
      if (isTrue(state?.valid)) return false;
      // A failed concurrent build leaves an INVALID index behind: drop it first.
      if (state) await run(`DROP INDEX CONCURRENTLY IF EXISTS ${name}`);
      await run(
        `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${name} ON memory_vec
           USING hnsw ((CAST(embedding AS vector(${dimensions}))) vector_cosine_ops)
           WHERE vector_dims(embedding) = ${dimensions}`,
      );
      console.log(`[memory-vec] HNSW index ${name} ready`);
      return true;
    };
    if (!(this.client instanceof PostgresClient)) {
      // shortcut: a wrapped client (bench, recording tests) has no autocommit,
      // no fence and no fixed connection for a session lock; it builds as is.
      return build((text) => this.client.query<Record<string, unknown>>(text));
    }
    return this.client.autocommit(async (run, unfenced) => {
      const [lock] = await run(`SELECT pg_try_advisory_lock(${VECTOR_INDEX_LOCK_KEY}) AS locked`);
      if (!isTrue(lock?.locked)) return false;
      try {
        return await build(run);
      } finally {
        // Unfenced: the session lock goes even after this process lost ownership.
        await unfenced(`SELECT pg_advisory_unlock(${VECTOR_INDEX_LOCK_KEY})`);
      }
    });
  }

  async healthCounts(vectorBytes: number): Promise<MemoryHealthCountsRow> {
    const vecUsable = this.vectorSearch && (await this.memory.vecTableSchema()) !== null;
    const row = await this.memory.healthCounts(vectorBytes, vecUsable);
    if (!row) throw new Error("health counts returned no row");
    return row;
  }
}
