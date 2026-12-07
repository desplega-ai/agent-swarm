import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { closeDb, initDb } from "../be/db";
import { createTrackerSync } from "../be/db-queries/tracker";

const TEST_DB_PATH = "./test-tracker-tools.sqlite";

beforeAll(() => {
  initDb(TEST_DB_PATH);
});

afterAll(async () => {
  closeDb();
  await unlink(TEST_DB_PATH).catch(() => {});
  await unlink(`${TEST_DB_PATH}-wal`).catch(() => {});
  await unlink(`${TEST_DB_PATH}-shm`).catch(() => {});
});

describe("tracker-link-task (DB layer)", () => {
  test("creates a task sync mapping", async () => {
    const sync = await createTrackerSync({
      provider: "linear",
      entityType: "task",
      swarmId: "tool-task-001",
      externalId: "LIN-TOOL-001",
      externalIdentifier: "ENG-100",
      externalUrl: "https://linear.app/team/ENG-100",
      syncDirection: "bidirectional",
    });

    expect(sync.id).toBeDefined();
    expect(sync.provider).toBe("linear");
    expect(sync.entityType).toBe("task");
    expect(sync.swarmId).toBe("tool-task-001");
    expect(sync.externalId).toBe("LIN-TOOL-001");
  });

  test("duplicate link throws", async () => {
    await expect(
      createTrackerSync({
        provider: "linear",
        entityType: "task",
        swarmId: "tool-task-001",
        externalId: "LIN-TOOL-DIFFERENT",
      }),
    ).rejects.toThrow();
  });
});
