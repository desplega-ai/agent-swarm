import type { MemoryChangedEvent, MemoryRef } from "@/extensions/contract";
import type { AgentMemory } from "@/types";
import { getCurrentRequestAuth } from "@/utils/request-auth-context";
import { scrubSecrets } from "@/utils/secret-scrubber";
import { workflowEventBus } from "@/workflows/event-bus";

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

export interface MemoryChangedExtra {
  /** The agent making the write, not the owner. Null or left out: unknown, or the server itself. */
  actorAgentId?: string | null;
  previousKey?: string | null;
  replaced?: boolean;
}

/**
 * The `memory.<action>` payload for one logical memory write. `memory` is the
 * document's first chunk, `memoryIds` every chunk the write touched. Build it
 * inside the write's transaction and hand it to `emitMemoryChanged` from
 * `afterCommit`, so a rollback (also of an outer transaction) announces nothing.
 */
export function memoryChangedEvent(
  action: MemoryChangedEvent["action"],
  memory: AgentMemory,
  memoryIds: string[],
  extra: MemoryChangedExtra = {},
): MemoryChangedEvent {
  const principal = getCurrentRequestAuth();
  return {
    ...(principal?.kind === "extension" ? { originExtensionId: principal.extensionId } : {}),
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
}

/** Publish a built event. Call it only from `afterCommit`. */
export function emitMemoryChanged(event: MemoryChangedEvent): void {
  try {
    workflowEventBus.emit(`memory.${event.action}`, event);
  } catch (error) {
    console.error(
      `[memory] memory.${event.action} event not emitted:`,
      scrubSecrets(error instanceof Error ? error.message : String(error)),
    );
  }
}
