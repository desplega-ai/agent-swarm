import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ZodType } from "zod";
import {
  closeDb,
  createAgent,
  createSteeringMessage,
  createTaskExtended,
  createUser,
  getAgentById,
  getDbClient,
  getSteeringMessageById,
  getTaskById,
  initDb,
  markSteeringDelivered,
  startTask,
} from "../be/db";
import { getMemoryStore } from "../be/memory";
import { registerAcceptSteerTool } from "../tools/accept-steer";
import { registerMemoryGetTool } from "../tools/memory-get";
import { registerMemoryRateTool } from "../tools/memory-rate";
import { registerMemorySearchTool } from "../tools/memory-search";
import { registerMemoryStoreTool } from "../tools/memory-store";
import { registerSendTaskTool } from "../tools/send-task";
import { registerStoreProgressTool } from "../tools/store-progress";
import type { SwarmToolResult } from "../tools/utils";

const agentId = "aaaa0000-0000-4000-8000-000000000901";
const otherId = "bbbb0000-0000-4000-8000-000000000902";
const leadId = "cccc0000-0000-4000-8000-000000000903";
const server = new McpServer({ name: "input-regressions", version: "1.0.0" });
for (const register of [
  registerAcceptSteerTool,
  registerMemoryGetTool,
  registerMemoryRateTool,
  registerMemorySearchTool,
  registerMemoryStoreTool,
  registerSendTaskTool,
  registerStoreProgressTool,
]) {
  register(server);
}
const registered = (
  server as unknown as {
    _registeredTools: Record<
      string,
      {
        inputSchema: ZodType;
        handler: (args: unknown, meta: unknown) => Promise<SwarmToolResult>;
      }
    >;
  }
)._registeredTools;

