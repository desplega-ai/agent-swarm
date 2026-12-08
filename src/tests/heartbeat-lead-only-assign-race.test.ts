import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import { unlink } from "node:fs/promises";
import {
  closeDb,
  createAgent,
  createTaskExtended,
  getDbClient,
  getTaskById,
  hasNonTerminalRerouteDecisionChild,
  initDb,
  setAgentHarnessProvider,
} from "../be/db";
import * as reachability from "../be/runtime-pools/reachability";
import { codeLevelTriage } from "../heartbeat/heartbeat";
import type { Agent } from "../types";
// Side-effect import: registers the task lifecycle templates the sweep resolves.
import "../tools/templates";

const TEST_DB_PATH = "./test-heartbeat-lead-only-assign-race.sqlite";

/**
 * The starvation sweep checks a Lead and then assigns it a pooled lead-only task. These cases
 * change the Lead between the two steps, which no route can do: the reachability read sits
 * between the checks and the write, so a spy on it makes the change there.
 */
describe("pooled lead-only task: the Lead changes between the check and the assignment", () => {
  beforeAll(async () => {
    await unlink(TEST_DB_PATH).catch(() => {});
    closeDb();
    initDb(TEST_DB_PATH);
  });

  afterAll(async () => {
    closeDb();
    for (const suffix of ["", "-wal", "-shm"])
      await unlink(`${TEST_DB_PATH}${suffix}`).catch(() => {});
  });

  beforeEach(async () => {
    await getDbClient().run("DELETE FROM agent_tasks");
    await getDbClient().run("DELETE FROM agents");
    await getDbClient().run("DELETE FROM agent_log");
  });

  let reachable: ReturnType<typeof spyOn> | undefined;
  afterEach(() => {
    reachable?.mockRestore();
    reachable = undefined;
  });

  /** A lead-only task pinned to a Claude model, queued past the starvation grace period. */
  async function starvedClaudeTask(): Promise<string> {
    const task = await createTaskExtended("Lead-only work pinned to a Claude model", {
      routingAffinity: { capabilities: [], leadOnly: true },
      model: "claude-opus-4-5",
    });
    const old = new Date(Date.now() - 20 * 60 * 1000).toISOString();
    await getDbClient().run("UPDATE agent_tasks SET createdAt = ? WHERE id = ?", [old, task.id]);
    // The write is guarded on the Lead row's millisecond timestamp.
    await Bun.sleep(5);
    return task.id;
  }

  /** Runs `change` once, right after the sweep's checks on the Lead and before its write. */
  function changeLeadAfterChecks(change: (lead: Agent) => Promise<unknown>): void {
    let changed = false;
    reachable = spyOn(reachability, "isAgentReachable").mockImplementation(async (lead) => {
      if (!changed) {
        changed = true;
        await change(lead);
      }
      return true;
    });
  }

  test("control: an unchanged Lead gets the task", async () => {
    const lead = await createAgent({
      name: "race-lead-control",
      isLead: true,
      status: "idle",
      harnessProvider: "claude",
    });
    const taskId = await starvedClaudeTask();
    changeLeadAfterChecks(async () => {});

    const findings = await codeLevelTriage();

    expect(findings.autoAssigned).toContainEqual({ taskId, agentId: lead.id });
    expect((await getTaskById(taskId))?.agentId).toBe(lead.id);
  });

  test("a Lead switched to another harness after the harness check leaves the task queued", async () => {
    const lead = await createAgent({
      name: "race-lead-harness",
      isLead: true,
      status: "idle",
      harnessProvider: "claude",
    });
    const taskId = await starvedClaudeTask();
    changeLeadAfterChecks((checked) => setAgentHarnessProvider(checked.id, "codex"));

    const findings = await codeLevelTriage();

    expect(findings.autoAssigned.map((a) => a.taskId)).not.toContain(taskId);
    const after = await getTaskById(taskId);
    expect(after?.status).toBe("unassigned");
    expect(after?.agentId).toBeFalsy();
    // No decision: the Lead still ran the model when the sweep read it, so the change
    // landed after that read and only the guarded write could refuse the Lead.
    expect(await hasNonTerminalRerouteDecisionChild(taskId)).toBe(false);

    // The next sweep reads the Lead again: no Lead runs the model now, so it escalates.
    reachable?.mockRestore();
    reachable = undefined;
    const next = await codeLevelTriage();
    expect(next.escalatedReroutes.map((e) => e.originalTaskId)).toContain(taskId);
    expect((await getTaskById(taskId))?.agentId).not.toBe(lead.id);
  });
});
