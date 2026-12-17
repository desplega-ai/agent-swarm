/**
 * Ontology origin chains: the `workflow:<id>` and `action:<appId>/<name>`
 * entries a run, task or script token descends from (migration 445). A script
 * token's `objectChain` also holds durable-object identities; those are not
 * origin hops.
 */
export function ontologyChain(chain: readonly string[] | null | undefined): string[] {
  return (chain ?? []).filter(
    (entry) => entry.startsWith("workflow:") || entry.startsWith("action:"),
  );
}

/** A stored chain (JSON text) as an array; anything else is no chain. */
export function parseOriginChain(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

/** JSON text to store, or null for no chain. */
export function serializeOriginChain(chain: readonly string[] | null | undefined): string | null {
  return chain?.length ? JSON.stringify(chain) : null;
}
