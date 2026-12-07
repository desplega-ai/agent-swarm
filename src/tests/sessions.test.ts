import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import {
  closeDb,
  countSessions,
  createAgent,
  createScheduledTask,
  createTaskExtended,
  createUser,
  getRootTaskChain,
  initDb,
  listRecentSessions,
  upsertInboxState,
} from "../be/db";
import { getSessionTree } from "../be/db/session-tree";
import { withSiblingAwareness } from "../tasks/sibling-awareness";

const TEST_DB_PATH = "./test-sessions.sqlite";

describe("sessions — getRootTaskChain + listRecentSessions", () => {
  beforeAll(async () => {
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        await unlink(`${TEST_DB_PATH}${suffix}`);
      } catch {}
    }
    initDb(TEST_DB_PATH);
  });

  afterAll(async () => {
    closeDb();
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        await unlink(`${TEST_DB_PATH}${suffix}`);
      } catch {}
    }
  });

  test("schedule group relaxation preserves source and viewer restrictions", async () => {
    const viewer = await createUser({ name: "Schedule viewer" });
    const other = await createUser({ name: "Schedule creator" });
    const schedule = await createScheduledTask({
      name: crypto.randomUUID(),
      intervalMs: 60_000,
      taskTemplate: "Research",
    });
    const key = "shared/schedule-group/";
    const run = await createTaskExtended("Grouped schedule", {
      key,
      source: "schedule",
      scheduleId: schedule.id,
      requestedByUserId: other.id,
    });
    await createTaskExtended("Other user's UI task", {
      key,
      source: "ui",
      requestedByUserId: other.id,
    });
    const opts = {
      viewer: { userId: viewer.id, scope: "all" as const },
      groupKey: key,
      tree: true,
      mine: true,
      showSource: ["comb", "ui"],
    };
    // A user group view relaxes the filters for schedule runs by itself.
    const relaxed = opts;
    expect((await listRecentSessions(relaxed)).map((row) => row.root.id)).toEqual([run.id]);
    expect(await countSessions(relaxed)).toBe(1);
    expect(
      await countSessions({ ...relaxed, viewer: { userId: viewer.id, scope: "shared" } }),
    ).toBe(0);
    expect(await countSessions({ ...relaxed, hideSource: ["schedule"] })).toBe(0);
    const tree = await getSessionTree({ kind: "user", userId: viewer.id }, undefined, opts);
    expect(tree.groups.find((group) => group.key === key)).toMatchObject({ total: 1, running: 1 });
    expect(tree.inbox.total).toBe(0);
    const ungrouped = { ...opts, groupKey: undefined };
    expect((await listRecentSessions(ungrouped)).some((row) => row.root.id === run.id)).toBe(false);
    const ownerless = await createTaskExtended("Ownerless grouped schedule", {
      key: `${key}task:ownerless/`,
      source: "schedule",
      scheduleId: schedule.id,
    });
    expect((await listRecentSessions(relaxed)).map((row) => row.root.id).sort()).toEqual(
      [run.id, ownerless.id].sort(),
    );
    const withOwnerless = await getSessionTree(
      { kind: "user", userId: viewer.id },
      undefined,
      opts,
    );
    expect(withOwnerless.groups.find((group) => group.key === key)).toMatchObject({
      total: 2,
      running: 2,
    });
    await upsertInboxState({
      userId: viewer.id,
      itemType: "to_read",
      itemId: run.id,
      status: "done",
    });
    expect((await listRecentSessions(relaxed)).map((row) => row.root.id)).toEqual([ownerless.id]);
  });

  test("3-level chain — root → child → grandchild", async () => {
    const agent = await createAgent({
      id: "sessions-test-agent-2",
      name: "Sessions Test Agent 2",
      isLead: false,
      status: "idle",
    });
    const root = await createTaskExtended("root", { agentId: agent.id });
    const child = await createTaskExtended("child", {
      agentId: agent.id,
      parentTaskId: root.id,
    });
    const grandchild = await createTaskExtended("grandchild", {
      agentId: agent.id,
      parentTaskId: child.id,
    });

    const chain = await getRootTaskChain(root.id);
    expect(chain).toHaveLength(3);

    // ordered by createdAt — root first, then child, then grandchild
    expect(chain.map((t) => t.id)).toEqual([root.id, child.id, grandchild.id]);
    expect(chain[0].parentTaskId).toBeUndefined();
    expect(chain[1].parentTaskId).toBe(root.id);
    expect(chain[2].parentTaskId).toBe(child.id);
  });

  test("listRecentSessions — requestedByUserId filter: positive / negative / NULL exclusion / compat", async () => {
    const userA = await createUser({ name: "Test User A" });
    const userB = await createUser({ name: "Test User B" });

    const agent = await createAgent({
      id: "sessions-test-agent-user-filter",
      name: "Sessions Test Agent UserFilter",
      isLead: false,
      status: "idle",
    });
    await createTaskExtended("user-a session 1", {
      agentId: agent.id,
      requestedByUserId: userA.id,
    });
    await createTaskExtended("user-a session 2", {
      agentId: agent.id,
      requestedByUserId: userA.id,
    });
    await createTaskExtended("user-b session 1", {
      agentId: agent.id,
      requestedByUserId: userB.id,
    });

    // Positive: user A sees only their own sessions
    const aOnly = await listRecentSessions({ limit: 50, requestedByUserId: userA.id });
    const aTasks = aOnly.map((s) => s.root.task);
    expect(aTasks).toContain("user-a session 1");
    expect(aTasks).toContain("user-a session 2");
    expect(aTasks).not.toContain("user-b session 1");
    for (const s of aOnly) {
      expect(s.root.requestedByUserId).toBe(userA.id);
    }

    // Negative: user A cannot see user B's sessions
    const hasUserBInA = aOnly.some((s) => s.root.requestedByUserId === userB.id);
    expect(hasUserBInA).toBe(false);

    // NULL exclusion: NULL requestedByUserId rows excluded when filter is active
    const hasNullInA = aOnly.some((s) => s.root.requestedByUserId == null);
    expect(hasNullInA).toBe(false);

    // Empty: unknown user ID returns empty list
    const nobody = await listRecentSessions({
      limit: 50,
      requestedByUserId: "non-existent-user-id",
    });
    expect(nobody).toHaveLength(0);

    // Compat: no filter returns all sessions including NULL rows and both users
    const all = await listRecentSessions({ limit: 100 });
    expect(all.some((s) => s.root.requestedByUserId == null)).toBe(true);
    expect(all.some((s) => s.root.requestedByUserId === userA.id)).toBe(true);
    expect(all.some((s) => s.root.requestedByUserId === userB.id)).toBe(true);
  });

  test("contextKeyPrefix — returns only matching roots, total agrees, children never appear", async () => {
    const pageKey = "task:ui:workflow:ctxwf1";
    const a = await createTaskExtended("ctx session a", { contextKey: `${pageKey}:n1` });
    const b = await createTaskExtended("ctx session b", { contextKey: `${pageKey}:n2` });
    // Child inherits the parent's contextKey but must not surface as its own row.
    const child = await createTaskExtended("ctx child", { parentTaskId: a.id });
    expect(child.contextKey).toBe(`${pageKey}:n1`);
    // Longer id sharing the textual prefix: excluded by the trailing `:`.
    const longer = await createTaskExtended("ctx longer id", {
      contextKey: "task:ui:workflow:ctxwf1x:n1",
    });
    // Positive control: without the filter every root is listed.
    const all = await listRecentSessions({ limit: 500 });
    expect(all.some((s) => s.root.id === longer.id)).toBe(true);

    const rows = await listRecentSessions({ limit: 50, contextKeyPrefix: `${pageKey}:` });
    expect(rows.map((s) => s.root.id).sort()).toEqual([a.id, b.id].sort());
    expect(await countSessions({ contextKeyPrefix: `${pageKey}:` })).toBe(2);
    expect(rows.find((s) => s.root.id === a.id)?.chainTaskCount).toBe(2);
    expect(rows.some((s) => s.root.id === child.id)).toBe(false);
  });

  test("contextKeyPrefix — LIKE wildcards in the prefix match literally", async () => {
    const literal = await createTaskExtended("literal wildcard", {
      contextKey: "task:ui:route:a%25_b:n1",
    });
    // Would match `a%25_b` under an unescaped LIKE (`_` = any char), must not here.
    await createTaskExtended("wildcard decoy", { contextKey: "task:ui:route:a%25xb:n1" });

    const rows = await listRecentSessions({
      limit: 50,
      contextKeyPrefix: "task:ui:route:a%25_b:",
    });
    expect(rows.map((s) => s.root.id)).toEqual([literal.id]);
    expect(await countSessions({ contextKeyPrefix: "task:ui:route:a%25_b:" })).toBe(1);
    expect(await countSessions({ contextKeyPrefix: "task:ui:route:%" })).toBe(0);
  });

  test("per-session keys keep a second session on the same page a root (sibling-awareness trap)", async () => {
    const pageKey = "task:ui:workflow:ctxwf2";
    const lead = await createAgent({
      id: "sessions-test-agent-ctx",
      name: "Sessions Ctx Lead",
      isLead: true,
      status: "idle",
    });
    const first = await createTaskExtended("first session", {
      agentId: lead.id,
      contextKey: `${pageKey}:n1`,
    });
    expect(first.status).toBe("pending");

    // POST /api/tasks defaults agentId to the lead, which is what arms the trap.
    // Positive control: a shared key WOULD nest the new session under the first.
    const shared = await withSiblingAwareness("same key", {
      agentId: lead.id,
      contextKey: `${pageKey}:n1`,
    });
    expect(shared.options.parentTaskId).toBe(first.id);

    const prepared = await withSiblingAwareness("second session", {
      agentId: lead.id,
      contextKey: `${pageKey}:n2`,
    });
    expect(prepared.options.parentTaskId).toBeUndefined();
    const second = await createTaskExtended(prepared.description, prepared.options);
    expect(second.parentTaskId).toBeUndefined();

    const rows = await listRecentSessions({ limit: 50, contextKeyPrefix: `${pageKey}:` });
    expect(rows.map((s) => s.root.id).sort()).toEqual([first.id, second.id].sort());
  });
});
