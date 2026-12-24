import { type QueryClient, useQuery } from "@tanstack/react-query";
import { useEffect } from "react";
import { taskListTitle } from "@/lib/task-title";
import { api } from "../client";
import type { InboxResponse, InboxShelf, InboxStory, InboxThing } from "../types";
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

/**
 * One shelf of this person's inbox (`GET /api/inbox`). Nothing is sent without a person. While the
 * list is `live` (see `useInboxRealtime`), the poll is only for what the swarm does not tell.
 */
export function useInbox(userId: string | null, shelf: InboxShelf = "queue", live = false) {
  return useQuery({
    queryKey: inboxKey(userId, shelf),
    queryFn: () => api.fetchInbox(shelf),
    select: withTitles,
    enabled: userId !== null,
    refetchInterval: live ? 60_000 : LIVE_POLL_MS,
    // The page renders on each answer of the API, also an equal one: "2m ago" must not stand still.
    notifyOnChangeProps: ["data", "dataUpdatedAt", "isError"],
  });
}

const withSessionTitle = <T extends InboxThing>(thing: T): T =>
  thing.kind === "task" ? { ...thing, title: taskListTitle({ task: thing.title ?? "" }) } : thing;

function withStoryTitles(story: InboxStory): InboxStory {
  return {
    ...story,
    things: story.things.map(withSessionTitle),
    sessions: story.sessions.map((session) => ({
      ...session,
      title: taskListTitle({ task: session.title }),
    })),
    events: story.events.map((event) => ({
      ...event,
      thing: withSessionTitle(event.thing),
      detail:
        event.verb === "wrote" ? taskListTitle({ task: event.detail ?? "" }) || null : event.detail,
    })),
  };
}

/**
 * What happened around the open item. It is read again after each answer of the list (`listAt`),
 * because the list knows first that an item left: the story of that one is a 404. With null, it
 * stays as it is: the item left, or another part of the page reads it already.
 */
export function useInboxStory(userId: string, itemId: string, listAt: number | null) {
  const query = useQuery({
    // Not under "inbox": a write asks for the list only.
    queryKey: ["inbox-story", userId, itemId],
    queryFn: () => api.fetchInboxStory(itemId),
    select: withStoryTitles,
    refetchOnMount: listAt !== null,
  });
  const { refetch } = query;
  // A new answer of the list starts it.
  useEffect(() => {
    if (listAt !== null) void refetch({ cancelRefetch: false });
  }, [refetch, listAt]);
  return query;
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
