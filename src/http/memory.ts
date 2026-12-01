import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { getAgentById, getTaskById } from "../be/db";
import { withLoopPath } from "../be/event-loop-lag";
import { getEmbeddingProvider, getMemoryStore } from "../be/memory";
import { canReadMemory } from "../be/memory/access";
import { CANDIDATE_SET_MULTIPLIER } from "../be/memory/constants";
import { attachDemotionEvidence } from "../be/memory/demotion-evidence";
import { listEdgesForAgent } from "../be/memory/edges-store";
import { expandCandidatesWithGraph } from "../be/memory/graph-expansion";
import { indexMemoryContent } from "../be/memory/index-content";
import {
  checkChunkIntegrity,
  estimateTokens,
  getMemoryChunks,
  getPosteriorsByIds,
  listMemoryKeys,
  MEMORY_KEYS_DEFAULT_PREFIX,
  MEMORY_KEYS_MAX_LIMIT,
  posteriorMean,
} from "../be/memory/key-browser";
import { MemoryKeyError } from "../be/memory/key-guard";
import { MEMORY_KEY_MAX_LENGTH } from "../be/memory/key-paths";
import { refreshLinks } from "../be/memory/link-resolver";
import { getLinksForMemory, type MemoryLinksResult } from "../be/memory/links-store";
import {
  mayAdministerMemoryVisibility,
  mayPublishSharedMemory,
  memoryProjectVisibilityEnabled,
  memoryVisible,
  projectMemoryVisibility,
  resolveMemoryProjectContext,
} from "../be/memory/project-visibility";
import {
  MemoryVisibilityError,
  MemoryWriteVisibilitySchema,
  resolveMemoryWriteVisibility,
} from "../be/memory/project-write";
import {
  dedupeMemoryDocumentIds,
  recordMemoryAccesses,
  recordRetrievals,
} from "../be/memory/raters/retrieval";
import { applyRating, ExplicitSelfDuplicateError } from "../be/memory/raters/store";
import {
  RATING_MODEL_MAX_LENGTH,
  type RatingEvent,
  REFERENCES_SOURCE_MAX_LENGTH,
  sanitizeReferencesSource,
} from "../be/memory/raters/types";
import { rerank } from "../be/memory/reranker";
import { getRetrievalsForAgent, hasRetrievalForTask } from "../be/memory/retrieval-store";
import { dropReviewTaskCompletions, isReviewTaskId } from "../be/memory/review-recall-filter";
import { searchMemoryCandidates } from "../be/memory/search-candidates";
import { getUsefulnessStats } from "../be/memory/usefulness-stats";
import { getStorage } from "../be/storage";
import { workerWritesRestricted } from "../be/worker-write-restriction";
import { shouldPersistAutomaticTaskMemory } from "../memory/automatic-task-gate";
import { buildRecallQuery } from "../memory/recall-query";
import { memoryRelevance, SIMILARITY_THRESHOLD } from "../prompts/memories";
import { can, type RbacPrincipal } from "../rbac";
import {
  AgentMemorySchema,
  AgentMemoryScopeSchema,
  AgentMemorySourceSchema,
  MemoryProjectIdSchema,
} from "../types";
import { getRequestAuth } from "../utils/request-auth-context";
import { scrubSecrets } from "../utils/secret-scrubber";
import {
  agentFirstPrincipal,
  rejectGuest,
  requestPrincipal,
  writePrincipal,
} from "./request-principal";
import { bodyTask, route } from "./route-def";
import { jsonError, parseQueryParams } from "./utils";

// ─── Response Schemas ────────────────────────────────────────────────────────

// Mirrors `MemoryRetrievalSource` (src/be/memory/types.ts) — the arm that
// surfaced a search candidate. Shared by the search and list result shapes.
const MemoryRetrievalSourceSchema = z.enum(["vec", "fts", "hybrid", "fallback", "graph"]);

// ─── Route Definitions ───────────────────────────────────────────────────────

// Shared shape across the three 202 sends: (1) automatic-task-memory skip,
// (2) single-chunk re-index of an existing sourcePath, (3) fresh batch queue.
const IndexMemoryResponseSchema = z.object({
  queued: z.boolean(),
  memoryIds: z.array(z.string()),
  skipped: z.string().optional(),
  edited: z.boolean().optional(),
});

const indexMemory = route({
  method: "post",
  path: "/api/memory/index",
  pattern: ["api", "memory", "index"],
  session: bodyTask("sourceTaskId"),
  summary: "Ingest content into memory system (async embedding)",
  tags: ["Memory"],
  // The gate only bites when the key that lands on the rows (here, `sourcePath`) sits under a
  // lead-only /longterm root; every other ingest passes straight through.
  rbac: { permission: "memory.write.consolidated" },
  body: z.object({
    agentId: z.string().optional(),
    content: z.string().min(1),
    name: z.string().min(1),
    scope: AgentMemoryScopeSchema,
    visibility: MemoryWriteVisibilitySchema.optional(),
    source: AgentMemorySourceSchema,
    sourceTaskId: z.string().uuid().optional(),
    sourcePath: z.string().optional(),
    tags: z.array(z.string()).optional(),
    persistMemory: z.boolean().optional(),
    contextKey: z.string().optional(),
  }),
  responses: {
    202: { description: "Content queued for embedding", schema: IndexMemoryResponseSchema },
    400: {
      description:
        "Validation error, disabled project visibility, or a sourcePath under /longterm that is not an allowed memory key",
    },
    403: {
      description: "Caller may not use the requested task, memory visibility, owner or sourcePath",
    },
  },
});

const MemorySearchResultItemSchema = z.object({
  id: z.string(),
  name: z.string(),
  content: z.string(),
  similarity: z.number(),
  rawSimilarity: z.number().optional(),
  compositeScore: z.number().optional(),
  retrievalSource: MemoryRetrievalSourceSchema.optional(),
  source: AgentMemorySourceSchema,
  scope: AgentMemoryScopeSchema,
  tags: z.array(z.string()),
  accessCount: z.number(),
  summary: z.string().nullable().optional(),
  createdAt: z.string().optional(),
});

const searchMemory = route({
  method: "post",
  path: "/api/memory/search",
  pattern: ["api", "memory", "search"],
  summary: "Search memories by natural language query",
  tags: ["Memory"],
  auth: { apiKey: true, agentId: true },
  body: z.object({
    query: z.string().min(1),
    intent: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Why you are searching. Required for agent recall-edge tracking; omit for UI browse/search calls.",
      ),
    limit: z.number().int().min(1).max(20).default(5),
    scope: z.enum(["agent", "swarm", "all"]).default("all"),
    source: z.enum(["manual", "file_index", "session_summary", "task_completion"]).optional(),
    keyPrefix: z
      .string()
      .min(1)
      .max(MEMORY_KEY_MAX_LENGTH)
      .optional()
      .describe(
        "Only return memories whose key starts with this text (literal, case-sensitive), for example '/longterm/facts/'.",
      ),
  }),
  responses: {
    200: {
      description: "Search results",
      schema: z.object({ results: z.array(MemorySearchResultItemSchema) }),
    },
    400: { description: "Missing query or agent ID" },
    500: { description: "Memory search failed (never sent as an empty result list)" },
  },
  rbac: { ungated: "worker-only: needs X-Agent-ID, which a user token cannot send" },
});

// Mirrors `MemoryEditResult` (src/be/memory/types.ts) — `store.edit()`'s
// return value, sent verbatim.
const MemoryEditResultSchema = z.object({
  memory: AgentMemorySchema,
  changed: z.boolean(),
  previousVersion: z.number(),
  version: z.number(),
  contentHash: z.string(),
});

const editMemory = route({
  method: "post",
  path: "/api/memory/edit",
  pattern: ["api", "memory", "edit"],
  summary:
    "Edit a single memory in place while preserving its ID and usefulness posterior. Modes: 'replace' overwrites entire content; 'exact' performs surgical find-and-replace of oldString→newString (fails if missing or ambiguous)",
  tags: ["Memory"],
  auth: { apiKey: true, agentId: true },
  rbac: { permission: "memory.edit.any" },
  body: z.object({
    memoryId: z.string().uuid().optional(),
    key: z.string().min(1).optional(),
    scope: AgentMemoryScopeSchema.optional(),
    mode: z.enum(["replace", "exact"]).default("replace"),
    content: z.string().min(1).optional(),
    oldString: z.string().min(1).optional(),
    newString: z.string().optional(),
    intent: z.string().min(1),
    expectedVersion: z.number().int().min(1).optional(),
  }),
  responses: {
    200: { description: "Memory edited", schema: MemoryEditResultSchema },
    400: { description: "Validation error" },
    403: { description: "Permission denied: requires memory owner or lead" },
    404: { description: "Memory not found" },
    409: { description: "Version conflict" },
  },
});

