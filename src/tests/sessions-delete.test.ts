import { afterAll, beforeAll, expect, test } from "bun:test";
import { createServer } from "node:http";
import { listArtifacts } from "../be/artifacts";
import {
  closeDb,
  createAgent,
  createTaskExtended,
  createUser,
  getDb,
  getTaskById,
  initDb,
  insertTaskAttachment,
  upsertInboxState,
} from "../be/db";
import { attachRole, detachRole, ensureRbacSeedsSynced } from "../be/rbac-roles";
import { setSessionShares } from "../be/session-shares";
import { handleSessions } from "../http/sessions";
import { getPathSegments, parseQueryParams } from "../http/utils";
import { setRequestAuth } from "../utils/request-auth-context";
import { listenOnFreePort } from "./test-net";

let baseUrl: string;
let owner: string;
let other: string;
let agentId: string;
const server = createServer(async (req, res) => {
  try {
    const userId = req.headers["x-test-user"] as string | undefined;
    const agent = req.headers["x-agent-id"] as string | undefined;
    setRequestAuth(
      req,
      userId
        ? { kind: "user", userId }
        : agent
          ? {
              kind: "agent",
              agentId: agent,
              tokenKind: "agent",
              taskId: null,
              runtimeId: null,
              tokenId: "test-agent",
              expiresAt: "2099-01-01T00:00:00.000Z",
            }
          : { kind: "operator", fingerprint: "delete" },
    );
    const segments = getPathSegments(req.url ?? "");
    const query = parseQueryParams(req.url ?? "");
    if (await handleSessions(req, res, segments, query, agent)) return;

    res.writeHead(404).end();
  } catch (error) {
    res.writeHead(500).end(String(error));
  }
});

