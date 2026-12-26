import {
  keepPreviousData,
  type Query,
  type QueryClient,
  skipToken,
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect } from "react";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { isStackId } from "@/lib/inbox-stacks";
import { taskListTitle } from "@/lib/task-title";
import { api } from "../client";
import type {
  InboxHistoryResponse,
  InboxItem,
  InboxResponse,
  InboxShelf,
  InboxStory,
  InboxThing,
} from "../types";
import { LIVE_POLL_MS } from "./live-poll";
import { SESSION_TREE_KEY } from "./session-query-keys";

/** True when the server answered that it has no history. */
const NO_HISTORY = ["inbox-no-history"];

export function inboxKey(userId: string | null, shelf: InboxShelf | "done") {
  return ["inbox", userId, shelf];
}

/** A session without a title has its prompt as the title: show it as the other lists do. */
const withTitle = (item: InboxItem): InboxItem =>
  item.id.startsWith("task:") ? { ...item, title: taskListTitle({ task: item.title }) } : item;

const withTitles = <T extends { items: InboxItem[] }>(response: T): T => ({
  ...response,
  items: response.items.map(withTitle),
});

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

/**
 * Whether the server has `GET /api/inbox/history`. The queue has `muted` since the change just
 * before it. A server between the two answers 404, and is as an older one.
 */
export function useHasHistory(queue: InboxResponse | undefined): boolean {
  const { data: isMissing } = useQuery<boolean>({ queryKey: NO_HISTORY, queryFn: skipToken });
  return queue?.muted !== undefined && !isMissing;
}

async function readHistory(cursor?: string): Promise<InboxHistoryResponse | null> {
  const page = await api.fetchInboxHistory(cursor);
  // A page can be empty before the end: it does not count.
  return page?.nextCursor && page.items.length === 0 ? readHistory(page.nextCursor) : page;
}

const allItems = ({ pages }: { pages: InboxHistoryResponse[] }) =>
  withTitles({
    items: pages.flatMap(({ items }) => items),
    truncated: Boolean(pages.at(-1)?.nextCursor),
  });

/** What left the inbox, page by page. An older API server has only the shelf Closed, as one page. */
export function useInboxHistory(userId: string | null, hasHistory: boolean) {
  const queryClient = useQueryClient();
  const query = useInfiniteQuery({
    queryKey: inboxKey(userId, "done"),
    queryFn: async ({ pageParam }): Promise<InboxHistoryResponse> => {
      const page = hasHistory ? await readHistory(pageParam) : null;
      if (page) return page;
      const closed = await api.fetchInbox("closed");
      // Only now: while a server starts again, each route can answer 404.
      if (hasHistory) queryClient.setQueryData(NO_HISTORY, true);
      return { ...closed, nextCursor: null };
    },
    initialPageParam: undefined as string | undefined,
    getNextPageParam: ({ nextCursor }) => nextCursor,
    select: allItems,
    enabled: userId !== null,
    refetchInterval: 60_000,
    // Each update reads all pages again. When nobody looks any more, it starts with one page.
    gcTime: 60_000,
    notifyOnChangeProps: ["data", "dataUpdatedAt", "isError", "isFetchingNextPage"],
  });
  const showMore = () => {
    if (query.hasNextPage && !query.isFetchingNextPage) void query.fetchNextPage();
  };
  return { ...query, showMore };
}

/** The most characters of a search that the server takes. */
const MAX_SEARCH = 200;

/** What the server finds in Done, also where no page is loaded. A new word stops the search before it. */
export function useHistorySearch(userId: string | null, words: readonly string[]) {
  // A word that is cut still finds itself.
  const search = words.join(" ").slice(0, MAX_SEARCH);
  const asked = useDebouncedValue(search);
  const { data, isError, isPlaceholderData, refetch } = useQuery({
    queryKey: [...inboxKey(userId, "done"), asked],
    queryFn: async ({ signal }) => {
      const answer = await api.fetchInboxHistory(undefined, asked, signal);
      if (!answer) throw new Error("The server has no history.");
      return answer;
    },
    select: withTitles,
    enabled: userId !== null && asked !== "",
    placeholderData: keepPreviousData,
    gcTime: 60_000,
  });
  const isAsked = asked === search;
  return {
    data: isAsked && !isPlaceholderData ? data : undefined,
    isError: isAsked && isError,
    refetch,
    /** The last answer, also when it was for other words. */
    last: data?.items ?? [],
  };
}

/** An item as the server has it now. With `ended`, also one that left. Null when it has none. */
export async function findInboxItem(itemId: string, ended: boolean): Promise<InboxItem | null> {
  const item = await api.fetchInboxStory(itemId, ended);
  return item && withTitle(item);
}

/** The item that only a link names, wherever it is now. */
export function useLinkedItem(userId: string, itemId: string | null) {
  return useQuery({
    queryKey: ["inbox-linked", userId, itemId],
    // The server knows no stacks.
    queryFn: () => (isStackId(itemId!) ? null : findInboxItem(itemId!, true)),
    enabled: itemId !== null,
    // The next link asks again.
    gcTime: 0,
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
export function useInboxStory(userId: string, item: InboxItem, listAt: number | null) {
  const query = useQuery({
    // Not under "inbox": a write asks for the list only.
    queryKey: ["inbox-story", userId, item.id],
    queryFn: async () => {
      const story = await api.fetchInboxStory(item.id, item.ended !== undefined);
      // The page keeps the story that it has.
      if (!story) throw new Error("The item left the inbox.");
      return story;
    },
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

/** The person asked for the next page of Done, and it is on its way. Another read would stop it. */
export const loadsNextPage = ({ state }: Query) =>
  state.fetchStatus !== "idle" && Boolean(state.fetchMeta);

/**
 * After a write: Done and Later are one state in the inbox and in Sessions. Resolves when the
 * open lists of the inbox are here.
 */
export function refreshInbox(queryClient: QueryClient): Promise<void> {
  for (const key of [SESSION_TREE_KEY, ["sessions"], ["session"], ["inbox-state"]])
    void queryClient.invalidateQueries({ queryKey: key });
  return queryClient.invalidateQueries({
    queryKey: ["inbox"],
    // The live update reads Done again after its page.
    predicate: (query) => !loadsNextPage(query),
  });
}