const reEmbedMemory = route({
  method: "post",
  path: "/api/memory/re-embed",
  pattern: ["api", "memory", "re-embed"],
  summary: "Re-embed all memories using the current embedding provider",
  tags: ["Memory"],
  auth: { apiKey: true },
  rbac: { permission: "memory.reembed" },
  body: z.object({
    agentId: z
      .string()
      .uuid()
      .optional()
      .describe("Re-embed only this agent's memories. Omit for all."),
    batchSize: z.number().int().min(1).max(100).default(20).describe("Memories per batch"),
  }),
  responses: {
    202: {
      description: "Re-embedding started",
      schema: z.object({ started: z.boolean(), totalMemories: z.number() }),
    },
  },
});

// Shared result item across both listMemory branches: the semantic-search
// branch (query set) populates similarity/rawSimilarity/compositeScore/
// retrievalSource; the plain-list branch (query empty) omits them.
const MemoryListResultItemSchema = z.object({
  id: z.string(),
  name: z.string(),
  content: z.string(),
  agentId: z.string().nullable(),
  scope: AgentMemoryScopeSchema,
  source: AgentMemorySourceSchema,
  similarity: z.number().optional(),
  rawSimilarity: z.number().optional(),
  compositeScore: z.number().optional(),
  retrievalSource: MemoryRetrievalSourceSchema.optional(),
  createdAt: z.string(),
  accessedAt: z.string(),
  accessCount: z.number(),
  expiresAt: z.string().nullable(),
  embeddingModel: z.string().nullable(),
  sourceTaskId: z.string().nullable(),
  sourcePath: z.string().nullable(),
  chunkIndex: z.number(),
  totalChunks: z.number(),
  tags: z.array(z.string()),
  key: z.string().nullable(),
  updatedAt: z.string().nullable(),
  rating: z.number().describe("Usefulness posterior mean alpha / (alpha + beta); 0.5 = no signal"),
});

const listMemory = route({
  method: "post",
  path: "/api/memory/list",
  pattern: ["api", "memory", "list"],
  summary: "List or semantically search memories (debug/admin)",
  description:
    "The operator key, a user, and the lead see every agent's memories. Any other agent (an `aseph_` session token, or the shared key with `X-Agent-ID`) sees only its own memories and swarm-scope memories.",
  tags: ["Memory"],
  auth: { apiKey: true },
  rbac: {
    ungated:
      "read-only listing; the handler narrows an agent principal to its own and swarm-scope rows",
  },
  body: z.object({
    query: z
      .string()
      .optional()
      .describe(
        "Natural-language query. If present, runs semantic search; otherwise lists by recency.",
      ),
    agentId: z.string().optional().describe("Filter to a single agent. Omit for all."),
    scope: z.enum(["agent", "swarm", "all"]).default("all"),
    source: AgentMemorySourceSchema.optional(),
    sourcePath: z
      .string()
      .optional()
      .describe(
        "Substring match against sourcePath (case-insensitive). Useful for file_index memories.",
      ),
    limit: z.number().int().min(1).max(100).default(20),
    offset: z.number().int().min(0).default(0),
  }),
  responses: {
    200: {
      description: "Memory list / search results",
      schema: z.object({
        results: z.array(MemoryListResultItemSchema),
        total: z.number(),
        limit: z.number(),
        offset: z.number(),
        mode: z.enum(["semantic", "list"]),
      }),
    },
    400: { description: "Validation error" },
  },
});

