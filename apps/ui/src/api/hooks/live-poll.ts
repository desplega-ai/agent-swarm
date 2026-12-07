/**
 * The poll of a query that shows live state: task, session, agent and run
 * status, costs that tick while work runs. No query polls by default
 * (`app/providers.tsx`); the rest refetch on mount, window focus and the
 * mutations that change them.
 */
export const LIVE_POLL_MS = 10_000;
