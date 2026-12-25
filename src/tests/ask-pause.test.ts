import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { timeoutExpiredApprovalRequests } from "../be/approval-sweeps";
import {
  checkDependencies,
  closeDb,
  completeTask,
  createAgent,
  createTaskExtended,
  createWorkflow,
  createWorkflowRun,
  getApprovalRequestById,
  getChildTasks,
  getDbClient,
  getRecentlyCancelledTaskIdsForAgent,
  getSupersededTasksWithoutResume,
  getTaskById,
  initDb,
  startTask,
  upsertSwarmConfig,
} from "../be/db";
import { buildResumeContextPreamble } from "../commands/context-preamble";
import { EXTENSION_SETUP_TAG } from "../extensions/setup-task";
import { answerApprovalRequest } from "../http/approval-requests";
import { guardTerminalTaskResultWrite } from "../tasks/terminal-result-guard";
import { registerRequestHumanInputTool } from "../tools/request-human-input";
import { askLeftTaskRunning, isTaskClosingCall, TASK_PAUSED_MARKER } from "../utils/task-close";
import { cancelApprovalRequestAndRun } from "../workflows/approval-cancel";
import { createApprovalFollowUpTask } from "../workflows/approval-notifications";

const TEST_DB_PATH = "./test-ask-pause.sqlite";
const QUESTIONS = [{ id: "color", type: "text", label: "Which color?" }];

// biome-ignore lint/suspicious/noExplicitAny: the registered tool handler is not typed
let tool: any;

beforeAll(async () => {
  initDb(TEST_DB_PATH);
  const server = new McpServer({ name: "ask-pause", version: "1" });
  registerRequestHumanInputTool(server);
  // biome-ignore lint/suspicious/noExplicitAny: SDK internal
  tool = (server as any)._registeredTools["request-human-input"];
});

afterAll(async () => {
  closeDb();
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await unlink(`${TEST_DB_PATH}${suffix}`);
    } catch {}
  }
});

async function worker() {
  return (await createAgent({ name: crypto.randomUUID(), isLead: false, status: "idle" })).id;
}

async function runningTask(
  options: Parameters<typeof createTaskExtended>[1] = {},
  text = `ask something ${crypto.randomUUID()}`,
) {
  const agentId = await worker();
  const task = await createTaskExtended(text, { agentId, source: "mcp", ...options });
  await startTask(task.id);
  return { agentId, taskId: task.id };
}

async function ask(
  { agentId, taskId }: { agentId: string; taskId: string },
  extra: Record<string, unknown> = {},
) {
  const result = await tool.handler(
    { title: "Color", questions: QUESTIONS, ...extra },
    {
      sessionId: "s",
      requestInfo: { headers: { "x-agent-id": agentId, "x-source-task-id": taskId } },
    },
  );
  return {
    result,
    data: result.structuredContent as { requestId: string; taskPaused?: boolean },
    text: JSON.stringify(result),
  };
}

const answer = (id: string) =>
  answerApprovalRequest({ id, responder: { kind: "operator" }, responses: { color: "blue" } });

const cancel = (id: string) =>
  cancelApprovalRequestAndRun(id, { reason: "no longer needed", resolvedBy: null });

async function expire(id: string) {
  await getDbClient().run("UPDATE approval_requests SET expiresAt = ? WHERE id = ?", [
    new Date(Date.now() - 1000).toISOString(),
    id,
  ]);
}

const continuationsOf = async (taskId: string) =>
  (await getChildTasks(taskId)).filter((child) => child.taskType === "resume");

