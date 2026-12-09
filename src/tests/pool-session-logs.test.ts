import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import {
  closeDb,
  createSessionLogs,
  getSessionLogsByTaskId,
  initDb,
  reassociateSessionLogs,
} from "../be/db";

const TEST_DB_PATH = "./test-pool-session-logs.sqlite";

beforeAll(() => {
  closeDb();
  initDb(TEST_DB_PATH);
});

afterAll(async () => {
  closeDb();
  await unlink(TEST_DB_PATH).catch(() => {});
  await unlink(`${TEST_DB_PATH}-wal`).catch(() => {});
  await unlink(`${TEST_DB_PATH}-shm`).catch(() => {});
});

describe("reassociateSessionLogs", () => {
  test("updates taskId on session logs matching the runnerSessionId", async () => {
    const runnerSessionId = "runner-sess-1";
    const randomUuid = crypto.randomUUID();
    const realTaskId = crypto.randomUUID();

    // Insert session logs under random UUID
    await createSessionLogs({
      taskId: randomUuid,
      sessionId: runnerSessionId,
      iteration: 1,
      cli: "claude",
      lines: ["log line 1", "log line 2", "log line 3"],
    });

    // Verify logs exist under random UUID
    const beforeLogs = await getSessionLogsByTaskId(randomUuid);
    expect(beforeLogs.length).toBe(3);

    // Reassociate
    const count = await reassociateSessionLogs(runnerSessionId, realTaskId);
    expect(count).toBe(3);

    // Verify logs now exist under real task ID
    const afterLogs = await getSessionLogsByTaskId(realTaskId);
    expect(afterLogs.length).toBe(3);

    // Verify no logs remain under random UUID
    const oldLogs = await getSessionLogsByTaskId(randomUuid);
    expect(oldLogs.length).toBe(0);

    const second = await reassociateSessionLogs(runnerSessionId, realTaskId);
    expect(second).toBe(0);
  });

  test("does not affect logs from other sessions", async () => {
    const runnerSessionId = "runner-sess-3";
    const otherSessionId = "runner-sess-other";
    const randomUuid = crypto.randomUUID();
    const otherTaskId = crypto.randomUUID();
    const realTaskId = crypto.randomUUID();

    // Insert logs for our session
    await createSessionLogs({
      taskId: randomUuid,
      sessionId: runnerSessionId,
      iteration: 1,
      cli: "claude",
      lines: ["our log"],
    });

    // Insert logs for a different session
    await createSessionLogs({
      taskId: otherTaskId,
      sessionId: otherSessionId,
      iteration: 1,
      cli: "claude",
      lines: ["other log"],
    });

    // Reassociate only our session
    await reassociateSessionLogs(runnerSessionId, realTaskId);

    // Other session's logs should be unchanged
    const otherLogs = await getSessionLogsByTaskId(otherTaskId);
    expect(otherLogs.length).toBe(1);
    expect(otherLogs[0]?.sessionId).toBe(otherSessionId);
  });
});
