import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { closeDb, createAgent, createTaskExtended, getTaskById, initDb } from "../be/db";
import { SessionErrorTracker, trackErrorFromJson } from "../utils/error-tracker";

const TEST_DB_PATH = "./test-session-attach.sqlite";

describe("Session Attachment", () => {
  beforeAll(async () => {
    try {
      await unlink(TEST_DB_PATH);
    } catch {
      // File doesn't exist
    }

    initDb(TEST_DB_PATH);

    // Create shared agents for tests
    await createAgent({
      id: "lead-session-test",
      name: "Lead Agent",
      isLead: true,
      status: "idle",
    });
    await createAgent({
      id: "worker-a-session",
      name: "Worker A",
      isLead: false,
      status: "idle",
    });
    await createAgent({
      id: "worker-b-session",
      name: "Worker B",
      isLead: false,
      status: "idle",
    });
  });

  afterAll(async () => {
    closeDb();
    try {
      await unlink(TEST_DB_PATH);
      await unlink(`${TEST_DB_PATH}-wal`);
      await unlink(`${TEST_DB_PATH}-shm`);
    } catch {
      // Files may not exist
    }
  });

  describe("Edge Cases", () => {
    test("parentTaskId referencing non-existent task still creates task", async () => {
      const bogusParentId = "00000000-0000-0000-0000-000000000000";
      const childTask = await createTaskExtended("Child with bogus parent", {
        creatorAgentId: "lead-session-test",
        parentTaskId: bogusParentId,
      });

      expect(childTask).not.toBeNull();
      expect(childTask.parentTaskId).toBe(bogusParentId);

      // Verify the parent doesn't exist
      const parent = await getTaskById(bogusParentId);
      expect(parent).toBeNull();
    });
  });

  describe("Stale Session Detection — SessionErrorTracker", () => {
    test("isSessionNotFound() returns true when session ID error is present", () => {
      const tracker = new SessionErrorTracker();
      trackErrorFromJson(
        {
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          errors: ["No conversation found with session ID: fbb0bde4-1a83-425b-8b9d-1312141406cd"],
        },
        tracker,
      );

      expect(tracker.isSessionNotFound()).toBe(true);
      expect(tracker.hasErrors()).toBe(true);
    });

    test("isSessionNotFound() returns false for unrelated errors", () => {
      const tracker = new SessionErrorTracker();
      trackErrorFromJson(
        {
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          errors: ["Some other execution error"],
        },
        tracker,
      );

      expect(tracker.isSessionNotFound()).toBe(false);
      expect(tracker.hasErrors()).toBe(true);
    });
  });
});
