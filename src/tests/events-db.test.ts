import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { closeDb, createAgent, initDb } from "../be/db";
import { createEvent, createEventsBatch, getAllEvents, getEventsFiltered } from "../be/events";

const TEST_DB_PATH = "./test-events-db.sqlite";

let testAgent: { id: string };

beforeAll(async () => {
  try {
    await unlink(TEST_DB_PATH);
  } catch {}
  initDb(TEST_DB_PATH);
  testAgent = await createAgent({ name: "Events Test Agent", isLead: false, status: "idle" });
});

afterAll(async () => {
  closeDb();
  try {
    await unlink(TEST_DB_PATH);
    await unlink(`${TEST_DB_PATH}-wal`);
    await unlink(`${TEST_DB_PATH}-shm`);
  } catch {}
});

describe("createEvent", () => {
  test("creates event with all optional fields", async () => {
    const evt = await createEvent({
      category: "tool",
      event: "tool.start",
      source: "worker",
      status: "error",
      agentId: testAgent.id,
      taskId: "task-123",
      sessionId: "session-456",
      parentEventId: "parent-789",
      numericValue: 42.5,
      durationMs: 1500,
      data: { toolName: "Read", filePath: "/tmp/test.txt" },
    });
    expect(evt.status).toBe("error");
    expect(evt.agentId).toBe(testAgent.id);
    expect(evt.taskId).toBe("task-123");
    expect(evt.sessionId).toBe("session-456");
    expect(evt.parentEventId).toBe("parent-789");
    expect(evt.numericValue).toBe(42.5);
    expect(evt.durationMs).toBe(1500);
    expect(evt.data).toEqual({ toolName: "Read", filePath: "/tmp/test.txt" });
  });
});

describe("createEventsBatch", () => {
  test("inserts multiple events in a transaction", async () => {
    const before = (await getAllEvents(1000)).length;
    const count = await createEventsBatch([
      { category: "tool", event: "tool.start", source: "worker", agentId: testAgent.id },
      { category: "tool", event: "tool.end", source: "worker", agentId: testAgent.id },
      { category: "skill", event: "skill.invoke", source: "worker", agentId: testAgent.id },
    ]);
    expect(count).toBe(3);
    const after = (await getAllEvents(1000)).length;
    expect(after - before).toBe(3);
  });
});

describe("data JSON round-trip", () => {
  test("preserves nested objects in data field", async () => {
    const data = {
      toolName: "Read",
      nested: { deep: { value: 42 } },
      array: [1, "two", { three: true }],
    };
    const evt = await createEvent({
      category: "tool",
      event: "tool.start",
      source: "worker",
      data,
    });
    // Re-fetch from DB to verify round-trip
    const fetched = await getEventsFiltered({ limit: 1 });
    const found = fetched.find((e) => e.id === evt.id);
    expect(found).toBeDefined();
    expect(found!.data).toEqual(data);
  });
});
