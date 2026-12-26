import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { createLarkChannel } from "@larksuite/channel";
import type { LarkAdapterConfig } from "@larksuite/vercel-chat-adapter";
import type { Logger } from "chat";
import { closeDb, completeTask, createAgent, getDbClient, initDb } from "../be/db";
import { installLarkCardImageGuard } from "../integrations/chat-sdk/lark";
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

test("Feishu DMs, group mentions, bot filtering, channel routing, files, IDs, and reconnect health", async () => {
  const restore = snapshotChatSdkEnv();
  const events = new EventEmitter();
  const posts: Array<{ id: string; body: unknown; reply: unknown }> = [];
  const httpRequests: Array<Record<string, unknown>> = [];
  let connected = false;
  let options: Parameters<NonNullable<LarkAdapterConfig["channelFactory"]>>[0] | undefined;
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
          rawClient: {
            httpInstance: {
              request: async (reqOpts: Record<string, unknown>) => {
                httpRequests.push(reqOpts);
                return { data: Buffer.from("ok") };
              },
            },
          },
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
      safety: {
        dedup: { ttl: 1, maxEntries: 0 },
      },
      policy: {
        requireMention: false,
        respondToMentionAll: true,
      },
    });
    // Per-adapter cache drops `channel:seen` dedup writes while retaining token entries.
    expect(options?.cache).toBeDefined();
    await options?.cache?.set("msg_1", "1", Date.now() + 60_000, { namespace: "channel:seen" });
    expect(await options?.cache?.get("msg_1", { namespace: "channel:seen" })).toBeUndefined();
    await options?.cache?.set("tenant_token", "t_123", Date.now() + 60_000, {
      namespace: "auth",
    });
    expect(await options?.cache?.get("tenant_token", { namespace: "auth" })).toBe("t_123");

    // External card image downloads force proxy: false while official Lark API calls pass through.
    const rawHttp = (
      getChatInstance("lark")!.getAdapter("lark") as unknown as {
        _getChannel: () => {
          rawClient: {
            httpInstance: { request: (o: Record<string, unknown>) => Promise<unknown> };
          };
        };
      }
    )._getChannel().rawClient.httpInstance;
    await rawHttp.request({ url: "https://cdn.example.com/img.png" });
    await rawHttp.request({ url: "https://open.feishu.cn/open-apis/im/v1/messages" });
    expect(httpRequests[0]).toMatchObject({ url: "https://cdn.example.com/img.png", proxy: false });
    expect(httpRequests[1]?.proxy).toBeUndefined();

    expect(scrubSecrets(credentials.appSecret)).not.toContain(credentials.appSecret);
    expect((await getChatSdkStatus()).adapters.find((a) => a.name === "lark")).toMatchObject({
      connected: true,
      mode: "websocket",
      webhookUrl: "",
    });

    const message = {
      senderId: "ou_user",
      senderType: "user",
      senderIsBot: false,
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
      messageId: "om_other_bot",
      senderId: "ou_other_bot",
      senderType: "bot",
      senderIsBot: true,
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

    // Path traversal / query injection IDs are refused before reaching OpenAPI calls.
    await expect(
      postChatMessage({
        adapter: "lark",
        threadId: "lark:oc_group:../../../open-apis/auth?x=1#",
        text: "bad",
      }),
    ).rejects.toThrow("Invalid Lark rootId");
    await expect(
      postChatMessage({ adapter: "lark", channelId: "lark:../evil", text: "bad" }),
    ).rejects.toThrow("Invalid Lark channelId");
    await expect(adapter.openDM?.("../evil")).rejects.toThrow("Invalid Lark userId");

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

    // Standard `lark:{chatId}` channel ID works for metadata and returns a rooted threadId for group posts.
    const meta = await chat.channel("lark:oc_group").fetchMetadata();
    expect(meta).toMatchObject({ id: "lark:oc_group", name: "Fixture" });
    const channelPost = await postChatMessage({
      adapter: "lark",
      channelId: "lark:oc_group",
      text: "Channel post",
    });
    const postedId = channelPost.messageIds[0]!;
    expect(channelPost.threadId).toBe(`lark:oc_group:${postedId}`);
    expect(posts.at(-1)).toMatchObject({
      id: "oc_group",
      reply: undefined,
      body: { markdown: "Channel post" },
    });

    // Outbound files short-circuit before calling file.load() and post an unsent note.
    let loadCalls = 0;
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
          load: async () => {
            loadCalls++;
            return { data: new Uint8Array([1, 2, 3, 4]), mimeType: "application/pdf" };
          },
        },
      ],
    });
    expect(loadCalls).toBe(0);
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

    // Transient WS reconnect reports connected: false while keeping health: "ok" and REST/cache usable.
    events.emit("reconnecting");
    expect((await getChatSdkStatus()).adapters.find((a) => a.name === "lark")).toMatchObject({
      connected: false,
      health: "ok",
      error: "Feishu / Lark WebSocket disconnected, reconnecting",
    });
    expect(getChatInstance("lark")).toBeDefined();
    events.emit("reconnected");
    expect((await getChatSdkStatus()).adapters.find((a) => a.name === "lark")).toMatchObject({
      connected: true,
      health: "ok",
    });
    expect(
      (await getChatSdkStatus()).adapters.find((a) => a.name === "lark")?.error,
    ).toBeUndefined();

    // After restart, persisted p2p state still normalizes DM cardAction threadId to `lark:oc_dm:`.
    await stopChatSdk();
    const restartEvents = new EventEmitter();
    const seenActionThreads: string[] = [];
    setChatSdkTestHooks({
      larkChannelFactory: () =>
        Object.assign(restartEvents, {
          botIdentity: { openId: "ou_bot" },
          rawClient: {
            httpInstance: {
              request: async () => ({ data: Buffer.from("ok") }),
            },
            im: {
              v1: {
                message: {
                  get: async () => ({
                    data: { items: [{ chat_id: "oc_dm", message_id: "om_card" }] },
                  }),
                },
              },
            },
          },
          connect: async () => {
            connected = true;
          },
          disconnect: async () => {
            connected = false;
          },
        }) as unknown as ReturnType<NonNullable<LarkAdapterConfig["channelFactory"]>>,
    });
    await startChatSdk();
    await stopChatRelayWatcher();
    getChatInstance("lark")!.onAction((event) => {
      seenActionThreads.push(event.threadId);
    });
    restartEvents.emit("cardAction", {
      messageId: "om_card",
      chatId: "oc_dm",
      operator: { openId: "ou_user" },
      action: { tag: "button", value: { actionId: "test:click" } },
    });
    for (let i = 0; i < 50 && seenActionThreads.length === 0; i++) await Bun.sleep(10);
    expect(seenActionThreads).toEqual(["lark:oc_dm:"]);
  } finally {
    await stopChatSdk();
    setChatSdkTestHooks({});
    restore();
    closeDb();
  }
  expect(connected).toBe(false);
});

