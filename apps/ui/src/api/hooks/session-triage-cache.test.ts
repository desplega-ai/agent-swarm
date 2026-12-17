import { afterEach, describe, expect, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { setSessionsShow } from "../../lib/sessions-show";
import { sidebarListParams } from "../../lib/sessions-v2";
import type { SessionListItem, SessionsListResponse, SessionTreeResponse } from "../types";
import { sessionListKey, sessionListParams, sessionTreeKey } from "./session-query-keys";
import { patchTriageCaches, rollBackTriageCaches } from "./session-triage-cache";

const USER = "user-1";

function row(
  id: string,
  lastActivityAt: string,
  overrides: Partial<SessionListItem> = {},
): SessionListItem {
  return {
    root: { id },
    lastActivityAt,
    readState: "unread",
    snoozeUntil: null,
    ...overrides,
  } as unknown as SessionListItem;
}

function page(...sessions: SessionListItem[]): SessionsListResponse {
  return { sessions, total: sessions.length, limit: 50, offset: 0 };
}

function tree(done: number): SessionTreeResponse {
  return {
    groups: [],
    inbox: { total: 1, unread: 1, running: 0, needsYou: 0 },
    working: { total: 0, unread: 0, running: 0, needsYou: 0 },
    later: { total: 0, unread: 0, running: 0, needsYou: 0 },
    done: { total: done, unread: 0, running: 0, needsYou: 0 },
    noGroup: { total: 0, unread: 0, running: 0, needsYou: 0 },
  } as unknown as SessionTreeResponse;
}

/** The key of a sidebar section list in one Mine / All view. */
function sectionKey(section: string, show: "mine" | "all") {
  return sessionListKey(USER, sessionListParams(sidebarListParams(section), show));
}

const ids = (client: QueryClient, key: readonly unknown[]) =>
  client.getQueryData<SessionsListResponse>(key)?.sessions.map((r) => r.root.id);
const doneTotal = (client: QueryClient, show: "mine" | "all") =>
  client.getQueryData<SessionTreeResponse>(sessionTreeKey(USER, show))?.done.total;

afterEach(() => setSessionsShow("mine"));

describe("patchTriageCaches", () => {
  // B1: the arrival wrote the tree under its old two-part key, so the
  // show-aware tree the sidebar reads kept Done at zero and the moved row
  // stayed hidden under a collapsed, empty Done until the refetch.
  test("a row moved into an empty Done raises the show-aware tree count, and rollback lowers it", () => {
    setSessionsShow("mine");
    const client = new QueryClient();
    client.setQueryData(sessionTreeKey(USER, "mine"), tree(0));
    client.setQueryData(sectionKey("inbox", "mine"), page(row("a", "2026-10-22T10:00:00.000Z")));

    const context = patchTriageCaches(client, USER, new Set(["a"]), { kind: "done" });

    expect(doneTotal(client, "mine")).toBe(1);
    expect(ids(client, sectionKey("done", "mine"))).toEqual(["a"]);
    expect(ids(client, sectionKey("inbox", "mine"))).toEqual([]);

    rollBackTriageCaches(client, context);

    expect(doneTotal(client, "mine")).toBe(0);
    expect(ids(client, sectionKey("done", "mine"))).toEqual([]);
    expect(ids(client, sectionKey("inbox", "mine"))).toEqual(["a"]);
  });

  test("marking a session read optimistically decrements unread counts and restores them on rollback", () => {
    setSessionsShow("mine");
    const client = new QueryClient();
    const initialTree: SessionTreeResponse = {
      groups: [],
      inbox: { total: 2, unread: 2 },
      later: { total: 0, unread: 0 },
      done: { total: 0, unread: 0 },
      noGroup: { total: 2, unread: 2 },
    } as unknown as SessionTreeResponse;
    client.setQueryData(sessionTreeKey(USER, "mine"), initialTree);
    client.setQueryData(
      sectionKey("inbox", "mine"),
      page(row("a", "2026-10-22T10:00:00.000Z"), row("b", "2026-10-22T09:00:00.000Z")),
    );

    const context = patchTriageCaches(client, USER, new Set(["a"]), { kind: "read" });

    const patchedTree = client.getQueryData<SessionTreeResponse>(sessionTreeKey(USER, "mine"));
    expect(patchedTree?.inbox.unread).toBe(1);
    expect(patchedTree?.noGroup.unread).toBe(1);
    const patchedRows = client.getQueryData<SessionsListResponse>(
      sectionKey("inbox", "mine"),
    )?.sessions;
    expect(patchedRows?.find((r) => r.root.id === "a")?.readState).toBe("read");
    expect(patchedRows?.find((r) => r.root.id === "b")?.readState).toBe("unread");

    rollBackTriageCaches(client, context);

    const restoredTree = client.getQueryData<SessionTreeResponse>(sessionTreeKey(USER, "mine"));
    expect(restoredTree?.inbox.unread).toBe(2);
    expect(restoredTree?.noGroup.unread).toBe(2);
    const restoredRows = client.getQueryData<SessionsListResponse>(
      sectionKey("inbox", "mine"),
    )?.sessions;
    expect(restoredRows?.find((r) => r.root.id === "a")?.readState).toBe("unread");
  });

  test("opening an ungrouped unread Working session decrements Working and No group, not Inbox, and rolls back", () => {
    setSessionsShow("mine");
    const client = new QueryClient();
    const initialTree: SessionTreeResponse = {
      groups: [],
      inbox: { total: 1, unread: 1, running: 0, needsYou: 0 },
      working: { total: 1, unread: 1, running: 1, needsYou: 0 },
      later: { total: 0, unread: 0, running: 0, needsYou: 0 },
      done: { total: 0, unread: 0, running: 0, needsYou: 0 },
      noGroup: { total: 2, unread: 2, running: 1, needsYou: 0 },
    } as unknown as SessionTreeResponse;
    client.setQueryData(sessionTreeKey(USER, "mine"), initialTree);
    client.setQueryData(
      sectionKey("working", "mine"),
      page(
        row("w1", "2026-10-22T10:00:00.000Z", {
          latestStatus: "in_progress",
          needsYou: false,
          groupKey: "shared/",
        }),
      ),
    );

    const context = patchTriageCaches(client, USER, new Set(["w1"]), { kind: "read" });

    const patched = client.getQueryData<SessionTreeResponse>(sessionTreeKey(USER, "mine"));
    expect(patched?.inbox.unread).toBe(1);
    expect(patched?.working.unread).toBe(0);
    expect(patched?.noGroup.unread).toBe(1);

    rollBackTriageCaches(client, context);

    const restored = client.getQueryData<SessionTreeResponse>(sessionTreeKey(USER, "mine"));
    expect(restored?.inbox.unread).toBe(1);
    expect(restored?.working.unread).toBe(1);
    expect(restored?.noGroup.unread).toBe(2);
  });

  test("a running unread session with needsYou decrements Inbox instead of Working", () => {
    setSessionsShow("mine");
    const client = new QueryClient();
    const initialTree: SessionTreeResponse = {
      groups: [],
      inbox: { total: 1, unread: 1, running: 1, needsYou: 1 },
      working: { total: 1, unread: 1, running: 1, needsYou: 0 },
      later: { total: 0, unread: 0, running: 0, needsYou: 0 },
      done: { total: 0, unread: 0, running: 0, needsYou: 0 },
      noGroup: { total: 2, unread: 2, running: 2, needsYou: 1 },
    } as unknown as SessionTreeResponse;
    client.setQueryData(sessionTreeKey(USER, "mine"), initialTree);
    client.setQueryData(
      sectionKey("inbox", "mine"),
      page(
        row("n1", "2026-10-22T10:00:00.000Z", {
          latestStatus: "in_progress",
          needsYou: true,
          groupKey: "shared/",
        }),
      ),
    );

    const context = patchTriageCaches(client, USER, new Set(["n1"]), { kind: "read" });

    const patched = client.getQueryData<SessionTreeResponse>(sessionTreeKey(USER, "mine"));
    expect(patched?.inbox.unread).toBe(0);
    expect(patched?.working.unread).toBe(1);
    expect(patched?.noGroup.unread).toBe(1);

    rollBackTriageCaches(client, context);

    const restored = client.getQueryData<SessionTreeResponse>(sessionTreeKey(USER, "mine"));
    expect(restored?.inbox.unread).toBe(1);
    expect(restored?.working.unread).toBe(1);
    expect(restored?.noGroup.unread).toBe(2);
  });

  test("source groups and viewer resource groups decrement both Inbox/Working and their group, while user groups decrement only the group", () => {
    setSessionsShow("mine");
    const client = new QueryClient();
    const slackKey = "shared/slack/c123/";
    const pageKey = "shared/page:p1/";
    const userGroupKey = "shared/team/";
    const initialTree: SessionTreeResponse = {
      groups: [
        {
          key: slackKey,
          total: 2,
          unread: 2,
          running: 1,
          needsYou: 0,
          lastActivityAt: "2026-10-22T10:00:00.000Z",
        },
        {
          key: pageKey,
          total: 1,
          unread: 1,
          running: 0,
          needsYou: 0,
          lastActivityAt: "2026-10-22T10:00:00.000Z",
        },
        {
          key: userGroupKey,
          total: 1,
          unread: 1,
          running: 1,
          needsYou: 0,
          lastActivityAt: "2026-10-22T10:00:00.000Z",
        },
      ],
      inbox: { total: 2, unread: 2, running: 0, needsYou: 0 },
      working: { total: 1, unread: 1, running: 1, needsYou: 0 },
      later: { total: 0, unread: 0, running: 0, needsYou: 0 },
      done: { total: 0, unread: 0, running: 0, needsYou: 0 },
      noGroup: { total: 0, unread: 0, running: 0, needsYou: 0 },
    } as unknown as SessionTreeResponse;
    client.setQueryData(sessionTreeKey(USER, "mine"), initialTree);
    client.setQueryData(
      sectionKey("inbox", "mine"),
      page(
        row("slack-done", "2026-10-22T10:00:00.000Z", {
          latestStatus: "completed",
          groupKey: slackKey,
        }),
        row("page-done", "2026-10-22T09:00:00.000Z", {
          latestStatus: "completed",
          groupKey: pageKey,
        }),
      ),
    );
    client.setQueryData(
      sectionKey("working", "mine"),
      page(
        row("slack-work", "2026-10-22T10:01:00.000Z", {
          latestStatus: "in_progress",
          needsYou: false,
          groupKey: slackKey,
        }),
      ),
    );
    client.setQueryData(
      sectionKey(userGroupKey, "mine"),
      page(
        row("team-work", "2026-10-22T10:02:00.000Z", {
          latestStatus: "in_progress",
          needsYou: false,
          groupKey: userGroupKey,
        }),
      ),
    );

    const ctx = patchTriageCaches(
      client,
      USER,
      new Set(["slack-done", "slack-work", "page-done", "team-work"]),
      { kind: "read" },
    );

    const patched = client.getQueryData<SessionTreeResponse>(sessionTreeKey(USER, "mine"));
    expect(patched?.inbox.unread).toBe(0);
    expect(patched?.working.unread).toBe(0);
    expect(patched?.noGroup.unread).toBe(0);
    expect(patched?.groups.find((g) => g.key === slackKey)?.unread).toBe(0);
    expect(patched?.groups.find((g) => g.key === pageKey)?.unread).toBe(0);
    expect(patched?.groups.find((g) => g.key === userGroupKey)?.unread).toBe(0);

    rollBackTriageCaches(client, ctx);

    const restored = client.getQueryData<SessionTreeResponse>(sessionTreeKey(USER, "mine"));
    expect(restored?.inbox.unread).toBe(2);
    expect(restored?.working.unread).toBe(1);
    expect(restored?.noGroup.unread).toBe(0);
    expect(restored?.groups.find((g) => g.key === slackKey)?.unread).toBe(2);
    expect(restored?.groups.find((g) => g.key === pageKey)?.unread).toBe(1);
    expect(restored?.groups.find((g) => g.key === userGroupKey)?.unread).toBe(1);
  });

  test("clamped zero unread counts do not inflate on rollback", () => {
    setSessionsShow("mine");
    const client = new QueryClient();
    client.setQueryData(sessionTreeKey(USER, "mine"), {
      groups: [],
      inbox: { total: 1, unread: 0, running: 0, needsYou: 0 },
      working: { total: 0, unread: 0, running: 0, needsYou: 0 },
      later: { total: 0, unread: 0, running: 0, needsYou: 0 },
      done: { total: 0, unread: 0, running: 0, needsYou: 0 },
      noGroup: { total: 1, unread: 0, running: 0, needsYou: 0 },
    } as unknown as SessionTreeResponse);
    client.setQueryData(
      sectionKey("inbox", "mine"),
      page(row("z1", "2026-10-22T10:00:00.000Z", { latestStatus: "completed" })),
    );

    const ctx = patchTriageCaches(client, USER, new Set(["z1"]), { kind: "read" });
    rollBackTriageCaches(client, ctx);

    const restored = client.getQueryData<SessionTreeResponse>(sessionTreeKey(USER, "mine"));
    expect(restored?.inbox.unread).toBe(0);
    expect(restored?.noGroup.unread).toBe(0);
  });
});