// Mirrors `MemoryKeySummary` (src/be/memory/key-browser.ts).
const MemoryKeySummarySchema = z.object({
  key: z.string(),
  scope: AgentMemoryScopeSchema,
  agentId: z.string().nullable(),
  memoryId: z.string(),
  name: z.string(),
  source: AgentMemorySourceSchema,
  chunkRows: z.number(),
  totalChunks: z.number(),
  complete: z.boolean(),
  chars: z.number(),
  estTokens: z.number(),
  accessCount: z.number(),
  lastAccessedAt: z.string().nullable(),
  rating: z.number(),
  alpha: z.number(),
  beta: z.number(),
  usefulRatings: z.number(),
  notUsefulRatings: z.number(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const listMemoryKeysRoute = route({
  method: "get",
  path: "/api/memory/keys",
  pattern: ["api", "memory", "keys"],
  summary:
    "One aggregate row per keyed memory under a key prefix: chunks, usage, rating, estimated tokens (debug/admin)",
  description:
    "The operator key, a user, and the lead see every agent's memories. Any other agent sees only its own memories and swarm-scope memories.",
  tags: ["Memory"],
  auth: { apiKey: true },
  query: z.object({
    prefix: z
      .string()
      .min(1)
      .max(MEMORY_KEY_MAX_LENGTH)
      .default(MEMORY_KEYS_DEFAULT_PREFIX)
      .describe("Literal, case-sensitive key prefix (default '/longterm/')."),
    limit: z.coerce.number().int().min(1).max(MEMORY_KEYS_MAX_LIMIT).default(MEMORY_KEYS_MAX_LIMIT),
  }),
  responses: {
    200: {
      description:
        "Keyed memories grouped by key, scope, owner, and visibility. Access counts and ratings aggregate over the chunks.",
      schema: z.object({
        prefix: z.string(),
        keys: z.array(MemoryKeySummarySchema),
        truncated: z.boolean(),
      }),
    },
    400: { description: "Validation error" },
  },
});

const MemoryChunkSchema = z.object({
  id: z.string(),
  agentId: z.string().nullable(),
  scope: AgentMemoryScopeSchema,
  key: z.string().nullable(),
  name: z.string(),
  content: z.string(),
  source: AgentMemorySourceSchema,
  sourceTaskId: z.string().nullable(),
  sourcePath: z.string().nullable(),
  chunkIndex: z.number(),
  totalChunks: z.number(),
  tags: z.array(z.string()),
  createdAt: z.string(),
  updatedAt: z.string().nullable(),
  accessedAt: z.string(),
  expiresAt: z.string().nullable(),
  accessCount: z.number(),
  embeddingModel: z.string().nullable(),
  rating: z.number(),
  alpha: z.number(),
  beta: z.number(),
  version: z.number(),
  estTokens: z.number(),
});

const getMemoryChunksRoute = route({
  method: "get",
  path: "/api/memory/chunks",
  pattern: ["api", "memory", "chunks"],
  summary:
    "Every chunk row of one memory in chunkIndex order, with a chunk-integrity check (debug/admin). Does not count as an access",
  description:
    "Visibility matches the memory list: an agent other than the lead gets 404 for another agent's agent-scope memory.",
  tags: ["Memory"],
  auth: { apiKey: true },
  query: z
    .object({
      memoryId: z.string().uuid().optional().describe("Any chunk row of the memory."),
      key: z.string().min(1).max(MEMORY_KEY_MAX_LENGTH).optional(),
      scope: AgentMemoryScopeSchema.optional(),
      agentId: z
        .string()
        .optional()
        .describe("Owner agent id; pass an empty string for rows without one."),
    })
    .refine((q) => q.memoryId || q.key, { message: "memoryId or key required" }),
  responses: {
    200: {
      description: "Chunk rows and integrity findings",
      schema: z.object({
        key: z.string().nullable(),
        scope: AgentMemoryScopeSchema,
        agentId: z.string().nullable(),
        chunks: z.array(MemoryChunkSchema),
        estTokens: z.number(),
        integrity: z.object({
          ok: z.boolean(),
          expectedChunks: z.number(),
          presentIndexes: z.array(z.number()),
          missingIndexes: z.array(z.number()),
          duplicateIndexes: z.array(z.number()),
          conflictingTotals: z.array(z.number()),
          outOfRangeIds: z.array(z.string()),
          issues: z.array(z.string()),
        }),
      }),
    },
    400: { description: "Validation error" },
    404: { description: "Memory not found" },
  },
});

// Mirrors `MemoryVecPopulateStats` (src/be/memory/types.ts).
const MemoryVecPopulateStatsSchema = z.object({
  attempted: z.number(),
  inserted: z.number(),
  skippedInvalidDimensions: z.number(),
  failed: z.number(),
  beforeCount: z.number(),
  afterCount: z.number(),
});

// Mirrors `MemoryHealth` (src/be/memory/types.ts) — `store.getHealth()`'s
// return value, sent verbatim.
const MemoryHealthSchema = z.object({
  sqliteVec: z.object({
    extensionLoaded: z.boolean(),
    tableExists: z.boolean(),
    initialized: z.boolean(),
    vectorDimensions: z.number(),
    distanceMetric: z.literal("cosine"),
    schema: z.string().nullable(),
    lastPopulate: MemoryVecPopulateStatsSchema.nullable(),
  }),
  counts: z.object({
    total: z.number(),
    withEmbedding: z.number(),
    validEmbedding: z.number(),
    invalidEmbedding: z.number(),
    searchable: z.number(),
    memoryVec: z.number(),
    missingFromVec: z.number(),
    extraInVec: z.number(),
  }),
  retrievalMode: z.enum(["vec", "fallback"]),
  reasons: z.array(z.string()),
});

const memoryHealth = route({
  method: "get",
  path: "/api/memory/health",
  pattern: ["api", "memory", "health"],
  summary: "Report memory vector index health and retrieval mode",
  tags: ["Memory"],
  auth: { apiKey: true },
  responses: {
    200: { description: "Memory vector index health", schema: MemoryHealthSchema },
    403: { description: "Swarm-wide health is restricted in project visibility mode" },
  },
});

// Windowed usefulness analytics — sibling of the cheap /health probe.
// Reads memory_retrieval + memory_rating + agent_memory posteriors; plan:
// thoughts/taras/plans/2026-07-02-memory-retrieval-v2-graph-and-measurement.md Phase 1.
// Mirrors `UsefulnessStats` and its nested shapes (src/be/memory/usefulness-stats.ts)
// — `getUsefulnessStats()`'s return value, sent verbatim.
const UsefulnessStatsSchema = z.object({
  windowDays: z.number(),
  threshold: z.number(),
  cutoff: z.string(),
  volume: z.object({
    retrievals: z.number(),
    distinctMemories: z.number(),
    retrievalGroups: z.number(),
    byEventType: z.object({ search: z.number(), get: z.number() }),
  }),
  byArm: z.array(
    z.object({
      retrievalSource: z.string().nullable(),
      retrievals: z.number(),
      distinctMemories: z.number(),
      citedRetrievals: z.number(),
      citationRate: z.number(),
    }),
  ),
  citationBySource: z.array(
    z.object({
      source: z.string(),
      ratings: z.number(),
      positive: z.number(),
      citationRate: z.number(),
      avgSignal: z.number(),
    }),
  ),
  posterior: z.object({
    totalMemories: z.number(),
    movedFromPrior: z.number(),
    avgPosteriorMean: z.number().nullable(),
    avgPosteriorMeanMoved: z.number().nullable(),
    aboveThreshold: z.number(),
  }),
  sanity: z.object({
    totalRetrievalRows: z.number(),
    totalRatingRows: z.number(),
    ratingsBySource: z.array(z.object({ source: z.string(), count: z.number() })),
  }),
});

const memoryUsefulness = route({
  method: "get",
  path: "/api/memory/usefulness",
  pattern: ["api", "memory", "usefulness"],
  summary:
    "Windowed memory usefulness analytics: retrieval volume, per-arm breakdown, citation rate per source, posterior movement",
  tags: ["Memory"],
  auth: { apiKey: true },
  query: z.object({
    days: z.coerce
      .number()
      .int()
      .min(1)
      .max(365)
      .default(30)
      .describe("Analysis window in days (default 30)"),
    threshold: z.coerce
      .number()
      .min(0)
      .max(1)
      .default(0.6)
      .describe("Posterior-mean threshold for the aboveThreshold count (default 0.6)"),
  }),
  responses: {
    200: { description: "Usefulness stats for the window", schema: UsefulnessStatsSchema },
    403: { description: "Swarm-wide usefulness is restricted in project visibility mode" },
    400: { description: "Validation error" },
  },
});

const deleteMemoryById = route({
  method: "delete",
  path: "/api/memory/{id}",
  pattern: ["api", "memory", null],
  summary: "Delete a single memory by ID (debug/admin)",
  description:
    "The operator key and users may delete any memory. The lead may delete its own memories and swarm-scope memories. Any other agent may delete only its own agent-scope memories.",
  tags: ["Memory"],
  auth: { apiKey: true },
  rbac: { permission: "memory.delete.any" },
  params: z.object({ id: z.string().uuid() }),
  responses: {
    200: { description: "Memory deleted", schema: z.object({ deleted: z.boolean() }) },
    403: { description: "Caller may not delete this memory" },
    404: { description: "Memory not found" },
  },
});

const classifyMemoryVisibility = route({
  method: "post",
  path: "/api/memory/{id}/visibility",
  pattern: ["api", "memory", null, "visibility"],
  operationId: "memory_classifyVisibility",
  summary: "Classify a memory document's visibility",
  description:
    "Apply visibility to the memory and any chunks with the same document key. Operators can classify legacy records before enabling project memory visibility.",
  tags: ["Memory"],
  auth: { apiKey: true },
  rbac: { permission: "memory.visibility.admin" },
  params: z.object({ id: z.string().uuid() }),
  body: z.discriminatedUnion("visibility", [
    z.object({ visibility: z.literal("shared") }),
    z.object({ visibility: z.literal("project"), projectId: MemoryProjectIdSchema }),
  ]),
  responses: {
    200: { description: "Memory classified", schema: z.object({ classified: z.literal(true) }) },
    400: { description: "Validation error" },
    403: { description: "Caller may not classify memory visibility" },
    404: { description: "Memory not found" },
    409: { description: "A document with this key already exists in the target visibility" },
  },
});

// Mirrors `LinkType` / `TargetKind` (src/be/memory/link-resolver.ts).
const LinkTypeSchema = z.enum([
  "wikilink",
  "sequel",
  "agent-fs-file",
  "agent-ui",
  "pr",
  "external-source",
]);
const TargetKindSchema = z.enum(["memory", "agent-fs-file", "agent-ui", "pr", "external-source"]);

// Mirrors `LinkedMemoryRef` (src/be/memory/links-store.ts).
const LinkedMemoryRefSchema = z.object({
  id: z.string(),
  name: z.string(),
  scope: z.string(),
});

// Mirrors `MemoryLinkView` (src/be/memory/links-store.ts).
const MemoryLinkViewSchema = z.object({
  id: z.string(),
  linkType: LinkTypeSchema,
  targetKind: TargetKindSchema,
  targetId: z.string(),
  strength: z.number(),
  resolver: z.string(),
  sourceText: z.string().nullable(),
  createdAt: z.string(),
  resolved: z.boolean(),
  target: LinkedMemoryRefSchema.optional(),
});

// Mirrors `MemoryBacklinkView` (src/be/memory/links-store.ts).
const MemoryBacklinkViewSchema = z.object({
  id: z.string(),
  linkType: LinkTypeSchema,
  strength: z.number(),
  sourceText: z.string().nullable(),
  createdAt: z.string(),
  from: LinkedMemoryRefSchema,
});

const getMemoryById = route({
  method: "get",
  path: "/api/memory/{id}",
  pattern: ["api", "memory", null],
  summary: "Get a single memory by ID",
  tags: ["Memory"],
  auth: { apiKey: true, agentId: true },
  params: z.object({ id: z.string().uuid() }),
  query: z.object({
    intent: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Why you are retrieving this memory. Required for agent recall-edge tracking; omit for UI browse calls.",
      ),
  }),
  responses: {
    200: {
      description:
        "Memory details, plus `links` (outgoing memory_link rows; memory-kind targets carry `resolved` + ACL-filtered `target` metadata) and `backlinks` (inbound links from other memories, ACL-filtered)",
      schema: z.object({
        memory: AgentMemorySchema,
        links: z.array(MemoryLinkViewSchema),
        backlinks: z.array(MemoryBacklinkViewSchema),
      }),
    },
    404: { description: "Memory not found" },
  },
});

// Memory rater v1.5 — worker-facing rating endpoints. Plan:
// thoughts/taras/plans/2026-05-05-memory-rater-v1.5/step-3.md
//
// `source` is restricted to `llm` and `explicit-self` at the HTTP boundary —
// `implicit-citation` runs in-process server-side via applyRating directly
// and must never arrive over HTTP (defence against worker spoofing).
// `referencesSource` (step-6 §4) — Q2 free-form contract: ≤512 chars,
// control-char strip, NUL byte rejection. Convention `<source>:<identifier>`
// (e.g. github:owner/repo#N, linear:KEY-N, customer:<slug>) is documented
// only in the OpenAPI description — server does NOT validate prefixes and
// does NOT enforce a closed enum. The transform throws via `z.NEVER` when
// sanitization rejects the input so the request fails with a clear 400.
const ReferencesSourceSchema = z
  .string()
  .min(1)
  .max(REFERENCES_SOURCE_MAX_LENGTH)
  .transform((value, ctx) => {
    const cleaned = sanitizeReferencesSource(value);
    if (cleaned === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "referencesSource must not contain NUL bytes or strip to empty",
      });
      return z.NEVER;
    }
    return cleaned;
  })
  .describe(
    'Optional external source ID this memory references. Free-form string, convention "<source>:<identifier>" (e.g. "github:owner/repo#N", "linear:KEY-N", "customer:<slug>", "slack:<channel>:<ts>", "agentmail:<thread-id>"). Pick any prefix that fits — no closed enum. When present, an edge from this memory to the external source is created/updated.',
  );

