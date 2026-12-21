import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  closeDb,
  createAgent,
  createTaskExtended,
  getSlackMessageByChannelTs,
  getSlackTreeMessage,
  initDb,
  recordSlackMessage,
} from "../be/db";
import { findReservedActionId, splitSlackSectionText } from "../slack/blocks";
import { slackContextKey } from "../tasks/context-key";
import { registerSlackPostTool } from "../tools/slack-post";
import { registerSlackReplyTool } from "../tools/slack-reply";
import { registerSlackStartThreadTool } from "../tools/slack-start-thread";

const TEST_DB_PATH = "./test-slack-tool-blocks.sqlite";
let lastPostedTs = "300.2";
let postCounter = 2;
const mockChatPostMessage = mock(() => Promise.resolve({ ok: true, ts: lastPostedTs }));

mock.module("../slack/app", () => ({
  getSlackApp: () => ({ client: { chat: { postMessage: mockChatPostMessage } } }),
}));

type ToolResult = {
  structuredContent: { success: boolean; message: string; messageTs?: string };
};
type RegisteredTool = {
  handler: (args: unknown, extra: unknown) => Promise<ToolResult>;
};

function buildTools() {
  const server = new McpServer({ name: "slack-tool-blocks-test", version: "1.0.0" });
  registerSlackPostTool(server);
  registerSlackReplyTool(server);
  registerSlackStartThreadTool(server);
  return (server as unknown as { _registeredTools: Record<string, RegisteredTool> })
    ._registeredTools;
}

function meta(agentId: string, sourceTaskId?: string) {
  return {
    sessionId: "s1",
    requestInfo: {
      headers: {
        "x-agent-id": agentId,
        ...(sourceTaskId ? { "x-source-task-id": sourceTaskId } : {}),
      },
    },
  };
}

async function removeDbFiles() {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await unlink(`${TEST_DB_PATH}${suffix}`);
    } catch {}
  }
}

let leadId: string;
let workerId: string;
let taskId: string;
let contextKey: string;

beforeAll(async () => {
  await removeDbFiles();
  process.env.APP_URL = "https://app.agent-swarm.dev";
  initDb(TEST_DB_PATH);
  leadId = (await createAgent({ name: "Lead Blocks", isLead: true, status: "idle" })).id;
  workerId = (await createAgent({ name: "Researcher Blocks", isLead: false, status: "idle" })).id;
  contextKey = slackContextKey({ channelId: "C_BLOCKS", threadTs: "300.1" });
  taskId = (
    await createTaskExtended("test blocks", {
      agentId: workerId,
      source: "slack",
      slackChannelId: "C_BLOCKS",
      slackThreadTs: "300.1",
      contextKey,
    })
  ).id;
  await recordSlackMessage({
    contextKey,
    channelId: "C_BLOCKS",
    threadTs: "300.1",
    ts: "300.tree",
    kind: "tree",
    taskId,
    permalink: "https://workspace.slack.com/archives/C_BLOCKS/p300tree",
    finalized: true,
  });
});

beforeEach(() => {
  mockChatPostMessage.mockClear();
  lastPostedTs = `300.${++postCounter}`;
  mockChatPostMessage.mockImplementation(() => Promise.resolve({ ok: true, ts: lastPostedTs }));
});

afterAll(async () => {
  closeDb();
  await removeDbFiles();
});

// 3,946 chars of multi-line text: over Slack's 3,000-char section cap, under
// the tools' 4,000-char message cap (the size that failed with invalid_blocks).
const LONG_MESSAGE = Array.from(
  { length: 120 },
  (_, index) => `line ${String(index).padStart(3, "0")} radar item with some words`,
)
  .join("\n")
  .slice(0, 3946);

type PostedBlock = { type: string; text?: { type: string; text: string } };

function expectSplitSections(posted: { text: string; blocks: PostedBlock[] }) {
  const sections = posted.blocks.filter((block) => block.type === "section");
  expect(sections.length).toBeGreaterThanOrEqual(2);
  for (const section of sections) {
    expect(section.text?.type).toBe("mrkdwn");
    expect(section.text!.text.length).toBeLessThanOrEqual(2900);
  }
  // Chunks only drop the whitespace at split points; every other char survives in order.
  const joined = sections.map((section) => section.text!.text).join("");
  expect(joined.replace(/\s/g, "")).toBe(posted.text.replace(/\s/g, ""));
  let cursor = 0;
  for (const section of sections) {
    const at = posted.text.indexOf(section.text!.text, cursor);
    expect(at).toBeGreaterThanOrEqual(cursor);
    cursor = at + section.text!.text.length;
  }
}

