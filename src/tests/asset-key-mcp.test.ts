import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  closeDb,
  createAgent,
  createTaskExtended,
  createUser,
  getTaskById,
  initDb,
} from "../be/db";
import { registerSendTaskTool } from "../tools/send-task";

type RegisteredTool = {
  handler: (args: unknown, extra: unknown) => Promise<CallToolResult>;
};

function callTool(
  server: McpServer,
  name: string,
  args: Record<string, unknown>,
  agentId: string,
  sourceTaskId?: string,
): Promise<CallToolResult> {
  const registered = (server as unknown as { _registeredTools: Record<string, RegisteredTool> })
    ._registeredTools;
  const tool = registered[name];
  if (!tool) throw new Error(`Tool not registered: ${name}`);
  const headers: Record<string, string> = { "x-agent-id": agentId };
  if (sourceTaskId) headers["x-source-task-id"] = sourceTaskId;
  return tool.handler(args, { sessionId: "asset-key-test", requestInfo: { headers } });
}

let agentId: string;
let targetAgentId: string;
let userId: string;
let otherUserId: string;
let sourceTaskId: string;

beforeAll(async () => {
  initDb("./test-asset-key-mcp.sqlite");
  agentId = (
    await createAgent({
      name: "asset-key-caller",
      isLead: false,
      status: "busy",
      maxTasks: 10,
    })
  ).id;
  targetAgentId = (
    await createAgent({
      name: "asset-key-target",
      isLead: false,
      status: "idle",
      maxTasks: 10,
    })
  ).id;
  userId = (await createUser({ name: "MCP Namespace User", email: "mcp-namespace@example.com" }))
    .id;
  otherUserId = (await createUser({ name: "Other MCP User", email: "mcp-other@example.com" })).id;
  sourceTaskId = (
    await createTaskExtended("trusted MCP source", {
      agentId,
      requestedByUserId: userId,
      key: `personal/${userId}/work/`,
    })
  ).id;
});

afterAll(() => closeDb());

describe("asset namespace MCP exposure", () => {
  test("send-task inherits the source namespace and rejects a mismatched personal user", async () => {
    const server = new McpServer({ name: "asset-key-send", version: "1.0.0" });
    registerSendTaskTool(server);

    const inherited = await callTool(
      server,
      "send-task",
      {
        agentId: targetAgentId,
        routingReason: "human_pinned",
        routingNote: "This test explicitly selects the target worker",
        task: `inherited namespace ${Date.now()}`,
        allowDuplicate: true,
      },
      agentId,
      sourceTaskId,
    );
    // The result carries the routing outcome only: the key is on the stored row.
    const inheritedTask = (inherited.structuredContent as { task: { id: string } }).task;
    expect((await getTaskById(inheritedTask.id))?.key).toBe(`personal/${userId}/work/`);

    const denied = await callTool(
      server,
      "send-task",
      {
        agentId: targetAgentId,
        routingReason: "human_pinned",
        routingNote: "This test explicitly selects the target worker",
        task: `wrong namespace ${Date.now()}`,
        key: `personal/${otherUserId}/drafts/`,
        allowDuplicate: true,
      },
      agentId,
      sourceTaskId,
    );
    expect((denied.structuredContent as { success: boolean }).success).toBe(false);
    expect((denied.structuredContent as { message: string }).message).toContain("trusted user");
  });
});
