import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { closeDb, createAgent, createTaskExtended, createUser, initDb } from "../be/db";
import { SqliteMemoryStore } from "../be/memory/providers/sqlite-store";
import {
  isAutomaticOrRecurringTaskCompletion,
  isScheduledTaskCompletion,
  shouldPersistTaskCompletionMemory,
} from "../memory/automatic-task-gate";

const TEST_DB_PATH = "./test-self-improvement.sqlite";

describe("Self-Improvement Mechanisms", () => {
  const leadId = "aaaa0000-0000-4000-8000-000000000001";
  const workerId = "bbbb0000-0000-4000-8000-000000000002";
  const otherWorkerId = "cccc0000-0000-4000-8000-000000000003";
  let store: SqliteMemoryStore;

  beforeAll(async () => {
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        await unlink(TEST_DB_PATH + suffix);
      } catch {
        // File doesn't exist
      }
    }

    closeDb();
    initDb(TEST_DB_PATH);
    store = new SqliteMemoryStore();

    await createAgent({ id: leadId, name: "Test Lead", isLead: true, status: "idle" });
    await createAgent({ id: workerId, name: "Test Worker", isLead: false, status: "idle" });
    await createAgent({ id: otherWorkerId, name: "Other Worker", isLead: false, status: "idle" });
  });

  afterAll(async () => {
    closeDb();
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        await unlink(TEST_DB_PATH + suffix);
      } catch {
        // File doesn't exist
      }
    }
  });

  // ==========================================================================
  // P2: store-progress memory indexing for completed and failed tasks
  // ==========================================================================

  describe("store-progress memory indexing", () => {
    test("manual task completions persist memory by default, untrusted senders never", async () => {
      const task = await createTaskExtended("Manual implementation task", {
        agentId: workerId,
        source: "mcp",
        priority: 50,
        tags: ["memory", "bug-fix"],
      });

      expect(isScheduledTaskCompletion(task)).toBe(false);
      expect(shouldPersistTaskCompletionMemory(task)).toBe(true);

      // Email and chat senders resolve to a user only when known and authenticated.
      const user = await createUser({ name: "Known Sender", email: "known@example.test" });
      const unknownChat = await createTaskExtended("[chat] unknown sender", {
        agentId: leadId,
        source: "chat",
        taskType: "chat-inbound",
        tags: ["chat-sdk", "telegram"],
      });
      const knownChat = await createTaskExtended("[chat] known sender", {
        agentId: leadId,
        source: "chat",
        taskType: "chat-inbound",
        tags: ["chat-sdk", "telegram"],
        requestedByUserId: user.id,
      });
      const unauthenticatedEmail = await createTaskExtended("[AgentMail] unknown sender", {
        agentId: leadId,
        source: "agentmail",
        taskType: "agentmail-message",
      });
      expect(shouldPersistTaskCompletionMemory(unknownChat)).toBe(false);
      expect(shouldPersistTaskCompletionMemory(unknownChat, true)).toBe(false);
      expect(shouldPersistTaskCompletionMemory(knownChat)).toBe(true);
      expect(shouldPersistTaskCompletionMemory(unauthenticatedEmail)).toBe(false);

      // Slack: the sender of the triggering message decides, even with a resolved user.
      const slackTask = (trust: "internal" | "external" | "unknown") =>
        createTaskExtended(`[Slack] ${trust} sender`, {
          agentId: leadId,
          source: "slack",
          requestedByUserId: user.id,
          slackParticipants: {
            people: [
              { slackUserId: "UINT0001", trust: "internal", starter: true },
              { slackUserId: "UNEW0001", trust, newest: true },
            ],
            more: 0,
          },
        });
      expect(shouldPersistTaskCompletionMemory(await slackTask("internal"))).toBe(true);
      expect(shouldPersistTaskCompletionMemory(await slackTask("external"))).toBe(false);
      expect(shouldPersistTaskCompletionMemory(await slackTask("unknown"))).toBe(false);

      // A batched or folded external message keeps `asked` but not `newest`.
      const batched = await createTaskExtended("[Slack] batched external sender", {
        agentId: leadId,
        source: "slack",
        requestedByUserId: user.id,
        slackParticipants: {
          people: [
            { slackUserId: "UEXT0001", trust: "external", asked: true },
            { slackUserId: "UINT0001", trust: "internal", newest: true, asked: true },
            { slackUserId: "UCTX0001", trust: "unknown" },
          ],
          more: 0,
        },
      });
      expect(shouldPersistTaskCompletionMemory(batched)).toBe(false);
      // Someone listed only as thread context does not taint the task.
      const contextOnly = await createTaskExtended("[Slack] context-only external", {
        agentId: leadId,
        source: "slack",
        requestedByUserId: user.id,
        slackParticipants: {
          people: [
            { slackUserId: "UCTX0001", trust: "external", starter: true },
            { slackUserId: "UINT0001", trust: "internal", newest: true, asked: true },
          ],
          more: 0,
        },
      });
      expect(shouldPersistTaskCompletionMemory(contextOnly)).toBe(true);
    });

    test("scheduled task completions skip memory by default", async () => {
      const task = await createTaskExtended("Run heartbeat checklist", {
        agentId: workerId,
        source: "schedule",
        priority: 50,
        tags: ["scheduled", "schedule:heartbeat-checklist"],
      });

      expect(isScheduledTaskCompletion(task)).toBe(true);
      expect(isAutomaticOrRecurringTaskCompletion(task)).toBe(true);
      expect(shouldPersistTaskCompletionMemory(task)).toBe(false);
    });

    test("heartbeat checklist completions skip memory without schedule tags", async () => {
      const task = await createTaskExtended("Run heartbeat checklist", {
        agentId: workerId,
        source: "mcp",
        priority: 60,
        taskType: "heartbeat-checklist",
        tags: ["checklist", "auto-generated"],
      });

      expect(isScheduledTaskCompletion(task)).toBe(false);
      expect(isAutomaticOrRecurringTaskCompletion(task)).toBe(true);
      expect(shouldPersistTaskCompletionMemory(task)).toBe(false);
    });

    test("scheduled task completions can opt in to memory persistence", async () => {
      const task = await createTaskExtended("Daily digest found reusable incident pattern", {
        agentId: workerId,
        source: "schedule",
        priority: 50,
        tags: ["scheduled", "schedule:daily-blocker-digest"],
      });

      expect(shouldPersistTaskCompletionMemory(task, true)).toBe(true);
    });
  });

  // ==========================================================================
  // P7: Memory search agent ID security
  // ==========================================================================

  describe("memory search agent ID security", () => {
    test("agent can only search their own memories (not others)", async () => {
      // Create private memories for worker and other worker
      const workerMemory = await store.store({
        agentId: workerId,
        scope: "agent",
        name: "Worker Private Secret",
        content: "My secret API key pattern",
        source: "manual",
      });
      await store.updateEmbedding(workerMemory.id, new Float32Array([0.5, 0.5, 0.0]), "test-model");

      const otherMemory = await store.store({
        agentId: otherWorkerId,
        scope: "agent",
        name: "Other Worker Secret",
        content: "Other agent's private data",
        source: "manual",
      });
      await store.updateEmbedding(otherMemory.id, new Float32Array([0.5, 0.5, 0.0]), "test-model");

      // Worker searching with their own ID should see their memory but not other's
      const workerResults = await store.search(new Float32Array([0.5, 0.5, 0.0]), workerId, {
        isLead: false,
        scope: "all",
      });

      const workerNames = workerResults.map((r) => r.name);
      expect(workerNames).toContain("Worker Private Secret");
      expect(workerNames).not.toContain("Other Worker Secret");
    });
  });
});
