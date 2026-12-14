import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  cleanupAgentSessions,
  cleanupStaleSessions,
  closeDb,
  createAgent,
  createTaskExtended,
  deleteActiveSession,
  failTask,
  getActiveSessionForTask,
  getDbClient,
  getPendingTaskForAgent,
  getTaskById,
  initDb,
  insertActiveSession,
  pauseTask,
  releaseTask,
  resumeTask,
  startTask,
  upsertSwarmConfig,
} from "../be/db";
import { reopenTask } from "../be/db/tasks/reopen";
import { opencodeAgentSelectionError } from "../be/opencode-agent-policy";
import { sendTaskHandler, sendTaskInputSchema } from "../tools/send-task";

beforeAll(async () => {
  initDb(":memory:");
  await createAgent({
    id: "native-worker",
    name: "Synthetic OpenCode worker",
    isLead: false,
    status: "idle",
    provider: "opencode",
  });
  await upsertSwarmConfig({
    scope: "agent",
    scopeId: "native-worker",
    key: "OPENCODE_ALLOWED_AGENTS",
    value: JSON.stringify([{ id: "team/reviewer", fingerprint: `sha256:${"a".repeat(64)}` }]),
  });
});
afterAll(() => closeDb());

test("native request survives persistence and start without changing Swarm assignee", async () => {
  const options = { agentId: "native-worker", opencodeAgent: "team/reviewer" };
  const task = await createTaskExtended("synthetic task", options);
  expect((await getTaskById(task.id)) as unknown).toMatchObject(options);
  expect(await getPendingTaskForAgent("native-worker")).toBeNull();
  expect(
    await getPendingTaskForAgent("native-worker", undefined, { nativeOpencodeAgent: true }),
  ).toMatchObject({ id: task.id });
  expect((await startTask(task.id)) as unknown).toMatchObject(options);
  await failTask(task.id, "synthetic test finished");
});

test("policy denies non-approved selection before storage", async () => {
  const options = { agentId: "native-worker", opencodeAgent: "team/other" };
  expect(await opencodeAgentSelectionError(options)).not.toBeNull();
  await expect(createTaskExtended("denied synthetic task", options)).rejects.toThrow(
    "not permitted",
  );
});

test("legacy ID-only policies require explicit administrator reapproval", async () => {
  const stored = await upsertSwarmConfig({
    scope: "agent",
    scopeId: "native-worker",
    key: "OPENCODE_ALLOWED_AGENTS",
    value: JSON.stringify([{ id: "team/reviewer", fingerprint: `sha256:${"a".repeat(64)}` }]),
  });
  await getDbClient().run("UPDATE swarm_config SET value = ? WHERE id = ?", [
    '["team/reviewer"]',
    stored.id,
  ]);
  try {
    expect(
      await opencodeAgentSelectionError({
        agentId: "native-worker",
        opencodeAgent: "team/reviewer",
      }),
    ).toContain("reapprove");
    await expect(
      createTaskExtended("unapproved legacy definition", {
        agentId: "native-worker",
        opencodeAgent: "team/reviewer",
      }),
    ).rejects.toThrow("reapprove");
  } finally {
    await getDbClient().run("UPDATE swarm_config SET value = ? WHERE id = ?", [
      stored.value,
      stored.id,
    ]);
  }
});

test("secret-marked allowlists are rejected at write and admission boundaries", async () => {
  const policy = {
    scope: "agent" as const,
    scopeId: "native-worker",
    key: "OPENCODE_ALLOWED_AGENTS",
    value: JSON.stringify([{ id: "team/reviewer", fingerprint: `sha256:${"a".repeat(64)}` }]),
  };
  await expect(upsertSwarmConfig({ ...policy, isSecret: true })).rejects.toThrow(
    "must not be secret",
  );
  const stored = await upsertSwarmConfig(policy);
  // A pre-fix record can be secret-marked even when its bytes are plaintext.
  await getDbClient().run("UPDATE swarm_config SET isSecret = 1 WHERE id = ?", [stored.id]);
  try {
    expect(
      await opencodeAgentSelectionError({
        agentId: "native-worker",
        opencodeAgent: "team/reviewer",
      }),
    ).toContain("must not be secret");
    await expect(
      createTaskExtended("Legacy secret policy denied", {
        agentId: "native-worker",
        opencodeAgent: "team/reviewer",
      }),
    ).rejects.toThrow("must not be secret");
  } finally {
    await getDbClient().run("UPDATE swarm_config SET isSecret = 0 WHERE id = ?", [stored.id]);
  }
});

test("omitted selector remains absent", async () => {
  const task = await createTaskExtended("ordinary task", { agentId: "native-worker" });
  expect((task as unknown as { opencodeAgent?: string }).opencodeAgent).toBeUndefined();
});

