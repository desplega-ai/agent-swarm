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

/** Days a swarm runs before Wrapped surfaces by itself: a fresh swarm has nothing to review. */
export const WRAPPED_MIN_SWARM_AGE_DAYS = 7;

/** True when the first task (`firstTaskAt`, a db-query cell) is at least a week before `now`. */
export function isSwarmOldEnough(firstTaskAt: unknown, now: Date): boolean {
  const first = typeof firstTaskAt === "string" ? Date.parse(firstTaskAt) : Number.NaN;
  return now.getTime() - first >= WRAPPED_MIN_SWARM_AGE_DAYS * 24 * 60 * 60 * 1000;
}
