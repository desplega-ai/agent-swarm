import { extensionMemoryOwner } from "@desplega/extensions/runtime-operations";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import { getAgentById } from "@/be/db";
import { getEmbeddingProvider, getMemoryStore } from "@/be/memory";
import { CANDIDATE_SET_MULTIPLIER } from "@/be/memory/constants";
import { attachDemotionEvidence } from "@/be/memory/demotion-evidence";
import { expandCandidatesWithGraph } from "@/be/memory/graph-expansion";
import { MEMORY_KEY_MAX_LENGTH } from "@/be/memory/key-paths";
import {
  dedupeMemoryDocumentIds,
  recordMemoryAccesses,
  recordRetrievals,
} from "@/be/memory/raters/retrieval";
import { rerank } from "@/be/memory/reranker";
import { dropReviewTaskCompletions, isReviewTaskId } from "@/be/memory/review-recall-filter";
import { searchMemoryCandidates } from "@/be/memory/search-candidates";
import { extensionMemorySearchScope } from "@/tools/extension-scope";
import {
  createToolRegistrar,
  requestExtension,
  swarmToolOutputSchema,
  toolErr,
  toolOk,
} from "@/tools/utils";
import type { AgentMemorySource } from "@/types";
import { AgentMemoryScopeSchema, AgentMemorySourceSchema } from "@/types";

const NUDGE_ELIGIBLE_SOURCES: ReadonlySet<AgentMemorySource> = new Set(["manual", "file_index"]);

function rateHintFor(memoryId: string): string {
  return `memory_rate(id="${memoryId}", useful=true|false)`;
}

type MemorySearchResult = {
  id: string;
  name: string;
  summary: string | null;
  source: string;
  scope: string;
  similarity?: number;
  retrievalSource?: string;
  tags?: string[];
  createdAt: string;
  accessCount?: number;
  rateHint?: string;
};

function renderResults(results: MemorySearchResult[]): string | undefined {
  if (results.length === 0) return undefined;
  return results
    .map((r) => {
      const score = typeof r.similarity === "number" ? ` score=${r.similarity.toFixed(3)}` : "";
      const summary = r.summary ? ` — ${r.summary}` : "";
      return `- ${r.id} [${r.source}/${r.scope}]${score}${summary}`;
    })
    .join("\n");
}

export const memorySearchOutputSchema = swarmToolOutputSchema({
  // Plain string, NOT .uuid(): agents may join with custom IDs (AGENT_ID env /
  // join-swarm agentId), and a UUID constraint here makes the response fail MCP
  // output validation after the handler already ran.
  yourAgentId: z.string().optional(),
  results: z
    .array(
      z.looseObject({
        id: z.string().optional(),
        name: z.string().optional(),
        summary: z.string().nullable().optional(),
        source: AgentMemorySourceSchema.optional(),
        scope: AgentMemoryScopeSchema.optional(),
        similarity: z.number().optional(),
        retrievalSource: z.enum(["vec", "fts", "hybrid", "fallback", "graph"]).optional(),
        tags: z.array(z.string()).optional(),
        createdAt: z.string().optional(),
        accessCount: z.number().int().optional(),
        rateHint: z.string().optional(),
      }),
    )
    .optional(),
});

export const memorySearchInputSchema = z.object({
  query: z.string().min(1).describe("Natural language search query."),
  intent: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Optional reason for searching for this memory. E.g. 'looking for auth pattern to fix login bug'.",
    ),
  scope: z
    .enum(["all", "agent", "swarm"])
    .default("all")
    .describe("Search scope: 'all' (own + swarm), 'agent' (own only), 'swarm' (shared only)."),
  limit: z.number().int().min(1).max(50).default(10).describe("Max results to return."),
  source: AgentMemorySourceSchema.optional().describe("Filter by memory source type."),
  keyPrefix: z
    .string()
    .min(1)
    .max(MEMORY_KEY_MAX_LENGTH)
    .optional()
    .describe(
      "Only return memories whose key starts with this text, for example '/longterm/facts/' or '/longterm/entities/people/'. Matched literally, case-sensitive. Include the trailing '/' to stay inside one folder.",
    ),
});

/**
 * Input schema for an extension principal: `scope` stays optional with no default so the tool
 * can distinguish an omitted scope (defaults to the extension's granted read scope) from an
 * explicit request for "all" or "swarm".
 */
export const memorySearchExtensionInputSchema = memorySearchInputSchema.extend({
  scope: z
    .enum(["all", "agent", "swarm"])
    .optional()
    .describe("Search scope: 'agent' (own only), 'swarm' (shared swarm only), or 'all' (both)."),
});

