/**
 * Counterexamples from the TLA+ heartbeat model (specs/tla/heartbeat/).
 *
 * Each test replays one TLC trace against a real temp SQLite DB, calling the
 * functions ACTIONS.md maps each trace step to. A test that passes on main
 * means the trace was model drift, not a bug.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { unlink } from "node:fs/promises";
import * as db from "../be/db";
import {
  closeDb,
  createAgent,
  createTaskExtended,
  getAgentById,
  getChildTasks,
  getDbClient,
  getTaskById,
  initDb,
  startTask,
  supersedeTask,
  upsertSwarmConfig,
} from "../be/db";
import {
  codeLevelTriage,
  runRebootSweep,
  setBeforeHeartbeatSupersedeForTests,
} from "../heartbeat/heartbeat";
import { createResumeFollowUp } from "../tasks/worker-follow-up";

const TEST_DB_PATH = "./test-heartbeat-orphan-resume.sqlite";

describe("Heartbeat orphaned supersede repair (TLA+ counterexample)", () => {
  beforeAll(async () => {
    try {
      await unlink(TEST_DB_PATH);
    } catch {
      // File doesn't exist
    }
    closeDb();
    initDb(TEST_DB_PATH);
  });

  afterAll(async () => {
    closeDb();
    for (const path of [TEST_DB_PATH, `${TEST_DB_PATH}-wal`, `${TEST_DB_PATH}-shm`]) {
      try {
        await unlink(path);
      } catch {
        // Files may not exist
      }
    }
  });

  beforeEach(async () => {
    setBeforeHeartbeatSupersedeForTests(null);
    const db = getDbClient();
    await db.run("DELETE FROM agent_tasks");
    await db.run("DELETE FROM agents");
    await db.run("DELETE FROM active_sessions");
  });

  // Trace: PollStart -> Age -> HbRead -> HbWrite -> ApiCrash -> ApiBoot (SupersededGetsResume).
  test("a task superseded without a resume (crash before resume creation) gets a resume on the next sweep", async () => {
    const agent = await createAgent({ name: "crashed-worker", isLead: false, status: "idle" });
    const task = await createTaskExtended("Work interrupted mid-recovery", { agentId: agent.id });
    await startTask(task.id);

    // State the API process leaves behind if it dies between supersedeTask
    // and createResumeFollowUp in remediateCrashedWorkerTask.
    await supersedeTask(task.id, {
      reason: "Auto-superseded by heartbeat: worker session not found (no active session for task)",
      resumeTaskId: null,
    });
    await getDbClient().run("UPDATE agent_tasks SET finishedAt = ? WHERE id = ?", [
      new Date(Date.now() - 10 * 60 * 1000).toISOString(),
      task.id,
    ]);

    // Restarted API: boot sweep, then a regular sweep.
    await runRebootSweep();
    await codeLevelTriage();

    expect((await getTaskById(task.id))?.status).toBe("superseded");
    expect(await getChildTasks(task.id)).toHaveLength(1);
  });

  // Crash after createResumeFollowUp, before backfillSupersedeTaskResumeTaskId.
  test("a dependent left waiting on a superseded task with a resume is re-pointed on the next sweep", async () => {
    const agent = await createAgent({ name: "crashed-worker", isLead: false, status: "idle" });
    const task = await createTaskExtended("Work interrupted mid-backfill", { agentId: agent.id });
    const dependent = await createTaskExtended("Waits on the interrupted work", {
      agentId: agent.id,
      dependsOn: [task.id],
    });
    await startTask(task.id);

    await supersedeTask(task.id, { reason: "crash_recovery", resumeTaskId: null });
    const resume = await createResumeFollowUp({ parentId: task.id, reason: "crash_recovery" });
    if (resume.kind !== "created") throw new Error(`resume not created: ${resume.kind}`);
    await getDbClient().run("UPDATE agent_tasks SET finishedAt = ? WHERE id = ?", [
      new Date(Date.now() - 10 * 60 * 1000).toISOString(),
      task.id,
    ]);

    await runRebootSweep();
    await codeLevelTriage();

    const after = await getTaskById(dependent.id);
    expect(after?.status).toBe("pending");
    expect(after?.dependsOn).toEqual([resume.task.id]);
    expect(await getChildTasks(task.id)).toHaveLength(1);
  });

  test("dependents of a superseded task that gets no resume are cascade-failed by the sweep", async () => {
    const task = await createTaskExtended("Unassigned work superseded before any resume");
    const dependent = await createTaskExtended("Waits on unassigned work", {
      dependsOn: [task.id],
    });

    await supersedeTask(task.id, { reason: "manual", resumeTaskId: null });
    expect((await getTaskById(dependent.id))?.status).toBe("unassigned");
    await getDbClient().run("UPDATE agent_tasks SET finishedAt = ? WHERE id = ?", [
      new Date(Date.now() - 10 * 60 * 1000).toISOString(),
      task.id,
    ]);

    await codeLevelTriage();

    const after = await getTaskById(dependent.id);
    expect(after?.status).toBe("failed");
    expect(after?.failureReason).toContain("was superseded");
  });

  test("revoked native recovery is skipped and orphan repair still settles dependencies", async () => {
    const agent = await createAgent({
      name: "native-orphan-worker",
      provider: "opencode",
      isLead: false,
      status: "idle",
    });
    await upsertSwarmConfig({
      scope: "agent",
      scopeId: agent.id,
      key: "OPENCODE_ALLOWED_AGENTS",
      value: JSON.stringify([{ id: "project-reviewer", fingerprint: `sha256:${"a".repeat(64)}` }]),
    });
    const parent = await createTaskExtended("Restricted orphan recovery", {
      agentId: agent.id,
      opencodeAgent: "project-reviewer",
    });
    const dependent = await createTaskExtended("Waits on restricted recovery", {
      dependsOn: [parent.id],
    });
    await startTask(parent.id);
    await supersedeTask(parent.id, { reason: "crash_recovery", resumeTaskId: null });
    await getDbClient().run("UPDATE agent_tasks SET finishedAt = ? WHERE id = ?", [
      new Date(Date.now() - 10 * 60 * 1000).toISOString(),
      parent.id,
    ]);
    await upsertSwarmConfig({
      scope: "agent",
      scopeId: agent.id,
      key: "OPENCODE_ALLOWED_AGENTS",
      value: "[]",
    });
    await expect(
      createResumeFollowUp({ parentId: parent.id, reason: "crash_recovery" }),
    ).resolves.toEqual({ kind: "skipped", reason: "native_agent_policy_denied" });
    await expect(codeLevelTriage()).resolves.toBeDefined();
    expect(await getChildTasks(parent.id)).toHaveLength(0);
    expect((await getTaskById(dependent.id))?.status).toBe("failed");
    await expect(codeLevelTriage()).resolves.toBeDefined();
    expect((await getTaskById(parent.id))?.failureReason).toBe("native_agent_policy_denied");
    await upsertSwarmConfig({
      scope: "agent",
      scopeId: agent.id,
      key: "OPENCODE_ALLOWED_AGENTS",
      value: JSON.stringify([{ id: "project-reviewer", fingerprint: `sha256:${"a".repeat(64)}` }]),
    });
    await codeLevelTriage();
    expect(await getChildTasks(parent.id)).toEqual([]);
    expect((await getTaskById(dependent.id))?.status).toBe("failed");
    await expect(
      createResumeFollowUp({ parentId: parent.id, reason: "crash_recovery" }),
    ).resolves.toEqual({
      kind: "skipped",
      reason: "native_agent_policy_denied",
    });
  });

  test.each([
    "demoted",
    "capability_lost",
  ])("native recovery skips an unauthorized %s pin without interrupting heartbeat", async (change) => {
    const agent = await createAgent({
      name: "native-recovery-lead",
      provider: "opencode",
      isLead: true,
      status: "idle",
    });
    await getDbClient().run("UPDATE agents SET capabilities = ? WHERE id = ?", [
      JSON.stringify(["review"]),
      agent.id,
    ]);
    await upsertSwarmConfig({
      scope: "agent",
      scopeId: agent.id,
      key: "OPENCODE_ALLOWED_AGENTS",
      value: JSON.stringify([{ id: "project-reviewer", fingerprint: `sha256:${"a".repeat(64)}` }]),
    });
    const parent = await createTaskExtended("Lead-only native recovery", {
      agentId: agent.id,
      opencodeAgent: "project-reviewer",
      routingAffinity: { leadOnly: true, capabilities: ["review"] },
    });
    const dependent = await createTaskExtended("Dependent on authorized native work", {
      dependsOn: [parent.id],
    });
    await startTask(parent.id);
    await supersedeTask(parent.id, { reason: "crash_recovery", resumeTaskId: null });
    await getDbClient().run("UPDATE agent_tasks SET finishedAt = ? WHERE id = ?", [
      new Date(Date.now() - 10 * 60 * 1000).toISOString(),
      parent.id,
    ]);
    if (change === "demoted")
      await getDbClient().run("UPDATE agents SET isLead = 0 WHERE id = ?", [agent.id]);
    else await getDbClient().run("UPDATE agents SET capabilities = '[]' WHERE id = ?", [agent.id]);
    await createAgent({ name: "other-lead", provider: "opencode", isLead: true, status: "idle" });
    // This health repair happens after orphan recovery and proves the sweep did not abort.
    const unrelated = await createAgent({ name: "health-sentinel", isLead: false, status: "busy" });
    await expect(
      createResumeFollowUp({ parentId: parent.id, reason: "crash_recovery" }),
    ).resolves.toEqual({
      kind: "skipped",
      reason: "native_agent_routing_denied",
    });
    const findings = await codeLevelTriage();
    expect(findings.workerHealthFixes).toContainEqual({
      agentId: unrelated.id,
      oldStatus: "busy",
      newStatus: "idle",
    });
    expect((await getAgentById(unrelated.id))?.status).toBe("idle");
    expect((await getTaskById(dependent.id))?.status).toBe("failed");
    expect(await getChildTasks(parent.id)).toEqual([]);
    await expect(codeLevelTriage()).resolves.toBeDefined();
    expect((await getTaskById(parent.id))?.failureReason).toBe("native_agent_routing_denied");
    if (change === "demoted")
      await getDbClient().run("UPDATE agents SET isLead = 1 WHERE id = ?", [agent.id]);
    else
      await getDbClient().run("UPDATE agents SET capabilities = ? WHERE id = ?", [
        JSON.stringify(["review"]),
        agent.id,
      ]);
    await codeLevelTriage();
    expect(await getChildTasks(parent.id)).toEqual([]);
    expect((await getTaskById(dependent.id))?.status).toBe("failed");
  });

  test("native recovery skips authorization lost between pin validation and creation", async () => {
    const agent = await createAgent({
      name: "native-recovery-race",
      provider: "opencode",
      isLead: true,
      status: "idle",
    });
    await upsertSwarmConfig({
      scope: "agent",
      scopeId: agent.id,
      key: "OPENCODE_ALLOWED_AGENTS",
      value: JSON.stringify([{ id: "project-reviewer", fingerprint: `sha256:${"a".repeat(64)}` }]),
    });
    const parent = await createTaskExtended("Native authorization race", {
      agentId: agent.id,
      opencodeAgent: "project-reviewer",
      routingAffinity: { leadOnly: true, capabilities: [] },
    });
    const original = db.buildRoutingAffinityFromAgent;
    const revoke = spyOn(db, "buildRoutingAffinityFromAgent").mockImplementation(async (id) => {
      await getDbClient().run("UPDATE agents SET isLead = 0 WHERE id = ?", [id]);
      return original(id);
    });
    try {
      await expect(
        createResumeFollowUp({ parentId: parent.id, reason: "crash_recovery" }),
      ).resolves.toEqual({
        kind: "skipped",
        reason: "native_agent_routing_denied",
      });
      expect(revoke).toHaveBeenCalled();
      expect(await getChildTasks(parent.id)).toEqual([]);
    } finally {
      revoke.mockRestore();
    }
  });
});
