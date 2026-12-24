/**
 * Sessions surface (Phase 4 ≥1.76.0) — react-query bindings for the
 * `/api/sessions` endpoints.
 *
 * - `useSessions()` powers the `/sessions` sidebar list (root-task chains
 *   ordered by chain-wide last activity). Filter (`source`) and search
 *   (`q`) are pushed up to the API, so the UI never filters in memory. The
 *   data is one page (`sessions`, `total`, `limit`, `offset`).
 * - `useSession(rootTaskId)` returns the full chain payload for the
 *   selected session.
 *
 * Soft-degrade: callers must wrap usage in `useFeatureGate("1.76.0")` so
 * older API servers (which 404 these endpoints) don't render the surface.
 */

import { type QueryClient, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { useCurrentUser } from "@/contexts/current-user-context";
import { holdSessionExtras, withSessionExtras } from "@/lib/session-extras";
import { sessionSharesMutationOptions } from "@/lib/session-shares-mutation";
import { sharesInput } from "@/lib/session-sharing";
import { useSessionsFilter } from "@/lib/sessions-show";
import { SESSION_SETTLED_POLL_MS, sessionRefetchInterval } from "@/lib/task-activity";
import { api } from "../client";
import type { SessionDetailResponse } from "../types";
import { LIVE_POLL_MS } from "./live-poll";
import {
  sessionDetailKey,
  sessionListKey,
  sessionListParams,
  type UseSessionsOptions,
} from "./session-query-keys";

export {
  SESSION_LIST_KEY,
  type SessionListParams,
  sessionDetailKey,
  sessionListParamsOf,
  type UseSessionsOptions,
} from "./session-query-keys";

/**
 * The query of one session list page. `useSessions` uses it, and so does a
 * view that loads several lists at once (`useQueries`), so both share one
 * cache entry per page.
 */
export function sessionsQueryOptions(userId: string | null, options?: UseSessionsOptions) {
  const params = sessionListParams(options);
  return {
    queryKey: sessionListKey(userId, params),
    queryFn: () => api.listSessions(params),
    enabled: options?.enabled ?? true,
    refetchInterval: LIVE_POLL_MS,
  };
}

/** `refetchInterval` replaces the `LIVE_POLL_MS` poll for this reader. */
export function useSessions(options?: UseSessionsOptions, poll?: { refetchInterval?: number }) {
  const { userId } = useCurrentUser();
  useSessionsFilter();
  return useQuery({
    ...sessionsQueryOptions(userId ?? null, options),
    ...(poll?.refetchInterval !== undefined && { refetchInterval: poll.refetchInterval }),
  });
}

/** The HTTP status a failed session fetch carried (403: no access). */
export function sessionErrorStatus(error: unknown): number | undefined {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" ? status : undefined;
}

/** A tab in the background polls its session this often (sessions v2 tab strip). */
const BACKGROUND_SESSION_POLL_MS = 30_000;

/**
 * How a `useSession` caller polls. `pane` (the default): 4s while a task is
 * active, else 10s. `background`: every 30s, for a tab that needs only its
 * title and state. `off`: no timer of its own, for a reader of a session
 * that a pane or a tab already polls (each observer runs its own timer).
 */
export type SessionPoll = "pane" | "background" | "off";

/**
 * How long a cached session detail stays fresh across tab switches: 4s while a
 * task is active, 30s once settled (matching the background tab poll cadence).
 * Active panes still poll every 10s via `refetchInterval`.
 */
function sessionStaleTime(data: Parameters<typeof sessionRefetchInterval>[0]): number {
  const interval = sessionRefetchInterval(data);
  return interval === SESSION_SETTLED_POLL_MS ? BACKGROUND_SESSION_POLL_MS : interval;
}

/**
 * Shared query options for one session detail, used by `useSession` and
 * `prefetchSession`. The first load asks for the core only, so the task paints
 * as soon as its own data is there; `sessionExtrasQueryOptions` fills in the
 * rest. A later poll is one full request.
 */
function sessionDetailQueryOptions(rootTaskId: string, userId: string | null) {
  const queryKey = sessionDetailKey(rootTaskId, userId);
  return {
    queryKey,
    queryFn: async ({ client }: { client: QueryClient }) =>
      client.getQueryData(queryKey)
        ? api.getSession(rootTaskId)
        : holdSessionExtras(await api.getSession(rootTaskId, "core")),
    staleTime: (query: { state: { data?: Parameters<typeof sessionRefetchInterval>[0] } }) =>
      sessionStaleTime(query.state.data),
  };
}

/**
 * One request for the extras of a whole session. They go into the cached
 * detail, so every reader sees one complete session. When it fails, the next
 * poll of the detail brings them.
 */
function sessionExtrasQueryOptions(rootTaskId: string, userId: string | null) {
  return {
    queryKey: ["session-extras", rootTaskId, userId],
    queryFn: async ({ client }: { client: QueryClient }) => {
      const extras = await api.getSessionExtras(rootTaskId);
      client.setQueryData<SessionDetailResponse>(sessionDetailKey(rootTaskId, userId), (detail) =>
        withSessionExtras(detail, extras),
      );
      return null;
    },
    staleTime: 0,
  };
}

/** Loads a session before its click (a sidebar row's hover or pointerdown): core, then extras. */
export async function prefetchSession(
  queryClient: QueryClient,
  rootTaskId: string,
  userId: string | null,
) {
  await queryClient.prefetchQuery(sessionDetailQueryOptions(rootTaskId, userId));
  const detail = queryClient.getQueryData<SessionDetailResponse>(
    sessionDetailKey(rootTaskId, userId),
  );
  if (detail?.extrasOmitted) {
    await queryClient.prefetchQuery(sessionExtrasQueryOptions(rootTaskId, userId));
  }
}

/** Loads the extras of a session whose cached detail is still core only (`extrasOmitted`). */
export function useSessionExtras(rootTaskId: string) {
  const { userId } = useCurrentUser();
  useQuery(sessionExtrasQueryOptions(rootTaskId, userId ?? null));
}

export function useSession(rootTaskId: string | undefined, options?: { poll?: SessionPoll }) {
  // The detail carries the viewer's access and read state, so it is cached
  // per dashboard user: after a switch of user, the pane shows that user's
  // access and read state, never the cached one of the previous user.
  // Read-on-open keys its once-per-open mark by user too.
  const { userId } = useCurrentUser();
  const poll = options?.poll ?? "pane";
  return useQuery({
    ...sessionDetailQueryOptions(rootTaskId ?? "", userId ?? null),
    enabled: !!rootTaskId,
    // A 403 does not get better with retries; it changes when the owner shares.
    retry: (failureCount, error) => sessionErrorStatus(error) !== 403 && failureCount < 3,
    // 4s while any task is active so live
    // progress keeps up, back to 10s once the chain settles (never stops).
    refetchInterval: (query) =>
      poll === "off"
        ? false
        : poll === "background"
          ? BACKGROUND_SESSION_POLL_MS
          : sessionRefetchInterval(query.state.data),
  });
}

/**
 * Active shares of a session. `data === null` means the API predates session
 * sharing (404): hide the Share button.
 */
export function useSessionShares(rootTaskId: string | undefined, enabled = true) {
  return useQuery({
    queryKey: ["session-shares", rootTaskId],
    queryFn: () => api.getSessionShares(rootTaskId!),
    enabled: !!rootTaskId && enabled,
  });
}

/** Apply a full share state. Optimistic: the dialog shows the change at once. */
export function useUpdateSessionShares(rootTaskId: string) {
  const queryClient = useQueryClient();
  return useMutation(
    sessionSharesMutationOptions(
      queryClient,
      rootTaskId,
      (next) => api.putSessionShares(rootTaskId, sharesInput(next)),
      (error) => toast.error(error instanceof Error ? error.message : "Couldn't update sharing"),
    ),
  );
}

/** Set (non-empty string) or clear (`null`) a session's custom display title. */
export function useUpdateSessionTitle() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, title }: { id: string; title: string | null }) =>
      api.updateTaskTitle(id, title),
    onSuccess: (task) => {
      queryClient.invalidateQueries({ queryKey: ["sessions"] });
      queryClient.invalidateQueries({ queryKey: ["session", task.id] });
      queryClient.invalidateQueries({ queryKey: ["task", task.id] });
    },
  });
}
