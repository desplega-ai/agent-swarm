// The Wrapped data layer: the react-query hooks the slides read. The page
// imports this file. Eager code (sidebar, home banner) imports `./access`.
// A one-time show, not a live list: no polling, 5 minutes stale.

import { useQuery } from "@tanstack/react-query";
import { useDbDialect } from "@/api/hooks/use-db-query";
import type { DbQueryDialect } from "@/api/types";
import type { PersonWrapped, SwarmWrapped, WrappedPerson, WrappedQuery } from "../types";
import { loadPersonWrapped, loadWrappedPeople } from "./person";
import { loadSwarmWrapped } from "./swarm";

export { isWrappedSeason, useWrappedAccess, wrappedYear } from "./access";

const STALE_MS = 5 * 60 * 1000;
const ONE_TIME = {
  staleTime: STALE_MS,
  refetchInterval: false,
  refetchOnWindowFocus: false,
  retry: false,
} as const;

/** The viewer's current UTC offset in minutes (UTC+1 is 60). */
function viewerOffsetMinutes(): number {
  return -new Date().getTimezoneOffset();
}

function toWrappedQuery<T>(
  enabled: boolean,
  dialect: { data?: DbQueryDialect; isError: boolean },
  query: { data?: T; isError: boolean },
): WrappedQuery<T> {
  if (!enabled) return { data: undefined, isLoading: false };
  return {
    data: query.data,
    isLoading: query.data === undefined && !dialect.isError && !query.isError,
  };
}

export function useSwarmWrapped(year: number, enabled: boolean): WrappedQuery<SwarmWrapped> {
  const dialect = useDbDialect(enabled);
  const offset = viewerOffsetMinutes();
  const query = useQuery({
    queryKey: ["wrapped", "swarm", year, dialect.data, offset],
    queryFn: () => loadSwarmWrapped(year, dialect.data as DbQueryDialect, offset, Date.now()),
    enabled: enabled && !!dialect.data,
    ...ONE_TIME,
  });
  return toWrappedQuery(enabled, dialect, query);
}

/** People with at least one direct ask in the year, most asks first. */
export function useWrappedPeople(year: number, enabled: boolean): WrappedQuery<WrappedPerson[]> {
  const dialect = useDbDialect(enabled);
  const offset = viewerOffsetMinutes();
  const query = useQuery({
    queryKey: ["wrapped", "people", year, dialect.data, offset],
    queryFn: () => loadWrappedPeople(year, dialect.data as DbQueryDialect, offset, Date.now()),
    enabled: enabled && !!dialect.data,
    ...ONE_TIME,
  });
  return toWrappedQuery(enabled, dialect, query);
}

export function usePersonWrapped(year: number, userId: string | null): WrappedQuery<PersonWrapped> {
  const enabled = userId !== null;
  const dialect = useDbDialect(enabled);
  const offset = viewerOffsetMinutes();
  const query = useQuery({
    queryKey: ["wrapped", "person", year, dialect.data, userId, offset],
    queryFn: () =>
      loadPersonWrapped(year, userId as string, dialect.data as DbQueryDialect, offset, Date.now()),
    enabled: enabled && !!dialect.data,
    ...ONE_TIME,
  });
  return toWrappedQuery(enabled, dialect, query);
}