const RateEventSchema = z.object({
  memoryId: z.string().min(1),
  signal: z.number().min(-1).max(1),
  weight: z.number().min(0).max(1),
  source: z.enum(["llm", "explicit-self"]),
  reasoning: z.string().max(500).optional(),
  taskId: z.string().uuid().optional(),
  referencesSource: ReferencesSourceSchema.optional(),
  model: z
    .string()
    .trim()
    .min(1)
    .max(RATING_MODEL_MAX_LENGTH)
    .optional()
    .describe(
      'Optional. Model that produced an `llm` rating, as "<provider>/<model-id>" (e.g. "openrouter/deepseek/deepseek-v4.1-flash"). Stored in memory_rating.model for `llm` events and ignored for `explicit-self`.',
    ),
});

const rateMemory = route({
  method: "post",
  path: "/api/memory/rate",
  pattern: ["api", "memory", "rate"],
  session: { none: "worker-only: it needs X-Agent-ID, which a user token cannot send" },
  summary: "Submit RatingEvents to update memory usefulness posteriors",
  tags: ["Memory"],
  auth: { apiKey: true, agentId: true },
  body: z.object({
    events: z.array(RateEventSchema).min(1).max(50),
  }),
  responses: {
    200: {
      description: "Ratings applied; per-event rejections returned in body",
      schema: z.object({
        applied: z.number(),
        rejected: z.array(z.object({ memoryId: z.string(), reason: z.string() })),
      }),
    },
    400: { description: "Validation error or explicit-self R6 spam-guard rejection" },
    404: { description: "Memory not found in project context" },
    409: { description: "Duplicate explicit-self rating for (taskId, memoryId)" },
  },
  rbac: { ungated: "worker-only: needs X-Agent-ID, which a user token cannot send" },
});

// Mirrors `RetrievalListRow` (src/be/memory/retrieval-store.ts).
const RetrievalListRowSchema = z.object({
  id: z.string(),
  name: z.string(),
  content: z.string(),
  scope: z.string(),
  source: z.string(),
  scheduleId: z.string().nullable(),
  similarity: z.number().nullable(),
  retrievalSource: z.string().nullable(),
  retrievedAt: z.string(),
});

const getRetrievals = route({
  method: "get",
  path: "/api/memory/retrievals",
  pattern: ["api", "memory", "retrievals"],
  summary: "List memories retrieved for a task or session (rater input)",
  tags: ["Memory"],
  auth: { apiKey: true, agentId: true },
  query: z
    .object({
      taskId: z.string().uuid().optional(),
      sessionId: z.string().optional(),
    })
    .refine((q) => q.taskId || q.sessionId, {
      message: "taskId or sessionId required",
    }),
  responses: {
    200: {
      description: "Retrieval rows joined with agent_memory",
      schema: z.object({ results: z.array(RetrievalListRowSchema) }),
    },
    400: { description: "Missing taskId/sessionId or X-Agent-ID" },
  },
});

// Memory rater v1.5 step-6 — the edges-list endpoint that powers the
// homepage demo ("this memory references PR #377"). Auth by X-Agent-ID +
// Bearer with defence-in-depth: the joined `agent_memory` row must either
// be swarm-scope or owned by the requesting agent. Plan §7.
// Mirrors `MemoryEdgeRow` (src/be/memory/edges-store.ts).
const MemoryEdgeRowSchema = z.object({
  to: z.string(),
  type: z.literal("references-source"),
  alpha: z.number(),
  beta: z.number(),
  usefulness: z.number(),
  createdAt: z.string(),
});

const getMemoryEdges = route({
  method: "get",
  path: "/api/memory/edges",
  pattern: ["api", "memory", "edges"],
  summary: "List references-source edges for a memory",
  tags: ["Memory"],
  auth: { apiKey: true, agentId: true },
  query: z.object({
    memoryId: z.string().min(1),
  }),
  responses: {
    200: {
      description: "Edges with computed usefulness scores",
      schema: z.object({ edges: z.array(MemoryEdgeRowSchema) }),
    },
    400: { description: "Missing memoryId or X-Agent-ID" },
  },
});

// ─── Handler ─────────────────────────────────────────────────────────────────

/**
 * Who is calling, in the terms `can()` takes, for the key gate on ingestion. A bound identity (an
 * `aseph_` session token) is honoured as is; otherwise the self-declared X-Agent-ID, the trust model
 * `ensureCatalogWriter` and `ensureConfigAdmin` use. A request with neither is the shared key alone
 * (operator), and `memory.write.consolidated` is lead-only, so it cannot reach the lead-only roots.
 */
async function ingestPrincipal(
  req: IncomingMessage,
  agentIdHeader: string | undefined,
): Promise<RbacPrincipal> {
  return agentFirstPrincipal(req, agentIdHeader, { unauthenticatedFallback: "anonymous-agent" });
}

async function memoryProjectPrincipal(req: IncomingMessage, agentId: string | undefined) {
  const auth = getRequestAuth(req);
  return auth?.page ? writePrincipal(auth, agentId) : ingestPrincipal(req, agentId);
}

function memoryTaskHeader(req: IncomingMessage): string | undefined {
  const header = req.headers["x-source-task-id"];
  return Array.isArray(header) ? header[0] : header;
}

async function resolveHttpMemoryProject(
  req: IncomingMessage,
  agentId: string | undefined,
  taskId = memoryTaskHeader(req),
) {
  if (!memoryProjectVisibilityEnabled()) return undefined;
  return resolveMemoryProjectContext(
    await memoryProjectPrincipal(req, agentId),
    getRequestAuth(req),
    taskId,
  );
}

/** Whose rows a memory list may show. `seesAll` lifts the own-or-swarm filter. */
async function memoryListViewer(req: IncomingMessage, agentId: string | undefined) {
  const projectMode = memoryProjectVisibilityEnabled();
  const principal = projectMode
    ? await memoryProjectPrincipal(req, agentId)
    : await ingestPrincipal(req, agentId);
  const project = projectMode
    ? await resolveMemoryProjectContext(principal, getRequestAuth(req), memoryTaskHeader(req))
    : undefined;
  return {
    agentId: principal.kind === "agent" ? principal.agentId : "",
    seesAll: can({ principal, verb: "memory.read.any", source: "http" }).allow,
    allowedVisibilities: project?.allowedVisibilities,
  };
}