describe("Slack tool Block Kit support", () => {
  test("slack-reply preserves supplied blocks and appends only the compact provenance footer", async () => {
    const tools = buildTools();
    const supplied = [
      {
        type: "section",
        text: { type: "mrkdwn", text: "*Custom result*" },
      },
    ];
    const result = await tools["slack-reply"]!.handler(
      { taskId, message: "fallback", blocks: supplied },
      meta(workerId),
    );

    expect(result.structuredContent.success).toBe(true);
    const payload = mockChatPostMessage.mock.calls[0]![0];
    expect(payload.text).toBe("fallback");
    expect(payload.blocks[0]).toEqual(supplied[0]);
    expect(payload.blocks[1]).toEqual({
      type: "context",
      elements: [
        {
          type: "mrkdwn",
          text: `Researcher Blocks · <https://app.agent-swarm.dev/tasks/${taskId}|\`${taskId.slice(0, 8)}\`>`,
        },
      ],
    });
    expect(payload).toMatchObject({ unfurl_links: false, unfurl_media: false });
    expect(JSON.stringify(payload.blocks)).not.toContain("↑ tree");
    expect((await getSlackMessageByChannelTs("C_BLOCKS", lastPostedTs))?.kind).toBe("agent");
  });

  test("slack-post preserves supplied blocks end to end and records agent provenance", async () => {
    const tools = buildTools();
    const supplied = [
      {
        type: "context",
        elements: [{ type: "mrkdwn", text: "small gray footer" }],
      },
    ];
    const result = await tools["slack-post"]!.handler(
      { channelId: "C_DIRECT", message: "fallback", blocks: supplied },
      meta(leadId),
    );

    expect(result.structuredContent.success).toBe(true);
    expect(mockChatPostMessage.mock.calls[0]![0]).toMatchObject({
      channel: "C_DIRECT",
      text: "fallback",
      blocks: supplied,
      unfurl_links: false,
      unfurl_media: false,
    });
    expect(mockChatPostMessage.mock.calls[0]![0].blocks).toEqual(supplied);
    expect((await getSlackTreeMessage(contextKey))?.kind).toBe("tree");
    expect((await getSlackMessageByChannelTs("C_DIRECT", lastPostedTs))?.kind).toBe("agent");
  });

  test("default blocks split a 3,946-char message into sections under Slack's cap", async () => {
    expect(LONG_MESSAGE.length).toBe(3946);
    const tools = buildTools();
    const cases = [
      ["slack-post", { channelId: "C_LONG_POST", message: LONG_MESSAGE }, leadId],
      ["slack-reply", { taskId, message: LONG_MESSAGE }, workerId],
      ["slack-start-thread", { channelId: "C_LONG_START", message: LONG_MESSAGE }, leadId],
    ] as const;

    for (const [name, args, agentId] of cases) {
      mockChatPostMessage.mockClear();
      const result = await tools[name]!.handler(args, meta(agentId));
      expect(result.structuredContent.success).toBe(true);
      const posted = mockChatPostMessage.mock.calls[0]![0] as {
        text: string;
        blocks: PostedBlock[];
      };
      expect(posted.text.length).toBe(3946);
      expectSplitSections(posted);
    }
  });

  test("splitter never cuts a surrogate pair on a hard split", () => {
    const text = `${"x".repeat(2899)}😀${"y".repeat(200)}`;
    const chunks = splitSlackSectionText(text);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    for (const chunk of chunks) {
      const last = chunk.charCodeAt(chunk.length - 1);
      const first = chunk.charCodeAt(0);
      expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
      expect(first >= 0xdc00 && first <= 0xdfff).toBe(false);
      expect(chunk.length).toBeLessThanOrEqual(2900);
    }
    expect(chunks.join("")).toBe(text);
  });

  test("task_feedback is reserved and refused by slack-post and slack-start-thread", async () => {
    const feedbackBlocks = [
      {
        type: "context_actions",
        elements: [
          {
            type: "feedback_buttons",
            action_id: "task_feedback",
            positive_button: { text: { type: "plain_text", text: "Good" }, value: `up:${taskId}` },
            negative_button: { text: { type: "plain_text", text: "Bad" }, value: `down:${taskId}` },
          },
        ],
      },
    ];
    expect(findReservedActionId(feedbackBlocks)).toBe("task_feedback");
    const tools = buildTools();
    for (const toolName of ["slack-post", "slack-start-thread"] as const) {
      mockChatPostMessage.mockClear();
      const result = await tools[toolName]!.handler(
        { channelId: "C_DIRECT", message: "vote", blocks: feedbackBlocks },
        meta(leadId),
      );
      expect(result.structuredContent.success).toBe(false);
      expect(result.structuredContent.message).toContain("task_feedback");
      expect(mockChatPostMessage).not.toHaveBeenCalled();
    }
  });
});

