import { memoryProjectVisibilityEnabled } from "./memory/project-visibility-flag";

export const MCP_OVERFLOW_NAMESPACE = "mcp:overflow";
export const MCP_SCOPED_OVERFLOW_NAMESPACE = "mcp:overflow-v2";

function isOverflowNamespace(namespace: string, root: string): boolean {
  return namespace === root || namespace.startsWith(`${root}:`);
}

export function mcpOverflowNamespace(agentId: string): string {
  const root = memoryProjectVisibilityEnabled()
    ? MCP_SCOPED_OVERFLOW_NAMESPACE
    : MCP_OVERFLOW_NAMESPACE;
  return `${root}:${agentId}`;
}

export function mcpOverflowAuthError(
  namespace: string,
  agentId: string | undefined,
): string | null {
  const legacy = isOverflowNamespace(namespace, MCP_OVERFLOW_NAMESPACE);
  const scoped = isOverflowNamespace(namespace, MCP_SCOPED_OVERFLOW_NAMESPACE);
  if (!legacy && !scoped) return null;

  // Values spilled before project checks had only agent-wide authorization.
  if (legacy && memoryProjectVisibilityEnabled()) {
    return "MCP overflow from before project visibility was enabled is unavailable";
  }
  if (
    agentId &&
    namespace === `${scoped ? MCP_SCOPED_OVERFLOW_NAMESPACE : MCP_OVERFLOW_NAMESPACE}:${agentId}`
  ) {
    return null;
  }

  return "access to another agent's MCP overflow namespace is forbidden";
}
