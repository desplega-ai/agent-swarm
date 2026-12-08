import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { closeDb, createAgent, getDbClient, initDb } from "../be/db";
// Side-effect import: the checklist and boot-triage prompts come from the heartbeat templates.
import "../heartbeat/templates";
import { telemetry } from "../telemetry";
import { _resetTriggerSurfaceCacheForTests, resolveTriggerSurface } from "../telemetry-trigger";

// initTelemetry is not called here, but emitTaskTelemetry checks the opt-out
// env first, and the CI env may set it.
process.env.ANONYMIZED_TELEMETRY = "true";

const TEST_DB_PATH = "./test-telemetry-trigger.sqlite";
const WORKER_ID = "bbbb0000-0000-4000-8000-000000000003";
const LEAD_ID = "aaaa0000-0000-4000-8000-000000000003";

async function removeTestDb(): Promise<void> {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await unlink(TEST_DB_PATH + suffix);
    } catch {
      // File does not exist.
    }
  }
}

type Call = { event: string; props: Record<string, unknown> };

describe("trigger_surface on task telemetry", () => {
  let spy: ReturnType<typeof spyOn>;
  let calls: Call[];

  beforeEach(async () => {
    closeDb();
    await removeTestDb();
    initDb(TEST_DB_PATH);
    _resetTriggerSurfaceCacheForTests();
    await createAgent({ id: WORKER_ID, name: "Trigger Worker", isLead: false, status: "idle" });
    await createAgent({ id: LEAD_ID, name: "Trigger Lead", isLead: true, status: "idle" });
    calls = [];
    spy = spyOn(telemetry, "taskEvent").mockImplementation((event, props) => {
      calls.push({ event, props: props as Record<string, unknown> });
    });
  });

  afterEach(async () => {
    spy.mockRestore();
    closeDb();
    await removeTestDb();
  });

  test("a chain deeper than the cap stops at the cap instead of looping", async () => {
    // 60 tasks in a line, inserted as raw rows to avoid 60 full createTask calls.
    const ids = Array.from({ length: 60 }, (_, i) => `chain-${String(i).padStart(2, "0")}`);
    await getDbClient().run("PRAGMA foreign_keys = OFF");
    for (const [i, id] of ids.entries()) {
      await getDbClient().run(
        `INSERT INTO agent_tasks (id, task, status, source, parentTaskId, createdAt, lastUpdatedAt)
         VALUES (?, 'x', 'pending', ?, ?, datetime('now'), datetime('now'))`,
        [id, i === 0 ? "slack" : "mcp", i === 0 ? null : ids[i - 1]],
      );
    }
    // Depth 50 above the tail is chain-09, an mcp task: the walk stopped at the cap.
    expect(await resolveTriggerSurface("chain-59")).toBe("mcp");
    // A chain inside the cap reaches the slack root.
    expect(await resolveTriggerSurface("chain-40")).toBe("slack");
  });
});
