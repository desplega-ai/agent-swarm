import { defaultShouldDehydrateQuery, type Query } from "@tanstack/react-query";
import type { PersistedClient } from "@tanstack/react-query-persist-client";

/**
 * The query roots the localStorage persister writes: the shell and the main
 * lists, so a reload paints at once, plus `config` (env-presence) so the
 * organization-name gate decides without waiting for a fetch. Everything else stays in memory: Page
 * bodies run to MBs, and agent-fs, Cmd+K, favorites, person detail and model
 * groups must never restore a stale or private copy.
 */
const PERSISTED = new Set<unknown>([
  "whoami",
  "status",
  "health",
  "stats",
  "metrics",
  "onboarding",
  "users",
  "agents",
  "config",
  "configs",
  "tasks",
  "task",
  "sessions",
  "session",
  "session-tree",
  "workflows",
  "scheduled-tasks",
  "pages",
  "page-meta",
  "apps",
  "approval-requests",
  "dashboard-costs",
  "credential-missing-agents",
  "repos",
]);

/** The persister writes at most this often: each write serializes the whole persisted cache. */
export const PERSIST_THROTTLE_MS = 5_000;

/**
 * A session detail with more tasks than this stays in memory. The persister
 * writes the whole cache to localStorage synchronously on the main thread
 * after every poll, and a long session's chain runs to megabytes.
 */
export const MAX_PERSISTED_SESSION_TASKS = 100;

/** Which queries the localStorage persister writes. */
export function shouldPersistQuery(query: Query): boolean {
  if (!defaultShouldDehydrateQuery(query)) return false;
  const [root] = query.queryKey;
  if (!PERSISTED.has(root)) return false;
  // A task's detail only: its logs, context and files are large and refetched on open.
  if (root === "task" && query.queryKey.length > 2) return false;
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
