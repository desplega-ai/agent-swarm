import type {
  MemoryChangedEvent,
  MemoryDocumentChangedEvent,
  MemoryPurgedEvent,
  MemoryRatedEvent,
  MemoryRef,
} from "@/extensions/contract";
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
  action: MemoryDocumentChangedEvent["action"],
  memory: AgentMemory,
  memoryIds: string[],
  extra: MemoryChangedExtra = {},
): MemoryDocumentChangedEvent {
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

/** The `memory.purged` payload for one committed expiry batch: ids only, one event per batch. */
export function memoryPurgedEvent(memoryIds: string[]): MemoryPurgedEvent {
  return {
    action: "purged",
    memoryIds,
    automatic: true,
    changeId: `purge:${memoryIds[0]}:${memoryIds.length}`,
    at: new Date().toISOString(),
  };
}

/** Ratings listed on one `memory.rated` event; `count` carries the total. */
export const MEMORY_RATED_EVENT_MAX = 100;

/**
 * The `memory.rated` payload for one rating call. Drops `reasoning` (an LLM rater can
 * quote the memory) and `referencesSource` (it can name a customer).
 */
export function memoryRatedEvent(
  ratings: { memoryId: string; signal: number; weight: number; source: string }[],
  ctx: { taskId?: string; actorAgentId?: string | null },
): MemoryRatedEvent {
  const principal = getCurrentRequestAuth();
  return {
    ...(principal?.kind === "extension" ? { originExtensionId: principal.extensionId } : {}),
    ...(ctx.taskId ? { taskId: ctx.taskId } : {}),
    ratings: ratings
      .slice(0, MEMORY_RATED_EVENT_MAX)
      .map(({ memoryId, signal, weight, source }) => ({ memoryId, signal, weight, source })),
    count: ratings.length,
    ...(ctx.actorAgentId ? { actorAgentId: ctx.actorAgentId } : {}),
    changeId: crypto.randomUUID(),
    at: new Date().toISOString(),
  };
}

function emit(name: string, event: unknown): void {
  try {
    workflowEventBus.emit(name, event);
  } catch (error) {
    console.error(
      `[memory] ${name} event not emitted:`,
      scrubSecrets(error instanceof Error ? error.message : String(error)),
    );
  }
}

/** Publish a built event. Call it only from `afterCommit`. */
export function emitMemoryChanged(event: MemoryChangedEvent): void {
  emit(`memory.${event.action}`, event);
}

/** Publish a built rating event. Call it only from `afterCommit`. */
export function emitMemoryRated(event: MemoryRatedEvent): void {
  emit("memory.rated", event);
}
