import { getMemoryStore } from "@/be/memory";
import type { JudgedMemoryRow } from "@/be/memory/write-conflict";
import type { MemoryWriteEvent, MemoryWriteTarget } from "@/extensions/contract";
import { dispatchPre, hasHandlers } from "@/extensions/dispatcher";
import type { AgentMemory } from "@/types";
import { getCurrentRequestAuth } from "@/utils/request-auth-context";
import { scrubSecrets } from "@/utils/secret-scrubber";

/** Per-handler budget. A memory write is not a per-request hot path, but scripts write serially. */
const MEMORY_WRITE_HOOK_TIMEOUT_MS = 2_000;

export interface MemoryWriteVeto {
  extension: { id: string; name: string };
  reason: string;
}

/** True when an extension handles `pre.memory.write`: lets a caller skip a lookup only the hook needs. */
export function isMemoryWriteGated(): boolean {
  return hasHandlers("pre.memory.write");
}

/**
 * The writer of a tool call, from the agent principal the tool already built for
 * `can()`. Memory tools are swarm MCP tools, so a call is never `native`.
 */
export function toolWriter(
  requestInfo: { callOrigin: "mcp" | "script-sdk" | "extension" | "native" },
  principal: { agentId: string; isLead: boolean },
): MemoryWriteEvent["writer"] {
  return {
    agentId: principal.agentId,
    isLead: principal.isLead,
    origin: requestInfo.callOrigin === "native" ? "mcp" : requestInfo.callOrigin,
  };
}

export function judgedRow(memory: AgentMemory): JudgedMemoryRow {
  return { id: memory.id, version: memory.version ?? 1 };
}

/**
 * The document a move or delete through `memory` affects, as the hook sees it.
 * A keyed document is named by its first chunk, as its post event names it,
 * whichever chunk the caller addressed.
 */
export async function memoryDocumentTarget(memory: AgentMemory): Promise<MemoryWriteTarget> {
  if (!memory.key || (memory.chunkIndex ?? 0) === 0) return memoryWriteTarget(memory);
  const first = await getMemoryStore().peekByKey(memory.key, memory.scope, memory.agentId);
  return memoryWriteTarget(first ?? memory);
}

/** The stored row a write targets, as `pre.memory.write` sees it. */
export function memoryWriteTarget(memory: AgentMemory): MemoryWriteTarget {
  const chunks = memory.totalChunks ?? 1;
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
    ...(memory.key ? { key: memory.key } : {}),
    name: memory.name,
    tags: memory.tags,
  };
}

/**
 * Ask `pre.memory.write` whether a deliberate write may run. Call it after the
 * entry point's own authorization check and before any transaction opens.
 * Fails open: a throw, a timeout or a `modify` lets the write through. The
 * extension making the write under its own identity is not asked about it.
 * Returns the veto, or null when the write may go ahead.
 */
export async function gateMemoryWrite(
  input: Omit<MemoryWriteEvent, "writeId">,
): Promise<MemoryWriteVeto | null> {
  if (!hasHandlers("pre.memory.write")) return null;
  // Storage scrubs the name, tags and content it writes: the hook sees the same text.
  const { name, tags } = input.target;
  const event: MemoryWriteEvent = {
    ...input,
    target: {
      ...input.target,
      ...(name === undefined ? {} : { name: scrubSecrets(name) }),
      ...(tags === undefined ? {} : { tags: tags.map((tag) => scrubSecrets(tag)) }),
    },
    ...(input.content === undefined ? {} : { content: scrubSecrets(input.content) }),
    writeId: crypto.randomUUID(),
  };
  const principal = getCurrentRequestAuth();
  const result = await dispatchPre("pre.memory.write", event, {
    skipExtensionId: principal?.kind === "extension" ? principal.extensionId : undefined,
    timeoutMs: MEMORY_WRITE_HOOK_TIMEOUT_MS,
    isolatePayload: true,
    validateModify: () => ({
      success: false,
      error: new Error("pre.memory.write accepts continue or block, not modify"),
    }),
  });
  return result.action === "block" ? { extension: result.extension, reason: result.reason } : null;
}

/** The caller-facing refusal: a tool error on MCP, the 409 body on HTTP. */
export function memoryWriteBlockedMessage(
  operation: MemoryWriteEvent["operation"],
  veto: MemoryWriteVeto,
): string {
  return `Extension "${veto.extension.name}" blocked this memory ${operation}: ${veto.reason}`;
}
