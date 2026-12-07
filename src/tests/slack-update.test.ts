import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { closeDb, createAgent, initDb } from "../be/db";
import { registerSlackUpdateTool } from "../tools/slack-update";

const TEST_DB_PATH = "./test-slack-update.sqlite";

const mockChatUpdate = mock(() => Promise.resolve({ ok: true, ts: "1783411554.596189" }));
const mockGetSlackApp = mock(() => ({ client: { chat: { update: mockChatUpdate } } }));

mock.module("../slack/app", () => ({
  getSlackApp: mockGetSlackApp,
}));

type RegisteredTool = {
  handler: (
    args: unknown,
    extra: unknown,
  ) => Promise<{
    structuredContent: { success: boolean; message: string; messageTs?: string };
  }>;
};

function buildTool() {
  const server = new McpServer({ name: "slack-update-test", version: "1.0.0" });
  registerSlackUpdateTool(server);
  const registered = (server as unknown as { _registeredTools: Record<string, RegisteredTool> })
    ._registeredTools;
  const tool = registered["slack-update"];
  if (!tool) throw new Error("slack-update tool not registered");
  return tool;
}

function meta(agentId?: string) {
  return { sessionId: "s1", requestInfo: { headers: agentId ? { "x-agent-id": agentId } : {} } };
}

describe("slack-update", () => {
  let leadAgentId: string;
  let nonLeadAgentId: string;

  beforeAll(async () => {
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        await unlink(`${TEST_DB_PATH}${suffix}`);
      } catch {}
    }
    initDb(TEST_DB_PATH);
    leadAgentId = (await createAgent({ name: "Lead", isLead: true, status: "idle" })).id;
    nonLeadAgentId = (await createAgent({ name: "Worker", isLead: false, status: "idle" })).id;
  });

  beforeEach(() => {
    mockChatUpdate.mockClear();
    mockGetSlackApp.mockClear();
  });

  afterAll(async () => {
    closeDb();
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        await unlink(`${TEST_DB_PATH}${suffix}`);
      } catch {}
    }
  });

  test("rejects non-lead agents without touching Slack", async () => {
    const tool = buildTool();
    const result = await tool.handler(
      { channelId: "C1", messageTs: "1783411554.596189", message: "corrected" },
      meta(nonLeadAgentId),
    );

    expect(result.structuredContent.success).toBe(false);
    expect(result.structuredContent.message).toBe(
      "Editing Slack messages requires lead privileges.",
    );
    expect(mockGetSlackApp).not.toHaveBeenCalled();
    expect(mockChatUpdate).not.toHaveBeenCalled();
  });

  test("lead caller updates using the normalized timestamp", async () => {
    const tool = buildTool();
    // Full permalink form (with a thread_ts query param) must normalize to the dotted API form.
    const result = await tool.handler(
      {
        channelId: "C1",
        messageTs: "https://x.slack.com/archives/C1/p1783411554596189?thread_ts=123.456",
        message: "corrected message",
      },
      meta(leadAgentId),
    );

    expect(result.structuredContent.success).toBe(true);
    expect(result.structuredContent.messageTs).toBe("1783411554.596189");
    expect(mockChatUpdate).toHaveBeenCalledTimes(1);
    expect(mockChatUpdate.mock.calls[0][0]).toMatchObject({
      channel: "C1",
      ts: "1783411554.596189",
      text: "corrected message",
    });
  });

  test("splits a long message into sections under Slack's cap", async () => {
    const message = Array.from(
      { length: 120 },
      (_, index) => `line ${String(index).padStart(3, "0")} radar item with some words`,
    )
      .join("\n")
      .slice(0, 3946);
    const tool = buildTool();
    const result = await tool.handler(
      { channelId: "C1", messageTs: "1783411554.596189", message },
      meta(leadAgentId),
    );

    expect(result.structuredContent.success).toBe(true);
    const payload = mockChatUpdate.mock.calls[0][0] as {
      text: string;
      blocks: { type: string; text: { type: string; text: string } }[];
    };
    expect(payload.text).toBe(message);
    expect(payload.blocks.length).toBeGreaterThanOrEqual(2);
    for (const block of payload.blocks) {
      expect(block.type).toBe("section");
      expect(block.text.text.length).toBeLessThanOrEqual(2900);
    }
    const joined = payload.blocks.map((block) => block.text.text).join("");
    expect(joined.replace(/\s/g, "")).toBe(message.replace(/\s/g, ""));
  });
});
