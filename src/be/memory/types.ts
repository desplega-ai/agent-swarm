import type { AgentMemory, AgentMemoryScope, AgentMemorySource } from "@/types";
import type { JudgedMemoryRow } from "./write-conflict";

// ============================================================================
// EmbeddingProvider — text to vector, swappable
// ============================================================================

/**
 * What an input is for. Some models (nomic-embed) need a task prefix on each
 * input: one for search queries, another for stored documents. No kind means
 * no prefix.
 */
export type EmbeddingInputKind = "query" | "document";

export interface EmbedOptions {
  kind?: EmbeddingInputKind;
}

/**
 * The settings that decide which vector a stored document gets. Two vectors
 * compare only when both come from the same space. The API key is not part of
 * it (a rotated key embeds the same way), and neither is the query prefix (it
 * changes query vectors only, never stored ones).
 */
export interface EmbeddingSpace {
  baseUrl: string;
  model: string;
  dimensions: number;
  documentPrefix: string;
}

export interface EmbeddingProvider {
  readonly name: string;
  readonly dimensions: number;
  embed(text: string, opts?: EmbedOptions): Promise<Float32Array | null>;
  embedBatch(texts: string[], opts?: EmbedOptions): Promise<(Float32Array | null)[]>;
  /** True when the provider has a usable API key — no network call. */
  isConfigured(): boolean;
  /** The space its document vectors live in. Without it, no space change is tracked. */
  space?(): EmbeddingSpace;
}

// ============================================================================
// MemoryStore — persist and retrieve memories, swappable
// ============================================================================

export interface MemoryStore {
  store(input: MemoryInput): Promise<AgentMemory>;
  storeBatch(inputs: MemoryInput[], options?: MemoryWriteOptions): Promise<AgentMemory[]>;
  /**
   * In one transaction, delete every row of `document` (same key, scope,
   * owner and source) and insert `inputs`. Rows of other owners, scopes or
   * sources are never touched.
   */
  replaceDocument(
    document: MemoryDocumentRef,
    inputs: MemoryInput[],
    options?: Pick<MemoryWriteOptions, "actorAgentId">,
  ): Promise<AgentMemory[]>;
  get(id: string): Promise<AgentMemory | null>;
  peek(id: string): Promise<AgentMemory | null>;
  /** The first chunk of a keyed document, read the way `edit` resolves key+scope; no access bump. */
  peekByKey(
    key: string,
    scope: AgentMemoryScope,
    agentId: string | null,
  ): Promise<AgentMemory | null>;
  search(
    embedding: Float32Array,
    agentId: string,
    options: MemorySearchOptions,
  ): Promise<MemoryCandidate[]>;
  edit(input: MemoryEditInput): Promise<MemoryEditResult>;
  list(agentId: string, options: MemoryListOptions): Promise<AgentMemory[]>;
  count(agentId: string, options: MemoryListOptions): Promise<number>;
  /** True when automated cleanup must skip the memory: a protected source, or any /longterm key. */
  isSourceProtected(source: AgentMemorySource, key?: string | null): boolean;
  listForCuration(
    agentId?: string,
  ): Promise<{ id: string; source: string; name: string; createdAt: string }[]>;
  listForReembedding(options?: { agentId?: string }): Promise<{ id: string; content: string }[]>;
  /** `actorAgentId` is the agent deleting it, announced on `memory.deleted`. */
  /** `judged`: refuse with MemoryWriteConflictError when the row moved past the judged version. */
  delete(id: string, actorAgentId?: string | null, judged?: JudgedMemoryRow): Promise<boolean>;
  deleteBySourcePath(sourcePath: string, agentId: string): Promise<number>;
  purgeExpired(): Promise<number>;
  updateEmbedding(id: string, embedding: Float32Array, model: string): Promise<void>;
  /** Drop a row's vector, so vector search skips it until the backfill embeds it again. */
  clearEmbedding(id: string): Promise<void>;
  /**
   * Redact a row in place (boot retro-sweep). Writes only if the row still
   * holds `before`; keeps FTS in sync and drops the embedding when the
   * content changed so the re-embed backfill regenerates it. Returns whether
   * the row was written.
   */
  rewriteForScrub(
    id: string,
    before: MemoryScrubFields,
    after: MemoryScrubFields,
  ): Promise<boolean>;
  getStats(agentId: string): Promise<MemoryStats>;
  getHealth(): Promise<MemoryHealth>;
  /** Drop any cached search health entry after an out-of-band index mutation. */
  invalidateSearchHealth?(): void;
}

