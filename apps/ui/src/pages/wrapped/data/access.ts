// The Wrapped access gate. The header button and the settings page import this file,
// so it stays small: no loader, no SQL text.

import { useDbDialect } from "@/api/hooks/use-db-query";
import { isDemoMode } from "@/lib/deployment-config";
import { useCanRequest, useIsAdmin } from "@/lib/use-can";
import type { WrappedAccess } from "../types";
import { resolveWrappedAccess } from "./access-state";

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
