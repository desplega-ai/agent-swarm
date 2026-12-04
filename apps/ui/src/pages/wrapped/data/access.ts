// The Wrapped access gate. The header button and the settings page import this file,
// so it stays small: no loader, no SQL text.

import { useDbDialect } from "@/api/hooks/use-db-query";
import { useCanRequest, useIsAdmin } from "@/lib/use-can";
import type { WrappedAccess } from "../types";
import { dbQueryErrorStatus } from "./query-error";

export { isWrappedSeason, wrappedYear } from "./season";

/**
 * Same gate as the Debug page, plus the db-query probe. Pass `enabled: false`
 * where the answer is not shown (out of season): no probe runs and the
 * answer stays "loading".
 */
export function useWrappedAccess(enabled = true): WrappedAccess {
  // The server runs SQL only for a role with full access. Until a fresh
  // whoami answers, a role that may have full access is still loading.
  const canQuery = useCanRequest();
  const mayHaveFullAccess = useIsAdmin();
  const probe = useDbDialect(enabled && canQuery);
  if (!enabled) return "loading";
  if (!canQuery) return mayHaveFullAccess ? "loading" : "denied";
  if (probe.data) return "allowed";
  if (probe.isError) return dbQueryErrorStatus(probe.error) === 403 ? "denied" : "unavailable";
  return "loading";
}
