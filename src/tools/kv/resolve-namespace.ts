import { extensionStateNamespace } from "@desplega/extensions/runtime-operations";
import { getTaskById } from "@/be/db";
import { agentContextKey } from "@/tasks/context-key";
import { type RequestInfo, requestExtension } from "@/tools/utils";

/**
 * Resolve the KV namespace for an MCP tool call.
 *
 * Tools call this when the user didn't pass an explicit `namespace`. The MCP
 * `RequestInfo` exposes `sourceTaskId` (from `X-Source-Task-Id` header) and
 * `agentId` (from `X-Agent-ID`), mirroring the HTTP-layer precedence:
 *
 *   1. explicit `namespace` (handled by the tool, not us)
 *   2. `sourceTaskId` → that task's `contextKey`
 *   3. `agentId` → `task:agent:<id>`
 *   4. nothing — caller is told to pass `namespace`
 *
 * Note: MCP doesn't carry `X-Page-Id` (pages call the REST surface directly
 * via the browser SDK, not MCP), so page-scoped resolution is HTTP-only.
 */
export interface ResolvedNamespace {
  namespace: string;
  source: "explicit" | "task" | "agent";
}

export async function resolveNamespace(
  explicit: string | undefined,
  info: RequestInfo,
): Promise<ResolvedNamespace | { error: string }> {
  if (explicit && explicit.length > 0) {
    return { namespace: explicit, source: "explicit" };
  }

  // An extension principal has no task or agent: its default is its own state namespace.
  const extension = requestExtension(info);
  if (extension) {
    return { namespace: extensionStateNamespace(extension.extensionId), source: "explicit" };
  }

  if (info.sourceTaskId) {
    const task = await getTaskById(info.sourceTaskId);
    if (task?.contextKey) {
      return { namespace: task.contextKey, source: "task" };
    }
    if (task?.agentId) {
      try {
        return { namespace: agentContextKey({ agentId: task.agentId }), source: "agent" };
      } catch {
        // fall through
      }
    }
  }

  if (info.agentId) {
    try {
      return { namespace: agentContextKey({ agentId: info.agentId }), source: "agent" };
    } catch {
      // fall through to error
    }
  }

  return {
    error: "namespace could not be resolved — pass `namespace` or run with X-Agent-ID set",
  };
}
