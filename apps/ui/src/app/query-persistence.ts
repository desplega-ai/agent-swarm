import { defaultShouldDehydrateQuery, type Query } from "@tanstack/react-query";
import type { PersistedClient } from "@tanstack/react-query-persist-client";
import { PALETTE_QUERY_ROOT } from "../lib/command-palette/identity";

/** Query roots kept in memory only. */
const MEMORY_ONLY = new Set<unknown>([
  // agent-fs results: Comb's file bytes, comments, and the human's identity.
  "agent-fs",
  // Cmd+K search answers, which can name a user's private tasks.
  PALETTE_QUERY_ROOT,
  // Stars. A restored copy counts as fresh for the 30 s staleTime, so a reload right after
  // a toggle could show the old star until the next fetch.
  "favorites",
  // Page bodies. The page view never treats them as stale, so a restored copy would hide
  // an update made through the API until the persisted cache expires.
  "page-metadata",
  // Person detail. The persister writes at most once a second, so a reload right after a
  // profile save restored the pre-save copy, and the form showed the old Title first.
  "user",
  // Model groups: same once-a-second race, a reload right after a reorder restored the old order.
  "model-groups",
]);

/**
 * A session detail with more tasks than this stays in memory. The persister
 * writes the whole cache to localStorage synchronously on the main thread
 * after every poll, and a long session's chain runs to megabytes.
 */
export const MAX_PERSISTED_SESSION_TASKS = 100;

/** Which queries the localStorage persister writes. */
export function shouldPersistQuery(query: Query): boolean {
  if (!defaultShouldDehydrateQuery(query)) return false;
  const [root, , part] = query.queryKey;
  if (MEMORY_ONLY.has(root)) return false;
  // Raw harness logs: large, and refetched whenever a task card opens them.
  if (root === "task" && part === "session-logs") return false;
  if (root === "session") {
    const chain = (query.state.data as { chain?: unknown } | undefined)?.chain;
    if (Array.isArray(chain) && chain.length > MAX_PERSISTED_SESSION_TASKS) return false;
  }
  return true;
}

/**
 * Parses the stored cache and drops the queries this build would not write. An older
 * build with the same buster may have saved them, and they would restore stale data.
 */
export function restorePersistedCache(cache: string): PersistedClient {
  const client = JSON.parse(cache) as PersistedClient;
  const queries = client.clientState?.queries;
  if (Array.isArray(queries)) {
    // A dehydrated query carries the queryKey and state that shouldPersistQuery reads.
    client.clientState.queries = queries.filter((query) =>
      shouldPersistQuery(query as unknown as Query),
    );
  }
  return client;
}