export async function handleMemory(
  req: IncomingMessage,
  res: ServerResponse,
  pathSegments: string[],
  callerAgentId: string | undefined,
): Promise<boolean> {
  // Page memory operations use the owner's scope. Authentication and audit retain the signed viewer.
  const myAgentId = getRequestAuth(req)?.page?.executionAgentId ?? callerAgentId;
  if (pathSegments[0] === "api" && pathSegments[1] === "memory" && rejectGuest(req, res)) {
    return true;
  }
  if (indexMemory.match(req.method, pathSegments)) {
    const parsed = await indexMemory.parse(req, res, pathSegments, new URLSearchParams());
    if (!parsed) return true;

    const {
      agentId,
      content,
      name,
      scope,
      source,
      sourceTaskId: bodyTaskId,
      sourcePath,
      tags,
      persistMemory,
      visibility: requestedVisibility,
      contextKey,
    } = parsed.body;
    if (requestedVisibility === "shared" && scope === "agent") {
      jsonError(res, "Shared visibility requires swarm scope", 400);
      return true;
    }
    const auth = getRequestAuth(req);
    const projectVisibilityEnabled = memoryProjectVisibilityEnabled();
    const headerTaskId = projectVisibilityEnabled ? memoryTaskHeader(req) : undefined;
    if (headerTaskId && bodyTaskId && headerTaskId !== bodyTaskId) {
      jsonError(res, "The memory source task must match X-Source-Task-ID", 403);
      return true;
    }

    let visibility: string | null | undefined;
    let sourceTaskId = bodyTaskId;
    if (projectVisibilityEnabled || requestedVisibility) {
      try {
        ({ visibility, taskId: sourceTaskId } = await resolveMemoryWriteVisibility({
          principal: await memoryProjectPrincipal(req, myAgentId),
          auth,
          taskId: headerTaskId ?? bodyTaskId,
          visibility: requestedVisibility,
          allowFinishedTask: source === "session_summary" && scope === "agent",
          source: "http",
        }));
      } catch (err) {
        if (!(err instanceof MemoryVisibilityError)) throw err;
        jsonError(res, err.message, err.status);
        return true;
      }
    }
    const memoryAgentId =
      agentId ?? (scope === "agent" || visibility?.startsWith("project:") ? myAgentId : undefined);
    // Set only when RESTRICT_WORKER_WRITES is on. The default mode resolves the writer as before.
    let restrictedWriter: RbacPrincipal | undefined;
    if (workerWritesRestricted()) {
      // Every agent caller is judged, also a worker that sends the shared key with its agent id.
      // A page write keeps its signed execution agent, as for other memory operations.
      restrictedWriter = auth?.page
        ? await ingestPrincipal(req, myAgentId)
        : await writePrincipal(auth, callerAgentId, "anonymous-agent");
      // Ask `can()` only when a refusal is possible: it audits every call, and indexing is a hot path.
      const needsOwnerCheck =
        restrictedWriter.kind === "guest" ||
        (restrictedWriter.kind === "agent" &&
          memoryAgentId !== undefined &&
          memoryAgentId !== restrictedWriter.agentId);
      if (
        needsOwnerCheck &&
        !can({
          principal: restrictedWriter,
          verb: "memory.index",
          resource: { kind: "owned", ownerAgentId: memoryAgentId, scope },
          source: "http",
        }).allow
      ) {
        jsonError(res, "A memory can be written only as the calling agent", 403);
        return true;
      }
    } else if (
      // An agent-bound token writes its own memory. Another agent's needs a lead.
      auth?.kind === "agent" &&
      memoryAgentId !== undefined &&
      memoryAgentId !== auth.agentId &&
      !can({
        principal: await ingestPrincipal(req, myAgentId),
        verb: "memory.edit.any",
        resource: { kind: "owned", ownerAgentId: memoryAgentId },
        source: "http",
      }).allow
    ) {
      jsonError(res, "An agent token can index memory only for its own agent", 403);
      return true;
    }

    if (source === "session_summary" && sourceTaskId) {
      const sourceTask = await getTaskById(sourceTaskId);
      if (sourceTask && !shouldPersistAutomaticTaskMemory(sourceTask, persistMemory)) {
        indexMemory.respond(res, 202, {
          queued: false,
          memoryIds: [],
          skipped: "automatic_task_memory_disabled",
        });
        return true;
      }
    }

    // Derive contextKey from body or X-Context-Key header
    const headerContextKey = req.headers["x-context-key"];
    const resolvedContextKey =
      contextKey ??
      (Array.isArray(headerContextKey) ? headerContextKey[0] : headerContextKey) ??
      undefined;

    let result: Awaited<ReturnType<typeof indexMemoryContent>>;
    try {
      result = await indexMemoryContent({
        agentId: memoryAgentId,
        content,
        name,
        scope,
        source,
        sourceTaskId,
        sourcePath,
        tags,
        visibility,
        contextKey: resolvedContextKey,
        // The caller, not the memory's owner (`agentId` in the body can name another agent).
        writer: {
          principal: restrictedWriter ?? (await ingestPrincipal(req, myAgentId)),
          source: "http",
        },
      });
    } catch (err) {
      // sourcePath doubles as the key, so it is held to the same checks as memory-store's `key`.
      if (err instanceof MemoryKeyError) {
        jsonError(res, err.message, err.reason === "forbidden" ? 403 : 400);
        return true;
      }
      throw err;
    }

    const { queued, memoryIds, edited } = result;
    indexMemory.respond(res, 202, {
      queued,
      memoryIds,
      ...(edited !== undefined ? { edited } : {}),
    });
    return true;
  }

  if (searchMemory.match(req.method, pathSegments)) {
    if (!myAgentId) {
      jsonError(res, "Missing required fields: query, X-Agent-ID header", 400);
      return true;
    }

    const parsed = await searchMemory.parse(req, res, pathSegments, new URLSearchParams());
    if (!parsed) return true;

    const { query: originalQuery, intent, limit, scope, source, keyPrefix } = parsed.body;
    const consumptionHeader = req.headers["x-memory-consumption"];
    const consumptionMode = Array.isArray(consumptionHeader)
      ? consumptionHeader[0]
      : consumptionHeader;
    const query = consumptionMode === "prompt" ? buildRecallQuery(originalQuery) : originalQuery;

    if (consumptionMode === "prompt" && !query) {
      searchMemory.respond(res, 200, { results: [] });
      return true;
    }

    try {
      const provider = getEmbeddingProvider();
      const store = getMemoryStore();
      const queryEmbedding = await provider.embed(query, { kind: "query" });

      const requestedTaskId = memoryTaskHeader(req);
      const project = await resolveHttpMemoryProject(req, myAgentId, requestedTaskId);
      const sourceTaskId = project ? project.taskId : requestedTaskId;
      const allowedVisibilities = project?.allowedVisibilities;
      // A review task never recalls other review tasks' task_completion rows.
      const excludeReviewTaskCompletions = await isReviewTaskId(sourceTaskId);

      const candidateLimit = Math.min(limit, 20) * CANDIDATE_SET_MULTIPLIER;
      const candidates = await searchMemoryCandidates(
        store,
        queryEmbedding ?? new Float32Array(0),
        myAgentId,
        {
          scope,
          limit: candidateLimit,
          source,
          isLead: false,
          queryText: query,
          keyPrefix,
          excludeReviewTaskCompletions,
          allowedVisibilities,
        },
      );
      // Default-on 1-hop memory_link neighbor expansion (disable with
      // MEMORY_GRAPH_EXPANSION=0|false).
      const graphExpanded = await expandCandidatesWithGraph(candidates, myAgentId, {
        scope,
        source,
        keyPrefix,
        isLead: false,
        allowedVisibilities,
      });
      const expanded = await attachDemotionEvidence(
        excludeReviewTaskCompletions
          ? await dropReviewTaskCompletions(graphExpanded)
          : graphExpanded,
      );
      const resultLimit = Math.min(limit, 20);
      // Prompt recall injects only rows above the relevance gate, so the gate
      // must pick the slots, not trim them afterwards: eligible rows fill the
      // cap first (in composite order), ineligible rows only the remainder.
      // Capping by composite first let boosted low-relevance rows take every
      // slot and render an empty prompt while an eligible hit existed.
      const ranked =
        consumptionMode === "prompt"
          ? rerank(expanded, { limit: expanded.length })
              .map((r) => ({ r, eligible: memoryRelevance(r) > SIMILARITY_THRESHOLD }))
              .sort((a, b) => Number(b.eligible) - Number(a.eligible))
              .slice(0, resultLimit)
              .map(({ r }) => r)
          : rerank(expanded, { limit: resultLimit });

      // Retrieval bridge — when caller passed `X-Source-Task-ID`, record one
      // `memory_retrieval` row per returned memory so server-side raters
      // (ImplicitCitationRater, fired from store-progress on task completion)
      // know which memories were surfaced. Best-effort: a logging failure must
      // never poison search.
      const contextKeyHeader = req.headers["x-context-key"];
      const contextKey = Array.isArray(contextKeyHeader) ? contextKeyHeader[0] : contextKeyHeader;
      if (sourceTaskId && intent) {
        try {
          await recordRetrievals(
            sourceTaskId,
            myAgentId,
            ranked.map((r) => ({
              memoryId: r.id,
              similarity: r.similarity,
              relevance: r.rawSimilarity,
              retrievalSource: r.retrievalSource,
            })),
            undefined,
            { intent, contextKey, eventType: "search" },
          );
        } catch (err) {
          console.error("[memory-search] recordRetrievals failed:", (err as Error).message);
        }
      }

      let consumedIds: string[] = [];
      if (intent) {
        const consumed =
          consumptionMode === "prompt"
            ? ranked.filter((r) => memoryRelevance(r) > SIMILARITY_THRESHOLD)
            : ranked;
        consumedIds = dedupeMemoryDocumentIds(consumed);
        try {
          await recordMemoryAccesses(consumedIds);
        } catch (err) {
          console.error("[memory-search] recordMemoryAccesses failed:", (err as Error).message);
        }
      }
      const consumedIdSet = new Set(consumedIds);

      searchMemory.respond(res, 200, {
        results: ranked.map((r) => ({
          id: r.id,
          name: r.name,
          content: r.content,
          similarity: r.similarity,
          rawSimilarity: r.rawSimilarity,
          compositeScore: r.compositeScore,
          retrievalSource: r.retrievalSource,
          source: r.source,
          scope: r.scope,
          tags: r.tags,
          accessCount: (r.accessCount ?? 0) + (consumedIdSet.has(r.id) ? 1 : 0),
          summary: r.summary,
          createdAt: r.createdAt,
        })),
      });
    } catch (err) {
      // A failed search is an error, not "no memories": an empty 200 hid a
      // broken engine path from agents and operators. Prompt recall in the
      // runner already treats a non-2xx answer as "no memories" for the task.
      console.error(
        scrubSecrets(`[memory-search] Error: ${err instanceof Error ? err.message : String(err)}`),
      );
      jsonError(res, "Memory search failed", 500);
    }
    return true;
  }

  if (listMemory.match(req.method, pathSegments)) {
    const parsed = await listMemory.parse(req, res, pathSegments, new URLSearchParams());
    if (!parsed) return true;

    const { query, agentId, scope, source, sourcePath, limit, offset } = parsed.body;
    const store = getMemoryStore();
    // Humans and the lead see every agent's rows; any other agent sees its own
    // rows plus swarm-scope rows (the store's non-lead scope conditions).
    const viewer = await memoryListViewer(req, myAgentId);
    const { allowedVisibilities } = viewer;
    const pageLimit = Math.min(limit, 100);
    const pathNeedle = sourcePath?.trim().toLowerCase();
    const matchesPath = (p: string | null) =>
      !pathNeedle || (p?.toLowerCase().includes(pathNeedle) ?? false);

    try {
      if (query && query.trim().length > 0) {
        const provider = getEmbeddingProvider();
        const queryEmbedding = await provider.embed(query.trim(), { kind: "query" });

        const candidateLimit = Math.min(
          4096,
          Math.max(offset + pageLimit, pageLimit) * CANDIDATE_SET_MULTIPLIER,
        );
        let candidates = await searchMemoryCandidates(
          store,
          queryEmbedding ?? new Float32Array(0),
          viewer.agentId,
          {
            scope,
            limit: candidateLimit,
            isLead: viewer.seesAll,
            source,
            queryText: query.trim(),
            allowedVisibilities,
          },
        );
        if (agentId) {
          candidates = candidates.filter((c) => c.agentId === agentId);
        }
        if (pathNeedle) {
          candidates = candidates.filter((c) => matchesPath(c.sourcePath));
        }
        const ranked = rerank(await attachDemotionEvidence(candidates), {
          limit: candidates.length,
        });
        const page = ranked.slice(offset, offset + pageLimit);

        listMemory.respond(res, 200, {
          results: page.map((r) => ({
            id: r.id,
            name: r.name,
            content: r.content,
            agentId: r.agentId,
            scope: r.scope,
            source: r.source,
            similarity: r.similarity,
            rawSimilarity: r.rawSimilarity,
            compositeScore: r.compositeScore,
            retrievalSource: r.retrievalSource,
            createdAt: r.createdAt,
            accessedAt: r.accessedAt,
            accessCount: r.accessCount ?? 0,
            expiresAt: r.expiresAt ?? null,
            embeddingModel: r.embeddingModel ?? null,
            sourceTaskId: r.sourceTaskId,
            sourcePath: r.sourcePath,
            chunkIndex: r.chunkIndex,
            totalChunks: r.totalChunks,
            tags: r.tags,
            key: r.key ?? null,
            updatedAt: r.updatedAt ?? null,
            rating: posteriorMean(r.alpha, r.beta),
          })),
          total: candidates.length,
          limit: pageLimit,
          offset,
          mode: "semantic",
        });
        return true;
      }

      const listOptions = {
        scope,
        limit: pageLimit,
        offset,
        isLead: viewer.seesAll,
        ownerAgentId: agentId,
        source,
        sourcePath: pathNeedle,
        allowedVisibilities,
      };
      const rows = await store.list(viewer.agentId, listOptions);
      const total = await store.count(viewer.agentId, listOptions);
      const posteriors = await getPosteriorsByIds(rows.map((r) => r.id));

      listMemory.respond(res, 200, {
        results: rows.map((r) => ({
          id: r.id,
          name: r.name,
          content: r.content,
          agentId: r.agentId,
          scope: r.scope,
          source: r.source,
          createdAt: r.createdAt,
          accessedAt: r.accessedAt,
          accessCount: r.accessCount ?? 0,
          expiresAt: r.expiresAt ?? null,
          embeddingModel: r.embeddingModel ?? null,
          sourceTaskId: r.sourceTaskId,
          sourcePath: r.sourcePath,
          chunkIndex: r.chunkIndex,
          totalChunks: r.totalChunks,
          tags: r.tags,
          key: r.key ?? null,
          updatedAt: r.updatedAt ?? null,
          rating: (() => {
            const p = posteriors.get(r.id);
            return p ? posteriorMean(p.alpha, p.beta) : 0.5;
          })(),
        })),
        total,
        limit: pageLimit,
        offset,
        mode: "list",
      });
    } catch (err) {
      console.error(
        scrubSecrets(`[memory-list] Error: ${err instanceof Error ? err.message : String(err)}`),
      );
      jsonError(res, "Memory list failed", 500);
    }
    return true;
  }

  if (listMemoryKeysRoute.match(req.method, pathSegments)) {
    const parsed = await listMemoryKeysRoute.parse(
      req,
      res,
      pathSegments,
      parseQueryParams(req.url || ""),
    );
    if (!parsed) return true;
    const { prefix, limit } = parsed.query;
    const viewer = await memoryListViewer(req, myAgentId);
    const { keys, truncated } = await listMemoryKeys({
      prefix,
      limit,
      visibleToAgentId: viewer.seesAll ? undefined : viewer.agentId,
      allowedVisibilities: viewer.allowedVisibilities,
    });
    listMemoryKeysRoute.respond(res, 200, {
      prefix,
      keys: keys.map((k) => ({
        ...k,
        scope: AgentMemoryScopeSchema.parse(k.scope),
        source: AgentMemorySourceSchema.parse(k.source),
      })),
      truncated,
    });
    return true;
  }

  if (getMemoryChunksRoute.match(req.method, pathSegments)) {
    const parsed = await getMemoryChunksRoute.parse(
      req,
      res,
      pathSegments,
      parseQueryParams(req.url || ""),
    );
    if (!parsed) return true;
    const { memoryId, key, scope, agentId } = parsed.query;
    // Same visibility as the list: a hidden memory reads as not found.
    const viewer = await memoryListViewer(req, myAgentId);
    const visibility = {
      visibleToAgentId: viewer.seesAll ? undefined : viewer.agentId,
      allowedVisibilities: viewer.allowedVisibilities,
    };
    const doc = memoryId
      ? await getMemoryChunks({ memoryId }, visibility)
      : await getMemoryChunks({ key: key as string, scope, agentId }, visibility);
    if (!doc) {
      jsonError(res, "Memory not found", 404);
      return true;
    }
    const chunks = doc.chunks.map((c) => ({
      id: c.id,
      agentId: c.agentId,
      scope: AgentMemoryScopeSchema.parse(c.scope),
      key: c.key,
      name: c.name,
      content: c.content,
      source: AgentMemorySourceSchema.parse(c.source),
      sourceTaskId: c.sourceTaskId,
      sourcePath: c.sourcePath,
      chunkIndex: c.chunkIndex,
      totalChunks: c.totalChunks,
      tags: c.tags,
      createdAt: c.createdAt,
      updatedAt: c.updatedAt ?? null,
      accessedAt: c.accessedAt,
      expiresAt: c.expiresAt ?? null,
      accessCount: c.accessCount ?? 0,
      embeddingModel: c.embeddingModel ?? null,
      rating: posteriorMean(c.alpha, c.beta),
      alpha: c.alpha,
      beta: c.beta,
      version: c.version ?? 1,
      estTokens: estimateTokens(c.content.length),
    }));
    getMemoryChunksRoute.respond(res, 200, {
      key: doc.key,
      scope: AgentMemoryScopeSchema.parse(doc.scope),
      agentId: doc.agentId,
      chunks,
      estTokens: estimateTokens(chunks.reduce((sum, c) => sum + c.content.length, 0)),
      integrity: checkChunkIntegrity(chunks),
    });
    return true;
  }

  if (editMemory.match(req.method, pathSegments)) {
    if (!myAgentId) {
      jsonError(res, "Missing X-Agent-ID header", 400);
      return true;
    }

    const parsed = await editMemory.parse(req, res, pathSegments, new URLSearchParams());
    if (!parsed) return true;

    const { memoryId, key, scope, mode, content, oldString, newString, intent, expectedVersion } =
      parsed.body;
    if (!memoryId && !(key && scope)) {
      jsonError(res, "memoryId or key+scope required", 400);
      return true;
    }

    try {
      const store = getMemoryStore();
      const project = await resolveHttpMemoryProject(req, myAgentId);
      const auth = getRequestAuth(req);
      const allowedVisibilities =
        project &&
        !(await mayPublishSharedMemory(await memoryProjectPrincipal(req, myAgentId), auth, "http"))
          ? project.allowedVisibilities.filter((visibility) => visibility !== "shared")
          : project?.allowedVisibilities;
      // Key+scope edits already constrain the owner in store.edit(). IDs do not.
      // Internal indexing and re-embedding intentionally bypass this entrypoint.
      if (memoryId) {
        const memory = await store.peek(memoryId, allowedVisibilities);
        if (!memory) {
          jsonError(res, "Memory not found", 404);
          return true;
        }
        const agent = await getAgentById(myAgentId);
        const decision = can({
          principal: { kind: "agent", agentId: myAgentId, isLead: agent?.isLead ?? false },
          verb: "memory.edit.any",
          resource: { kind: "owned", ownerAgentId: memory.agentId, scope: memory.scope },
          source: "http",
        });
        if (!decision.allow) {
          jsonError(
            res,
            "Permission denied. You can only edit your own memories unless you are the lead.",
            403,
          );
          return true;
        }
      }
      const result = await store.edit({
        id: memoryId,
        key,
        scope,
        agentId: myAgentId,
        mode,
        content,
        oldString,
        newString,
        intent,
        expectedVersion,
        changedByAgentId: myAgentId,
        allowedVisibilities,
      });
      if (result.changed) {
        const provider = getEmbeddingProvider();
        const embedding = await provider.embed(result.memory.content, { kind: "document" });
        if (embedding) await store.updateEmbedding(result.memory.id, embedding, provider.name);
        try {
          // Edit path: prune links derived from removed content (sequel links survive).
          await refreshLinks(
            result.memory.id,
            result.memory.agentId ?? myAgentId,
            result.memory.content,
            project?.allowedVisibilities,
          );
        } catch (err) {
          console.error(
            `[memory-edit] Link resolution failed for ${result.memory.id}:`,
            (err as Error).message,
          );
        }
      }
      editMemory.respond(res, 200, result);
    } catch (err) {
      const message = (err as Error).message;
      if (message.includes("not found")) jsonError(res, message, 404);
      else if (message.includes("conflict")) jsonError(res, message, 409);
      else jsonError(res, message, 400);
    }
    return true;
  }

  if (memoryHealth.match(req.method, pathSegments)) {
    const parsed = await memoryHealth.parse(req, res, pathSegments, new URLSearchParams());
    if (!parsed) return true;

    if (await resolveHttpMemoryProject(req, myAgentId)) {
      jsonError(res, "Swarm-wide memory health requires privileged access", 403);
      return true;
    }
    memoryHealth.respond(res, 200, await getMemoryStore().getHealth());
    return true;
  }

  if (memoryUsefulness.match(req.method, pathSegments)) {
    const queryParams = parseQueryParams(req.url || "");
    const parsed = await memoryUsefulness.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;

    if (await resolveHttpMemoryProject(req, myAgentId)) {
      jsonError(res, "Swarm-wide memory usefulness requires privileged access", 403);
      return true;
    }
    const { days, threshold } = parsed.query;
    memoryUsefulness.respond(res, 200, await getUsefulnessStats({ days, threshold }));
    return true;
  }

  if (classifyMemoryVisibility.match(req.method, pathSegments)) {
    const parsed = await classifyMemoryVisibility.parse(
      req,
      res,
      pathSegments,
      new URLSearchParams(),
    );
    if (!parsed) return true;
    if (
      !(await mayAdministerMemoryVisibility(
        await memoryProjectPrincipal(req, myAgentId),
        getRequestAuth(req),
        "http",
      ))
    ) {
      jsonError(res, "Memory classification requires operator access", 403);
      return true;
    }
    const visibility =
      parsed.body.visibility === "shared"
        ? "shared"
        : projectMemoryVisibility(parsed.body.projectId);
    try {
      if (!(await getMemoryStore().classifyVisibility(parsed.params.id, visibility))) {
        jsonError(res, "Memory not found", 404);
        return true;
      }
    } catch (err) {
      if (!(err instanceof Error) || !/unique constraint|already exists/i.test(err.message)) {
        throw err;
      }
      jsonError(res, "A document with this key already exists in the target visibility", 409);
      return true;
    }
    classifyMemoryVisibility.respond(res, 200, { classified: true });
    return true;
  }

  if (deleteMemoryById.match(req.method, pathSegments)) {
    const parsed = await deleteMemoryById.parse(req, res, pathSegments, new URLSearchParams());
    if (!parsed) return true;

    const store = getMemoryStore();
    const project = await resolveHttpMemoryProject(req, myAgentId);
    const allowedVisibilities = project?.allowedVisibilities;
    const memory = await store.peek(parsed.params.id, allowedVisibilities);
    if (!memory) {
      jsonError(res, "Memory not found", 404);
      return true;
    }
    const decision = can({
      principal: await ingestPrincipal(req, myAgentId),
      verb: "memory.delete.any",
      resource: { kind: "owned", ownerAgentId: memory.agentId, scope: memory.scope },
      source: "http",
    });
    if (!decision.allow) {
      jsonError(res, `Forbidden: ${decision.reason}`, 403);
      return true;
    }
    const deleted = await store.delete(parsed.params.id, allowedVisibilities);
    if (!deleted) {
      jsonError(res, "Memory not found", 404);
      return true;
    }
    deleteMemoryById.respond(res, 200, { deleted: true });
    return true;
  }

  if (reEmbedMemory.match(req.method, pathSegments)) {
    const parsed = await reEmbedMemory.parse(req, res, pathSegments, new URLSearchParams());
    if (!parsed) return true;
    // Operator-first: the shared key stays the operator even with X-Agent-ID.
    // An agent session token must belong to a lead.
    const reembedDecision = can({
      principal: await requestPrincipal(req, myAgentId, { unauthenticatedFallback: "operator" }),
      verb: "memory.reembed",
      source: "http",
    });
    if (!reembedDecision.allow) {
      jsonError(res, `Forbidden: ${reembedDecision.reason}`, 403);
      return true;
    }

    const { agentId, batchSize } = parsed.body;
    const store = getMemoryStore();
    const provider = getEmbeddingProvider();
    const memories = await store.listForReembedding(agentId ? { agentId } : undefined);

    reEmbedMemory.respond(res, 202, { started: true, totalMemories: memories.length });

    // Async re-embed in batches
    (async () => {
      for (let i = 0; i < memories.length; i += batchSize) {
        const batch = memories.slice(i, i + batchSize);
        try {
          const embeddings = await provider.embedBatch(
            batch.map((m) => m.content),
            { kind: "document" },
          );
          for (let j = 0; j < embeddings.length; j++) {
            if (embeddings[j]) {
              await store.updateEmbedding(batch[j]!.id, embeddings[j]!, provider.name);
            }
          }
          console.log(
            `[memory] Re-embedded batch ${Math.floor(i / batchSize) + 1}/${Math.ceil(memories.length / batchSize)}`,
          );
        } catch (err) {
          console.error("[memory] Re-embed batch failed:", (err as Error).message);
        }
      }
      console.log(`[memory] Re-embedding complete: ${memories.length} memories`);
    })().catch((err) =>
      console.error(
        "[memory] re-embed batch failed:",
        scrubSecrets(err instanceof Error ? err.message : String(err)),
      ),
    );

    return true;
  }

  if (rateMemory.match(req.method, pathSegments)) {
    if (!myAgentId) {
      jsonError(res, "Missing X-Agent-ID header", 400);
      return true;
    }

    const parsed = await rateMemory.parse(req, res, pathSegments, new URLSearchParams());
    if (!parsed) return true;

    const { events } = parsed.body;
    const projects = new Map<
      string | undefined,
      Awaited<ReturnType<typeof resolveHttpMemoryProject>>
    >();
    const headerTaskId = memoryTaskHeader(req);
    if (memoryProjectVisibilityEnabled()) {
      const store = getMemoryStore();
      for (const event of events) {
        const requestedTaskId = headerTaskId ?? event.taskId;
        if (!projects.has(requestedTaskId)) {
          projects.set(
            requestedTaskId,
            await resolveHttpMemoryProject(req, myAgentId, requestedTaskId),
          );
        }
        const project = projects.get(requestedTaskId);
        if (!project) continue;
        const memory = await store.peek(event.memoryId, project.allowedVisibilities);
        if (
          !memory ||
          !canReadMemory(memory, myAgentId) ||
          (event.taskId && event.taskId !== project.taskId)
        ) {
          jsonError(res, "Memory not found", 404);
          return true;
        }
      }
    }

    // R6 spam guard: explicit-self requires a matching memory_retrieval row.
    // Reject the whole batch on first offender so the worker sees a clear 400.
    for (const evt of events) {
      if (evt.source !== "explicit-self") continue;
      if (!evt.taskId) {
        jsonError(res, `explicit-self rating for memoryId=${evt.memoryId} requires taskId`, 400);
        return true;
      }
      if (!(await hasRetrievalForTask(evt.taskId, evt.memoryId))) {
        jsonError(
          res,
          `explicit-self rating rejected: memoryId=${evt.memoryId} not present in memory_retrieval for task=${evt.taskId}`,
          400,
        );
        return true;
      }
    }

    // applyRating's ctx carries a single taskId for the batch. Group events by
    // taskId so each call gets a single coherent ctx (and one transaction).
    const groups = new Map<string | undefined, typeof events>();
    for (const evt of events) {
      const list = groups.get(evt.taskId) ?? [];
      list.push(evt);
      groups.set(evt.taskId, list);
    }

    let applied = 0;
    const rejected: { memoryId: string; reason: string }[] = [];
    try {
      for (const [taskId, batch] of groups) {
        const ratingEvents: RatingEvent[] = batch.map((e) => ({
          memoryId: e.memoryId,
          signal: e.signal,
          weight: e.weight,
          source: e.source,
          reasoning: e.reasoning,
          ...(e.referencesSource !== undefined ? { referencesSource: e.referencesSource } : {}),
          ...(e.model !== undefined ? { model: e.model } : {}),
        }));
        const rateContextKeyHeader = req.headers["x-context-key"];
        const rateContextKey = Array.isArray(rateContextKeyHeader)
          ? rateContextKeyHeader[0]
          : rateContextKeyHeader;
        const project = projects.get(headerTaskId ?? taskId);
        const result = await applyRating(ratingEvents, {
          taskId,
          contextKey: rateContextKey,
          viewer: project
            ? { agentId: myAgentId, allowedVisibilities: project.allowedVisibilities }
            : undefined,
        });
        applied += result.applied;
        for (const r of result.rejected) {
          rejected.push({ memoryId: r.event.memoryId, reason: r.reason });
        }
      }
    } catch (err) {
      if (err instanceof ExplicitSelfDuplicateError) {
        jsonError(res, `Duplicate explicit-self rating for memoryId=${err.event.memoryId}`, 409);
        return true;
      }
      throw err;
    }

    rateMemory.respond(res, 200, { applied, rejected });
    return true;
  }

  if (getRetrievals.match(req.method, pathSegments)) {
    if (!myAgentId) {
      jsonError(res, "Missing X-Agent-ID header", 400);
      return true;
    }

    const queryParams = parseQueryParams(req.url || "");
    const parsed = await getRetrievals.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;

    const { taskId, sessionId } = parsed.query;
    const project = await resolveHttpMemoryProject(req, myAgentId, memoryTaskHeader(req) ?? taskId);
    if (project && (!project.taskId || (taskId && taskId !== project.taskId))) {
      getRetrievals.respond(res, 200, { results: [] });
      return true;
    }
    const rows = await getRetrievalsForAgent(myAgentId, {
      taskId: project?.taskId ?? taskId,
      sessionId,
      allowedVisibilities: project?.allowedVisibilities,
    });
    getRetrievals.respond(res, 200, { results: rows });
    return true;
  }

  if (getMemoryEdges.match(req.method, pathSegments)) {
    if (!myAgentId) {
      jsonError(res, "Missing X-Agent-ID header", 400);
      return true;
    }

    const queryParams = parseQueryParams(req.url || "");
    const parsed = await getMemoryEdges.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;

    const { memoryId } = parsed.query;
    const project = await resolveHttpMemoryProject(req, myAgentId);
    const edges = await listEdgesForAgent(myAgentId, memoryId, project?.allowedVisibilities);
    getMemoryEdges.respond(res, 200, { edges });
    return true;
  }

  if (getMemoryById.match(req.method, pathSegments)) {
    const queryParams = parseQueryParams(req.url || "");
    const parsed = await getMemoryById.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;

    const store = getMemoryStore();
    const requestedTaskId = memoryTaskHeader(req);
    const project = await resolveHttpMemoryProject(req, myAgentId, requestedTaskId);
    const allowedVisibilities = project?.allowedVisibilities;
    const memoryForAuth = await store.peek(parsed.params.id, allowedVisibilities);
    if (!memoryForAuth) {
      jsonError(res, "Memory not found", 404);
      return true;
    }

    if (!canReadMemory(memoryForAuth, myAgentId)) {
      jsonError(res, "Not authorized", 403);
      return true;
    }

    const memory = await store.get(parsed.params.id, allowedVisibilities);
    if (
      !memory ||
      !memoryVisible(memory, allowedVisibilities) ||
      !canReadMemory(memory, myAgentId)
    ) {
      jsonError(res, "Memory not found", 404);
      return true;
    }

    const { intent } = parsed.query;
    const sourceTaskId = project ? project.taskId : requestedTaskId;
    const contextKeyHeader = req.headers["x-context-key"];
    const contextKey = Array.isArray(contextKeyHeader) ? contextKeyHeader[0] : contextKeyHeader;
    if (sourceTaskId && myAgentId && intent) {
      try {
        await recordRetrievals(
          sourceTaskId,
          myAgentId,
          [{ memoryId: memory.id, similarity: 1.0 }],
          undefined,
          { intent, contextKey, eventType: "get" },
        );
      } catch (err) {
        console.error("[memory-get] recordRetrievals failed:", (err as Error).message);
      }
    }

    // Link traversal (DES-639b) — best-effort: a graph read failure must
    // never break memory-get. Visibility mirrors the search ACL; the HTTP
    // surface has no lead special-casing (same as POST /api/memory/search).
    let linkBlocks: MemoryLinksResult = { links: [], backlinks: [] };
    try {
      linkBlocks = await getLinksForMemory(memory.id, {
        viewerAgentId: myAgentId,
        allowedVisibilities,
      });
    } catch (err) {
      console.error("[memory-get] link traversal failed:", (err as Error).message);
    }

    getMemoryById.respond(res, 200, {
      memory,
      links: linkBlocks.links,
      backlinks: linkBlocks.backlinks,
    });
    return true;
  }

  return false;
}