test("native Resume retains active attempt ownership until scoped stop cleanup", async () => {
  const task = await createTaskExtended("native live pause", {
    agentId: "native-worker",
    opencodeAgent: "team/reviewer",
  });
  await startTask(task.id);
  const session = await insertActiveSession({
    agentId: "native-worker",
    taskId: task.id,
    triggerType: "task_assigned",
    runnerSessionId: "still-running-native",
  });
  await getDbClient().run("UPDATE active_sessions SET lastHeartbeatAt = ? WHERE taskId = ?", [
    "2020-01-01T00:00:00.000Z",
    task.id,
  ]);
  await cleanupStaleSessions();
  await cleanupAgentSessions("native-worker");
  expect((await getActiveSessionForTask(task.id))?.id).toBe(session.id);
  await pauseTask(task.id);
  for (const queueForDispatch of [true, false]) {
    await expect(resumeTask(task.id, { queueForDispatch })).rejects.toThrow("active session");
    expect((await getTaskById(task.id))?.status).toBe("paused");
    expect((await getActiveSessionForTask(task.id))?.id).toBe(session.id);
  }
  expect(await deleteActiveSession(task.id, "native-worker", "another-attempt")).toBe(false);
  await expect(resumeTask(task.id, { queueForDispatch: true })).rejects.toThrow("active session");
  // The owning runtime has stopped its host and acknowledges via scoped cleanup.
  expect(await deleteActiveSession(task.id, "native-worker", "still-running-native")).toBe(true);
  expect(await resumeTask(task.id, { queueForDispatch: true })).toMatchObject({
    status: "pending",
    agentId: "native-worker",
    opencodeAgent: "team/reviewer",
  });
});

test("another Swarm agent selects the prepared native agent through send-task", async () => {
  const caller = await createAgent({ name: "Synthetic coordinator", isLead: true, status: "idle" });
  const result = await sendTaskHandler(
    { kind: "owner", agentId: caller.id },
    sendTaskInputSchema.parse({
      task: "Review synthetic implementation",
      agentId: "native-worker",
      opencodeAgent: "team/reviewer",
      routingReason: "skill",
      routingNote: "Prepared reviewer on the selected OpenCode worker",
      allowDuplicate: true,
    }),
  );
  expect({ ok: result.ok, message: result.ok ? "ok" : result.message }).toEqual({
    ok: true,
    message: "ok",
  });
  expect(result.data?.task).toMatchObject({
    agentId: "native-worker",
    opencodeAgent: "team/reviewer",
  });
});

test("reopen preserves selection, refuses pool reset, and rechecks revoked policy", async () => {
  const task = await createTaskExtended("retry native task", {
    agentId: "native-worker",
    opencodeAgent: "team/reviewer",
  });
  await startTask(task.id);
  const session = await insertActiveSession({
    agentId: "native-worker",
    taskId: task.id,
    triggerType: "task_assigned",
    runnerSessionId: "native-reopen-owner",
  });
  expect(await releaseTask(task.id)).toBeNull();
  await failTask(task.id, "synthetic failure");
  const failed = await getTaskById(task.id);
  expect(await reopenTask(task.id)).toMatchObject({ ok: false, code: "active_session" });
  expect(await getTaskById(task.id)).toEqual(failed);
  expect((await getActiveSessionForTask(task.id))?.id).toBe(session.id);
  await getDbClient().run("UPDATE active_sessions SET lastHeartbeatAt = ? WHERE taskId = ?", [
    "2020-01-01T00:00:00.000Z",
    task.id,
  ]);
  await cleanupStaleSessions();
  await cleanupAgentSessions("native-worker");
  expect((await getActiveSessionForTask(task.id))?.id).toBe(session.id);
  expect(await reopenTask(task.id)).toMatchObject({ ok: false, code: "active_session" });
  expect(await deleteActiveSession(task.id, "native-worker", "wrong-attempt")).toBe(false);
  expect(await deleteActiveSession(task.id, "native-worker", "native-reopen-owner")).toBe(true);
  expect((await reopenTask(task.id, { unassign: true })).ok).toBe(false);
  const reopened = await reopenTask(task.id);
  expect(reopened.ok).toBe(true);
  expect((await getTaskById(task.id))?.opencodeAgent).toBe("team/reviewer");
  const ordinary = await createTaskExtended("ordinary reopen cleanup control", {
    agentId: "native-worker",
  });
  await startTask(ordinary.id);
  await insertActiveSession({
    agentId: "native-worker",
    taskId: ordinary.id,
    triggerType: "task_assigned",
    runnerSessionId: "ordinary-reopen-owner",
  });
  await failTask(ordinary.id, "ordinary failure");
  expect((await reopenTask(ordinary.id)).ok).toBe(true);
  expect(await getActiveSessionForTask(ordinary.id)).toBeNull();
  await upsertSwarmConfig({
    scope: "agent",
    scopeId: "native-worker",
    key: "OPENCODE_ALLOWED_AGENTS",
    value: "[]",
  });
  await expect(startTask(task.id)).rejects.toThrow("not permitted");
  expect((await getTaskById(task.id))?.status).toBe("pending");
  await createTaskExtended("ordinary work after policy revocation", { agentId: "native-worker" });
  const pending = await getPendingTaskForAgent("native-worker");
  expect(pending).not.toBeNull();
  expect(pending?.opencodeAgent).toBeUndefined();
});
