import type { WrappedAccess } from "../types";
import { dbQueryErrorStatus } from "./query-error";

export interface WrappedAccessInput {
  enabled: boolean;
  demoMode: boolean;
  canQuery: boolean;
  mayHaveFullAccess: boolean;
  probe: { data?: unknown; isError: boolean; error?: unknown };
}

/** Pure access decision for Swarm Wrapped, shared by `useWrappedAccess` and unit tests. */
export function resolveWrappedAccess({
  enabled,
  demoMode,
  canQuery,
  mayHaveFullAccess,
  probe,
}: WrappedAccessInput): WrappedAccess {
  if (demoMode) return "disabled";
  if (!enabled) return "loading";
  if (!canQuery) return mayHaveFullAccess ? "loading" : "denied";
  if (probe.data) return "allowed";
  if (probe.isError) return dbQueryErrorStatus(probe.error) === 403 ? "denied" : "unavailable";
  return "loading";
}
