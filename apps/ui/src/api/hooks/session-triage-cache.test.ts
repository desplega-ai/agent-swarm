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
function sectionKey(section: string, show: "mine" | "all", shown?: readonly string[]) {
  return sessionListKey(USER, sessionListParams(sidebarListParams(section), show, shown));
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
    const shown = ["comb", "slack", "ui"];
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
    client.setQueryData(sessionTreeKey(USER, "mine", shown), initialTree);
    client.setQueryData(
      sectionKey("inbox", "mine", shown),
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
      sectionKey("working", "mine", shown),
      page(
        row("slack-work", "2026-10-22T10:01:00.000Z", {
          latestStatus: "in_progress",
          needsYou: false,
          groupKey: slackKey,
        }),
      ),
    );
    client.setQueryData(
      sectionKey(userGroupKey, "mine", shown),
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

    const patched = client.getQueryData<SessionTreeResponse>(sessionTreeKey(USER, "mine", shown));
    expect(patched?.inbox.unread).toBe(0);
    expect(patched?.working.unread).toBe(0);
    expect(patched?.noGroup.unread).toBe(0);
    expect(patched?.groups.find((g) => g.key === slackKey)?.unread).toBe(0);
    expect(patched?.groups.find((g) => g.key === pageKey)?.unread).toBe(0);
    expect(patched?.groups.find((g) => g.key === userGroupKey)?.unread).toBe(0);

    rollBackTriageCaches(client, ctx);

    const restored = client.getQueryData<SessionTreeResponse>(sessionTreeKey(USER, "mine", shown));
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

  // B4: cached pages from another showSource filter (e.g. comb,slack,ui) must not
  // decrement counts in the current filtered tree (comb,ui) when marking a hidden-source
  // session read, nor leak into its groups or arrivals.
  test("B4: marking a hidden Slack Working session read does not decrement the comb,ui Working count, and rollback keeps both trees exact", () => {
    setSessionsShow("mine");
    const withSlack = ["comb", "slack", "ui"];
    const withoutSlack = ["comb", "ui"];
    const slackGroup = "shared/slack/chan/";
    const client = new QueryClient();

    // Cached Working list from when Slack was visible.
    const slackWorkingKey = sectionKey("working", "mine", withSlack);
    client.setQueryData(
      slackWorkingKey,
      page(
        row("slack-run", "2026-10-22T10:00:00.000Z", {
          root: { id: "slack-run", key: "shared/slack/chan/thread:1/", source: "slack" } as never,
          latestStatus: "in_progress",
          needsYou: false,
          groupKey: slackGroup,
        }),
      ),
    );
    // Cached comb,slack,ui tree still in cache from before hiding Slack.
    client.setQueryData(sessionTreeKey(USER, "mine", withSlack), {
      groups: [
        {
          key: slackGroup,
          total: 1,
          unread: 1,
          running: 1,
          needsYou: 0,
          lastActivityAt: "2026-10-22T10:00:00.000Z",
        },
      ],
      inbox: { total: 1, unread: 1, running: 0, needsYou: 0 },
      working: { total: 2, unread: 2, running: 2, needsYou: 0 },
      later: { total: 0, unread: 0, running: 0, needsYou: 0 },
      done: { total: 0, unread: 0, running: 0, needsYou: 0 },
      noGroup: { total: 2, unread: 2, running: 1, needsYou: 0 },
    } as unknown as SessionTreeResponse);
    // Current comb,ui tree (Slack hidden) has one unrelated UI Working unread.
    client.setQueryData(sessionTreeKey(USER, "mine", withoutSlack), {
      groups: [],
      inbox: { total: 1, unread: 1, running: 0, needsYou: 0 },
      working: { total: 1, unread: 1, running: 1, needsYou: 0 },
      later: { total: 0, unread: 0, running: 0, needsYou: 0 },
      done: { total: 0, unread: 0, running: 0, needsYou: 0 },
      noGroup: { total: 2, unread: 2, running: 1, needsYou: 0 },
    } as unknown as SessionTreeResponse);

    const ctx = patchTriageCaches(client, USER, new Set(["slack-run"]), { kind: "read" });

    // Hidden Slack tab does NOT decrement the visible comb,ui Working/Inbox/No group counts.
    const visibleTree = client.getQueryData<SessionTreeResponse>(
      sessionTreeKey(USER, "mine", withoutSlack),
    );
    expect(visibleTree?.working.unread).toBe(1);
    expect(visibleTree?.inbox.unread).toBe(1);
    expect(visibleTree?.noGroup.unread).toBe(2);
    // Cached comb,slack,ui tree DOES decrement Working and its Slack group.
    const slackTree = client.getQueryData<SessionTreeResponse>(
      sessionTreeKey(USER, "mine", withSlack),
    );
    expect(slackTree?.working.unread).toBe(1);
    expect(slackTree?.groups.find((g) => g.key === slackGroup)?.unread).toBe(0);
    // Cached list row itself flips to read.
    expect(client.getQueryData<SessionsListResponse>(slackWorkingKey)?.sessions[0]?.readState).toBe(
      "read",
    );

    rollBackTriageCaches(client, ctx);

    const visibleAfterRollback = client.getQueryData<SessionTreeResponse>(
      sessionTreeKey(USER, "mine", withoutSlack),
    );
    expect(visibleAfterRollback?.working.unread).toBe(1);
    expect(visibleAfterRollback?.inbox.unread).toBe(1);
    expect(visibleAfterRollback?.noGroup.unread).toBe(2);
    const slackAfterRollback = client.getQueryData<SessionTreeResponse>(
      sessionTreeKey(USER, "mine", withSlack),
    );
    expect(slackAfterRollback?.working.unread).toBe(2);
    expect(slackAfterRollback?.groups.find((g) => g.key === slackGroup)?.unread).toBe(1);
    expect(client.getQueryData<SessionsListResponse>(slackWorkingKey)?.sessions[0]?.readState).toBe(
      "unread",
    );
  });

  test("B4: hidden-source rows in user groups, untyped wider-filter pages, and Done arrivals obey showSource while grouped schedule runs keep their group count", () => {
    setSessionsShow("mine");
    const withSlack = ["comb", "slack", "ui"];
    const withoutSlack = ["comb", "ui"];
    const teamGroup = "shared/team/";
    const client = new QueryClient();

    client.setQueryData(sessionTreeKey(USER, "mine", withoutSlack), {
      groups: [
        {
          key: teamGroup,
          total: 2,
          unread: 2,
          running: 0,
          needsYou: 0,
          lastActivityAt: "2026-10-22T10:00:00.000Z",
        },
      ],
      inbox: { total: 1, unread: 1, running: 0, needsYou: 0 },
      working: { total: 1, unread: 1, running: 1, needsYou: 0 },
      later: { total: 0, unread: 0, running: 0, needsYou: 0 },
      done: { total: 0, unread: 0, running: 0, needsYou: 0 },
      noGroup: { total: 1, unread: 1, running: 0, needsYou: 0 },
    } as unknown as SessionTreeResponse);

    // 1. A hidden Slack session filed in a user group cached under comb,slack,ui.
    client.setQueryData(
      sectionKey(teamGroup, "mine", withSlack),
      page(
        row("slack-in-team", "2026-10-22T10:00:00.000Z", {
          root: {
            id: "slack-in-team",
            key: "shared/team/task:slack-in-team/",
            source: "slack",
          } as never,
          latestStatus: "completed",
          groupKey: teamGroup,
        }),
      ),
    );
    // 2. A grouped schedule run in the same user group cached under comb,ui (showsScheduleRuns).
    client.setQueryData(
      sectionKey(teamGroup, "mine", withoutSlack),
      page(
        row("sched-in-team", "2026-10-22T10:01:00.000Z", {
          root: {
            id: "sched-in-team",
            key: "shared/team/task:sched-in-team/",
            source: "schedule",
            scheduleId: "sched-1",
          } as never,
          latestStatus: "completed",
          groupKey: teamGroup,
        }),
      ),
    );
    // 3. A row with no root.source on a wider comb,slack,ui page.
    client.setQueryData(
      sectionKey("inbox", "mine", withSlack),
      page(
        row("unknown-src", "2026-10-22T09:00:00.000Z", {
          latestStatus: "completed",
          groupKey: "shared/",
        }),
      ),
    );

    // Hidden Slack row in user group + unknown-source row from wider filter must NOT touch comb,ui counts.
    patchTriageCaches(client, USER, new Set(["slack-in-team", "unknown-src"]), { kind: "read" });
    const afterHidden = client.getQueryData<SessionTreeResponse>(
      sessionTreeKey(USER, "mine", withoutSlack),
    );
    expect(afterHidden?.inbox.unread).toBe(1);
    expect(afterHidden?.working.unread).toBe(1);
    expect(afterHidden?.noGroup.unread).toBe(1);
    expect(afterHidden?.groups.find((g) => g.key === teamGroup)?.unread).toBe(2);

    // Grouped schedule run DOES decrement its user group in comb,ui and restores on rollback.
    const schedCtx = patchTriageCaches(client, USER, new Set(["sched-in-team"]), { kind: "read" });
    const afterSched = client.getQueryData<SessionTreeResponse>(
      sessionTreeKey(USER, "mine", withoutSlack),
    );
    expect(afterSched?.inbox.unread).toBe(1);
    expect(afterSched?.groups.find((g) => g.key === teamGroup)?.unread).toBe(1);
    rollBackTriageCaches(client, schedCtx);
    expect(
      client
        .getQueryData<SessionTreeResponse>(sessionTreeKey(USER, "mine", withoutSlack))
        ?.groups.find((g) => g.key === teamGroup)?.unread,
    ).toBe(2);

    // Moving a hidden-source row to Done must not add it to comb,ui Done list or Done total.
    patchTriageCaches(client, USER, new Set(["slack-in-team"]), { kind: "done" });
    expect(doneTotal(client, "mine")).toBe(0);
    expect(ids(client, sectionKey("done", "mine", withoutSlack))).toBeUndefined();
  });

  // B4: caching running UI task A under comb,slack,ui, hiding Slack, then caching A
  // completed in comb,ui Inbox must classify A consistently per tree in both cache orders
  // so reading A decrements Inbox rather than clearing unrelated task B's Working count.
  test("B4: running UI task A cached before hiding Slack then completed in comb,ui Inbox does not clear B's Working count in either cache order", () => {
    setSessionsShow("mine");
    const withSlack = ["comb", "slack", "ui"];
    const withoutSlack = ["comb", "ui"];

    for (const order of ["working-then-inbox", "inbox-then-working"] as const) {
      const client = new QueryClient();
      const runningA = row("ui-a", "2026-10-22T10:00:00.000Z", {
        root: { id: "ui-a", key: "shared/task:ui-a/", source: "ui" } as never,
        latestStatus: "in_progress",
        needsYou: false,
        groupKey: "shared/",
      });
      const completedA = row("ui-a", "2026-10-22T10:00:00.000Z", {
        root: { id: "ui-a", key: "shared/task:ui-a/", source: "ui" } as never,
        latestStatus: "completed",
        needsYou: false,
        groupKey: "shared/",
      });

      const cacheWorking = () =>
        client.setQueryData(sectionKey("working", "mine", withSlack), page(runningA));
      const cacheInbox = () =>
        client.setQueryData(sectionKey("inbox", "mine", withoutSlack), page(completedA));

      if (order === "working-then-inbox") {
        cacheWorking();
        cacheInbox();
      } else {
        cacheInbox();
        cacheWorking();
      }

      client.setQueryData(sessionTreeKey(USER, "mine", withoutSlack), {
        groups: [],
        inbox: { total: 1, unread: 1, running: 0, needsYou: 0 },
        working: { total: 1, unread: 1, running: 1, needsYou: 0 },
        later: { total: 0, unread: 0, running: 0, needsYou: 0 },
        done: { total: 0, unread: 0, running: 0, needsYou: 0 },
        noGroup: { total: 2, unread: 2, running: 1, needsYou: 0 },
      } as unknown as SessionTreeResponse);
      client.setQueryData(sessionTreeKey(USER, "mine", withSlack), {
        groups: [],
        inbox: { total: 0, unread: 0, running: 0, needsYou: 0 },
        working: { total: 2, unread: 2, running: 2, needsYou: 0 },
        later: { total: 0, unread: 0, running: 0, needsYou: 0 },
        done: { total: 0, unread: 0, running: 0, needsYou: 0 },
        noGroup: { total: 2, unread: 2, running: 2, needsYou: 0 },
      } as unknown as SessionTreeResponse);

      const ctx = patchTriageCaches(client, USER, new Set(["ui-a"]), { kind: "read" });

      const visibleTree = client.getQueryData<SessionTreeResponse>(
        sessionTreeKey(USER, "mine", withoutSlack),
      );
      expect(visibleTree?.inbox.unread).toBe(0);
      expect(visibleTree?.working.unread).toBe(1);
      expect(visibleTree?.noGroup.unread).toBe(1);

      const slackTree = client.getQueryData<SessionTreeResponse>(
        sessionTreeKey(USER, "mine", withSlack),
      );
      expect(slackTree?.inbox.unread).toBe(0);
      expect(slackTree?.working.unread).toBe(1);
      expect(slackTree?.noGroup.unread).toBe(1);

      rollBackTriageCaches(client, ctx);

      const visibleRestored = client.getQueryData<SessionTreeResponse>(
        sessionTreeKey(USER, "mine", withoutSlack),
      );
      expect(visibleRestored?.inbox.unread).toBe(1);
      expect(visibleRestored?.working.unread).toBe(1);
      expect(visibleRestored?.noGroup.unread).toBe(2);

      const slackRestored = client.getQueryData<SessionTreeResponse>(
        sessionTreeKey(USER, "mine", withSlack),
      );
      expect(slackRestored?.inbox.unread).toBe(0);
      expect(slackRestored?.working.unread).toBe(2);
      expect(slackRestored?.noGroup.unread).toBe(2);
    }
  });

  test("B4: within the same showSource filter, fresher page wins over stale Working or stale unread copy in both cache orders", () => {
    setSessionsShow("mine");
    const shown = ["comb", "ui"];

    for (const order of ["stale-first", "fresh-first"] as const) {
      const client = new QueryClient();
      const staleRunning = row("ui-a", "2026-10-22T10:00:00.000Z", {
        root: { id: "ui-a", key: "shared/task:ui-a/", source: "ui" } as never,
        latestStatus: "in_progress",
        needsYou: false,
        groupKey: "shared/",
      });
      const freshCompleted = row("ui-a", "2026-10-22T10:05:00.000Z", {
        root: { id: "ui-a", key: "shared/task:ui-a/", source: "ui" } as never,
        latestStatus: "completed",
        needsYou: false,
        groupKey: "shared/",
      });
      const staleUnread = row("ui-r", "2026-10-22T10:00:00.000Z", {
        root: { id: "ui-r", key: "shared/task:ui-r/", source: "ui" } as never,
        latestStatus: "completed",
        readState: "unread",
        groupKey: "shared/",
      });
      const freshRead = row("ui-r", "2026-10-22T10:05:00.000Z", {
        root: { id: "ui-r", key: "shared/task:ui-r/", source: "ui" } as never,
        latestStatus: "completed",
        readState: "read",
        groupKey: "shared/",
      });

      const cacheStale = () =>
        client.setQueryData(sectionKey("working", "mine", shown), page(staleRunning, staleUnread), {
          updatedAt: 1000,
        });
      const cacheFresh = () =>
        client.setQueryData(sectionKey("inbox", "mine", shown), page(freshCompleted, freshRead), {
          updatedAt: 2000,
        });

      if (order === "stale-first") {
        cacheStale();
        cacheFresh();
      } else {
        cacheFresh();
        cacheStale();
      }

      client.setQueryData(sessionTreeKey(USER, "mine", shown), {
        groups: [],
        inbox: { total: 2, unread: 1, running: 0, needsYou: 0 },
        working: { total: 1, unread: 1, running: 1, needsYou: 0 },
        later: { total: 0, unread: 0, running: 0, needsYou: 0 },
        done: { total: 0, unread: 0, running: 0, needsYou: 0 },
        noGroup: { total: 3, unread: 2, running: 1, needsYou: 0 },
      } as unknown as SessionTreeResponse);

      const ctx = patchTriageCaches(client, USER, new Set(["ui-a", "ui-r"]), { kind: "read" });

      const patched = client.getQueryData<SessionTreeResponse>(sessionTreeKey(USER, "mine", shown));
      expect(patched?.inbox.unread).toBe(0);
      expect(patched?.working.unread).toBe(1);
      expect(patched?.noGroup.unread).toBe(1);

      rollBackTriageCaches(client, ctx);
      const restored = client.getQueryData<SessionTreeResponse>(
        sessionTreeKey(USER, "mine", shown),
      );
      expect(restored?.inbox.unread).toBe(1);
      expect(restored?.working.unread).toBe(1);
      expect(restored?.noGroup.unread).toBe(2);
    }
  });
});