describe("ask pauses the task", () => {
  test("by default the task is paused and the result says so", async () => {
    const asker = await runningTask();
    const { data, text } = await ask(asker);

    const task = await getTaskById(asker.taskId);
    expect(task?.status).toBe("superseded");
    expect(task?.statusKind).toBe("awaiting_human");
    expect(task?.output).toContain(`/approval-requests/${data.requestId}`);
    expect(data.taskPaused).toBe(true);
    expect(text).toContain(TASK_PAUSED_MARKER);
    // No crash-recovery resume while the question is open.
    const orphans = await getSupersededTasksWithoutResume(
      new Date(Date.now() + 60_000).toISOString(),
      new Date(0).toISOString(),
    );
    expect(orphans.map((t) => t.id)).not.toContain(asker.taskId);
  });

  test("a second ask after the pause creates nothing", async () => {
    const asker = await runningTask();
    await ask(asker);
    const { result } = await ask(asker);
    expect(result.isError).toBe(true);
  });

  test("blocking: false keeps the task running", async () => {
    const asker = await runningTask();
    const { data, text } = await ask(asker, { blocking: false });
    expect((await getTaskById(asker.taskId))?.status).toBe("in_progress");
    expect(data.taskPaused).toBe(false);
    expect(text).toContain("still running");
    expect(text).not.toContain(TASK_PAUSED_MARKER);
  });

  test("ASK_STOP_RESUME turns it off, per agent over global", async () => {
    const off = await runningTask();
    await upsertSwarmConfig({
      scope: "agent",
      scopeId: off.agentId,
      key: "ASK_STOP_RESUME",
      value: "false",
    });
    const { data, text } = await ask(off);
    expect((await getTaskById(off.taskId))?.status).toBe("in_progress");
    expect(data.taskPaused).toBeUndefined();
    expect(text).not.toContain("still running");
    // Today's behaviour: the answer creates a follow-up beside the running task.
    await answer(data.requestId);
    expect((await getChildTasks(off.taskId)).map((t) => t.taskType)).toEqual(["hitl-follow-up"]);

    await upsertSwarmConfig({ scope: "global", key: "ASK_STOP_RESUME", value: "false" });
    const globalOff = await runningTask();
    await ask(globalOff);
    expect((await getTaskById(globalOff.taskId))?.status).toBe("in_progress");
    const override = await runningTask();
    await upsertSwarmConfig({
      scope: "agent",
      scopeId: override.agentId,
      key: "ASK_STOP_RESUME",
      value: "true",
    });
    await ask(override);
    expect((await getTaskById(override.taskId))?.status).toBe("superseded");
    await upsertSwarmConfig({ scope: "global", key: "ASK_STOP_RESUME", value: "true" });
  });

  test.each([
    ["an outputSchema", { outputSchema: { type: "object" } }],
    ["an extension setup tag", { tags: [EXTENSION_SETUP_TAG] }],
  ])("a task with %s does not pause", async (_name, options) => {
    const asker = await runningTask(options);
    const { data, text } = await ask(asker);
    expect((await getTaskById(asker.taskId))?.status).toBe("in_progress");
    expect(data.taskPaused).toBe(false);
    expect(text).toContain("still running");
  });

  test("a workflow step does not pause", async () => {
    const asker = await runningTask();
    const workflow = await createWorkflow({ name: "ask", definition: { nodes: [] } });
    const run = await createWorkflowRun({ id: crypto.randomUUID(), workflowId: workflow.id });
    await getDbClient().run("UPDATE agent_tasks SET workflowRunId = ? WHERE id = ?", [
      run.id,
      asker.taskId,
    ]);
    const { data } = await ask(asker);
    expect(data.taskPaused).toBe(false);
    expect((await getTaskById(asker.taskId))?.status).toBe("in_progress");
  });
});

