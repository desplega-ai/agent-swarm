import { afterEach, describe, expect, test } from "bun:test";
import { QueryClient, type QueryKey, QueryObserver } from "@tanstack/react-query";
import { setSessionsShow } from "../../lib/sessions-show";
import { sidebarListParams } from "../../lib/sessions-v2";
import type {
  SessionDetailResponse,
  SessionListItem,
  SessionsListResponse,
  SessionTreeResponse,
} from "../types";
import {
  sessionDetailKey,
  sessionListKey,
  sessionListParams,
  sessionTreeKey,
} from "./session-query-keys";
import {
  patchTriageCaches,
  refreshAfterTriage,
  rollBackTriageCaches,
  type TriageAction,
} from "./session-triage-cache";

const USER = "user-1";
const AT = "2026-10-22T10:00:00.000Z";

function row(
  id: string,
  overrides: Partial<SessionListItem> = {},
  readState: SessionListItem["readState"] = "unread",
): SessionListItem {
  return {
    root: { id, key: `shared/task:${id}/`, source: "ui" },
    groupKey: "shared/",
    lastActivityAt: AT,
    readState,
    snoozeUntil: null,
    ...overrides,
  } as unknown as SessionListItem;
}
const running = (id: string, readState?: SessionListItem["readState"]) =>
  row(id, { latestStatus: "in_progress", needsYou: false } as Partial<SessionListItem>, readState);
const completed = (id: string, readState?: SessionListItem["readState"]) =>
  row(id, { latestStatus: "completed", needsYou: false } as Partial<SessionListItem>, readState);

function page(...sessions: SessionListItem[]): SessionsListResponse {
  return { sessions, total: sessions.length, limit: 50, offset: 0 };
}

const count = (total: number, unread: number) => ({ total, unread, running: 0, needsYou: 0 });
function tree(
  counts: Partial<Record<"inbox" | "working" | "later" | "done", [number, number]>>,
): SessionTreeResponse {
  const at = (k: keyof typeof counts) => count(...(counts[k] ?? [0, 0]));
  return {
    groups: [],
    inbox: at("inbox"),
    working: at("working"),
    later: at("later"),
    done: at("done"),
    noGroup: count(0, 0),
  } as unknown as SessionTreeResponse;
}

/** The key of a sidebar section list in one Mine / All view and source filter. */
function sectionKey(section: string, shown?: readonly string[]) {
  return sessionListKey(USER, sessionListParams(sidebarListParams(section), "mine", shown));
}

const rowsOf = (client: QueryClient, key: QueryKey) =>
  client.getQueryData<SessionsListResponse>(key)?.sessions;
const readStateOf = (client: QueryClient, key: QueryKey, id: string) =>
  rowsOf(client, key)?.find((r) => r.root.id === id)?.readState;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const unsubscribers: Array<() => void> = [];

/**
 * Cache `initial` under `key` behind a mounted observer whose fetch answers
 * `server()`, as the sidebar's mounted queries do: an invalidation refetches it.
 */
function cacheServed<T>(client: QueryClient, key: QueryKey, initial: T, server: () => T) {
  client.setQueryData(key, initial);
  const observer = new QueryObserver(client, {
    queryKey: key,
    queryFn: async () => server(),
    staleTime: Number.POSITIVE_INFINITY,
  });
  unsubscribers.push(observer.subscribe(() => {}));
}

/** Wait for the refetches an invalidation started. */
async function refetched(client: QueryClient) {
  await sleep(0);
  for (let i = 0; i < 200 && client.isFetching() > 0; i++) await sleep(1);
  expect(client.isFetching()).toBe(0);
}

/** Patch each write, then settle them in order, as overlapping mutations do. */
function writeAll(client: QueryClient, writes: Array<[string, TriageAction]>) {
  const contexts = writes.map(([id, action]) =>
    patchTriageCaches(client, USER, new Set([id]), action),
  );
  writes.forEach(([, action], i) => {
    refreshAfterTriage(client, action, contexts[i], i < writes.length - 1);
  });
  return contexts;
}

afterEach(() => {
  setSessionsShow("mine");
  while (unsubscribers.length > 0) unsubscribers.pop()?.();
});

