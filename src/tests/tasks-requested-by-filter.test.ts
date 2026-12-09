import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import {
  closeDb,
  createAgent,
  createTaskExtended,
  createUser,
  getAllTasks,
  getTasksCount,
  initDb,
} from "../be/db";

const TEST_DB_PATH = "./test-tasks-requested-by-filter.sqlite";

let agentId: string;
let userAId: string;
let userBId: string;

describe("getAllTasks / getTasksCount requestedByUserId filter", () => {
  beforeAll(async () => {
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        await unlink(`${TEST_DB_PATH}${suffix}`);
      } catch {}
    }
    initDb(TEST_DB_PATH);
    agentId = (
      await createAgent({
        id: "requested-by-filter-agent",
        name: "Requested By Filter Agent",
        isLead: false,
        status: "idle",
      })
    ).id;
    userAId = (await createUser({ name: "User A", email: "user-a@example.com" })).id;
    userBId = (await createUser({ name: "User B", email: "user-b@example.com" })).id;
  });

  afterAll(async () => {
    closeDb();
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        await unlink(`${TEST_DB_PATH}${suffix}`);
      } catch {}
    }
  });

  test("requestedByUserId=<id> filters to that requester's tasks only, list and count agree", async () => {
    const taskA = await createTaskExtended("task for user A", {
      agentId,
      requestedByUserId: userAId,
    });
    const taskB = await createTaskExtended("task for user B", {
      agentId,
      requestedByUserId: userBId,
    });
    const taskUnattributed = await createTaskExtended("task with no requester", { agentId });

    const listForA = await getAllTasks({ requestedByUserId: userAId, includeHeartbeat: true });
    const ids = listForA.map((t) => t.id);
    expect(ids).toContain(taskA.id);
    expect(ids).not.toContain(taskB.id);
    expect(ids).not.toContain(taskUnattributed.id);

    expect(await getTasksCount({ requestedByUserId: userAId, includeHeartbeat: true })).toBe(
      listForA.length,
    );
  });
});
