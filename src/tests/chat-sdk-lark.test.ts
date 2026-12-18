import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { LarkAdapterConfig } from "@larksuite/vercel-chat-adapter";
import { closeDb, completeTask, createAgent, getDbClient, initDb } from "../be/db";
import { postChatMessage } from "../integrations/chat-sdk/outbound";
import { processPendingChatRelays, stopChatRelayWatcher } from "../integrations/chat-sdk/relay";
import { putChatChannelMapping } from "../integrations/chat-sdk/router";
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

test("Feishu DMs, group mentions, channel routing, files, isolation, and reconnect health", async () => {
  const restore = snapshotChatSdkEnv();
  const events = new EventEmitter();
  const posts: Array<{ id: string; body: unknown; reply: unknown }> = [];
  let connected = false;
  let options: unknown;
  initDb(":memory:");
  try {
    const lead = await createAgent({ name: "LarkLead", isLead: true, status: "idle" });
    const worker = await createAgent({ name: "LarkWorker", isLead: false, status: "idle" });
    await putChatChannelMapping("lark", "oc_routed", { agentId: worker.id });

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
            return { messageId: `om_reply_${posts.length}` };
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
    events.emit("message", {
      ...message,
      messageId: "om_routed_ask",
      chatId: "oc_routed",
      mentionedBot: true,
    });
    events.emit("message", { ...message, messageId: "om_dm_1", chatType: "p2p", chatId: "oc_dm" });

    // Socket delivery has no webhook response to await.
    const tasks = () =>
      getDbClient().query<{
        id: string;
        contextKey: string;
        agentId: string;
        parentTaskId: string | null;
      }>(
        "SELECT id, contextKey, agentId, parentTaskId FROM agent_tasks WHERE source = 'chat' ORDER BY createdAt ASC",
      );
    for (let i = 0; i < 100 && (await tasks()).length < 3; i++) await Bun.sleep(10);
    await flushChatBuffers();

    const chat = getChatInstance("lark")!;
    const adapter = chat.getAdapter("lark");

    // Thread isolation: upstream chat-wide history / lookup methods stay disabled.
    const page = await chat.history.thread.list("lark:oc_group:om_root");
    expect(page.messages.map((m) => m.id)).toEqual(["om_ask"]);
    expect(await adapter.fetchMessage?.("lark:oc_group:om_root", "om_background")).toBeNull();
    expect(await adapter.listThreads?.("lark:oc_group")).toEqual({ threads: [] });

    const rows = await tasks();
    expect(rows.map((row) => row.contextKey).sort()).toEqual(
      [
        chatSdkContextKey("lark:oc_dm:"),
        chatSdkContextKey("lark:oc_group:om_root"),
        chatSdkContextKey("lark:oc_routed:om_routed_ask"),
      ].sort(),
    );

    const dmTask1 = rows.find((r) => r.contextKey === chatSdkContextKey("lark:oc_dm:"))!;
    const groupTask = rows.find(
      (r) => r.contextKey === chatSdkContextKey("lark:oc_group:om_root"),
    )!;
    const routedTask = rows.find(
      (r) => r.contextKey === chatSdkContextKey("lark:oc_routed:om_routed_ask"),
    )!;
    expect(dmTask1.agentId).toBe(lead.id);
    expect(groupTask.agentId).toBe(lead.id);
    expect(routedTask.agentId).toBe(worker.id);

    for (const row of rows) {
      await completeTask(row.id, "Result");
    }
    await processPendingChatRelays();
    expect(posts).toHaveLength(3);
    for (const [id, replyTo] of [
      ["oc_dm", "om_dm_1"],
      ["oc_group", "om_root"],
      ["oc_routed", "om_routed_ask"],
    ]) {
      expect(posts).toContainEqual(
        expect.objectContaining({
          id,
          reply: { replyTo },
          body: expect.objectContaining({ markdown: expect.stringContaining("Result") }),
        }),
      );
    }

    // Second top-level DM shares the same thread and inherits parentTaskId while quoting om_dm_2.
    events.emit("message", {
      ...message,
      messageId: "om_dm_2",
      chatType: "p2p",
      chatId: "oc_dm",
      content: "Follow up on that",
    });
    for (let i = 0; i < 100 && (await tasks()).length < 4; i++) await Bun.sleep(10);
    await flushChatBuffers();
    const dmTask2 = (await tasks()).find(
      (r) => r.id !== dmTask1.id && r.contextKey === dmTask1.contextKey,
    )!;
    expect(dmTask2.parentTaskId).toBe(dmTask1.id);
    await completeTask(dmTask2.id, "Follow-up result");
    await processPendingChatRelays();
    expect(posts.at(-1)).toMatchObject({
      id: "oc_dm",
      reply: { replyTo: "om_dm_2" },
      body: expect.objectContaining({ markdown: expect.stringContaining("Follow-up result") }),
    });

    // Standard `lark:{chatId}` channel ID works for channel posts and metadata lookup.
    const meta = await chat.channel("lark:oc_group").fetchMetadata();
    expect(meta).toMatchObject({ id: "lark:oc_group", name: "Fixture" });
    await postChatMessage({ adapter: "lark", channelId: "lark:oc_group", text: "Channel post" });
    expect(posts.at(-1)).toMatchObject({
      id: "oc_group",
      reply: undefined,
      body: { markdown: "Channel post" },
    });

    // Outbound files are rejected explicitly instead of silently sending blank messages.
    const beforeFilePosts = posts.length;
    const fileResult = await postChatMessage({
      adapter: "lark",
      threadId: "lark:oc_group:om_root",
      text: "Summary",
      files: [
        {
          name: "report.pdf",
          mimeType: "application/pdf",
          sizeBytes: 4,
          load: async () => ({ data: new Uint8Array([1, 2, 3, 4]), mimeType: "application/pdf" }),
        },
      ],
    });
    expect(fileResult.unsentFiles).toHaveLength(1);
    expect(fileResult.unsentFiles[0]?.name).toBe("report.pdf");
    expect(posts.slice(beforeFilePosts)).toEqual([
      { id: "oc_group", reply: { replyTo: "om_root" }, body: { markdown: "Summary" } },
      {
        id: "oc_group",
        reply: { replyTo: "om_root" },
        body: { markdown: expect.stringContaining("Could not send 1 file") },
      },
    ]);

    // Post-connect WebSocket drop and recovery surface in status health.
    events.emit("reconnecting");
    expect((await getChatSdkStatus()).adapters.find((a) => a.name === "lark")).toMatchObject({
      connected: false,
      health: "error",
      error: "WebSocket disconnected, reconnecting",
    });
    events.emit("reconnected");
    expect((await getChatSdkStatus()).adapters.find((a) => a.name === "lark")).toMatchObject({
      connected: true,
      health: "ok",
    });
  } finally {
    await stopChatSdk();
    setChatSdkTestHooks({});
    restore();
    closeDb();
  }
  expect(connected).toBe(false);
});

