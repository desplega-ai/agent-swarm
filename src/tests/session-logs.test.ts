import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import {
  closeDb,
  createSessionLogs,
  createTaskExtended,
  getSessionLogsBySession,
  getSessionLogsByTaskId,
  initDb,
} from "../be/db";

const TEST_DB_PATH = "./test-session-logs.sqlite";

describe("Session Logs Storage", () => {
  beforeAll(async () => {
    // Clean up any existing test database
    try {
      await unlink(TEST_DB_PATH);
    } catch {
      // File doesn't exist, that's fine
    }

    // Initialize test database
    initDb(TEST_DB_PATH);
  });

  afterAll(async () => {
    // Close database
    closeDb();

    // Clean up test database file
    try {
      await unlink(TEST_DB_PATH);
      await unlink(`${TEST_DB_PATH}-wal`);
      await unlink(`${TEST_DB_PATH}-shm`);
    } catch {
      // Files may not exist
    }
  });

  describe("Database Functions", () => {
    test("should create and retrieve session logs by taskId", async () => {
      // Create a task first
      const task = await createTaskExtended("Test task for session logs");

      // Create session logs for the task
      await createSessionLogs({
        taskId: task.id,
        sessionId: "test-session-1",
        iteration: 1,
        cli: "claude",
        lines: ['{"type":"system"}', '{"type":"assistant","message":"Hello"}'],
      });

      // Retrieve logs
      const logs = await getSessionLogsByTaskId(task.id);

      expect(logs.length).toBe(2);
      expect(logs[0]?.content).toBe('{"type":"system"}');
      expect(logs[1]?.content).toBe('{"type":"assistant","message":"Hello"}');
      expect(logs[0]?.taskId).toBe(task.id);
      expect(logs[0]?.sessionId).toBe("test-session-1");
      expect(logs[0]?.iteration).toBe(1);
      expect(logs[0]?.cli).toBe("claude");
      expect(logs[0]?.lineNumber).toBe(0);
      expect(logs[1]?.lineNumber).toBe(1);
    });

    test("keeps write order across many flushes of one iteration", async () => {
      const task = await createTaskExtended("Task for multi-flush ordering");
      // The runner flushes every 50 lines or 5s, so one iteration arrives as
      // many POSTs. Each POST used to restart lineNumber at 0.
      const written: string[] = [];
      for (let flush = 0; flush < 3; flush++) {
        const lines = [0, 1, 2, 3].map((i) => `flush${flush}-line${i}`);
        written.push(...lines);
        await createSessionLogs({
          taskId: task.id,
          sessionId: "multi-flush-session",
          iteration: 1,
          cli: "claude",
          lines,
        });
      }

      const all = await getSessionLogsByTaskId(task.id);
      expect(all.map((l) => l.content)).toEqual(written);
      expect(all.map((l) => l.lineNumber)).toEqual(written.map((_, i) => i));

      const tail = await getSessionLogsByTaskId(task.id, 5);
      expect(tail.map((l) => l.content)).toEqual(written.slice(-5));

      const bySession = await getSessionLogsBySession("multi-flush-session", 1);
      expect(bySession.map((l) => l.content)).toEqual(written);
    });
  });
});
