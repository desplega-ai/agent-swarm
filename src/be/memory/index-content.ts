/**
 * Shared memory ingestion: chunk content, persist the chunks, resolve links,
 * and embed in the background.
 *
 * Callers: the POST /api/memory/index route (file-index hook, session
 * summaries) and the `memory-store` MCP tool (any harness, no file system).
 */
import {
  claimsExtensionActor,
  extensionMemoryOwner,
} from "@desplega/extensions/runtime-operations";
import { chunkContent } from "@/be/chunking";
import { getEmbeddingProvider, getMemoryStore } from "@/be/memory";
import { assertKeyWritable, MemoryKeyError, type MemoryKeyWriter } from "@/be/memory/key-guard";
import { refreshLinks, storeLinks } from "@/be/memory/link-resolver";
import { getStorage } from "@/be/storage";
import type { AgentMemoryScope, AgentMemorySource } from "@/types";
import { scrubSecrets } from "@/utils/secret-scrubber";

export interface IndexMemoryContentParams {
  /** Owner of the memory rows. null for an unowned swarm memory. */
  agentId: string | null | undefined;
  content: string;
  name: string;
  scope: AgentMemoryScope;
  source: AgentMemorySource;
  sourceTaskId?: string | null;
  sourcePath?: string | null;
  tags?: string[];
  contextKey?: string | null;
  /** Audit-trail reason. Defaults to "index memory content". */
  intent?: string;
  /**
   * Logical path stored in the `key` column on every chunk (for example
   * `/longterm/facts/swarm-runtime/x`). Defaults to `sourcePath`, then the auto key.
   */
  key?: string | null;
  /**
   * Who is writing. The key that lands on the rows (`key`, else `sourcePath`)
   * is checked against it before anything is stored: a lead-only `/longterm`
   * root is refused unless the writer holds `memory.write.consolidated`. Left
   * out, the writer has no authority. Throws `MemoryKeyError`.
   */
  writer?: MemoryKeyWriter;
  /**
   * With `key`: replace this owner's existing document under the key (same
   * scope and source) in the same transaction as the insert, instead of
   * failing on the unique key index. A re-write may change the chunk count.
   */
  replaceExisting?: boolean;
  /**
   * The agent making the write, announced on `memory.*` events. It can differ
   * from `agentId`, the owner (a lead writing a worker's memory). Left out for
   * a write the server makes on its own: the event then names no actor.
   */
  actorAgentId?: string | null;
  /** Actor recorded on the initial version row when it differs from `agentId` (extensions). */
  changedByAgentId?: string | null;
  /** Whether wikilinks in stored content may resolve against shared swarm memories. Default true. */
  includeSwarmLinks?: boolean;
}

export interface IndexMemoryContentResult {
  queued: boolean;
  memoryIds: string[];
  /** Present only on the single-chunk re-index path. */
  edited?: boolean;
  /** Number of chunks the content was split into. */
  chunks: number;
}

/**
 * Key shared by every chunk of one task's completion memory, so the chunks
 * group as one document (access counting, chunk listing, search collapse).
 */
export function taskCompletionMemoryKey(taskId: string): string {
  return `/task-completions/${taskId.toLowerCase().replace(/[^a-z0-9._-]/g, "-")}`;
}

