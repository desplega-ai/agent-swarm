import { afterEach, describe, expect, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { setSessionsShow } from "../../lib/sessions-show";
import { sidebarListParams } from "../../lib/sessions-v2";
import type { SessionListItem, SessionsListResponse, SessionTreeResponse } from "../types";
import { sessionListKey, sessionListParams, sessionTreeKey } from "./session-query-keys";
import { patchTriageCaches, rollBackTriageCaches } from "./session-triage-cache";

const USER = "user-1";

function row(id: string, lastActivityAt: string): SessionListItem {
  return {
    root: { id },
    lastActivityAt,
    readState: "unread",
    snoozeUntil: null,
  } as unknown as SessionListItem;
}

function page(...sessions: SessionListItem[]): SessionsListResponse {
  return { sessions, total: sessions.length, limit: 50, offset: 0 };
}

function tree(done: number): SessionTreeResponse {
  return {
    groups: [],
    inbox: { total: 1, unread: 1 },
    later: { total: 0, unread: 0 },
    done: { total: done, unread: 0 },
    noGroup: { total: 0, unread: 0 },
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
});
