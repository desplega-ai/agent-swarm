/**
 * Regression tests for `updated_by` population on schedule and workflow UPDATE paths.
 *
 * Verifies:
 * - `updated_by` is stamped when a source task with a human requester is present.
 * - A tool or route update with no trusted human (no requester, or a foreign
 *   source task) records the agent and clears `updated_by`: the pair always
 *   describes the latest user-intent write.
 * - A direct system update that passes no audit fields leaves both untouched.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  closeDb,
  createAgent,
  createScheduledTask,
  createTaskExtended,
  createUser,
  createWorkflow,
  getScheduledTaskById,
  getWorkflow,
  initDb,
  updateScheduledTask,
  updateWorkflow,
} from "../be/db";
import { handleSchedules } from "../http/schedules";
import { getPathSegments, parseQueryParams } from "../http/utils";
import { handleWorkflows } from "../http/workflows";
import { registerPatchWorkflowTool } from "../tools/workflows/patch-workflow";
import { registerPatchWorkflowNodeTool } from "../tools/workflows/patch-workflow-node";

const TEST_DB_PATH = "./test-audit-updated-by.sqlite";

type RegisteredTool = {
  handler: (args: unknown, extra: unknown) => Promise<CallToolResult>;
};

function callTool(
  server: McpServer,
  toolName: string,
  args: Record<string, unknown>,
  agentId: string,
  sourceTaskId?: string,
): Promise<CallToolResult> {
  const tools = (server as unknown as { _registeredTools: Record<string, RegisteredTool> })
    ._registeredTools;
  const tool = tools[toolName];
  if (!tool) throw new Error(`${toolName} not registered`);
  const headers: Record<string, string> = { "x-agent-id": agentId };
  if (sourceTaskId) headers["x-source-task-id"] = sourceTaskId;
  return tool.handler(args, {
    sessionId: "test-session",
    requestInfo: { headers },
  });
}

let agentId: string;
let humanUserId: string;
let sourceTaskId: string;

beforeAll(async () => {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await unlink(TEST_DB_PATH + suffix);
    } catch {}
  }
  initDb(TEST_DB_PATH);
  const agent = await createAgent({ name: "audit-test-agent", isLead: false, status: "idle" });
  agentId = agent.id;

  // Create a real user in the users table (requestedByUserId is a FK)
  const user = await createUser({ name: "Audit Test Human", email: "human@example.com" });
  humanUserId = user.id;

  // Create a task with a human requester
  const task = await createTaskExtended("test task for audit", {
    agentId,
    requestedByUserId: humanUserId,
  });
  sourceTaskId = task.id;
});

afterAll(async () => {
  closeDb();
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await unlink(TEST_DB_PATH + suffix);
    } catch {}
  }
});

// ─── Schedule tests ────────────────────────────────────────────────────────────

describe("updateScheduledTask — updated_by column", () => {
  test("direct db call: automation update (no updatedBy) does not clobber existing updated_by", async () => {
    const schedule = await createScheduledTask({
      name: `audit-sched-noclobber-${Date.now()}`,
      cronExpression: "0 * * * *",
      taskTemplate: "test",
      createdByAgentId: agentId,
      timezone: "UTC",
    });

    // Set an initial updated_by
    await updateScheduledTask(schedule.id, { description: "first edit", updatedBy: humanUserId });

    // Automation update without updatedBy — must NOT clear existing value
    const after = await updateScheduledTask(schedule.id, { description: "automation edit" });
    expect(after?.updatedBy).toBe(humanUserId);
  });
});

// ─── Workflow tests ────────────────────────────────────────────────────────────

const MINIMAL_DEFINITION = {
  nodes: [{ id: "start", type: "agent-task", config: { template: "hello" }, next: null }],
  onNodeFailure: "fail" as const,
};

describe("updateWorkflow — updated_by column", () => {
  test("direct db call: automation update (no updatedBy) does not clobber existing updated_by", async () => {
    const wf = await createWorkflow({
      name: `audit-wf-noclobber-${Date.now()}`,
      definition: MINIMAL_DEFINITION,
    });

    await updateWorkflow(wf.id, { description: "first edit", updatedBy: humanUserId });
    const after = await updateWorkflow(wf.id, { description: "automation edit" });
    expect(after?.updatedBy).toBe(humanUserId);
  });
});

describe("patch-workflow MCP tool — updated_by column", () => {
  test("stamps updated_by when source task has human requester", async () => {
    const server = new McpServer({ name: "audit-patch-test", version: "1.0.0" });
    registerPatchWorkflowTool(server);

    const wf = await createWorkflow({
      name: `audit-patch-mcp-${Date.now()}`,
      definition: MINIMAL_DEFINITION,
    });

    const result = await callTool(
      server,
      "patch-workflow",
      {
        id: wf.id,
        update: [{ nodeId: "start", node: { config: { template: "updated hello" } } }],
      },
      agentId,
      sourceTaskId,
    );
    expect((result.structuredContent as { success: boolean }).success).toBe(true);

    const updated = await getWorkflow(wf.id);
    expect(updated?.updatedBy).toBe(humanUserId);
  });
});

// ─── HTTP create paths — created_by population ───────────────────────────────

// The HTTP create route runs full definition validation (unlike the direct DB
// `createWorkflow` used by the MCP-tool tests above, which accepts the more
// permissive MINIMAL_DEFINITION). Use a route-valid definition here.
const HTTP_WF_DEFINITION = {
  nodes: [{ id: "n1", type: "notify", config: { channel: "swarm", template: "test" } }],
};

function makeHttpReq(
  method: string,
  path: string,
  body: unknown,
  callerAgentId: string,
  srcTaskId?: string,
): IncomingMessage {
  const req = Readable.from(
    body !== undefined ? [Buffer.from(JSON.stringify(body))] : [],
  ) as IncomingMessage;
  req.method = method;
  req.url = path;
  const headers: Record<string, string> = {
    "x-agent-id": callerAgentId,
    "content-type": "application/json",
  };
  if (srcTaskId) headers["x-source-task-id"] = srcTaskId;
  req.headers = headers;
  return req;
}

function makeHttpRes(): { res: ServerResponse; status: () => number; body: () => string } {
  let status = 200;
  let text = "";
  const res = {
    headersSent: false,
    writableEnded: false,
    setHeader() {},
    writeHead(code: number) {
      status = code;
      this.headersSent = true;
      return this;
    },
    end(chunk?: unknown) {
      if (chunk !== undefined) text += String(chunk);
      this.writableEnded = true;
      return this;
    },
  } as unknown as ServerResponse;
  return { res, status: () => status, body: () => text };
}

async function dispatchSchedules(
  body: unknown,
  callerAgentId: string,
  srcTaskId?: string,
): Promise<{ status: number; json: { id?: string } }> {
  const path = "/api/schedules";
  const req = makeHttpReq("POST", path, body, callerAgentId, srcTaskId);
  const { res, status, body: text } = makeHttpRes();
  await handleSchedules(req, res, getPathSegments(path), parseQueryParams(path), callerAgentId);
  return { status: status(), json: JSON.parse(text() || "{}") };
}

async function dispatchWorkflows(
  body: unknown,
  callerAgentId: string,
  srcTaskId?: string,
): Promise<{ status: number; json: { id?: string } }> {
  const path = "/api/workflows";
  const req = makeHttpReq("POST", path, body, callerAgentId, srcTaskId);
  const { res, status, body: text } = makeHttpRes();
  await handleWorkflows(req, res, getPathSegments(path), parseQueryParams(path), callerAgentId);
  return { status: status(), json: JSON.parse(text() || "{}") };
}

describe("HTTP create paths — created_by column", () => {
  test("POST /api/schedules does not stamp created_by for a foreign source task", async () => {
    const otherAgent = await createAgent({
      name: `audit-sched-foreign-${Date.now()}`,
      isLead: false,
      status: "idle",
    });
    const foreignTask = await createTaskExtended("foreign sched task", {
      agentId: otherAgent.id,
      requestedByUserId: humanUserId,
    });
    const { status, json } = await dispatchSchedules(
      {
        name: `http-sched-foreign-${Date.now()}`,
        cronExpression: "0 * * * *",
        taskTemplate: "do the thing",
      },
      agentId,
      foreignTask.id,
    );
    expect(status).toBe(201);
    const created = await getScheduledTaskById(json.id as string);
    expect(created?.createdBy).toBeUndefined();
  });

  test("POST /api/workflows does not stamp created_by for a foreign source task", async () => {
    const otherAgent = await createAgent({
      name: `audit-wf-foreign-${Date.now()}`,
      isLead: false,
      status: "idle",
    });
    const foreignTask = await createTaskExtended("foreign wf task", {
      agentId: otherAgent.id,
      requestedByUserId: humanUserId,
    });
    const { status, json } = await dispatchWorkflows(
      { name: `http-wf-foreign-${Date.now()}`, definition: HTTP_WF_DEFINITION },
      agentId,
      foreignTask.id,
    );
    expect(status).toBe(201);
    const created = await getWorkflow(json.id as string);
    expect(created?.createdBy).toBeUndefined();
  });
});

// ─── patch-workflow-node MCP tool — updated_by column ────────────────────────

describe("patch-workflow-node MCP tool — updated_by column", () => {
  test("stamps updated_by when source task has human requester", async () => {
    const server = new McpServer({ name: "audit-patchnode-test", version: "1.0.0" });
    registerPatchWorkflowNodeTool(server);

    const wf = await createWorkflow({
      name: `audit-patchnode-mcp-${Date.now()}`,
      definition: MINIMAL_DEFINITION,
    });

    const result = await callTool(
      server,
      "patch-workflow-node",
      { id: wf.id, nodeId: "start", config: { template: "node updated" } },
      agentId,
      sourceTaskId,
    );
    expect((result.structuredContent as { success: boolean }).success).toBe(true);

    const updated = await getWorkflow(wf.id);
    expect(updated?.updatedBy).toBe(humanUserId);
  });

  test("does not trust a foreign source task", async () => {
    const server = new McpServer({ name: "audit-patchnode-test-3", version: "1.0.0" });
    registerPatchWorkflowNodeTool(server);

    const wf = await createWorkflow({
      name: `audit-patchnode-foreign-${Date.now()}`,
      definition: MINIMAL_DEFINITION,
    });
    await updateWorkflow(wf.id, { updatedBy: humanUserId });

    const otherAgent = await createAgent({
      name: `audit-patchnode-other-${Date.now()}`,
      isLead: false,
      status: "idle",
    });
    const foreignTask = await createTaskExtended("foreign patchnode task", {
      agentId: otherAgent.id,
      requestedByUserId: humanUserId,
    });

    const result = await callTool(
      server,
      "patch-workflow-node",
      { id: wf.id, nodeId: "start", config: { template: "spoof attempt" } },
      agentId,
      foreignTask.id,
    );
    expect((result.structuredContent as { success: boolean }).success).toBe(true);

    // The foreign task's requester is not trusted: this write has no known person.
    const after = await getWorkflow(wf.id);
    expect(after?.updatedBy).toBeUndefined();
    expect(after?.updatedByAgentId).toBe(agentId);
  });
});