export async function indexMemoryContent(
  params: IndexMemoryContentParams,
): Promise<IndexMemoryContentResult> {
  const { agentId, content, name, scope, source, sourceTaskId, sourcePath, tags } = params;

  if (claimsExtensionActor(agentId)) {
    const writerPrincipal = params.writer?.principal;
    if (
      writerPrincipal?.kind !== "extension" ||
      agentId !== extensionMemoryOwner(writerPrincipal.extensionId)
    ) {
      throw new MemoryKeyError(
        'memory owner cannot use the reserved "extension:" prefix',
        "forbidden",
      );
    }
  }

  // The key every chunk will carry. Gate it here, before any read or write, so
  // both callers (memory-store and POST /api/memory/index) pass the same check
  // and a `sourcePath` cannot stand in for a key that would be refused.
  const rowKey = params.key ?? (sourcePath || null);
  if (rowKey) assertKeyWritable(rowKey, params.key != null ? "key" : "sourcePath", params.writer);

  // Chunk content and create memories
  const contentChunks = chunkContent(content);
  if (contentChunks.length === 0) {
    contentChunks.push({
      content: content.trim(),
      chunkIndex: 0,
      totalChunks: 1,
      headings: [],
    });
  }

  const store = getMemoryStore();
  const provider = getEmbeddingProvider();

  if (sourcePath && agentId && contentChunks.length === 1) {
    const existing = (
      await store.list(agentId, {
        scope,
        limit: 2,
        ownerAgentId: agentId,
        sourcePath,
      })
    ).filter((memory) => memory.sourcePath === sourcePath);
    if (existing.length === 1 && existing[0]?.totalChunks === 1) {
      const result = await store.edit({
        id: existing[0].id,
        mode: "replace",
        content: contentChunks[0]!.content,
        intent: "re-index memory source path",
        changedByAgentId: agentId,
        actorAgentId: params.actorAgentId ?? null,
      });
      const embedding = await provider.embed(result.memory.content, { kind: "document" });
      if (embedding) await store.updateEmbedding(result.memory.id, embedding, provider.name);
      try {
        // Re-index of an existing memory: prune stale content-derived links.
        await refreshLinks(result.memory.id, agentId, result.memory.content);
      } catch (err) {
        console.error(
          `[memory] Link resolution failed for ${result.memory.id}:`,
          (err as Error).message,
        );
      }
      return { queued: false, memoryIds: [result.memory.id], edited: result.changed, chunks: 1 };
    }
  }

  // Dedup multi-chunk or ambiguous source paths via the existing lossy path.
  // The batch below is then a rewrite of that document, not a first index.
  const replacedSourcePath =
    sourcePath && agentId ? (await store.deleteBySourcePath(sourcePath, agentId)) > 0 : false;

  // Atomic batch insert: all chunks or none
  const inputs = contentChunks.map((chunk) => ({
    agentId: agentId || null,
    content: chunk.content,
    name,
    scope,
    source,
    sourcePath: sourcePath || null,
    sourceTaskId: sourceTaskId || null,
    chunkIndex: chunk.chunkIndex,
    totalChunks: chunk.totalChunks,
    tags: tags || [],
    contextKey: params.contextKey ?? null,
    intent: params.intent ?? "index memory content",
    key: rowKey,
    ...(params.changedByAgentId !== undefined ? { changedByAgentId: params.changedByAgentId } : {}),
  }));
  const actorAgentId = params.actorAgentId ?? null;
  const memories =
    params.replaceExisting && params.key
      ? await store.replaceDocument(
          { key: params.key, scope, agentId: agentId || null, source },
          inputs,
          { actorAgentId },
        )
      : await store.storeBatch(inputs, { actorAgentId, replaced: replacedSourcePath });

  // Resolve and store deterministic links (wikilinks, PR refs, agent-fs paths)
  if (agentId) {
    const linkOptions =
      params.includeSwarmLinks === undefined
        ? undefined
        : { includeSwarm: params.includeSwarmLinks };
    for (const memory of memories) {
      try {
        await storeLinks(memory.id, agentId, memory.content, linkOptions);
      } catch (err) {
        console.error(`[memory] Link resolution failed for ${memory.id}:`, (err as Error).message);
      }
    }
  }

  // Async batch embed (fire and forget), after COMMIT: a caller inside a
  // transaction (task-learning) must not start the HTTP call for rows that a
  // retry or a rollback drops. With no transaction open it runs on the next turn.
  getStorage().afterCommit(() =>
    (async () => {
      try {
        const embeddings = await provider.embedBatch(
          memories.map((m) => m.content),
          { kind: "document" },
        );
        for (let i = 0; i < embeddings.length; i++) {
          if (embeddings[i]) {
            await store.updateEmbedding(memories[i]!.id, embeddings[i]!, provider.name);
          }
        }
      } catch (err) {
        console.error("[memory] Batch embedding failed:", (err as Error).message);
      }
    })().catch((err) =>
      console.error(
        "[memory] batch embed failed:",
        scrubSecrets(err instanceof Error ? err.message : String(err)),
      ),
    ),
  );

  return { queued: true, memoryIds: memories.map((m) => m.id), chunks: contentChunks.length };
}
