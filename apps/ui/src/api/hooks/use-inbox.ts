import { type QueryClient, useQuery } from "@tanstack/react-query";
import { taskListTitle } from "@/lib/task-title";
import { api } from "../client";
import type { InboxResponse, InboxShelf } from "../types";
import { LIVE_POLL_MS } from "./live-poll";
import { SESSION_TREE_KEY } from "./session-query-keys";

export function inboxKey(userId: string | null, shelf: InboxShelf) {
  return ["inbox", userId, shelf];
}

/** A session without a title has its prompt as the title: show it as the other lists do. */
function withTitles(response: InboxResponse): InboxResponse {
  const items = response.items.map((item) =>
    item.id.startsWith("task:") ? { ...item, title: taskListTitle({ task: item.title }) } : item,
  );
  return { ...response, items };
}

/** One shelf of this person's inbox (`GET /api/inbox`). Nothing is sent without a person. */
export function useInbox(userId: string | null, shelf: InboxShelf = "queue") {
  return useQuery({
    queryKey: inboxKey(userId, shelf),
    queryFn: () => api.fetchInbox(shelf),
    select: withTitles,
    enabled: userId !== null,
    refetchInterval: LIVE_POLL_MS,
    // The page renders on each answer of the API, also an equal one: "2m ago" must not stand still.
    notifyOnChangeProps: ["data", "dataUpdatedAt", "isError"],
  });
}

/**
 * After a write: Done and Later are one state in the inbox and in Sessions. Resolves when the
 * open lists of the inbox are here.
 */
export function refreshInbox(queryClient: QueryClient): Promise<void> {
  for (const key of [SESSION_TREE_KEY, ["sessions"], ["session"], ["inbox-state"]])
    void queryClient.invalidateQueries({ queryKey: key });
  return queryClient.invalidateQueries({ queryKey: ["inbox"] });
}
