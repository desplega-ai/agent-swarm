import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { LarkAdapterConfig } from "@larksuite/vercel-chat-adapter";
import { closeDb, completeTask, createAgent, getDbClient, initDb } from "../be/db";
import { processPendingChatRelays, stopChatRelayWatcher } from "../integrations/chat-sdk/relay";
import { getChatInstance, startChatSdk, stopChatSdk } from "../integrations/chat-sdk/runtime";
import { ChatSdkAdaptersDraftSchema, LarkAdapterSchema } from "../integrations/chat-sdk/schema";
import { getChatSdkStatus } from "../integrations/chat-sdk/status";
import { setChatSdkTestHooks } from "../integrations/chat-sdk/test-hooks";
import { chatSdkContextKey } from "../tasks/context-key";
import { scrubSecrets } from "../utils/secret-scrubber";
import { flushChatBuffers, snapshotChatSdkEnv } from "./chat-sdk-harness";

const credentials = { appId: "cli_fixture", appSecret: "fixture-secret-lark-only" };

test("Lark restricts credentials to official regions, including partial dashboard saves", () => {
  expect(LarkAdapterSchema.parse(credentials).domain).toBe("feishu");
  expect(LarkAdapterSchema.parse({ ...credentials, domain: "lark" }).domain).toBe("lark");
  expect(LarkAdapterSchema.safeParse({ appId: "cli_fixture" }).success).toBe(false);
  for (const extra of [
    { domain: "https://example.org" },
    { domain: { $config: "URL" } },
    { channelFactory: true },
  ]) {
    expect(ChatSdkAdaptersDraftSchema.safeParse({ lark: extra }).success).toBe(false);
    expect(LarkAdapterSchema.safeParse({ ...credentials, ...extra }).success).toBe(false);
  }
});

test("Feishu DMs and group mentions create Lead tasks and relay to the original message", async () => {
  const restore = snapshotChatSdkEnv();
  const events = new EventEmitter();
  const posts: unknown[] = [];
  let connected = false;
  let options: unknown;
  initDb(":memory:");
  try {
    const lead = await createAgent({ name: "LarkLead", isLead: true, status: "idle" });
    setChatSdkTestHooks({
      larkChannelFactory: (config) => {
        options = config;
        return Object.assign(events, {
          botIdentity: { openId: "ou_bot" },
          connect: async () => {
            connected = true;
          },
          disconnect: async () => {
            connected = false;
          },
          getChatInfo: async () => ({ name: "Fixture" }),
          send: async (id: string, body: unknown, reply: unknown) => {
            posts.push({ id, body, reply });
            return { messageId: "om_reply" };
          },
        }) as unknown as ReturnType<NonNullable<LarkAdapterConfig["channelFactory"]>>;
      },
    });
    process.env.CHAT_SDK_ENABLED = "true";
    process.env.CHAT_SDK_ADAPTERS = JSON.stringify({ lark: credentials });
    process.env.CHAT_SDK_BUFFER_MS = "10";
    await startChatSdk();
    await stopChatRelayWatcher();
    expect(connected).toBe(true);
    expect(options).toMatchObject({
      ...credentials,
      domain: "https://open.feishu.cn",
      transport: "websocket",
    });
    expect(scrubSecrets(credentials.appSecret)).not.toContain(credentials.appSecret);
    expect((await getChatSdkStatus()).adapters.find((a) => a.name === "lark")).toMatchObject({
      connected: true,
      mode: "websocket",
      webhookUrl: "",
    });
    const message = {
      senderId: "ou_user",
      content: "Review the change",
      chatType: "group",
      chatId: "oc_group",
      createTime: Date.now(),
      mentionedBot: false,
    };
    events.emit("message", { ...message, messageId: "om_background" });
    events.emit("message", {
      ...message,
      messageId: "om_self",
      senderId: "ou_bot",
      mentionedBot: true,
    });
    events.emit("message", {
      ...message,
      messageId: "om_ask",
      rootId: "om_root",
      mentionedBot: true,
    });
    events.emit("message", { ...message, messageId: "om_dm", chatType: "p2p", chatId: "oc_dm" });
    // Socket delivery has no webhook response to await.
    const tasks = () =>
      getDbClient().query<{ id: string; contextKey: string; agentId: string }>(
        "SELECT id, contextKey, agentId FROM agent_tasks WHERE source = 'chat'",
      );
    for (let i = 0; i < 100 && (await tasks()).length < 2; i++) await Bun.sleep(10);
    await flushChatBuffers();
    const chat = getChatInstance("lark")!;
    const page = await chat.history.thread.list("lark:oc_group:om_root");
    expect(page.messages.map((m) => m.id)).toEqual(["om_ask"]);
    const rows = await tasks();
    expect(rows.map((row) => row.contextKey).sort()).toEqual(
      [chatSdkContextKey("lark:oc_dm:om_dm"), chatSdkContextKey("lark:oc_group:om_root")].sort(),
    );
    for (const row of rows) {
      expect(row.agentId).toBe(lead.id);
      await completeTask(row.id, "Result");
    }
    await processPendingChatRelays();
    expect(posts).toHaveLength(2);
    for (const [id, replyTo] of [
      ["oc_dm", "om_dm"],
      ["oc_group", "om_root"],
    ]) {
      expect(posts).toContainEqual(
        expect.objectContaining({
          id,
          reply: { replyTo },
          body: expect.objectContaining({ markdown: expect.stringContaining("Result") }),
        }),
      );
    }
    await chat.channel("lark:oc_group:").post("Channel post");
    expect(posts.at(-1)).toMatchObject({ id: "oc_group", reply: undefined });
  } finally {
    await stopChatSdk();
    setChatSdkTestHooks({});
    restore();
    closeDb();
  }
  expect(connected).toBe(false);
});
