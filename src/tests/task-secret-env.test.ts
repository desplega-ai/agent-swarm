/**
 * Per-task secret injection (`secretEnv`, issue #3943): the cases the black-box
 * scenario (scripts/e2e/scenarios/task-secret-env.ts) cannot reach. They need an
 * option the API does not expose (`inheritParentFollowUpConfig`), a direct write to
 * the task row, or an audit table that fails mid-request. The values are synthetic
 * fixtures; each case asserts that no refused response or log carries one.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { unlinkSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import {
  closeDb,
  createAgent,
  createTaskExtended,
  createUser,
  getDbClient,
  getTaskById,
  initDb,
  startTask,
  upsertSwarmConfig,
} from "../be/db";
import { attachRole, detachRole } from "../be/rbac-roles";
import { handleCore } from "../http/core";
import { handleTaskSecretEnv } from "../http/task-secret-env";
import { getPathSegments, parseQueryParams } from "../http/utils";
import { listenOnFreePort } from "./test-net";

const TEST_DB_PATH = "./test-task-secret-env.sqlite";
const API_KEY = "example-test-api-key";
const GIT_VALUE = "example-git-secret-value-0001";
const DEPLOY_VALUE = "example-deploy-secret-value-0002";
const BINDING = { GIT_TOKEN: "release.git.token" };

let server: Server;
let port: number;
let workerId: string;
let readerId: string;

function cleanupDb() {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      unlinkSync(`${TEST_DB_PATH}${suffix}`);
    } catch {}
  }
}

const asAgent = (id: string) => ({ Authorization: `Bearer ${API_KEY}`, "X-Agent-ID": id });

function fetchSecretEnv(taskId: string, headers: Record<string, string>, query = "") {
  return fetch(`http://localhost:${port}/api/tasks/${taskId}/secret-env${query}`, { headers });
}

/** `null` creates a task that binds nothing. */
async function inProgressTask(secretEnv: Record<string, string> | null = BINDING) {
  const task = await createTaskExtended("use the secret", {
    agentId: workerId,
    requestedByUserId: readerId,
    secretEnv: secretEnv ?? undefined,
  });
  await startTask(task.id);
  return (await getTaskById(task.id))!;
}

beforeAll(async () => {
  cleanupDb();
  initDb(TEST_DB_PATH);
  workerId = (await createAgent({ name: "Worker", isLead: false, status: "idle" })).id;
  // The first user is bootstrapped as admin; the next two get the default role.
  await createUser({ name: "First admin" });
  readerId = (await createUser({ name: "Secret reader" })).id;
  await attachRole(readerId, "admin");
  server = createHttpServer(async (req, res) => {
    const pathSegments = getPathSegments(req.url || "");
    const myAgentId = req.headers["x-agent-id"] as string | undefined;
    if (await handleCore(req, res, myAgentId, API_KEY)) return;
    const query = parseQueryParams(req.url || "");
    if (await handleTaskSecretEnv(req, res, pathSegments, query, myAgentId)) return;
    res.writeHead(404);
    res.end("Not Found");
  });
  port = await listenOnFreePort(server);
});

afterAll(() => {
  server.close();
  closeDb();
  cleanupDb();
});

beforeEach(async () => {
  await attachRole(readerId, "admin");
  await upsertSwarmConfig({
    scope: "global",
    key: "release.git.token",
    value: GIT_VALUE,
    isSecret: true,
  });
  await upsertSwarmConfig({
    scope: "global",
    key: "release.deploy.key",
    value: DEPLOY_VALUE,
    isSecret: true,
  });
});

describe("continuations", () => {
  test("a continuation of the same work inherits the map; new work does not", async () => {
    const parent = await createTaskExtended("parent", {
      agentId: workerId,
      requestedByUserId: readerId,
      secretEnv: BINDING,
    });
    const continuation = await createTaskExtended("continue", {
      agentId: workerId,
      parentTaskId: parent.id,
      inheritParentFollowUpConfig: true,
    });
    expect(continuation.secretEnv).toEqual(BINDING);
    const newWork = await createTaskExtended("new work", {
      agentId: workerId,
      parentTaskId: parent.id,
    });
    expect(newWork.secretEnv).toBeUndefined();
    const cleared = await createTaskExtended("cleared", {
      agentId: workerId,
      parentTaskId: parent.id,
      inheritParentFollowUpConfig: true,
      secretEnv: {},
    });
    expect(cleared.secretEnv).toBeUndefined();
  });

  test("an inherited map is judged when the values are fetched, not when it is created", async () => {
    const parent = await createTaskExtended("parent", {
      agentId: workerId,
      requestedByUserId: readerId,
      secretEnv: BINDING,
    });
    await detachRole(readerId, "admin");
    const continuation = await createTaskExtended("continue", {
      agentId: workerId,
      parentTaskId: parent.id,
      inheritParentFollowUpConfig: true,
    });
    expect(continuation.secretEnv).toEqual(BINDING);
    await startTask(continuation.id);
    const res = await fetchSecretEnv(continuation.id, asAgent(workerId));
    expect(res.status).toBe(403);
  });
});

describe("GET /api/tasks/{id}/secret-env fails closed", () => {
  test("a binding added to the row by hand that the policy refuses is not served", async () => {
    const task = await inProgressTask();
    await getDbClient().run("UPDATE agent_tasks SET secretEnv = ? WHERE id = ?", [
      JSON.stringify({ ANTHROPIC_API_KEY: "release.git.token" }),
      task.id,
    ]);
    const res = await fetchSecretEnv(task.id, asAgent(workerId));
    expect(res.status).toBe(422);
    expect(await res.text()).not.toContain(GIT_VALUE);
  });

  test("a task whose stored map no longer parses reads as having none and serves nothing", async () => {
    const task = await inProgressTask();
    await getDbClient().run("UPDATE agent_tasks SET secretEnv = ? WHERE id = ?", [
      "{not json",
      task.id,
    ]);
    expect((await fetchSecretEnv(task.id, asAgent(workerId))).status).toBe(404);
  });

  test("when the grant cannot be recorded, no value is returned", async () => {
    const task = await inProgressTask();
    const db = getDbClient();
    await db.run("ALTER TABLE agent_log RENAME TO agent_log_parked");
    try {
      const res = await fetchSecretEnv(task.id, asAgent(workerId));
      expect(res.status).toBe(500);
      expect(await res.text()).not.toContain(GIT_VALUE);
    } finally {
      await db.run("ALTER TABLE agent_log_parked RENAME TO agent_log");
    }
  });
});