// ============================================================================
// Supporting types
// ============================================================================

/** The free-text `agent_memory` columns the boot retro-sweep redacts. */
export type MemoryScrubFields = { name: string; content: string; summary: string | null };

export interface MemoryInput {
  agentId: string | null;
  scope: AgentMemoryScope;
  name: string;
  content: string;
  summary?: string | null;
  source: AgentMemorySource;
  sourceTaskId?: string | null;
  sourcePath?: string | null;
  chunkIndex?: number;
  totalChunks?: number;
  tags?: string[];
  contextKey?: string | null;
  intent?: string | null;
  key?: string | null;
  /** Actor recorded on the initial agent_memory_version row. Defaults to `agentId`. */
  changedByAgentId?: string | null;
}

/** The rows of one keyed document: every chunk shares these four fields. */
export interface MemoryDocumentRef {
  key: string;
  scope: AgentMemoryScope;
  agentId: string | null;
  source: AgentMemorySource;
}

export interface MemoryCandidate extends AgentMemory {
  similarity: number;
  /** Raw cosine similarity before reranking (preserved for diagnostics). */
  rawSimilarity?: number;
  /** Final composite score after reranking (recency × source × usefulness × access). */
  compositeScore?: number;
  /** Search arm that surfaced the candidate. Memory `source` remains manual/file_index/etc. */
  retrievalSource?: MemoryRetrievalSource;
  /** Graph candidates only: the candidate whose link surfaced this one. rerank() never ranks it above that parent. */
  graphParentId?: string;
  /** True when `similarity` already includes source-aware recency decay. */
  recencyDecayApplied?: boolean;
  accessCount: number;
  expiresAt: string | null;
  embeddingModel: string | null;
  /** Beta-Binomial usefulness posterior. Default Beta(1,1) → reranker no-op. */
  alpha: number;
  beta: number;
  /** Per-rater rating mass that gates demotion; set by attachDemotionEvidence(). */
  demotionEvidence?: DemotionEvidence;
}

/** Weighted explicit-self and LLM rating mass for one memory, from memory_rating. */
export interface DemotionEvidence {
  selfAlpha: number;
  selfBeta: number;
  llmAlpha: number;
  llmBeta: number;
  llmCount: number;
}

export type MemoryRetrievalSource = "vec" | "fts" | "hybrid" | "fallback" | "graph";

export interface MemorySearchOptions {
  scope?: "agent" | "swarm" | "all";
  limit?: number;
  source?: AgentMemorySource;
  isLead?: boolean;
  includeExpired?: boolean;
  queryText?: string;
  /**
   * Leave out `task_completion` memories whose source task is a review task
   * (`review-recall-filter.ts`). Set when the searching task is a review task.
   */
  excludeReviewTaskCompletions?: boolean;
  /**
   * Keep only memories whose `key` starts with this string. The vector arm
   * applies it after the sqlite-vec KNN (capped at 4096 rows), so a prefix
   * whose rows all rank below that cap returns nothing; pass `exhaustive`
   * when a miss is not acceptable.
   */
  keyPrefix?: string;
  /**
   * Score eligible rows' stored embeddings instead of the vector index's
   * top-K, so rows outside `keyPrefix` can never hide a match. Bounded: it
   * scores at most EXHAUSTIVE_SEARCH_MAX_ROWS eligible rows, newest
   * `updatedAt` first, so it is exact only while the eligible set fits the
   * cap; past it, older rows are not scored and the search logs
   * `capped=true`. With sqlite-vec, SQLite ranks the capped set
   * (`vec_distance_cosine`); without it, JS scores the same set reading only
   * id and embedding. Either way only the top `limit` full rows are loaded.
   * Ignores `queryText`.
   */
  exhaustive?: boolean;
  /**
   * Raw-cosine floor for this call, replacing MEMORY_MIN_SIMILARITY. Honored by
   * the exhaustive, vector and brute-force paths (raw cosine); the FTS and
   * hybrid paths score differently and ignore it.
   */
  minSimilarity?: number;
}

