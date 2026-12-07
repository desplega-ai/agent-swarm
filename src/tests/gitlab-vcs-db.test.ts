import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { closeDb, createAgent, createTaskExtended, findTaskByVcs, initDb } from "../be/db";

const TEST_DB_PATH = "./test-gitlab-vcs-db.sqlite";

beforeAll(async () => {
  try {
    await unlink(TEST_DB_PATH);
  } catch {}
  initDb(TEST_DB_PATH);

  await createAgent({
    id: "vcs-lead-001",
    name: "VcsTestLead",
    status: "idle",
    isLead: true,
  });
});

afterAll(async () => {
  closeDb();
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await unlink(`${TEST_DB_PATH}${suffix}`);
    } catch {}
  }
});

// ═══════════════════════════════════════════════════════
// findTaskByVcs across providers
// ═══════════════════════════════════════════════════════

describe("findTaskByVcs", () => {
  test("finds gitlab task by repo and number", async () => {
    await createTaskExtended("GL findable", {
      source: "gitlab",
      vcsProvider: "gitlab",
      vcsRepo: "findme/gl-project",
      vcsNumber: 200,
      agentId: "vcs-lead-001",
    });

    const found = await findTaskByVcs("findme/gl-project", 200, "gitlab");
    expect(found).not.toBeNull();
    expect(found?.vcsProvider).toBe("gitlab");
  });

  test("does not find completed tasks", async () => {
    const task = await createTaskExtended("To be completed", {
      source: "gitlab",
      vcsProvider: "gitlab",
      vcsRepo: "findme/completed",
      vcsNumber: 300,
      agentId: "vcs-lead-001",
    });

    // Complete the task
    const db = require("../be/db");
    await db.startTask(task.id);
    await db.completeTask(task.id, "Done");

    const found = await findTaskByVcs("findme/completed", 300, "gitlab");
    expect(found).toBeNull();
  });
});