async function call(name: string, args: unknown, sourceTaskId?: string, callerId = agentId) {
  const tool = registered[name]!;
  // Exercise the real registered schema before invoking the handler, as MCP does.
  return tool.handler(tool.inputSchema.parse(args), {
    sessionId: "input-regressions-session",
    requestInfo: {
      headers: {
        "x-agent-id": callerId,
        ...(sourceTaskId ? { "x-source-task-id": sourceTaskId } : {}),
      },
    },
  });
}
async function task(owner = agentId) {
  const row = await createTaskExtended("input schema regression", {
    agentId: owner,
    source: "system",
    followUpConfig: { disabled: true },
  });
  await startTask(row.id);
  return row;
}
const originalEmbeddingKey = process.env.EMBEDDING_API_KEY;
const originalOpenAiKey = process.env.OPENAI_API_KEY;
beforeAll(async () => {
  process.env.EMBEDDING_API_KEY = "";
  process.env.OPENAI_API_KEY = "";
  initDb(":memory:");
  await createAgent({ id: agentId, name: "Schema worker", isLead: false, status: "idle" });
  await createAgent({ id: otherId, name: "Other schema worker", isLead: false, status: "idle" });
  await createAgent({ id: leadId, name: "Schema lead", isLead: true, status: "idle" });
});
afterAll(() => {
  closeDb();
  if (originalEmbeddingKey === undefined) delete process.env.EMBEDDING_API_KEY;
  else process.env.EMBEDDING_API_KEY = originalEmbeddingKey;
  if (originalOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = originalOpenAiKey;
});

describe("store-progress input recovery", () => {
  for (const status of ["pending", "in_progress"]) {
    test(`${status} stores progress without finishing or requeueing`, async () => {
      const row = await task();
      const result = await call("store-progress", {
        taskId: row.id,
        status,
        progress: status,
        output: "must not complete",
        failureReason: "must not fail",
      });
      expect(result.structuredContent?.success).toBe(true);
      const updated = await getTaskById(row.id);
      expect(updated?.progress).toBe(status);
      expect(updated?.status).toBe("in_progress");
      expect(updated?.finishedAt).toBeUndefined();
      expect(updated?.output).toBeUndefined();
      expect((await getAgentById(agentId))?.status).toBe("busy");
      expect(result.structuredContent?.message).not.toContain("marked as");
    });
  }
  test("omitted taskId uses only the caller-owned source task", async () => {
    const row = await task();
    expect(
      (await call("store-progress", { progress: "context works" }, row.id)).structuredContent
        ?.success,
    ).toBe(true);
    expect((await getTaskById(row.id))?.progress).toBe("context works");
  });
  test("omitted taskId cannot borrow another agent's source task", async () => {
    const row = await task(otherId);
    expect(
      (await call("store-progress", { status: "completed" }, row.id)).structuredContent?.success,
    ).toBe(false);
    expect((await getTaskById(row.id))?.status).toBe("in_progress");
  });
  test("explicit target wins over source task", async () => {
    const source = await task();
    const target = await task();
    await call("store-progress", { taskId: target.id, progress: "explicit" }, source.id);
    expect((await getTaskById(source.id))?.progress).toBeUndefined();
    expect((await getTaskById(target.id))?.progress).toBe("explicit");
  });
  test("terminal calls still finish, and progress aliases cannot revive them", async () => {
    for (const status of ["completed", "failed"]) {
      const row = await task();
      const result = await call("store-progress", {
        taskId: row.id,
        status,
        output: "Answer",
        failureReason: "failed",
      });
      expect(result.structuredContent?.success).toBe(true);
      const finished = await getTaskById(row.id);
      expect(finished?.status).toBe(status);
      await call("store-progress", { taskId: row.id, status: "pending", progress: "revive" });
      expect((await getTaskById(row.id))?.status).toBe(status);
      expect((await getTaskById(row.id))?.finishedAt).toBe(finished?.finishedAt);
    }
  });
});

describe("memory input recovery", () => {
  for (const field of ["id", "memoryId"]) {
    test(`get accepts ${field} without intent and preserves access control`, async () => {
      const row = await task();
      const memory = await getMemoryStore().store({
        agentId,
        scope: "agent",
        name: "private",
        content: "private fact",
        source: "manual",
      });
      expect(
        (await call("memory-get", { [field]: memory.id }, row.id)).structuredContent?.success,
      ).toBe(true);
      expect(
        (await call("memory-get", { [field]: memory.id }, undefined, otherId)).structuredContent
          ?.success,
      ).toBe(false);
      expect(
        (
          await getDbClient().get<{ intent: string | null }>(
            "SELECT intent FROM memory_retrieval WHERE memoryId = ? AND taskId = ?",
            [memory.id, row.id],
          )
        )?.intent,
      ).toBeNull();
    });
  }
});

test("accept-steer stores long notes and still requires task ownership", async () => {
  const row = await task();
  const steering = await createSteeringMessage({
    taskId: row.id,
    body: "adjust scope",
    mode: "queue",
    source: "api",
    createdByKind: "system",
  });
  await markSteeringDelivered(steering.id, "queue");
  const note = "Accepted scope. ".repeat(100);
  expect(
    (await call("accept-steer", { steeringMessageId: steering.id, note }, undefined, otherId))
      .structuredContent?.success,
  ).toBe(false);
  expect(
    (await call("accept-steer", { steeringMessageId: steering.id, note })).structuredContent
      ?.success,
  ).toBe(true);
  expect((await getSteeringMessageById(steering.id))?.handledNote).toBe(note);
});

test("send-task accepts actual registry user IDs without UUID hyphens", async () => {
  const user = await createUser({
    name: "Schema requester",
    email: "schema-requester@example.test",
  });
  expect(user.id).toMatch(/^[a-f0-9]{32}$/);
  // Naming a requester is the lead's call; the worker rule is covered in send-task-requester-gate.
  const result = await call(
    "send-task",
    { task: "requester preservation", requestedByUserId: user.id, allowDuplicate: true },
    undefined,
    leadId,
  );
  expect(result.structuredContent?.success).toBe(true);
  const created = result.structuredContent?.task as { id: string };
  expect((await getTaskById(created.id))?.requestedByUserId).toBe(user.id);
});

test("send-task rejects unknown requester IDs without creating a task", async () => {
  const before = await getDbClient().get<{ count: number }>(
    "SELECT COUNT(*) AS count FROM agent_tasks",
  );
  const result = await call(
    "send-task",
    { task: "unknown requester", requestedByUserId: "f".repeat(32), allowDuplicate: true },
    undefined,
    leadId,
  );
  expect(result.structuredContent?.success).toBe(false);
  expect(result.structuredContent?.message).toContain("existing registered user");
  expect(
    await getDbClient().get<{ count: number }>("SELECT COUNT(*) AS count FROM agent_tasks"),
  ).toEqual(before);
});

test("send-task preserves inherited attribution when explicit requester is omitted", async () => {
  const { id: requesterId } = await createUser({
    name: "Inherited requester",
    email: "inherited-requester@example.test",
  });
  const parent = await createTaskExtended("historical requester", {
    agentId,
    requestedByUserId: requesterId,
  });
  await startTask(parent.id);
  const result = await call(
    "send-task",
    { task: "inherit requester", allowDuplicate: true, offerMode: true },
    parent.id,
  );
  expect(result.structuredContent?.success).toBe(true);
  const created = result.structuredContent?.task as { id: string };
  expect((await getTaskById(created.id))?.requestedByUserId).toBe(requesterId);
});