describe("patchTriageCaches", () => {
  test("a read patches the clicked row on every cached page and the open detail, leaves counts alone, and rolls back", () => {
    const client = new QueryClient();
    const inbox = sectionKey("inbox");
    const working = sectionKey("working");
    const detail = sessionDetailKey("a", USER);
    client.setQueryData(inbox, page(completed("a"), completed("b")));
    client.setQueryData(working, page(running("a")));
    client.setQueryData(detail, { readState: "unread" } as SessionDetailResponse);
    const before = tree({ inbox: [2, 2], working: [1, 1] });
    client.setQueryData(sessionTreeKey(USER, "mine"), before);

    const context = patchTriageCaches(client, USER, new Set(["a"]), { kind: "read" });

    expect(readStateOf(client, inbox, "a")).toBe("read");
    expect(readStateOf(client, working, "a")).toBe("read");
    expect(readStateOf(client, inbox, "b")).toBe("unread");
    expect(client.getQueryData<SessionDetailResponse>(detail)?.readState).toBe("read");
    expect(client.getQueryData(sessionTreeKey(USER, "mine"))).toBe(before);

    rollBackTriageCaches(client, context);

    expect(readStateOf(client, inbox, "a")).toBe("unread");
    expect(readStateOf(client, working, "a")).toBe("unread");
    expect(client.getQueryData<SessionDetailResponse>(detail)?.readState).toBe("unread");
    expect(client.getQueryData(sessionTreeKey(USER, "mine"))).toBe(before);
  });

  test("a row moved to Done leaves the Inbox page at once, Done waits for the server, and rollback restores it", () => {
    const client = new QueryClient();
    const inbox = sectionKey("inbox");
    const before = tree({ inbox: [1, 1] });
    client.setQueryData(sessionTreeKey(USER, "mine"), before);
    client.setQueryData(inbox, page(completed("a")));

    const context = patchTriageCaches(client, USER, new Set(["a"]), { kind: "done" });

    expect(rowsOf(client, inbox)).toEqual([]);
    expect(client.getQueryData(sectionKey("done"))).toBeUndefined();
    expect(client.getQueryData(sessionTreeKey(USER, "mine"))).toBe(before);

    rollBackTriageCaches(client, context);

    expect(rowsOf(client, inbox)?.map((r) => r.root.id)).toEqual(["a"]);
  });

  // B4: Working cached [A, B, C] while A ran; A then finished and the Inbox
  // cached it. Reading C, then A, used to rank the stale Working page over the
  // Inbox one and clear B's Working badge, which flipped the bulk action.
  test("B4: reading C then A keeps B unread and lands on the server's Working count in both cache orders", async () => {
    for (const order of ["working-first", "inbox-first"] as const) {
      const client = new QueryClient();
      const inbox = sectionKey("inbox");
      const working = sectionKey("working");
      let reads = new Set<string>();
      const state = (id: string) => (reads.has(id) ? "read" : "unread");
      const cacheWorking = () =>
        cacheServed(client, working, page(running("a"), running("b"), running("c")), () =>
          page(running("b", state("b")), running("c", state("c"))),
        );
      const cacheInbox = () =>
        cacheServed(client, inbox, page(completed("a")), () => page(completed("a", state("a"))));
      if (order === "working-first") {
        cacheWorking();
        cacheInbox();
      } else {
        cacheInbox();
        cacheWorking();
      }
      const serverTree = () =>
        tree({
          inbox: [1, reads.has("a") ? 0 : 1],
          working: [2, ["b", "c"].filter((id) => !reads.has(id)).length],
        });
      cacheServed(client, sessionTreeKey(USER, "mine"), serverTree(), serverTree);

      reads = new Set(["c", "a"]);
      writeAll(client, [
        ["c", { kind: "read" }],
        ["a", { kind: "read" }],
      ]);

      // Before the refetch: only the clicked rows changed; B keeps its badge.
      expect(readStateOf(client, working, "b")).toBe("unread");
      expect(readStateOf(client, working, "c")).toBe("read");
      expect(readStateOf(client, inbox, "a")).toBe("read");
      await refetched(client);

      const after = client.getQueryData<SessionTreeResponse>(sessionTreeKey(USER, "mine"));
      expect(after?.working.unread).toBe(1);
      expect(after?.inbox.unread).toBe(0);
      // The Working bulk action reads this count: B is still unread, so it stays Mark read.
      expect(after?.working.unread ?? 0).toBeGreaterThan(0);
      expect(readStateOf(client, working, "b")).toBe("unread");
      expect(rowsOf(client, working)?.map((r) => r.root.id)).toEqual(["b", "c"]);
      client.clear();
    }
  });

  // B4, the earlier variant: running A cached with Slack shown, Slack hidden,
  // then A cached completed in the Inbox. Reading A cleared B's Working count.
  test("B4: reading A after hiding Slack keeps B's Working count at the server's value in both cache orders", async () => {
    const withSlack = ["comb", "slack", "ui"];
    const withoutSlack = ["comb", "ui"];
    for (const order of ["working-first", "inbox-first"] as const) {
      const client = new QueryClient();
      const working = sectionKey("working", withSlack);
      const inbox = sectionKey("inbox", withoutSlack);
      let readA = false;
      const cacheWorking = () =>
        cacheServed(client, working, page(running("a"), running("b")), () => page(running("b")));
      const cacheInbox = () =>
        cacheServed(client, inbox, page(completed("a")), () =>
          page(completed("a", readA ? "read" : "unread")),
        );
      if (order === "working-first") {
        cacheWorking();
        cacheInbox();
      } else {
        cacheInbox();
        cacheWorking();
      }
      const treeKey = sessionTreeKey(USER, "mine", withoutSlack);
      const serverTree = () => tree({ inbox: [1, readA ? 0 : 1], working: [1, 1] });
      cacheServed(client, treeKey, serverTree(), serverTree);

      readA = true;
      writeAll(client, [["a", { kind: "read" }]]);

      expect(client.getQueryData<SessionTreeResponse>(treeKey)?.working.unread).toBe(1);
      await refetched(client);

      const after = client.getQueryData<SessionTreeResponse>(treeKey);
      expect(after?.working.unread).toBe(1);
      expect(after?.inbox.unread).toBe(0);
      expect(readStateOf(client, working, "b")).toBe("unread");
      expect(readStateOf(client, inbox, "a")).toBe("read");
      client.clear();
    }
  });
});
