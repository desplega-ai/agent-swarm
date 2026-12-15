import type { MemoryWriteEvent, MemoryWriteTarget } from "@/extensions/contract";
import { dispatchPre, extensionIdForAgent, hasHandlers } from "@/extensions/dispatcher";
import type { AgentMemory } from "@/types";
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

/** The writer of a tool call. Memory tools are swarm MCP tools, so a call is never `native`. */
export function toolWriter(
  requestInfo: { agentId?: string; callOrigin: "mcp" | "script-sdk" | "extension" | "native" },
  isLead: boolean,
): MemoryWriteEvent["writer"] {
  return {
    agentId: requestInfo.agentId ?? null,
    isLead,
    origin: requestInfo.callOrigin === "native" ? "mcp" : requestInfo.callOrigin,
  };
}

/** The stored document a write targets, as `pre.memory.write` sees it. */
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
 * extension making the write through its own `ctx.swarm` is not asked about it.
 * Returns the veto, or null when the write may go ahead.
 */
export async function gateMemoryWrite(
  input: Omit<MemoryWriteEvent, "writeId">,
): Promise<MemoryWriteVeto | null> {
  if (!hasHandlers("pre.memory.write")) return null;
  const event: MemoryWriteEvent = {
    ...input,
    ...(input.content === undefined ? {} : { content: scrubSecrets(input.content) }),
    writeId: crypto.randomUUID(),
  };
  const result = await dispatchPre("pre.memory.write", event, {
    skipExtensionId: extensionIdForAgent(input.writer.agentId),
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