export const registerMemorySearchTool = (server: McpServer) => {
  createToolRegistrar(server)(
    "memory-search",
    {
      title: "Search memories",
      description:
        "Search your accumulated memories using natural language. Returns summaries with IDs — use memory-get to retrieve full content.",
      // Search updates access telemetry for every logical document returned.
      annotations: { readOnlyHint: false },

      inputSchema: memorySearchInputSchema,
      outputSchema: memorySearchOutputSchema,
    },
    async ({ query, intent, scope, limit, source, keyPrefix }, requestInfo, _meta) => {
      const extension = requestExtension(requestInfo);
      if (!extension && !requestInfo.agentId) {
        return toolErr("Agent ID required. Are you registered in the swarm?");
      }

      let effectiveScope: "agent" | "swarm" | "all";
      let ownerId: string;
      let isLead: boolean;
      if (extension) {
        const resolved = extensionMemorySearchScope(
          extension,
          scope as "agent" | "swarm" | "all" | undefined,
        );
        if (!resolved.ok) return resolved.error;
        effectiveScope = resolved.scope;
        ownerId = extensionMemoryOwner(extension.extensionId);
        isLead = false;
      } else {
        effectiveScope = scope as "agent" | "swarm" | "all";
        ownerId = requestInfo.agentId!;
        const agent = await getAgentById(ownerId);
        isLead = agent?.isLead ?? false;
      }
      const yourAgentId = extension ? undefined : requestInfo.agentId;

      // Try vector search first
      const provider = getEmbeddingProvider();
      const store = getMemoryStore();
      const queryEmbedding = await provider.embed(query, { kind: "query" });

      const candidateLimit = limit * CANDIDATE_SET_MULTIPLIER;
      // A review task never recalls other review tasks' task_completion rows.
      const excludeReviewTaskCompletions = await isReviewTaskId(requestInfo.sourceTaskId);
      const candidates = await searchMemoryCandidates(
        store,
        queryEmbedding ?? new Float32Array(0),
        ownerId,
        {
          scope: effectiveScope,
          limit: candidateLimit,
          source,
          isLead,
          queryText: query,
          keyPrefix,
          excludeReviewTaskCompletions,
        },
      );
      // Default-on 1-hop memory_link neighbor expansion (disable with
      // MEMORY_GRAPH_EXPANSION=0|false).
      const graphExpanded = await expandCandidatesWithGraph(candidates, ownerId, {
        scope: effectiveScope,
        source,
        keyPrefix,
        isLead,
      });
      const expanded = excludeReviewTaskCompletions
        ? await dropReviewTaskCompletions(graphExpanded)
        : graphExpanded;
      if (expanded.length > 0) {
        const ranked = rerank(await attachDemotionEvidence(expanded), { limit });

        // Retrieval bridge — when called inside a task scope, log one
        // `memory_retrieval` row per returned memory so server-side raters
        // (ImplicitCitationRater) can score them at task completion.
        // Plan: thoughts/taras/plans/2026-05-05-memory-rater-v1.5/step-2.md §3
        if (!extension && requestInfo.sourceTaskId && requestInfo.agentId) {
          try {
            await recordRetrievals(
              requestInfo.sourceTaskId,
              requestInfo.agentId,
              ranked.map((r) => ({
                memoryId: r.id,
                similarity: r.similarity,
                relevance: r.rawSimilarity,
                retrievalSource: r.retrievalSource,
              })),
              requestInfo.sessionId,
              { intent, contextKey: requestInfo.contextKey, eventType: "search" },
            );
          } catch (err) {
            console.error("[memory-search] recordRetrievals failed:", (err as Error).message);
          }
        }

        // Extension reads do not bump accessCount so hooks cannot skew agent recall rankings.
        const consumedIds = extension ? [] : dedupeMemoryDocumentIds(ranked);
        if (consumedIds.length > 0) {
          try {
            await recordMemoryAccesses(consumedIds);
          } catch (err) {
            console.error("[memory-search] recordMemoryAccesses failed:", (err as Error).message);
          }
        }
        const consumedIdSet = new Set(consumedIds);

        const inTaskContext = !extension && !!requestInfo.sourceTaskId;
        const mapped = ranked.map((r) => ({
          id: r.id,
          name: r.name,
          summary: r.summary,
          source: r.source,
          scope: r.scope,
          similarity: r.similarity,
          retrievalSource: r.retrievalSource,
          tags: r.tags,
          createdAt: r.createdAt,
          accessCount: (r.accessCount ?? 0) + (consumedIdSet.has(r.id) ? 1 : 0),
          ...(inTaskContext && NUDGE_ELIGIBLE_SOURCES.has(r.source as AgentMemorySource)
            ? { rateHint: rateHintFor(r.id) }
            : {}),
        }));

        // The conditional rating steer lives in the central NUDGES map
        // (src/tools/utils.ts), keyed off rateHint presence in the results.
        return toolOk(`Found ${mapped.length} memories matching "${query}".`, {
          details: renderResults(mapped),
          data: { yourAgentId, results: mapped },
        });
      }

      // Fallback: list recent memories (no OPENAI_API_KEY and no FTS hit)
      const listed = await store.list(ownerId, {
        scope: effectiveScope,
        limit,
        isLead,
        source,
        keyPrefix,
      });
      const recent = excludeReviewTaskCompletions
        ? await dropReviewTaskCompletions(listed)
        : listed;

      const consumedIds = extension ? [] : dedupeMemoryDocumentIds(recent);
      if (consumedIds.length > 0) {
        try {
          await recordMemoryAccesses(consumedIds);
        } catch (err) {
          console.error("[memory-search] recordMemoryAccesses failed:", (err as Error).message);
        }
      }
      const consumedIdSet = new Set(consumedIds);

      const mapped = recent.map((r) => ({
        id: r.id,
        name: r.name,
        summary: r.summary,
        source: r.source,
        scope: r.scope,
        tags: r.tags,
        createdAt: r.createdAt,
        accessCount: (r.accessCount ?? 0) + (consumedIdSet.has(r.id) ? 1 : 0),
      }));

      return toolOk(
        `Embedding unavailable (no OPENAI_API_KEY). Showing ${mapped.length} most recent memories.`,
        {
          details: renderResults(mapped),
          data: { yourAgentId, results: mapped },
        },
      );
    },
  );
};
