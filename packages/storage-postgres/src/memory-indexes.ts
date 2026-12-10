import type {
  DbClient,
  DbParam,
  MemoryHealthCountsRow,
  MemoryReadExecutor,
  MemoryRepository,
  MemorySearchIndexes,
  MemoryVectorsState,
} from "@desplega/storage";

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
    this.buildVectorIndex(dimensions).catch((error) =>
      console.warn(
        `[memory-vec] HNSW index for ${dimensions} dimensions not built (search stays exact): ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
    return { initialized: true, lastPopulate: null };
  }

  /**
   * The HNSW index of the configured dimension, built once in the background:
   * a migration cannot read EMBEDDING_DIMENSIONS. CONCURRENTLY keeps memory
   * writes flowing during the build. An expression index on the cast, partial
   * on the dimension, so memory_vec keeps no fixed dimension; searchVecRows
   * repeats both expressions.
   */
  async buildVectorIndex(dimensions: number): Promise<void> {
    if (!Number.isInteger(dimensions) || dimensions <= 0) return;
    const name = `idx_memory_vec_hnsw_${dimensions}`;
    const state = await this.client.get<{ valid: unknown; building: unknown }>(
      `SELECT i.indisvalid AS valid,
              EXISTS (SELECT 1 FROM pg_stat_progress_create_index p WHERE p.index_relid = i.indexrelid) AS building
         FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname = $1`,
      [name],
    );
    if (state?.valid || state?.building) return;
    // A failed concurrent build leaves an INVALID index behind: drop it first.
    if (state) await this.client.run(`DROP INDEX CONCURRENTLY IF EXISTS ${name}`);
    await this.client.run(
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${name} ON memory_vec
         USING hnsw ((CAST(embedding AS vector(${dimensions}))) vector_cosine_ops)
         WHERE vector_dims(embedding) = ${dimensions}`,
    );
    console.log(`[memory-vec] HNSW index ${name} ready`);
  }

  async healthCounts(vectorBytes: number): Promise<MemoryHealthCountsRow> {
    const vecUsable = this.vectorSearch && (await this.memory.vecTableSchema()) !== null;
    const row = await this.memory.healthCounts(vectorBytes, vecUsable);
    if (!row) throw new Error("health counts returned no row");
    return row;
  }
}