describe("one continuation per question", () => {
  async function paused(options: Parameters<typeof createTaskExtended>[1] = {}, text?: string) {
    const asker = await runningTask(options, text);
    const { data } = await ask(asker);
    return { ...asker, requestId: data.requestId };
  }

  test.each([
    ["an answer", async (id: string) => void (await answer(id)), "blue"],
    [
      "a timeout",
      async (id: string) => {
        await expire(id);
        await timeoutExpiredApprovalRequests();
      },
      "Timed out",
    ],
    ["a cancellation", async (id: string) => void (await cancel(id)), "cancelled"],
  ])("%s starts exactly one", async (_name, close, expected) => {
    const asker = await paused();
    await close(asker.requestId);
    const request = await getApprovalRequestById(asker.requestId);
    await createApprovalFollowUpTask(request!, "hitl.follow_up");

    const [next, ...rest] = await continuationsOf(asker.taskId);
    expect(rest).toEqual([]);
    expect(next?.agentId).toBe(asker.agentId);
    expect(next?.status).toBe("pending");
    expect(next?.task).toContain(expected);
    expect(await getChildTasks(asker.taskId)).toHaveLength(1);
  });

  test.each([
    [
      "answer and cancel",
      (id: string) => [answer(id), cancel(id)] as Promise<unknown>[],
      async () => {},
    ],
    [
      "answer and timeout",
      (id: string) => [timeoutExpiredApprovalRequests(), answer(id)] as Promise<unknown>[],
      expire,
    ],
  ])("%s racing start one", async (_name, race, prepare) => {
    const asker = await paused();
    await prepare(asker.requestId);
    await Promise.all(race(asker.requestId));
    expect(await continuationsOf(asker.taskId)).toHaveLength(1);
  });

  test("dependents wait for the continuation", async () => {
    const asker = await runningTask();
    const dependent = async () =>
      (await createTaskExtended(`dependent ${crypto.randomUUID()}`, { dependsOn: [asker.taskId] }))
        .id;
    const before = await dependent();
    const { data } = await ask(asker);
    const during = await dependent();
    for (const id of [before, during]) expect((await checkDependencies(id)).ready).toBe(false);

    await answer(data.requestId);
    const [next] = await continuationsOf(asker.taskId);
    for (const id of [before, during]) {
      expect(await checkDependencies(id)).toEqual({ ready: false, blockedBy: [next!.id] });
    }
    await startTask(next!.id);
    await completeTask(next!.id, "done");
    for (const id of [before, during]) expect((await checkDependencies(id)).ready).toBe(true);
  });

  test("the paused task cannot be written, force included", async () => {
    const asker = await paused();
    const write = async () =>
      guardTerminalTaskResultWrite((await getTaskById(asker.taskId))!, {
        status: "completed",
        output: "overwritten",
        force: true,
      });
    expect(await write()).toMatchObject({ handled: true, success: false });

    await answer(asker.requestId);
    const [next] = await continuationsOf(asker.taskId);
    const refused = await write();
    expect(refused).toMatchObject({ success: false });
    expect(refused.handled && refused.message).toContain(next!.id);
    expect((await getTaskById(asker.taskId))?.output).toContain("Waiting on a person");
  });

  test("the continuation prompt holds the full original instructions", async () => {
    const instructions = `${"Read this carefully. ".repeat(900)}LAST RULE: append -OVER.`;
    const asker = await paused({}, instructions);
    await answer(asker.requestId);

    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const id = String(input).match(/api\/tasks\/([^/?]+)$/)?.[1];
      return id ? Response.json(await getTaskById(id)) : new Response("{}", { status: 404 });
    }) as typeof fetch;
    try {
      const preamble = await buildResumeContextPreamble("http://swarm", "key", asker.taskId);
      expect(preamble).toContain(instructions);
      expect(preamble).toContain("Continuing After a Question");
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("a session still running 10 s after the pause is told to stop", async () => {
    const asker = await paused();
    expect(await getRecentlyCancelledTaskIdsForAgent(asker.agentId)).toEqual([]);
    await getDbClient().run("UPDATE agent_tasks SET finishedAt = ? WHERE id = ?", [
      new Date(Date.now() - 11_000).toISOString(),
      asker.taskId,
    ]);
    expect(await getRecentlyCancelledTaskIdsForAgent(asker.agentId)).toEqual([asker.taskId]);
  });
});

describe("harness session end", () => {
  const name = "mcp__agent-swarm__request-human-input";

  test("an ask ends the session only when its result says the task paused", () => {
    expect(isTaskClosingCall(name, { title: "t" }, "task-1")).toBe(true);
    const paused = { content: [{ type: "text", text: `Created. ${TASK_PAUSED_MARKER}` }] };
    expect(askLeftTaskRunning(name, paused)).toBe(false);
    expect(askLeftTaskRunning(name, { structuredContent: { success: true } })).toBe(true);
    expect(askLeftTaskRunning(name, undefined)).toBe(true);
    expect(askLeftTaskRunning("mcp__agent-swarm__store-progress", undefined)).toBe(false);
  });
});