beforeAll(async () => {
  initDb(":memory:");
  owner = (await createUser({ name: "Owner" })).id;
  other = (await createUser({ name: "Other" })).id;
  agentId = (await createAgent({ name: "Worker", isLead: false, status: "idle" })).id;
  baseUrl = `http://127.0.0.1:${await listenOnFreePort(server)}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  closeDb();
});

async function remove(
  id: string,
  userId: string | null = owner,
  headers: Record<string, string> = {},
) {
  return fetch(`${baseUrl}/api/sessions/${id}`, {
    method: "DELETE",
    headers: { ...(userId ? { "x-test-user": userId } : {}), ...headers },
  });
}

async function finished(parentTaskId?: string, requestedByUserId = owner) {
  const task = await createTaskExtended("conversation", {
    agentId,
    parentTaskId,
    requestedByUserId,
    source: "ui",
  });
  getDb().run("UPDATE agent_tasks SET status='completed' WHERE id=?", [task.id]);
  return task.id;
}

test("delete a Done chain, preserving another session with the same provider session and file", async () => {
  const root = await finished();
  const child = await finished(root);
  const keep = await finished();
  const db = getDb();
  for (const id of [child, keep]) {
    db.run(
      "INSERT INTO session_logs(id,taskId,sessionId,iteration,content,lineNumber,createdAt) VALUES (?,?,'shared',1,'message',1,datetime('now'))",
      [id, id],
    );
    db.run(
      "INSERT INTO task_steering_messages(id,task_id,body,mode,status,source,created_by_kind) VALUES (?,?,'text','steer','handled','ui','user')",
      [id, id],
    );
    await insertTaskAttachment({
      taskId: id,
      agentId,
      kind: "agent-fs",
      name: "notes",
      path: "notes",
      providerId: "agent-fs",
      providerKey: "notes",
    });
  }
  db.run(
    "INSERT INTO session_costs(id,sessionId,taskId,agentId,totalCostUsd,durationMs,model,createdAt) VALUES (?, 'shared', ?, ?, 1, 100, 'test', datetime('now'))",
    [child, child, agentId],
  );
  db.run(
    "INSERT INTO agent_log(id,eventType,taskId,createdAt) VALUES (?, 'task_completed', ?, datetime('now'))",
    [child, child],
  );
  await upsertInboxState({ userId: owner, itemId: root, itemType: "to_read", status: "done" });
  expect((await remove(child)).status).toBe(404);
  const library = () => listArtifacts({ limit: 30, offset: 0 }, "agent-fs", { userId: owner });
  expect((await library()).total).toBe(2);
  const result = await remove(root);
  expect((await library()).items.map((item) => item.session.id)).toEqual([keep]);
  expect(await result.json()).toEqual({ deletedTasks: 2 });
  expect(await getTaskById(child)).toBeNull();
  expect(await getTaskById(keep)).toBeTruthy();
  expect(db.query("SELECT taskId, totalCostUsd FROM session_costs WHERE id=?").get(child)).toEqual({
    taskId: null,
    totalCostUsd: 1,
  });
  expect(db.query("SELECT 1 FROM agent_log WHERE id=?").get(child)).toBeTruthy();
  expect(db.query("SELECT taskId FROM session_logs").all()).toEqual([{ taskId: keep }]);
  expect(db.query("SELECT task_id FROM task_steering_messages").all()).toEqual([{ task_id: keep }]);
  expect(db.query("SELECT task_id FROM task_attachments").all()).toEqual([{ task_id: keep }]);
  expect(db.query("SELECT 1 FROM session_members WHERE rootId=?").get(root)).toBeNull();
  expect(db.query("SELECT 1 FROM session_summaries WHERE rootId=?").get(root)).toBeNull();
  expect(db.query("SELECT 1 FROM inbox_item_state WHERE itemId=?").get(root)).toBeNull();
  expect((await remove(root)).status).toBe(404);
  expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
});

test("owner only, including forged dashboard identity, agent and shared editor", async () => {
  const root = await finished();
  expect(
    (await remove(root, other, { "x-swarm-user-id": owner, "x-swarm-session-scope": "all" }))
      .status,
  ).toBe(403);
  expect(
    (await remove(root, null, { "x-agent-id": agentId, "x-swarm-user-id": owner })).status,
  ).toBe(403);
  expect((await remove(root, null)).status).toBe(403);
  await setSessionShares(
    { id: root, requestedByUserId: owner },
    { everyone: "write", users: [] },
    owner,
  );
  expect((await remove(root, other)).status).toBe(403);
  expect((await remove(root)).status).toBe(409);
  expect(await getTaskById(root)).toBeTruthy();
});

test("RBAC denies a viewer even on their own session", async () => {
  const previous = process.env.RBAC_ENABLED;
  process.env.RBAC_ENABLED = "true";
  try {
    await ensureRbacSeedsSynced();
    const viewer = (await createUser({ name: "Viewer" })).id;
    await detachRole(viewer, "admin");
    await detachRole(viewer, "requester");
    await attachRole(viewer, "viewer");
    const root = await finished(undefined, viewer);
    expect((await remove(root, viewer)).status).toBe(403);
    await attachRole(viewer, "requester");
    expect((await remove(root, viewer)).status).toBe(200);
  } finally {
    if (previous === undefined) delete process.env.RBAC_ENABLED;
    else process.env.RBAC_ENABLED = previous;
  }
});

test("ongoing work, another author's child and an outside dependency prevent deletion", async () => {
  const root = await finished();
  await createTaskExtended("pending", { parentTaskId: root, agentId });
  expect((await remove(root)).status).toBe(409);
  const active = await finished();
  getDb().run("INSERT INTO active_sessions(id,agentId,taskId,triggerType) VALUES (?,?,?,'task')", [
    active,
    agentId,
    active,
  ]);
  expect((await remove(active)).status).toBe(409);
  const mixed = await finished();
  await finished(mixed, other);
  expect((await remove(mixed)).status).toBe(409);
  const parent = await finished();
  const outside = await createTaskExtended("dependent", { agentId, dependsOn: [parent] });
  expect((await remove(parent)).status).toBe(409);
  for (const id of [root, active, mixed, parent, outside.id])
    expect(await getTaskById(id)).toBeTruthy();
});

test("a failed delete rolls back the log cleanup", async () => {
  const root = await finished();
  const db = getDb();
  db.run(
    "INSERT INTO session_logs(id,taskId,sessionId,iteration,content,lineNumber,createdAt) VALUES (?,?,'test',1,'message',1,datetime('now'))",
    [root, root],
  );
  db.run(
    "CREATE TEMP TRIGGER fail_delete BEFORE DELETE ON agent_tasks BEGIN SELECT RAISE(ABORT,'test rollback'); END",
  );
  try {
    expect((await remove(root)).status).toBe(500);
    expect(db.query("SELECT 1 FROM session_logs WHERE taskId=?").get(root)).toBeTruthy();
    expect(await getTaskById(root)).toBeTruthy();
  } finally {
    db.run("DROP TRIGGER fail_delete");
  }
});

test("concurrent deletes commit once and late replies cannot orphan a task", async () => {
  const id = await finished();
  const responses = await Promise.all([remove(id), remove(id)]);
  expect(responses.map((response) => response.status).sort()).toEqual([200, 404]);
  await expect(
    createTaskExtended("late reply", { parentTaskId: id, requestedByUserId: owner, agentId }),
  ).rejects.toThrow("Parent task no longer exists");
});

test("an ownerless task cannot be deleted by a dashboard user", async () => {
  const root = await createTaskExtended("unowned", { agentId });
  expect((await remove(root.id)).status).toBe(403);
  expect(await getTaskById(root.id)).toBeTruthy();
});
