/**
 * Read-side query helpers for the `agent_memory_edge` table.
 *
 * Plan: thoughts/taras/plans/2026-05-05-memory-rater-v1.5/step-6.md §7
 *
 * The write path lives in `src/be/memory/raters/store.ts` (`applyRating`
 * UPSERTs the edge atomically with the memory's posterior update). This
 * module surfaces reads to the GET `/api/memory/edges` endpoint that powers
 * the homepage demo ("this memory references PR #377").
 *
 * Server-side only.
 */
import { getStorage } from "@/be/storage";

const USEFULNESS_FLOOR = 1.0;
const USEFULNESS_CEILING = 2.0;

export type MemoryEdgeRow = {
  to: string;
  type: "references-source";
  alpha: number;
  beta: number;
  /** clamp(2 * α/(α+β), 1.0, 2.0) — same formula as the memory reranker. */
  usefulness: number;
  createdAt: string;
};

/**
 * List edges for a swarm-scope memory or a memory owned by the requester.
 * In project mode the anchor and each target that resolves to a memory
 * must satisfy both the scope and the project visibility checks.
 */
export async function listEdgesForAgent(
  agentId: string,
  memoryId: string,
  allowedVisibilities?: readonly string[],
): Promise<MemoryEdgeRow[]> {
  const repo = getStorage().repos.memory;
  if (allowedVisibilities === undefined) {
    const memory = await repo.getScopeOwner(memoryId);
    if (!memory || (memory.scope !== "swarm" && memory.agentId !== agentId)) return [];
  }

  const rows = await repo.listReferenceEdges(
    memoryId,
    allowedVisibilities === undefined ? undefined : { agentId, allowedVisibilities },
  );

  return rows.map((row) => ({
    to: row.to_id,
    type: "references-source" as const,
    alpha: row.alpha,
    beta: row.beta,
    usefulness: clampUsefulness(row.alpha, row.beta),
    createdAt: row.createdAt,
  }));
}

function clampUsefulness(alpha: number, beta: number): number {
  const denom = alpha + beta;
  if (denom <= 0) return USEFULNESS_FLOOR;
  const mean = alpha / denom;
  return Math.max(USEFULNESS_FLOOR, Math.min(USEFULNESS_CEILING, 2 * mean));
}
