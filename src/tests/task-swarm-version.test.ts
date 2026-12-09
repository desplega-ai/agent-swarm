import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import pkg from "../../package.json";
import { closeDb, createAgent, createTaskExtended, getTaskById, initDb } from "../be/db";

const TEST_DB_PATH = "./test-task-swarm-version.sqlite";

describe("Task swarmVersion tracking", () => {
  beforeAll(async () => {
    try {
      await unlink(TEST_DB_PATH);
    } catch {}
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

  test("createTaskExtended stamps pkg.version on new tasks", async () => {
    const agent = await createAgent({
      id: "swarm-version-agent-1",
      name: "Swarm Version Agent",
      isLead: false,
      status: "idle",
    });

    const task = await createTaskExtended("extended task", { agentId: agent.id });

    expect(task.swarmVersion).toBe(pkg.version);

    const reloaded = await getTaskById(task.id);
    expect(reloaded?.swarmVersion).toBe(pkg.version);
  });
});
