import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { extensionActorId } from "@desplega/extensions/runtime-operations";
import { emitBudgetRefusalSideEffects } from "../be/budget-refusal-notify";
import {
  type ApprovalRequest,
  closeDb,
  createAgent,
  createTaskExtended,
  failTask,
  getDbClient,
  getTaskById,
  initDb,
  startTask,
} from "../be/db";
import { extensionIdForCreator } from "../extensions/dispatcher";
import { getRebootAffectedTasks, runRebootSweep } from "../heartbeat/heartbeat";
import { isUntrustedSenderTask } from "../memory/automatic-task-gate";
import { createWorkerTaskFollowUp } from "../tasks/worker-follow-up";
import type { AgentTask } from "../types";
import { createApprovalFollowUpTask } from "../workflows/approval-notifications";
import "../tools/templates";

// A retry or follow-up of a task that an extension sent stays the extension's task: the memory
// gate treats it as an untrusted sender, and the dispatcher skips the extension on its events.
// A copy of an agent's task keeps the creator it had before.

const EXTENSION_ID = "ext-copies";
const EXTENSION_CREATOR = extensionActorId({ extensionId: EXTENSION_ID, version: 2 });

let leadId: string;
let workerId: string;
let agentCreatorId: string;

beforeAll(() => {
  initDb(":memory:");
});

afterAll(() => closeDb());

beforeEach(async () => {
  const db = getDbClient();
  await db.run("DELETE FROM agent_tasks");
  await db.run("DELETE FROM active_sessions");
  await db.run("DELETE FROM agents");
  leadId = (await createAgent({ name: "Lead", isLead: true, status: "idle", maxTasks: 50 })).id;
  workerId = (await createAgent({ name: "Worker", isLead: false, status: "busy", maxTasks: 50 }))
    .id;
  agentCreatorId = (
    await createAgent({ name: "Creator", isLead: false, status: "idle", maxTasks: 50 })
  ).id;
});

async function runningTask(creatorAgentId: string): Promise<AgentTask> {
  const task = await createTaskExtended(`work from ${creatorAgentId}`, {
    agentId: workerId,
    creatorAgentId,
  });
  await startTask(task.id);
  return (await getTaskById(task.id))!;
}

function expectExtensionCopy(copy: AgentTask | null | undefined): void {
  expect(copy?.creatorAgentId).toBe(EXTENSION_CREATOR);
  // post-bridge passes this as `skipExtensionId` on every post event of the copy.
  expect(extensionIdForCreator(copy?.creatorAgentId)).toBe(EXTENSION_ID);
  expect(isUntrustedSenderTask(copy!)).toBe(true);
}

async function rebootRetryOf(creatorAgentId: string): Promise<AgentTask | null> {
  const task = await runningTask(creatorAgentId);
  const past = new Date(Date.now() - 1000).toISOString();
  await getDbClient().run("UPDATE agent_tasks SET lastUpdatedAt = ? WHERE id = ?", [past, task.id]);
  await runRebootSweep();
  const retryId = getRebootAffectedTasks().find((a) => a.original.id === task.id)?.retryTaskId;
  expect(retryId).toBeTruthy();
  return await getTaskById(retryId!);
}

async function hitlFollowUpOf(creatorAgentId: string): Promise<AgentTask | undefined> {
  const source = await runningTask(creatorAgentId);
  const request = {
    id: crypto.randomUUID(),
    title: "Ship it?",
    questions: [{ id: "q1", type: "approval", label: "Approve" }],
    workflowRunId: null,
    sourceTaskId: source.id,
    status: "approved",
    responses: { q1: { approved: true } },
    resolutionReason: null,
    expiresAt: null,
  } as unknown as ApprovalRequest;
  expect(await createApprovalFollowUpTask(request, "hitl.follow_up")).toBe(true);
  const [row] = await getDbClient().query<{ id: string }>(
    "SELECT id FROM agent_tasks WHERE taskType = 'hitl-follow-up' AND parentTaskId = ?",
    [source.id],
  );
  return (await getTaskById(row!.id)) ?? undefined;
}

async function workerFollowUpOf(creatorAgentId: string): Promise<AgentTask | null> {
  const task = await runningTask(creatorAgentId);
  const failed = await failTask(task.id, "boom");
  return await createWorkerTaskFollowUp({ task: failed!, status: "failed", failureReason: "boom" });
}

async function budgetFollowUpOf(creatorAgentId: string): Promise<AgentTask | undefined> {
  const task = await runningTask(creatorAgentId);
  await emitBudgetRefusalSideEffects(
    {
      task,
      agentId: workerId,
      date: "2026-12-21",
      cause: "agent",
      resetAt: "2026-12-22T00:00:00.000Z",
    },
    true,
  );
  const [row] = await getDbClient().query<{ id: string }>(
    "SELECT id FROM agent_tasks WHERE taskType = 'follow-up' AND parentTaskId = ?",
    [task.id],
  );
  return (await getTaskById(row!.id)) ?? undefined;
}

// The assignee proves that each copy is a real task of its path, not a stray row.
// SPIKE (ask-stop-resume): these cover the off switch path, a follow-up task per answer.
beforeAll(() => {
  process.env.ASK_STOP_RESUME = "false";
});
afterAll(() => {
  delete process.env.ASK_STOP_RESUME;
});

describe.each([
  ["reboot retry", rebootRetryOf, () => workerId],
  ["HITL follow-up", hitlFollowUpOf, () => workerId],
  ["Lead follow-up of a failed task", workerFollowUpOf, () => leadId],
  ["budget refusal follow-up", budgetFollowUpOf, () => leadId],
] as const)("%s", (_name, copyOf, assignee) => {
  test("of an extension's task keeps the extension creator", async () => {
    const copy = await copyOf(EXTENSION_CREATOR);
    expect(copy?.agentId).toBe(assignee());
    expectExtensionCopy(copy);
  });

  test("of an agent's task has no creator, as before", async () => {
    const copy = await copyOf(agentCreatorId);
    expect(copy?.agentId).toBe(assignee());
    expect(copy?.creatorAgentId).toBeUndefined();
    expect(extensionIdForCreator(copy?.creatorAgentId)).toBeUndefined();
  });
});
