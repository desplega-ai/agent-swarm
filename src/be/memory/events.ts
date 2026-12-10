import type { MemoryChangedEvent, MemoryRef } from "@/extensions/contract";
import type { AgentMemory } from "@/types";
import { scrubSecrets } from "@/utils/secret-scrubber";
import { workflowEventBus } from "@/workflows/event-bus";
import { getStorage } from "../storage";

const AUTOMATIC_SOURCES: ReadonlySet<string> = new Set(["task_completion", "session_summary"]);

/**
 * Ids and metadata of a memory document, never its content. An agent-scoped
 * memory is private to its owner, and its name, key and tags often quote the
 * content, so only swarm-scoped rows carry them.
 */
function memoryRef(memory: AgentMemory, chunks: number): MemoryRef {
  return {
    id: memory.id,
    scope: memory.scope,
    source: memory.source,
    ownerAgentId: memory.agentId,
    chunks,
    ...(chunks === 1
      ? {
          version: memory.version ?? 1,
          ...(memory.contentHash ? { contentHash: memory.contentHash } : {}),
        }
      : {}),
    ...(memory.sourceTaskId ? { sourceTaskId: memory.sourceTaskId } : {}),
    ...(memory.scope === "swarm"
      ? { ...(memory.key ? { key: memory.key } : {}), name: memory.name, tags: memory.tags }
      : {}),
  };
}

/**
 * Announce one logical memory write on `memory.<action>` once the caller's
 * transaction commits; a rollback announces nothing. Call it inside the write's
 * transaction. `memory` is the document's first chunk, `memoryIds` every chunk
 * the write touched.
 */
export function emitMemoryChanged(
  action: MemoryChangedEvent["action"],
  memory: AgentMemory,
  memoryIds: string[],
  extra: { actorAgentId?: string | null; previousKey?: string | null; replaced?: boolean } = {},
): void {
  const event: MemoryChangedEvent = {
    action,
    memoryIds,
    memory: memoryRef(memory, memoryIds.length),
    ...(action === "moved" && memory.scope === "swarm" && extra.previousKey
      ? { previousKey: extra.previousKey }
      : {}),
    ...(extra.replaced ? { replaced: true } : {}),
    ...(extra.actorAgentId ? { actorAgentId: extra.actorAgentId } : {}),
    automatic: AUTOMATIC_SOURCES.has(memory.source),
    changeId:
      action === "edited" || action === "moved"
        ? `${memory.id}:v${memory.version ?? 1}`
        : `${memory.id}:${action}`,
    at: new Date().toISOString(),
  };
  getStorage().afterCommit(() => {
    try {
      workflowEventBus.emit(`memory.${action}`, event);
    } catch (error) {
      console.error(
        `[memory] memory.${action} event not emitted:`,
        scrubSecrets(error instanceof Error ? error.message : String(error)),
      );
    }
  });
}