const CARD = {
  root: "card",
  elements: {
    card: { type: "Card", props: { title: "Deploy report" }, children: ["fields", "actions"] },
    fields: { type: "Fields", props: {}, children: ["status"] },
    status: { type: "Field", props: { label: "Status", value: "green" }, children: [] },
    actions: { type: "Actions", props: {}, children: ["open"] },
    open: {
      type: "LinkButton",
      props: { label: "Open PR", url: "https://example.com/pr/1" },
      children: [],
    },
  },
};

describe("Slack tool cards", () => {
  test("slack-reply posts a card as native blocks, its fallback text, then the provenance footer", async () => {
    const tools = buildTools();
    const result = await tools["slack-reply"]!.handler({ taskId, card: CARD }, meta(workerId));

    expect(result.structuredContent.success).toBe(true);
    const payload = mockChatPostMessage.mock.calls[0]![0];
    expect(payload.blocks.map((block: PostedBlock) => block.type)).toEqual([
      "header",
      "section",
      "actions",
      "context",
    ]);
    expect(payload.blocks[0].text.text).toBe("Deploy report");
    expect(payload.blocks[3].elements[0].text).toContain("Researcher Blocks");
    expect(payload.text).toContain("Deploy report");
    expect(payload.text).toContain("Status: green");
  });

  // 100 rows plus the header, 40-character cells: the size where Slack's
  // native data_table stops and the adapter's 3,000-char code block cut rows.
  function tableCard(rows: number, columns: number) {
    return {
      root: "card",
      elements: {
        card: { type: "Card", props: { title: "Big table" }, children: ["t"] },
        t: {
          type: "Table",
          props: {
            headers: Array.from({ length: columns }, (_, c) => `col ${c}`),
            rows: Array.from({ length: rows }, (_, r) =>
              Array.from({ length: columns }, (_, c) => `${r}-${c}`.padEnd(40, "x")),
            ),
          },
          children: [],
        },
      },
    };
  }

  const cardTools = [["slack-reply", () => ({ taskId }), () => meta(workerId)]] as const;

  test.each(
    cardTools,
  )("%s refuses a table Slack would truncate and posts nothing", async (tool, target, who) => {
    const tools = buildTools();
    for (const card of [tableCard(101, 2), tableCard(100, 3)]) {
      const result = await tools[tool]!.handler({ ...target(), card }, who());
      expect(result.structuredContent.success).toBe(false);
      expect(result.structuredContent.message).toStartWith("Invalid card spec.");
    }
    expect(mockChatPostMessage).not.toHaveBeenCalled();
  });

  test.each(
    cardTools,
  )("%s posts every row of a 100-row table natively", async (tool, target, who) => {
    const tools = buildTools();
    const result = await tools[tool]!.handler({ ...target(), card: tableCard(100, 2) }, who());

    expect(result.structuredContent.success).toBe(true);
    const payload = mockChatPostMessage.mock.calls[0]![0];
    const table = payload.blocks.find((block: PostedBlock) => block.type === "data_table");
    expect(table.rows).toHaveLength(101);
    expect(table.rows.at(-1)[0].text).toStartWith("99-0");
  });
});