// ─── Expired Memory GC ──────────────────────────────────────────────────────

const MEMORY_GC_INTERVAL_MS = 60 * 60 * 1000; // 1 hour
let memoryGcTimer: ReturnType<typeof setInterval> | null = null;

const SEARCH_RETRIEVAL_TTL_DAYS = 90;
/**
 * Rows per purge statement. The purge yields the event loop between batches.
 * A 2,000-row batch blocked the loop for 1.1 s in production; 500 keeps one
 * batch near the 250 ms target.
 */
const SEARCH_RETRIEVAL_PURGE_BATCH = 500;

export async function purgeStaleSearchRetrievals(
  batchSize = SEARCH_RETRIEVAL_PURGE_BATCH,
): Promise<number> {
  try {
    const cutoff = new Date(
      Date.now() - SEARCH_RETRIEVAL_TTL_DAYS * 24 * 60 * 60 * 1000,
    ).toISOString();
    let purged = 0;
    for (;;) {
      // `+eventType` keeps the planner on the retrievedAt range. Without
      // sqlite_stat1 it prefers the eventType equality, which reads every
      // search row to test its date, even when nothing is stale.
      const changes = await getStorage().repos.memory.purgeSearchRetrievalsBefore(
        cutoff,
        batchSize,
      );
      purged += changes;
      if (changes < batchSize) return purged;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  } catch (err) {
    console.error("[memory-gc] Search retrieval purge failed:", (err as Error).message);
    return 0;
  }
}

async function runMemoryGcTick(label: "Initial" | "Periodic"): Promise<void> {
  try {
    const purged = await getMemoryStore().purgeExpired();
    if (purged > 0) {
      console.log(`[memory-gc] ${label} purge removed ${purged} expired memory row(s)`);
    }
    const searchPurged = await purgeStaleSearchRetrievals();
    if (searchPurged > 0) {
      console.log(
        `[memory-gc] ${label} purge removed ${searchPurged} stale search retrieval row(s)`,
      );
    }
  } catch (err) {
    console.error(`[memory-gc] ${label} purge failed:`, err);
  }
}

/** The first purge waits this long, so it does not compete with boot work. */
const MEMORY_GC_INITIAL_DELAY_MS = 2 * 60 * 1000;
let memoryGcInitialTimer: ReturnType<typeof setTimeout> | null = null;

export async function startMemoryGc(
  intervalMs = MEMORY_GC_INTERVAL_MS,
  initialDelayMs = MEMORY_GC_INITIAL_DELAY_MS,
): Promise<void> {
  if (memoryGcTimer) return;

  // Clear any backlog soon after startup, but off the boot path.
  memoryGcInitialTimer = setTimeout(() => {
    memoryGcInitialTimer = null;
    void withLoopPath("memory-gc.tick", () => runMemoryGcTick("Initial"));
  }, initialDelayMs);
  if (typeof memoryGcInitialTimer?.unref === "function") memoryGcInitialTimer.unref();

  memoryGcTimer = setInterval(() => {
    void withLoopPath("memory-gc.tick", () => runMemoryGcTick("Periodic"));
  }, intervalMs);
  if (typeof memoryGcTimer?.unref === "function") memoryGcTimer.unref();
}

export function stopMemoryGc(): void {
  if (memoryGcInitialTimer) {
    clearTimeout(memoryGcInitialTimer);
    memoryGcInitialTimer = null;
  }
  if (memoryGcTimer) {
    clearInterval(memoryGcTimer);
    memoryGcTimer = null;
  }
}
