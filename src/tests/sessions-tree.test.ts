import { afterAll, beforeAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { createServer, type Server } from "node:http";
import {
  closeDb,
  countSessions,
  createAgent,
  createSessionCost,
  createTaskExtended,
  createUser,
  getDbClient,
  initDb,
  listRecentSessions,
  upsertInboxState,
} from "../be/db";
import { getSessionTree, type SessionFilters } from "../be/db/session-tree";
import { setSessionShares } from "../be/session-shares";
import { handleSessions } from "../http/sessions";
import { getPathSegments, parseQueryParams } from "../http/utils";
import { beginRequestAuthScope, setRequestAuth } from "../utils/request-auth-context";
import { listenOnFreePort } from "./test-net";

const NOW = "2026-10-21T12:00:00.000Z";
const RECENT = "2026-10-20T12:00:00.000Z";
const OLD = "2026-10-01T12:00:00.000Z";
let owner: { id: string };
let other: { id: string };
let server: Server;
let baseUrl: string;
const actor = () => ({ kind: "user", userId: owner.id }) as const;
const filters = (extra: SessionFilters & { limit?: number } = {}) => ({
  viewer: { userId: owner.id, scope: "mine" } as const,
  now: NOW,
  ...extra,
});

beforeAll(async () => {
  // The routes read the clock: pin it to NOW so their read state and
  // auto-Done match the fixed-clock queries.
  setSystemTime(new Date(NOW));
  initDb(":memory:");
  owner = await createUser({ name: "Owner" });
  other = await createUser({ name: "Other" });
  server = createServer(async (req, res) => {
    try {
      beginRequestAuthScope();
      setRequestAuth(req, { kind: "operator", fingerprint: "sessions-tree-test" });
      if (
        await handleSessions(
          req,
          res,
          getPathSegments(req.url ?? ""),
          parseQueryParams(req.url ?? ""),
        )
      )
        return;
      res.writeHead(404).end();
    } catch (error) {
      res.writeHead(500).end(String(error));
    }
  });
  baseUrl = `http://127.0.0.1:${await listenOnFreePort(server)}`;
});
beforeEach(async () => {
  await getDbClient().run("DELETE FROM approval_requests");
  await getDbClient().run("DELETE FROM task_steering_messages");
  await getDbClient().run("DELETE FROM inbox_item_state");
  await getDbClient().run("DELETE FROM session_shares");
  await getDbClient().run("DELETE FROM agent_tasks");
  await getDbClient().run("DELETE FROM kv_entries WHERE namespace = 'session-labels'");
});
afterAll(async () => {
  setSystemTime();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  closeDb();
});

async function task(
  key = "shared/a/",
  extra: Parameters<typeof createTaskExtended>[1] = {},
  activity = RECENT,
) {
  const root = await createTaskExtended("Session test", {
    key,
    requestedByUserId: owner.id,
    ...extra,
  });
  await getDbClient().run(
    "UPDATE agent_tasks SET lastUpdatedAt = ?, status = 'completed' WHERE id = ?",
    [activity, root.id],
  );
  return root;
}
async function state(
  id: string,
  status: "open" | "done" | "snoozed" | "dismissed",
  lastUpdatedAt = NOW,
  extra: { lastReadAt?: string; snoozeUntil?: string } = {},
) {
  await upsertInboxState({ userId: owner.id, itemType: "to_read", itemId: id, status, ...extra });
  await getDbClient().run("UPDATE inbox_item_state SET lastUpdatedAt = ? WHERE itemId = ?", [
    lastUpdatedAt,
    id,
  ]);
}
async function share(
  root: { id: string; requestedByUserId?: string },
  users = [{ userId: owner.id, access: "read" as const }],
) {
  await setSessionShares(
    { id: root.id, requestedByUserId: root.requestedByUserId ?? null },
    { everyone: "none", users },
    other.id,
  );
}
async function ids(extra: SessionFilters) {
  return (await listRecentSessions(filters(extra))).map((s) => s.root.id).sort();
}

describe("nested source thread groups", () => {
  const channel = "shared/slack/c1/";
  const thread = `${channel}thread:1.2/`;

  test("nesting counts private roots but labels use only roots visible to each user", async () => {
    const visible = await task(thread, { source: "slack" });
    const hidden = await task(thread, { requestedByUserId: other.id });
    await getDbClient().run("UPDATE agent_tasks SET title = ? WHERE id = ?", [
      "Visible title",
      visible.id,
    ]);
    await getDbClient().run("UPDATE agent_tasks SET createdAt = ?, title = ? WHERE id = ?", [
      OLD,
      "Hidden oldest",
      hidden.id,
    ]);
    const tree = await getSessionTree(actor(), NOW, { mine: true, showSource: ["slack"] });
    expect(tree.groups.map((g) => [g.key, g.total])).toEqual([[thread, 1]]);
    expect(tree.threadLabels[thread]).toBe("Visible title");
    expect(await ids({ groupKey: channel })).toEqual([]);
    expect(await ids({ groupKey: thread })).toEqual([visible.id]);
    const filtered = await getSessionTree(actor(), NOW, { showSource: ["ui"] });
    expect(filtered.groups).toEqual([]);
    expect(filtered.sourceGroups).toEqual([channel, thread]);
    expect(filtered.threadLabels[thread]).toBe("Visible title");
    const otherTree = await getSessionTree({ kind: "user", userId: other.id }, NOW);
    expect(otherTree.groups.map((g) => [g.key, g.total])).toEqual([[thread, 1]]);
    expect(otherTree.threadLabels[thread]).toBe("Hidden oldest");
  });
});

describe("chain-wide read state", () => {
  test("every CASE branch uses the fixed clock and chain activity", async () => {
    const cases = [
      { activity: RECENT, expected: "unread" },
      { activity: OLD, expected: "read" },
      { activity: "2026-10-14T12:00:00.000Z", expected: "read" },
      { status: "dismissed", updated: OLD, expected: "done" },
      { status: "done", updated: NOW, expected: "done" },
      // Agent activity after the Done mark keeps it Done.
      { status: "done", updated: OLD, expected: "done" },
      { status: "snoozed", snoozeUntil: "2026-10-22T12:00:00.000Z", expected: "later" },
      { status: "snoozed", snoozeUntil: NOW, expected: "unread" },
      { status: "snoozed", expected: "unread" },
      { status: "open", updated: OLD, expected: "unread" },
      { status: "open", updated: NOW, expected: "read" },
      { status: "open", updated: NOW, lastReadAt: OLD, expected: "unread" },
      { status: "open", updated: OLD, lastReadAt: RECENT, expected: "read" },
    ] as const;
    for (const fixture of cases) {
      const root = await task("shared/a/", {}, "activity" in fixture ? fixture.activity : RECENT);
      if ("status" in fixture)
        await state(root.id, fixture.status, "updated" in fixture ? fixture.updated : NOW, {
          ...("lastReadAt" in fixture ? { lastReadAt: fixture.lastReadAt } : {}),
          ...("snoozeUntil" in fixture ? { snoozeUntil: fixture.snoozeUntil } : {}),
        });
      const row = (await listRecentSessions(filters({ limit: 100 }))).find(
        (s) => s.root.id === root.id,
      )!;
      expect({ id: root.id, state: row.readState }).toEqual({
        id: root.id,
        state: fixture.expected,
      });
    }
    const root = await task("shared/a/", {}, OLD);
    await task("shared/a/", { parentTaskId: root.id }, RECENT);
    expect(
      (await listRecentSessions(filters({ limit: 100 }))).find((s) => s.root.id === root.id)
        ?.readState,
    ).toBe("unread");
    const tree = await getSessionTree(actor(), NOW);
    const rows = await listRecentSessions(filters({ limit: 100 }));
    // Every fixture is filed into shared/a/, so the group holds the open ones.
    const group = tree.groups.find((g) => g.key === "shared/a/")!;
    expect(group.unread).toBe(rows.filter((s) => s.readState === "unread").length);
    expect(tree.later.total).toBe(rows.filter((s) => s.readState === "later").length);
    expect(tree.done.total).toBe(rows.filter((s) => s.readState === "done").length);
  });
});

describe("Done holds until the session needs the user", () => {
  const DONE_AT = "2026-10-21T11:00:00.000Z";
  const BEFORE = "2026-10-21T10:30:00.000Z";
  const AFTER = "2026-10-21T11:30:00.000Z";
  const readState = async (id: string) =>
    (await listRecentSessions(filters({ limit: 100 }))).find((s) => s.root.id === id)?.readState;
  const doneSession = async () => {
    const root = await task("shared/", { source: "ui" }, BEFORE);
    await getDbClient().run(
      "UPDATE agent_tasks SET createdAt = ?, status = 'in_progress' WHERE id = ?",
      [BEFORE, root.id],
    );
    await state(root.id, "done", DONE_AT);
    expect(await readState(root.id)).toBe("done");
    return root;
  };
  const child = async (
    parentTaskId: string,
    extra: Parameters<typeof createTaskExtended>[1],
    createdAt = AFTER,
  ) => {
    const row = await createTaskExtended("Child", { parentTaskId, key: "shared/", ...extra });
    await getDbClient().run(
      "UPDATE agent_tasks SET createdAt = ?, lastUpdatedAt = ?, status = 'completed' WHERE id = ?",
      [createdAt, createdAt, row.id],
    );
    return row;
  };
  const approval = async (taskId: string, createdAt: string, status = "pending") =>
    getDbClient().run(
      `INSERT INTO approval_requests (id, sourceTaskId, title, questions, approvers, status, createdAt)
      VALUES (?, ?, 'Approve deploy', '[]', '{}', ?, ?)`,
      [crypto.randomUUID(), taskId, status, createdAt],
    );

  test("a pending approval created after Done returns it to the Inbox", async () => {
    const before = await doneSession();
    await approval(before.id, BEFORE);
    const resolved = await doneSession();
    await approval(resolved.id, AFTER, "approved");
    expect(await readState(before.id)).toBe("done");
    expect(await readState(resolved.id)).toBe("done");

    const root = await doneSession();
    const agent = await child(root.id, { source: "mcp" });
    await approval(agent.id, AFTER);
    expect(await readState(root.id)).toBe("unread");
    expect(await ids({ triage: "inbox" })).toEqual([root.id]);
  });
});

test("tree visibility includes mine and shares, excludes ownerless, and preserves Done-only groups", async () => {
  const mine = await task("shared/a/");
  const shared = await task(`personal/${other.id}/notes/`, { requestedByUserId: other.id });
  await share(shared);
  await task("shared/private/", { requestedByUserId: other.id });
  await task("shared/ownerless/", { requestedByUserId: undefined });
  const done = await task("shared/finished/");
  await state(done.id, "done");
  const tree = await getSessionTree(actor(), NOW);
  expect(tree.groups.map((g) => g.key).sort()).toEqual(
    ["shared/a/", `personal/${other.id}/notes/`, "shared/finished/"].sort(),
  );
  expect(tree.groups.find((g) => g.key === "shared/finished/")?.total).toBe(0);
  const groupTotal = (t: Awaited<ReturnType<typeof getSessionTree>>) =>
    t.groups.reduce((sum, g) => sum + g.total, 0);
  expect(groupTotal(tree)).toBe(2);
  // Every session is filed into a group, so none shows in the Inbox.
  expect(tree.inbox.total).toBe(0);
  for (const group of tree.groups) {
    expect(group.total).toBe(
      await countSessions(
        filters({ viewer: { userId: owner.id, scope: "all" }, groupKey: group.key }),
      ),
    );
  }
  expect(groupTotal(await getSessionTree({ kind: "bypass" }, NOW))).toBe(5);
  const bypassRows = await listRecentSessions();
  expect(bypassRows).toHaveLength(5);
  expect(bypassRows.every((r) => r.readState === undefined)).toBe(true);
  const route = await fetch(`${baseUrl}/api/session-tree`, {
    headers: { "x-swarm-user-id": owner.id },
  });
  expect(route.status).toBe(200);
  expect(groupTotal((await route.json()) as Awaited<ReturnType<typeof getSessionTree>>)).toBe(2);
  expect(await ids({ triage: "inbox" })).toEqual([]);
  expect(await ids({ groupKey: "shared/a/" })).toEqual([mine.id]);
});

test("session detail carries each chain task's cost, so the header can total the whole session", async () => {
  const agent = await createAgent({ name: "cost-agent", isLead: false, status: "idle" });
  const root = await task();
  const child = await task("shared/a/", { parentTaskId: root.id });
  const grandchild = await task("shared/a/", { parentTaskId: child.id });
  const followUp = await task("shared/a/", { parentTaskId: root.id });
  const noCost = await task("shared/a/", { parentTaskId: root.id });
  const spend = async (taskId: string, totalCostUsd: number) =>
    createSessionCost({
      sessionId: crypto.randomUUID(),
      taskId,
      agentId: agent.id,
      totalCostUsd,
      durationMs: 1_000,
      numTurns: 1,
      model: "test-model",
    });
  await spend(root.id, 0.2);
  await spend(root.id, 0.0051);
  await spend(child.id, 0.5);
  await spend(grandchild.id, 0.25);
  await spend(followUp.id, 0.335);

  const res = await fetch(`${baseUrl}/api/sessions/${root.id}`);
  const body = (await res.json()) as { chain: { id: string; totalCostUsd?: number }[] };
  const costs = Object.fromEntries(body.chain.map((t) => [t.id, t.totalCostUsd]));
  expect(costs[root.id]).toBeCloseTo(0.2051, 6);
  expect(costs[child.id]).toBeCloseTo(0.5, 6);
  expect(costs[grandchild.id]).toBeCloseTo(0.25, 6);
  expect(costs[followUp.id]).toBeCloseTo(0.335, 6);
  expect(costs[noCost.id]).toBeUndefined();
  const total = body.chain.reduce((sum, t) => sum + (t.totalCostUsd ?? 0), 0);
  expect(total).toBeCloseTo(1.2901, 6);
});

describe("source filter and list triage", () => {
  const asOwner = () => ({ "x-swarm-user-id": owner.id, "content-type": "application/json" });
  const treeOf = async (query = "") => {
    const res = await fetch(`${baseUrl}/api/session-tree?${query}`, { headers: asOwner() });
    expect(res.status).toBe(200);
    return (await res.json()) as Awaited<ReturnType<typeof getSessionTree>>;
  };
  const listOf = async (query: string) => {
    const res = await fetch(`${baseUrl}/api/sessions?scope=tree&limit=50&${query}`, {
      headers: asOwner(),
    });
    const body = (await res.json()) as {
      total: number;
      sessions: { root: { id: string }; readState?: string }[];
    };
    return body;
  };
  const triage = (body: Record<string, unknown>, withUser = true) =>
    fetch(`${baseUrl}/api/session-triage`, {
      method: "POST",
      headers: withUser ? asOwner() : { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  test("triage by list writes every matching session, honoring the list and the filters", async () => {
    const a = await task("shared/", { source: "ui" });
    const b = await task("shared/", { source: "ui" }, OLD);
    const slack = await task("shared/", { source: "slack" });
    const grouped = await task("shared/a/", { source: "ui" });
    const workflow = await task("shared/", { source: "workflow" });
    const later = await task("shared/", { source: "ui" });
    await state(later.id, "snoozed", NOW, { snoozeUntil: "2999-01-01T00:00:00.000Z" });

    // No group, Slack hidden, Mine view: a only. b, finished and quiet since
    // OLD, is already auto-Done.
    let res = await triage({ action: "done", noGroup: true, hideSource: ["slack"] });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ updated: 1 });
    let done = await listOf("triage=done");
    expect(done.sessions.map((s) => s.root.id).sort()).toEqual([a.id, b.id].sort());
    // The rest keep their state; the workflow root (All only) was not touched.
    // The grouped session shows under its group, not in the Inbox.
    const inbox = await listOf("triage=inbox&show=all");
    expect(inbox.sessions.map((s) => s.root.id).sort()).toEqual([slack.id, workflow.id].sort());
    expect((await listOf("triage=later")).sessions.map((s) => s.root.id)).toEqual([later.id]);

    // Back to the Inbox from the Done list, then read and unread across the Inbox.
    res = await triage({ action: "inbox", triage: "done" });
    expect(await res.json()).toEqual({ updated: 2 });
    expect((await listOf("triage=done")).total).toBe(0);
    res = await triage({ action: "unread", triage: "inbox" });
    expect(await res.json()).toEqual({ updated: 3 });
    expect((await treeOf()).inbox.unread).toBe(3);
    res = await triage({ action: "read", triage: "inbox" });
    expect(await res.json()).toEqual({ updated: 3 });
    const tree = await treeOf();
    expect(tree.inbox.unread).toBe(0);
    expect(tree.inbox.total).toBe(3);

    // One group only.
    res = await triage({ action: "done", groupKey: "shared/a/" });
    expect(await res.json()).toEqual({ updated: 1 });
    done = await listOf("triage=done");
    expect(done.sessions.map((s) => s.root.id)).toEqual([grouped.id]);
    // Show All reaches the workflow root.
    res = await triage({ action: "done", triage: "inbox", show: "all" });
    expect(await res.json()).toEqual({ updated: 4 });
    expect((await listOf("triage=inbox&show=all")).total).toBe(0);
  });
});
