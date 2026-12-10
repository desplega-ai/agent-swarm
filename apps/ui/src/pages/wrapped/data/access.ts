// The Wrapped access gate. The header button and the settings page import this file,
// so it stays small: no loader, one line of SQL.

import { useQuery } from "@tanstack/react-query";
import { api } from "@/api/client";
import { useDbDialect } from "@/api/hooks/use-db-query";
import { isDemoMode } from "@/lib/deployment-config";
import { useCanRequest, useIsAdmin } from "@/lib/use-can";
import type { WrappedAccess } from "../types";
import { isSwarmOldEnough, resolveWrappedAccess } from "./access-state";

export { isWrappedSeason, wrappedYear } from "./season";

/**
 * Same gate as the Debug page, plus the db-query probe. Pass `enabled: false`
 * where the answer is not shown (out of season): no probe runs and the
 * answer stays "loading". Demo builds (`VITE_DEMO_MODE=true`) turn Wrapped off
 * without probing `/api/db-query`.
 */
export function useWrappedAccess(enabled = true): WrappedAccess {
  // The server runs SQL only for a role with full access. Until a fresh
  // whoami answers, a role that may have full access is still loading.
  const canQuery = useCanRequest();
  const mayHaveFullAccess = useIsAdmin();
  const probe = useDbDialect(enabled && !isDemoMode && canQuery);
  return resolveWrappedAccess({
    enabled,
    demoMode: isDemoMode,
    canQuery,
    mayHaveFullAccess,
    probe,
  });
}

/**
 * True once the swarm's first task is a week old, so the header button and the
 * auto-open skip a fresh swarm. Settings > Fun stuff and `/wrapped` ignore it.
 * Pass `enabled: false` until access is "allowed": the probe needs db-query.
 */
export function useSwarmOldEnough(enabled: boolean): boolean {
  const old = useQuery({
    queryKey: ["wrapped-swarm-old-enough"],
    enabled,
    // Indexed on `createdAt`, the same SQL on both engines.
    queryFn: async () =>
      isSwarmOldEnough(
        (await api.dbQuery('SELECT MIN("createdAt") AS first FROM agent_tasks')).rows[0]?.[0],
        new Date(),
      ),
    // A week old stays a week old. Until then a refocused dashboard asks again.
    staleTime: (query) => (query.state.data ? Number.POSITIVE_INFINITY : 0),
    retry: false,
  });
  return old.data === true;
}