test("stopChatSdk during an in-flight Lark connect aborts handshake and cleans up timers", async () => {
  const restore = snapshotChatSdkEnv();
  const events = new EventEmitter();
  let connected = false;
  let disconnectCalls = 0;
  let forceClosed = 0;
  let safetyDisposed = 0;
  let resolveConnect!: () => void;
  const connectStarted = new Promise<void>((resolve) => {
    setChatSdkTestHooks({
      larkChannelFactory: () =>
        Object.assign(events, {
          botIdentity: { openId: "ou_bot" },
          rawClient: {
            httpInstance: {
              request: async () => ({ data: Buffer.from("ok") }),
            },
          },
          rawWsClient: {
            close: (opts?: { force?: boolean }) => {
              if (opts?.force) forceClosed++;
            },
          },
          safety: {
            dispose: () => {
              safetyDisposed++;
            },
          },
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
    expect(forceClosed).toBe(1);
    expect(safetyDisposed).toBeGreaterThanOrEqual(1);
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

test("Lark card-image SSRF guard fails closed and installs once on the real @larksuite/channel", async () => {
  const restore = snapshotChatSdkEnv();
  const events = new EventEmitter();
  let safetyDisposed = 0;
  initDb(":memory:");
  try {
    setChatSdkTestHooks({
      larkChannelFactory: () =>
        Object.assign(events, {
          botIdentity: { openId: "ou_bot" },
          rawClient: {},
          safety: {
            dispose: () => {
              safetyDisposed++;
            },
          },
          connect: async () => {},
          disconnect: async () => {},
        }) as unknown as ReturnType<NonNullable<LarkAdapterConfig["channelFactory"]>>,
    });
    process.env.CHAT_SDK_ENABLED = "true";
    process.env.CHAT_SDK_ADAPTERS = JSON.stringify({ lark: credentials });
    await startChatSdk();
    await stopChatRelayWatcher();

    expect(getChatInstance("lark")).toBeUndefined();
    expect(safetyDisposed).toBe(1);
    expect((await getChatSdkStatus()).adapters.find((a) => a.name === "lark")).toMatchObject({
      connected: false,
      health: "error",
      error: expect.stringContaining("rawClient.httpInstance.request"),
    });
  } finally {
    await stopChatSdk();
    setChatSdkTestHooks({});
    restore();
    closeDb();
  }

  // Verify against the real @larksuite/channel package (not the hook factory).
  const realChannel = createLarkChannel({
    appId: credentials.appId,
    appSecret: credentials.appSecret,
    domain: "https://open.feishu.cn",
    transport: "websocket",
  });
  const infoLogs: string[] = [];
  const spyLogger: Logger = {
    child: () => spyLogger,
    debug: () => {},
    info: (message: string) => {
      infoLogs.push(message);
    },
    warn: () => {},
    error: () => {},
  };
  try {
    installLarkCardImageGuard(realChannel, spyLogger);
    installLarkCardImageGuard(realChannel, spyLogger);
    expect(infoLogs).toEqual(["Installed Feishu / Lark card-image SSRF guard"]);
  } finally {
    const safety = Reflect.get(realChannel, "safety") as { dispose?: () => void } | undefined;
    safety?.dispose?.();
  }
});