/**
 * Memory edit modes:
 *
 * - **replace**: Overwrites the entire memory content with the new `content` field.
 *   Use when you want to rewrite the memory from scratch. Requires `content`.
 *
 * - **exact**: Performs a surgical find-and-replace within the existing content.
 *   Finds the first (and only) occurrence of `oldString` and replaces it with
 *   `newString`. Fails if `oldString` is not found or appears more than once
 *   (ambiguous). Use when you want to update a specific section without
 *   touching the rest.
 */
export type MemoryEditMode = "replace" | "exact";

/** How a batch write is announced on `memory.stored`. Never stored on the rows. */
export interface MemoryWriteOptions {
  /** The agent making the write, which can differ from the rows' owner. Left out: none named. */
  actorAgentId?: string | null;
  /** The write replaced an existing document (same key or source path). */
  replaced?: boolean;
}

export interface MemoryEditInput {
  id?: string;
  key?: string;
  scope?: AgentMemoryScope;
  agentId?: string | null;
  mode: MemoryEditMode;
  content?: string;
  oldString?: string;
  newString?: string;
  intent: string;
  expectedVersion?: number;
  /**
   * The row a `pre.memory.write` handler approved. The edit refuses with
   * MemoryWriteConflictError when the row it resolves has another id or version.
   */
  judged?: JudgedMemoryRow;
  changedByAgentId?: string | null;
  /**
   * The agent making the edit, announced on `memory.edited`/`memory.moved`.
   * Defaults to `changedByAgentId`; set it when the audit row names the owner
   * but another agent wrote (a lead re-indexing a worker's file).
   */
  actorAgentId?: string | null;
  /**
   * Move the document to this key, on every chunk, in the same transaction.
   * Without content fields it is a pure move. Id, posteriors, access counters
   * and author are untouched.
   */
  newKey?: string;
  /** Optional UTF-8 byte ceiling on the resulting content (used for extension callers). */
  maxContentBytes?: number;
}

export interface MemoryEditResult {
  memory: AgentMemory;
  changed: boolean;
  previousVersion: number;
  version: number;
  contentHash: string;
}

export interface MemoryListOptions {
  scope?: "agent" | "swarm" | "all";
  limit?: number;
  offset?: number;
  isLead?: boolean;
  ownerAgentId?: string;
  source?: AgentMemorySource;
  sourcePath?: string;
  /** Keep only memories whose `key` starts with this string. */
  keyPrefix?: string;
}

export interface MemoryStats {
  total: number;
  bySource: Record<string, number>;
  byScope: Record<string, number>;
  withEmbeddings: number;
  expired: number;
}

export interface MemoryHealth {
  sqliteVec: {
    extensionLoaded: boolean;
    tableExists: boolean;
    initialized: boolean;
    vectorDimensions: number;
    distanceMetric: "cosine";
    schema: string | null;
    lastPopulate: MemoryVecPopulateStats | null;
  };
  counts: {
    total: number;
    withEmbedding: number;
    validEmbedding: number;
    invalidEmbedding: number;
    searchable: number;
    memoryVec: number;
    missingFromVec: number;
    extraInVec: number;
  };
  retrievalMode: "vec" | "fallback";
  reasons: string[];
}

export interface MemoryVecPopulateStats {
  attempted: number;
  inserted: number;
  skippedInvalidDimensions: number;
  failed: number;
  beforeCount: number;
  afterCount: number;
}

export interface RerankOptions {
  limit: number;
  now?: Date;
}
