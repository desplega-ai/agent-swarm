import type { ExtensionPrincipal } from "../rbac/types";

export const EXTENSION_STATE_OPERATIONS = ["kv-get", "kv-set", "kv-incr", "kv-delete"] as const;

type CatalogRuntimePolicy = {
  operations: readonly string[];
  sharedNamespaces?: readonly string[];
};

// Only verified catalog content receives these grants. Names alone grant no access.
const CATALOG_RUNTIME_POLICIES: Record<string, CatalogRuntimePolicy> = {
  "task-digest": { operations: ["get-tasks"] },
  "notify-on-complete": { operations: ["slack-post"] },
  "sql-admin-only": { operations: ["db-query"] },
  "comms-adherence-gate": {
    operations: ["db-query"],
    sharedNamespaces: ["ext:comms-gate"],
  },
  "slack-reply-gate": {
    operations: ["system-one-decide"],
    sharedNamespaces: ["ext:slack-reply-gate"],
  },
};

function stateNamespaceGrant(namespace: string): string {
  return `kv-namespace:${namespace}`;
}

export function catalogExtensionOperations(name: string): string[] {
  const policy = Object.hasOwn(CATALOG_RUNTIME_POLICIES, name)
    ? CATALOG_RUNTIME_POLICIES[name]
    : undefined;
  return policy
    ? [...policy.operations, ...(policy.sharedNamespaces ?? []).map(stateNamespaceGrant)]
    : [];
}

export function extensionCanAccessState(
  principal: Pick<ExtensionPrincipal, "extensionId" | "operations">,
  namespace: string,
): boolean {
  return (
    namespace === `extension:${principal.extensionId}` ||
    principal.operations.includes(stateNamespaceGrant(namespace))
  );
}