test("stopChatSdk during an in-flight Lark connect disconnects once the handshake settles", async () => {
  const restore = snapshotChatSdkEnv();
  const events = new EventEmitter();
  let connected = false;
  let disconnectCalls = 0;
  let resolveConnect!: () => void;
  const connectStarted = new Promise<void>((resolve) => {
    setChatSdkTestHooks({
      larkChannelFactory: () =>
        Object.assign(events, {
          botIdentity: { openId: "ou_bot" },
          connect: async () => {
            resolve();
            await new Promise<void>((done) => {
              resolveConnect = done;
            });
            connected = true;
          },
          disconnect: async () => {
            // Mirrors @larksuite/channel: disconnect() is a no-op until connected === true.
            if (!connected) return;
            disconnectCalls++;
            connected = false;
          },
        }) as unknown as ReturnType<NonNullable<LarkAdapterConfig["channelFactory"]>>,
    });
  });
  initDb(":memory:");
  try {
    process.env.CHAT_SDK_ENABLED = "true";
    process.env.CHAT_SDK_ADAPTERS = JSON.stringify({ lark: credentials });
    const startPromise = startChatSdk();
    await connectStarted;

    // Shutdown runs while connect() is still in flight.
    await stopChatSdk();
    expect(disconnectCalls).toBe(0);

    // Handshake finishes late: adapter must disconnect immediately instead of leaking.
    resolveConnect();
    await startPromise;
    expect(connected).toBe(false);
    expect(disconnectCalls).toBeGreaterThanOrEqual(1);
    expect(getChatInstance("lark")).toBeUndefined();
  } finally {
    await stopChatSdk();
    setChatSdkTestHooks({});
    restore();
    closeDb();
  }
});
