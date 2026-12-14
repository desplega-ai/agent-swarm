import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  closeDb,
  completeTask,
  createAgent,
  deleteKv,
  failTask,
  getDbClient,
  getTaskById,
  initDb,
  upsertKv,
} from "../be/db";
import { installExtension } from "../be/extensions/db";
import { enableExtension, stopExtensionRuntime } from "../extensions/lifecycle";
import { drainBackground } from "../integrations/chat-sdk/background";
import { postChatMessage } from "../integrations/chat-sdk/outbound";
import { processPendingChatRelays, stopChatRelayWatcher } from "../integrations/chat-sdk/relay";
import { CHAT_CHANNELS_NAMESPACE, routeChatMessage } from "../integrations/chat-sdk/router";
import { getChatInstance, startChatSdk, stopChatSdk } from "../integrations/chat-sdk/runtime";
import { chatSdkContextKey } from "../tasks/context-key";
import { registerChatReplyTool } from "../tools/chat-reply";
import type { Agent } from "../types";
import {
  flushChatBuffers,
  postChatWebhook,
  postRocketChatUpdate,
  type RocketChatHarness,
  rocketChatUpdate,
  startRocketChatHarness,
} from "./chat-sdk-harness";
import { loadBundleFixture } from "./fixtures/extensions/load";

const DB = "./test-chat-sdk-reactions.sqlite";
let harness: RocketChatHarness;
let lead: Agent;
let worker: Agent;
async function removeDb() {
  for (const suffix of ["", "-wal", "-shm"]) await unlink(`${DB}${suffix}`).catch(() => {});
}
async function tasks(tmid: string) {
  return getDbClient().query<{ id: string }>(
    "SELECT id FROM agent_tasks WHERE contextKey = ? AND source = 'chat'",
    [chatSdkContextKey(`rocketchat:room:${tmid}`)],
  );
}
const reactions = (messageId: string) =>
  harness.calls
    .filter((call) => call.path === "/api/v1/chat.react" && call.body.messageId === messageId)
    .map((call) => call.body);

beforeAll(async () => {
  await removeDb();
  initDb(DB);
  lead = await createAgent({ name: "AckLead", isLead: true, status: "idle" });
  worker = await createAgent({ name: "ThreadWorker", isLead: false, status: "idle" });
  harness = await startRocketChatHarness();
  await stopChatRelayWatcher();
});
afterAll(async () => {
  await harness.stop();
  closeDb();
  await removeDb();
});

test("wrong token and self messages have no task, reaction or warning", async () => {
  const before = harness.calls.length;
  const metadataBefore = harness.roomInfoCalls.length;
  expect((await postRocketChatUpdate(rocketChatUpdate("wrong", { token: "wrong" }))).status).toBe(
    401,
  );
  await postRocketChatUpdate(rocketChatUpdate("self", { user_id: "rc-bot" }));
  await flushChatBuffers();
  expect(harness.calls.slice(before)).toEqual([]);
  expect(harness.roomInfoCalls).toHaveLength(metadataBefore);
  expect(await tasks("thread-wrong")).toEqual([]);
});

// Do not use the fixture's default tmid here: a real new room ask has none.
for (const role of ["lead", "worker"] as const) {
  for (const nested of [false, true]) {
    test(`${role}: ${nested ? "nested" : "top-level"} ask keeps questions, status, cards and every final chunk in its thread`, async () => {
      const messageId = `native-${role}-${nested}`;
      const root = nested ? `root-${messageId}` : messageId;
      const agent = role === "lead" ? lead : worker;
      const before = harness.calls.length;
      expect(
        (
          await postRocketChatUpdate(
            rocketChatUpdate(messageId, {
              tmid: nested ? root : undefined,
              text: role === "lead" ? "@swarm plan it" : `@swarm swarm#${worker.id} plan it`,
            }),
          )
        ).status,
      ).toBe(200);
      await flushChatBuffers();
      // Receipt remains reaction-only: no extra acceptance post.
      expect(
        harness.calls.slice(before).filter((call) => call.path === "/api/v1/chat.postMessage"),
      ).toEqual([]);
      expect(reactions(messageId)).toHaveLength(1);
      const rows = await tasks(root);
      expect(rows).toHaveLength(1);
      const task = (await getTaskById(rows[0]!.id))!;
      expect(task.agentId).toBe(agent.id);
      expect(task.mentionMessageId).toBe(messageId);
      expect(task.mentionChannelId).toBe("rocketchat:room");
      expect(task.contextKey).toBe(chatSdkContextKey(`rocketchat:room:${root}`));

      const server = new McpServer({ name: "native-thread-test", version: "1.0.0" });
      registerChatReplyTool(server);
      const tool = (
        server as unknown as {
          _registeredTools: Record<
            string,
            { handler: (args: unknown, extra: unknown) => Promise<unknown> }
          >;
        }
      )._registeredTools["chat-reply"]!;
      const reply = async (args: Record<string, unknown>, agentId = agent.id) =>
        (await tool.handler(args, {
          sessionId: "native-thread-test",
          requestInfo: { headers: { "x-agent-id": agentId, "x-source-task-id": task.id } },
        })) as { structuredContent: { success: boolean; threadId?: string } };
      for (const text of ["Working on the request.", "Which branch should I use?"]) {
        const result = await reply({ text });
        expect(result.structuredContent.success).toBe(true);
        expect(result.structuredContent.threadId).toBe(`rocketchat:room:${root}`);
      }
      expect(
        (
          await reply({
            card: {
              root: "card",
              elements: {
                card: { type: "Card", props: { title: "Progress report" }, children: [] },
              },
            },
          })
        ).structuredContent.success,
      ).toBe(true);
      // The fix must not let a worker reply through another agent's task.
      const sentBeforeDenied = harness.calls.length;
      expect(
        (await reply({ text: "Not my task" }, role === "lead" ? worker.id : lead.id))
          .structuredContent.success,
      ).toBe(false);
      expect(harness.calls).toHaveLength(sentBeforeDenied);

      await completeTask(task.id, "Final result.\n".repeat(900));
      const beforeFinal = harness.calls.length;
      await processPendingChatRelays();
      const finalPosts = harness.calls
        .slice(beforeFinal)
        .filter((call) => call.path === "/api/v1/chat.postMessage");
      expect(finalPosts.length).toBeGreaterThan(1);
      const posts = harness.calls
        .slice(before)
        .filter((call) => call.path === "/api/v1/chat.postMessage");
      expect(posts.length).toBe(3 + finalPosts.length);
      for (const { body } of posts) {
        expect(body.roomId).toBe("room");
        expect(body.tmid).toBe(root);
      }
    });
  }
}

test("independent top-level asks have isolated buffers and subscriptions; nested replies keep worker continuity", async () => {
  await postRocketChatUpdate(
    rocketChatUpdate("isolated-worker", {
      tmid: undefined,
      text: `@swarm swarm#${worker.id} first request`,
    }),
  );
  await postRocketChatUpdate(
    rocketChatUpdate("isolated-lead", {
      tmid: undefined,
      text: "@swarm second request",
    }),
  );
  await flushChatBuffers();
  const [first] = await tasks("isolated-worker");
  const [second] = await tasks("isolated-lead");
  expect(first).toBeDefined();
  expect(second).toBeDefined();
  expect((await getTaskById(first!.id))?.agentId).toBe(worker.id);
  expect((await getTaskById(second!.id))?.agentId).toBe(lead.id);
  const chat = getChatInstance("rocketchat")!;
  expect(await chat.thread("rocketchat:room:isolated-worker").isSubscribed()).toBe(true);
  expect(await chat.thread("rocketchat:room:isolated-lead").isSubscribed()).toBe(true);
  expect(await chat.thread("rocketchat:room").isSubscribed()).toBe(false);

  // No mention or routing token: only the subscribed original thread can deliver it.
  await postRocketChatUpdate(
    rocketChatUpdate("isolated-follow-up", {
      tmid: "isolated-worker",
      text: "also include the checks",
    }),
  );
  await flushChatBuffers();
  const followUps = (await tasks("isolated-worker")).filter((row) => row.id !== first!.id);
  expect(followUps).toHaveLength(1);
  expect(await getTaskById(followUps[0]!.id)).toMatchObject({
    agentId: worker.id,
    parentTaskId: first!.id,
    dependsOn: [first!.id],
    mentionMessageId: "isolated-follow-up",
    mentionChannelId: "rocketchat:room",
    routingReason: "continuity",
  });
  expect(await tasks("isolated-lead")).toHaveLength(1);
});

test("a root reaction warning and failed result stay threaded; a missing anchor never falls back to the room", async () => {
  const before = harness.calls.length;
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  harness.respond = (path) =>
    path === "/api/v1/chat.react" ? Response.json({ success: false }) : undefined;
  try {
    await postRocketChatUpdate(rocketChatUpdate("warning-root", { tmid: undefined }));
    await flushChatBuffers();
    const [task] = await tasks("warning-root");
    expect(task).toBeDefined();
    const warnings = harness.calls
      .slice(before)
      .filter((call) => call.path === "/api/v1/chat.postMessage");
    expect(warnings.map((call) => call.body)).toEqual([
      {
        roomId: "room",
        tmid: "warning-root",
        text: "Could not confirm the reaction. Your request was accepted.",
      },
    ]);
    harness.respond = undefined;
    await failTask(task!.id, "Synthetic failure");
    await processPendingChatRelays();
    const posts = harness.calls
      .slice(before)
      .filter((call) => call.path === "/api/v1/chat.postMessage");
    expect(posts).toHaveLength(2);
    expect(String(posts[1]!.body.text)).toContain("Task failed.");
    expect(posts.every((call) => call.body.tmid === "warning-root")).toBe(true);

    harness.respond = (path) =>
      path === "/api/v1/chat.postMessage"
        ? Response.json({ error: "anchor gone" }, { status: 404 })
        : undefined;
    const beforeRefusal = harness.calls.length;
    await expect(
      postChatMessage({
        adapter: "rocketchat",
        threadId: "rocketchat:room:warning-root",
        text: "No room fallback",
      }),
    ).rejects.toThrow();
    expect(harness.calls.slice(beforeRefusal).map((call) => call.body.tmid)).toEqual([
      "warning-root",
    ]);
  } finally {
    harness.respond = undefined;
    warn.mockRestore();
  }
});

test("an explicit room chat-post remains a room post", async () => {
  const before = harness.calls.length;
  const sent = await postChatMessage({
    adapter: "rocketchat",
    channelId: "rocketchat:room",
    text: "Room announcement",
  });
  expect(sent.channelId).toBe("rocketchat:room");
  expect(harness.calls.slice(before).map((call) => call.body)).toEqual([
    {
      roomId: "room",
      text: "Room announcement",
    },
  ]);
});

test("malformed webhook anchors produce no task, receipt or room fallback", async () => {
  const before = harness.calls.length;
  const metadataBefore = harness.roomInfoCalls.length;
  for (const extra of [
    { message_id: undefined, tmid: undefined },
    { message_id: "", tmid: undefined },
    { message_id: "bad:anchor", tmid: undefined },
    { tmid: "" },
    { tmid: "bad:anchor" },
    { message_id: undefined, tmid: "valid-root" },
    { channel_id: "" },
    { channel_id: "bad:room" },
  ]) {
    const response = await postRocketChatUpdate(rocketChatUpdate("invalid-anchor", extra));
    expect(response.status).toBe(400);
    expect(response.body).not.toContain("bad:anchor");
  }
  await flushChatBuffers();
  expect(harness.calls).toHaveLength(before);
  expect(harness.roomInfoCalls).toHaveLength(metadataBefore);
  expect(await tasks("invalid-anchor")).toEqual([]);
});

test("a legacy group subscription does not admit unmentioned new roots", async () => {
  const chat = getChatInstance("rocketchat")!;
  const room = chat.thread("rocketchat:room");
  await room.subscribe();
  const before = harness.calls.length;
  try {
    await postRocketChatUpdate(
      rocketChatUpdate("plain-new-root", {
        tmid: undefined,
        text: "an unmentioned top-level follow-up",
      }),
    );
    await flushChatBuffers();
    expect(await tasks("plain-new-root")).toEqual([]);
    expect(harness.calls).toHaveLength(before);
  } finally {
    await room.unsubscribe();
  }
});

for (const role of ["lead", "worker"] as const) {
  test(`${role}: trusted DM metadata admits cold and repeated plain roots, retaining nested continuity`, async () => {
    const roomId = `dm-${role}`;
    const agent = role === "lead" ? lead : worker;
    harness.roomTypes.set(roomId, "d");
    if (role === "worker") {
      await upsertKv({
        namespace: CHAT_CHANNELS_NAMESPACE,
        key: `rocketchat:${roomId}`,
        value: { agentId: worker.id },
        valueType: "json",
      });
    }
    const before = harness.calls.length;
    const roots = [`${roomId}-first`, `${roomId}-second`];
    for (const root of roots) {
      expect(
        (
          await postRocketChatUpdate(
            rocketChatUpdate(root, {
              channel_id: roomId,
              tmid: undefined,
              text: "plan the sprint",
            }),
          )
        ).status,
      ).toBe(200);
    }
    await flushChatBuffers();
    for (const root of roots) {
      const rows = await getDbClient().query<{ id: string }>(
        "SELECT id FROM agent_tasks WHERE contextKey = ? AND source = 'chat'",
        [chatSdkContextKey(`rocketchat:${roomId}:${root}`)],
      );
      expect(rows).toHaveLength(1);
      const task = (await getTaskById(rows[0]!.id))!;
      expect(task.agentId).toBe(agent.id);
      expect(task.mentionChannelId).toBe(`rocketchat:${roomId}`);
      expect(task.parentTaskId).toBeUndefined();
      await completeTask(task.id, "DM result");
    }
    await processPendingChatRelays();
    const posts = harness.calls
      .slice(before)
      .filter((call) => call.path === "/api/v1/chat.postMessage");
    expect(posts).toHaveLength(2);
    expect(posts.map((call) => call.body.tmid).sort()).toEqual([...roots].sort());
    expect(posts.every((call) => call.body.roomId === roomId)).toBe(true);
    expect(harness.roomInfoCalls.filter((call) => call.roomId === roomId)).toEqual(
      roots.map(() => ({ roomId, token: "rc-token", userId: "rc-bot" })),
    );

    // Remove the explicit mapping so the nested message proves continuity alone.
    if (role === "worker") await deleteKv(CHAT_CHANNELS_NAMESPACE, `rocketchat:${roomId}`);
    expect(
      (
        await postRocketChatUpdate(
          rocketChatUpdate(`${roomId}-follow-up`, {
            channel_id: roomId,
            tmid: roots[0],
            text: "also include the checks",
          }),
        )
      ).status,
    ).toBe(200);
    await flushChatBuffers();
    const rows = await getDbClient().query<{ id: string }>(
      "SELECT id FROM agent_tasks WHERE mentionMessageId = ?",
      [`${roomId}-follow-up`],
    );
    expect(rows).toHaveLength(1);
    expect(await getTaskById(rows[0]!.id)).toMatchObject({
      agentId: agent.id,
      routingReason: "continuity",
      contextKey: chatSdkContextKey(`rocketchat:${roomId}:${roots[0]}`),
    });
  });
}

test("DM classification is isolated from concurrent public and private group deliveries", async () => {
  harness.roomTypes.set("concurrent-dm", "d");
  harness.roomTypes.set("concurrent-private", "p");
  await Promise.all(
    ["concurrent-dm", "concurrent-public", "concurrent-private"].map(async (roomId) => {
      const response = await postRocketChatUpdate(
        rocketChatUpdate(roomId, {
          channel_id: roomId,
          tmid: undefined,
          text: "plain request",
          // Untrusted webhook hints must not determine DM classification.
          channel_name: "direct",
          room_type: "d",
        }),
      );
      expect(response.status).toBe(200);
    }),
  );
  await flushChatBuffers();
  for (const roomId of ["concurrent-dm", "concurrent-public", "concurrent-private"]) {
    const rows = await getDbClient().query<{ id: string }>(
      "SELECT id FROM agent_tasks WHERE contextKey = ?",
      [chatSdkContextKey(`rocketchat:${roomId}:${roomId}`)],
    );
    expect(rows).toHaveLength(roomId === "concurrent-dm" ? 1 : 0);
  }
  expect(
    getChatInstance("rocketchat")!
      .getAdapter("rocketchat")
      .isDM?.("rocketchat:concurrent-dm:concurrent-dm"),
  ).toBe(false);
});

test("trusted DM admission preserves explicit workflow channel routing", async () => {
  const channelId = "rocketchat:dm-workflow";
  await upsertKv({
    namespace: CHAT_CHANNELS_NAMESPACE,
    key: channelId,
    value: { workflowId: "dm-workflow" },
    valueType: "json",
  });
  try {
    const context = {
      adapter: "rocketchat",
      channelId,
      threadId: `${channelId}:new-ask`,
      botMentioned: false,
    };
    expect(await routeChatMessage("run it", { ...context, isDirectMessage: true })).toEqual({
      kind: "workflow",
      workflowId: "dm-workflow",
    });
    expect(await routeChatMessage("run it", { ...context, isDirectMessage: false })).toBeNull();
  } finally {
    await deleteKv(CHAT_CHANNELS_NAMESPACE, channelId);
  }
});

test("verified DM facts survive delayed identity resolution and overlapping same-room delivery", async () => {
  const chat = getChatInstance("rocketchat")!;
  type Identity = (args: { message: { id: string } }) => Promise<null>;
  const internal = chat as unknown as { _identity?: Identity };
  const previous = internal._identity;
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered!: () => void;
  const waiting = new Promise<void>((resolve) => {
    entered = resolve;
  });
  internal._identity = async ({ message }) => {
    if (message.id === "held-identity") {
      entered();
      await held;
    }
    return null;
  };
  harness.roomTypes.set("identity-dm", "d");
  try {
    // Deliberately do not drain background while the identity resolver is held.
    const response = await postChatWebhook(
      "rocketchat",
      JSON.stringify(
        rocketChatUpdate("held-identity", {
          channel_id: "identity-dm",
          tmid: undefined,
          text: "first plain ask",
        }),
      ),
      { "content-type": "application/json" },
    );
    expect(response.status).toBe(200);
    await waiting;
    await postChatWebhook(
      "rocketchat",
      JSON.stringify(
        rocketChatUpdate("overlap-identity", {
          channel_id: "identity-dm",
          tmid: undefined,
          text: "second plain ask",
        }),
      ),
      { "content-type": "application/json" },
    );
    release();
    expect(await drainBackground(5_000)).toBe(true);
    await flushChatBuffers();
    for (const messageId of ["held-identity", "overlap-identity"]) {
      const rows = await getDbClient().query<{ id: string }>(
        "SELECT id FROM agent_tasks WHERE contextKey = ?",
        [chatSdkContextKey(`rocketchat:identity-dm:${messageId}`)],
      );
      expect(rows).toHaveLength(1);
    }
  } finally {
    release();
    await drainBackground(5_000);
    internal._identity = previous;
  }
});

for (const delayed of ["metadata", "processing"] as const) {
  test(`same-thread ingress preserves text order and newest anchor across delayed ${delayed}`, async () => {
    const root = `ordered-${delayed}`;
    await postRocketChatUpdate(
      rocketChatUpdate(root, {
        tmid: undefined,
        text: `@swarm swarm#${worker.id} start`,
      }),
    );
    await flushChatBuffers();
    const [firstTask] = await tasks(root);
    await completeTask(firstTask!.id, "Ready for follow-ups");
    await processPendingChatRelays();
    const original = globalThis.fetch;
    const chat = getChatInstance("rocketchat")!;
    const internal = chat as unknown as {
      _identity?: (args: { message: { id: string } }) => Promise<null>;
    };
    const identity = internal._identity;
    let lookups = 0;
    globalThis.fetch = Object.assign(
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        if (
          new URL(String(input)).pathname === "/api/v1/rooms.info" &&
          ++lookups === 1 &&
          delayed === "metadata"
        ) {
          await Bun.sleep(200);
        }
        return original(input, init);
      },
      original,
    );
    internal._identity = async ({ message }) => {
      if (delayed === "processing" && message.id === `${root}-first`) await Bun.sleep(200);
      return null;
    };
    const send = (id: string, text: string) =>
      postChatWebhook("rocketchat", JSON.stringify(rocketChatUpdate(id, { tmid: root, text })), {
        "content-type": "application/json",
      });
    try {
      const first = send(`${root}-first`, "Use the staging branch");
      await Bun.sleep(30);
      const second = send(`${root}-correction`, "Correction: use the release branch");
      expect((await first).status).toBe(200);
      expect((await second).status).toBe(200);
      expect(await drainBackground(5_000)).toBe(true);
      await flushChatBuffers();
      const followUps = (await tasks(root)).filter((row) => row.id !== firstTask!.id);
      expect(followUps).toHaveLength(1);
      const task = (await getTaskById(followUps[0]!.id))!;
      expect(task.task.indexOf("Use the staging branch")).toBeGreaterThanOrEqual(0);
      expect(task.task.indexOf("Correction: use the release branch")).toBeGreaterThan(
        task.task.indexOf("Use the staging branch"),
      );
      expect(task.mentionMessageId).toBe(`${root}-correction`);
      expect(task.agentId).toBe(worker.id);
    } finally {
      globalThis.fetch = original;
      internal._identity = identity;
      await drainBackground(5_000);
    }
  });
}

for (const failure of ["refusal", "processing"] as const) {
  test(`same-thread ingress continues after ${failure} and releases its chain`, async () => {
    const chat = getChatInstance("rocketchat")!;
    const root = `ordered-failure-${failure}`;
    let lookups = 0;
    harness.respond = (path) => {
      if (path === "/api/v1/rooms.info" && ++lookups === 1 && failure === "refusal") {
        return new Response("unavailable", { status: 503 });
      }
    };
    const original = chat.processMessage.bind(chat);
    const processing = spyOn(chat, "processMessage").mockImplementation(
      (adapter, threadId, message, options) => {
        if (
          failure === "processing" &&
          typeof message !== "function" &&
          message.id === `${root}-first`
        ) {
          return Promise.reject(new Error("synthetic processing failure"));
        }
        return original(adapter, threadId, message, options);
      },
    );
    const error = spyOn(console, "error").mockImplementation(() => {});
    const send = (id: string, text: string) =>
      postChatWebhook("rocketchat", JSON.stringify(rocketChatUpdate(id, { tmid: root, text })), {
        "content-type": "application/json",
      });
    try {
      const first = send(`${root}-first`, failure === "refusal" ? "plain ask" : "@swarm first");
      const second = send(`${root}-second`, "@swarm second");
      expect((await first).status).toBe(failure === "refusal" ? 503 : 200);
      expect((await second).status).toBe(200);
      expect(await drainBackground(5_000)).toBe(true);
      await flushChatBuffers();
      const rows = await tasks(root);
      expect(rows).toHaveLength(1);
      expect((await getTaskById(rows[0]!.id))?.mentionMessageId).toBe(`${root}-second`);
      const adapter = chat.getAdapter("rocketchat") as unknown as {
        ingressChains: Map<string, Promise<void>>;
      };
      expect(adapter.ingressChains.size).toBe(0);
    } finally {
      harness.respond = undefined;
      processing.mockRestore();
      error.mockRestore();
    }
  });
}

test("queued same-thread ingress is drained or refused after replacement without blocking other roots", async () => {
  const original = globalThis.fetch;
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered!: () => void;
  const waiting = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let lookups = 0;
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (new URL(String(input)).pathname === "/api/v1/rooms.info") {
        lookups++;
        if (lookups === 1) {
          entered();
          await held;
        }
      }
      return original(input, init);
    },
    original,
  );
  const send = (id: string, root: string) =>
    postChatWebhook(
      "rocketchat",
      JSON.stringify(rocketChatUpdate(id, { tmid: root, text: "@swarm ask" })),
      { "content-type": "application/json" },
    );
  const first = send("queued-stale-first", "queued-stale-root");
  let second: ReturnType<typeof send> | undefined;
  try {
    await waiting;
    second = send("queued-stale-second", "queued-stale-root");
    // Another root in the same room must ACK before the held lookup is released.
    expect((await send("queued-other", "queued-other-root")).status).toBe(200);
    await stopChatSdk(25);
    await startChatSdk();
    await stopChatRelayWatcher();
    release();
    expect((await first).status).toBe(503);
    expect((await second).status).toBe(503);
    expect(await drainBackground(5_000)).toBe(true);
    await flushChatBuffers();
    expect(await tasks("queued-stale-root")).toEqual([]);
    expect(await tasks("queued-other-root")).toHaveLength(1);
    // The stale queued delivery must not even start its metadata lookup.
    expect(lookups).toBe(2);
  } finally {
    release();
    await first;
    await second;
    globalThis.fetch = original;
  }
});

for (const [replace, metadataOk] of [
  [false, false],
  [false, true],
  [true, false],
  [true, true],
] as const) {
  test(`metadata ${metadataOk ? "success" : "failure"} completing after ${replace ? "adapter replacement" : "shutdown"} cannot dispatch stale ingress`, async () => {
    const original = globalThis.fetch;
    const oldAdapter = getChatInstance("rocketchat")!.getAdapter("rocketchat");
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const waiting = new Promise<void>((resolve) => {
      entered = resolve;
    });
    globalThis.fetch = Object.assign(
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        if (new URL(String(input)).pathname !== "/api/v1/rooms.info") return original(input, init);
        entered();
        await held;
        if (!metadataOk) return new Response("protected-stale-body", { status: 429 });
        return Response.json({ success: true, room: { _id: "room", t: "d" } });
      },
      original,
    );
    const before = harness.calls.length;
    const root = `stale-metadata-${replace}-${metadataOk}`;
    const pending = postChatWebhook(
      "rocketchat",
      JSON.stringify(
        rocketChatUpdate(root, {
          tmid: undefined,
          text: "@swarm stale request",
        }),
      ),
      { "content-type": "application/json" },
    );
    try {
      await waiting;
      // Bound shutdown independently of the held transport. No agent polling.
      await stopChatSdk(25);
      if (replace) {
        await startChatSdk();
        await stopChatRelayWatcher();
        expect(getChatInstance("rocketchat")!.getAdapter("rocketchat")).not.toBe(oldAdapter);
      }
      release();
      expect((await pending).status).toBe(503);
      expect(await drainBackground(5_000)).toBe(true);
      await flushChatBuffers();
      expect(await tasks(root)).toEqual([]);
      expect(harness.calls).toHaveLength(before);
    } finally {
      release();
      await pending;
      globalThis.fetch = original;
      if (!getChatInstance("rocketchat")) {
        await startChatSdk();
        await stopChatRelayWatcher();
      }
    }
  });
}

test("shutdown drains admission and queued same-thread delivery before its buffer flush", async () => {
  const original = globalThis.fetch;
  const chat = getChatInstance("rocketchat")!;
  type Identity = (args: { message: { id: string } }) => Promise<null>;
  const internal = chat as unknown as { _identity?: Identity };
  const previous = internal._identity;
  let releaseMetadata!: () => void;
  let metadataEntered!: () => void;
  let releaseIdentity!: () => void;
  let identityEntered!: () => void;
  const metadata = new Promise<void>((resolve) => {
    releaseMetadata = resolve;
  });
  const metadataWaiting = new Promise<void>((resolve) => {
    metadataEntered = resolve;
  });
  const identity = new Promise<void>((resolve) => {
    releaseIdentity = resolve;
  });
  const identityWaiting = new Promise<void>((resolve) => {
    identityEntered = resolve;
  });
  internal._identity = async ({ message }) => {
    if (message.id === "drain-barrier") return null;
    identityEntered();
    await identity;
    return null;
  };
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (new URL(String(input)).pathname !== "/api/v1/rooms.info") return original(input, init);
      if (new URL(String(input)).searchParams.get("roomId") === "drain-barrier-room")
        return original(input, init);
      metadataEntered();
      await metadata;
      return Response.json({ success: true, room: { _id: "room", t: "d" } });
    },
    original,
  );
  const pending = postChatWebhook(
    "rocketchat",
    JSON.stringify(
      rocketChatUpdate("drained-metadata", {
        tmid: undefined,
        text: "persist this request",
      }),
    ),
    { "content-type": "application/json" },
  );
  let stopped: Promise<void> | undefined;
  let queued: ReturnType<typeof postChatWebhook> | undefined;
  try {
    await metadataWaiting;
    queued = postChatWebhook(
      "rocketchat",
      JSON.stringify(
        rocketChatUpdate("drained-queued", {
          tmid: "drained-metadata",
          text: "and this correction",
        }),
      ),
      { "content-type": "application/json" },
    );
    // A delivery in an independent root is an observable admission barrier:
    // both requests above reach their adapter before shutdown begins.
    expect(
      (
        await postChatWebhook(
          "rocketchat",
          JSON.stringify(
            rocketChatUpdate("drain-barrier", {
              tmid: undefined,
              channel_id: "drain-barrier-room",
            }),
          ),
          { "content-type": "application/json" },
        )
      ).status,
    ).toBe(200);
    stopped = stopChatSdk();
    releaseMetadata();
    await identityWaiting;
    // HTTP ACK is not held behind identity processing, but shutdown must be.
    expect((await pending).status).toBe(200);
    releaseIdentity();
    expect((await queued).status).toBe(200);
    await stopped;
    expect(await drainBackground(5_000)).toBe(true);
    expect(await tasks("drained-metadata")).toHaveLength(1);
    const [task] = await tasks("drained-metadata");
    expect((await getTaskById(task!.id))?.mentionMessageId).toBe("drained-queued");
  } finally {
    releaseMetadata();
    releaseIdentity();
    await pending;
    await queued;
    await stopped;
    globalThis.fetch = original;
    internal._identity = previous;
    await startChatSdk();
    await stopChatRelayWatcher();
  }
});

test("room metadata has a deadline, no retry, and never exposes protected refusal bodies", async () => {
  const original = globalThis.fetch;
  let attempts = 0;
  let signal: AbortSignal | undefined;
  const before = harness.calls.length;
  const adapter = getChatInstance("rocketchat")!.getAdapter("rocketchat");
  const logger = (adapter as unknown as { logger: { debug: (...args: unknown[]) => void } }).logger;
  const debug = spyOn(logger, "debug");
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (new URL(String(input)).pathname !== "/api/v1/rooms.info") return original(input, init);
      attempts++;
      signal = init?.signal ?? undefined;
      if (!signal) throw new Error("Metadata request has no deadline");
      await new Promise((_, reject) => {
        signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
      });
      return Response.json({});
    },
    original,
  );
  try {
    expect(
      (await postRocketChatUpdate(rocketChatUpdate("metadata-timeout", { text: "plain ask" })))
        .status,
    ).toBe(503);
    expect(attempts).toBe(1);
    expect(signal?.aborted).toBe(true);
    globalThis.fetch = original;
    harness.respond = (path) =>
      path === "/api/v1/rooms.info"
        ? new Response("protected-platform-body", { status: 401 })
        : undefined;
    const response = await postRocketChatUpdate(
      rocketChatUpdate("protected-metadata", { text: "plain ask" }),
    );
    expect(response.status).toBe(503);
    expect(response.body).not.toContain("protected-platform-body");
    expect(debug.mock.calls.flat().join(" ")).not.toContain("protected-platform-body");
    await flushChatBuffers();
    expect(harness.calls).toHaveLength(before);
  } finally {
    globalThis.fetch = original;
    harness.respond = undefined;
    debug.mockRestore();
  }
});

test("an explicit mention survives a metadata timeout without unverified DM admission", async () => {
  const original = globalThis.fetch;
  let attempts = 0;
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (new URL(String(input)).pathname !== "/api/v1/rooms.info") return original(input, init);
      attempts++;
      const signal = init?.signal;
      if (!signal) throw new Error("Metadata request has no deadline");
      await new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
      return Response.json({});
    },
    original,
  );
  try {
    const response = await postRocketChatUpdate(
      rocketChatUpdate("mention-metadata-timeout", { tmid: undefined }),
    );
    expect(response.status).toBe(200);
    expect(attempts).toBe(1);
    await flushChatBuffers();
    expect(await tasks("mention-metadata-timeout")).toHaveLength(1);
  } finally {
    globalThis.fetch = original;
  }
});

test("an explicit mention still replies in its thread after ten ordinary messages exhaust the metadata quota", async () => {
  let lookups = 0;
  const before = harness.calls.length;
  harness.respond = (path) => {
    if (path !== "/api/v1/rooms.info") return;
    lookups++;
    return lookups <= 10
      ? Response.json({ success: true, room: { _id: "room", t: "c" } })
      : new Response("protected-quota-body", { status: 429 });
  };
  try {
    for (let index = 0; index < 10; index++) {
      expect(
        (
          await postRocketChatUpdate(
            rocketChatUpdate(`quota-plain-${index}`, {
              tmid: undefined,
              text: "ordinary channel chatter",
            }),
          )
        ).status,
      ).toBe(200);
    }
    expect(lookups).toBe(10);
    const response = await postRocketChatUpdate(
      rocketChatUpdate("quota-mention", { tmid: undefined }),
    );
    expect(response.status).toBe(200);
    expect(response.body).not.toContain("protected-quota-body");
    expect(lookups).toBe(11);
    expect(
      (
        await postRocketChatUpdate(
          rocketChatUpdate("quota-unverified-dm", {
            tmid: undefined,
            text: "plain DM ask",
            channel_name: "direct",
            room_type: "d",
          }),
        )
      ).status,
    ).toBe(503);
    await flushChatBuffers();
    for (let index = 0; index < 10; index++) {
      expect(await tasks(`quota-plain-${index}`)).toEqual([]);
    }
    expect(await tasks("quota-unverified-dm")).toEqual([]);
    const [task] = await tasks("quota-mention");
    expect(task).toBeDefined();
    await completeTask(task!.id, "Quota-safe result");
    await processPendingChatRelays();
    const posts = harness.calls
      .slice(before)
      .filter((call) => call.path === "/api/v1/chat.postMessage");
    expect(posts).toHaveLength(1);
    expect(posts[0]!.body).toMatchObject({ roomId: "room", tmid: "quota-mention" });
    expect(String(posts[0]!.body.text)).toContain("Quota-safe result");
  } finally {
    harness.respond = undefined;
  }
});

for (const failure of ["429", "500", "timeout"] as const) {
  test(`subscribed follow-up survives metadata ${failure} with worker continuity and threaded result`, async () => {
    const root = `subscribed-metadata-${failure}`;
    await postRocketChatUpdate(
      rocketChatUpdate(root, {
        tmid: undefined,
        text: `@swarm swarm#${worker.id} plan it`,
      }),
    );
    await flushChatBuffers();
    const [first] = await tasks(root);
    expect(first).toBeDefined();
    await completeTask(first!.id, "Which branch should I use?");
    await processPendingChatRelays();
    const chat = getChatInstance("rocketchat")!;
    expect(await chat.getState().isSubscribed(`rocketchat:room:${root}`)).toBe(true);
    const before = harness.calls.length;
    const original = globalThis.fetch;
    const dmFacts: boolean[] = [];
    const adapter = chat.getAdapter("rocketchat");
    const originalIsDM = adapter.isDM!.bind(adapter);
    const isDM = spyOn(adapter, "isDM").mockImplementation((threadId) => {
      const fact = originalIsDM(threadId);
      dmFacts.push(fact);
      return fact;
    });
    globalThis.fetch = Object.assign(
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        if (new URL(String(input)).pathname !== "/api/v1/rooms.info") return original(input, init);
        if (failure !== "timeout")
          return new Response("protected-body", { status: Number(failure) });
        const signal = init?.signal;
        if (!signal) throw new Error("Metadata request has no deadline");
        await new Promise((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
        return Response.json({});
      },
      original,
    );
    try {
      expect(
        (
          await postRocketChatUpdate(
            rocketChatUpdate(`${root}-reply`, {
              tmid: root,
              text: "Use the release branch",
            }),
          )
        ).status,
      ).toBe(200);
      await flushChatBuffers();
      const followUps = (await tasks(root)).filter((row) => row.id !== first!.id);
      expect(followUps).toHaveLength(1);
      expect(await getTaskById(followUps[0]!.id)).toMatchObject({
        agentId: worker.id,
        routingReason: "continuity",
        contextKey: chatSdkContextKey(`rocketchat:room:${root}`),
        mentionMessageId: `${root}-reply`,
        mentionChannelId: "rocketchat:room",
      });
      expect(dmFacts.length).toBeGreaterThan(0);
      expect(dmFacts.every((fact) => fact === false)).toBe(true);
      await completeTask(followUps[0]!.id, "Follow-up result");
      await processPendingChatRelays();
      const posts = harness.calls
        .slice(before)
        .filter((call) => call.path === "/api/v1/chat.postMessage");
      expect(posts).toHaveLength(1);
      expect(posts[0]!.body).toMatchObject({ roomId: "room", tmid: root });
      expect(String(posts[0]!.body.text)).toContain("Follow-up result");
    } finally {
      globalThis.fetch = original;
      isDM.mockRestore();
    }
  });
}

test("metadata failure requires the exact thread subscription, not a room or another root", async () => {
  const state = getChatInstance("rocketchat")!.getState();
  await state.subscribe("rocketchat:room");
  await state.subscribe("rocketchat:room:other-subscribed-root");
  harness.respond = (path) =>
    path === "/api/v1/rooms.info" ? new Response("protected-body", { status: 429 }) : undefined;
  const before = harness.calls.length;
  try {
    for (const tmid of [undefined, "unsubscribed-root"]) {
      expect(
        (
          await postRocketChatUpdate(
            rocketChatUpdate("unverified-subscription", {
              tmid,
              text: "plain ask",
              channel_name: "direct",
              room_type: "d",
            }),
          )
        ).status,
      ).toBe(503);
    }
    await flushChatBuffers();
    expect(await tasks("unverified-subscription")).toEqual([]);
    expect(await tasks("unsubscribed-root")).toEqual([]);
    expect(harness.calls).toHaveLength(before);
  } finally {
    harness.respond = undefined;
    await state.unsubscribe("rocketchat:room");
    await state.unsubscribe("rocketchat:room:other-subscribed-root");
  }
});

for (const replace of [false, true]) {
  test(`subscription lookup completing after ${replace ? "replacement" : "shutdown"} cannot admit stale follow-up`, async () => {
    const chat = getChatInstance("rocketchat")!;
    const root = `stale-subscription-${replace}`;
    await chat.getState().subscribe(`rocketchat:room:${root}`);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const waiting = new Promise<true>((resolve) => {
      entered = () => resolve(true);
    });
    const subscribed = spyOn(chat.getState(), "isSubscribed").mockImplementation(async () => {
      entered();
      await held;
      return true;
    });
    harness.respond = (path) =>
      path === "/api/v1/rooms.info" ? new Response("protected-body", { status: 429 }) : undefined;
    const before = harness.calls.length;
    const pending = postChatWebhook(
      "rocketchat",
      JSON.stringify(
        rocketChatUpdate(`${root}-reply`, {
          tmid: root,
          text: "plain follow-up",
        }),
      ),
      { "content-type": "application/json" },
    );
    try {
      expect(await Promise.race([waiting, pending.then(() => false)])).toBe(true);
      await stopChatSdk(25);
      if (replace) {
        await startChatSdk();
        await stopChatRelayWatcher();
      }
      release();
      expect((await pending).status).toBe(503);
      expect(await drainBackground(5_000)).toBe(true);
      await flushChatBuffers();
      expect(await tasks(root)).toEqual([]);
      expect(harness.calls).toHaveLength(before);
    } finally {
      release();
      await pending;
      subscribed.mockRestore();
      harness.respond = undefined;
      if (!getChatInstance("rocketchat")) {
        await startChatSdk();
        await stopChatRelayWatcher();
      }
    }
  });
}

test("subscription lookup failure refuses plain ingress without exposing state errors", async () => {
  const state = getChatInstance("rocketchat")!.getState();
  const subscribed = spyOn(state, "isSubscribed").mockRejectedValue(
    new Error("protected-state-error"),
  );
  harness.respond = (path) =>
    path === "/api/v1/rooms.info" ? new Response("protected-body", { status: 429 }) : undefined;
  const before = harness.calls.length;
  try {
    const response = await postRocketChatUpdate(
      rocketChatUpdate("subscription-refused", {
        tmid: "subscription-refused-root",
        text: "plain follow-up",
      }),
    );
    expect(response.status).toBe(503);
    expect(response.body).not.toContain("protected-state-error");
    await flushChatBuffers();
    expect(await tasks("subscription-refused-root")).toEqual([]);
    expect(harness.calls).toHaveLength(before);
  } finally {
    subscribed.mockRestore();
    harness.respond = undefined;
  }
});

for (const { failure, mentioned } of (
  ["401", "429", "500", "mismatch", "unknown", "refused", "malformed"] as const
).flatMap((failure) => [false, true].map((mentioned) => ({ failure, mentioned })))) {
  test(`room metadata ${failure}: ${mentioned ? "explicit mention survives" : "plain message is refused"} without DM fallback`, async () => {
    const before = harness.calls.length;
    const root = `metadata-${failure}-${mentioned}`;
    const adapter = getChatInstance("rocketchat")!.getAdapter("rocketchat");
    const dmFacts: boolean[] = [];
    const originalIsDM = adapter.isDM!.bind(adapter);
    const isDM = spyOn(adapter, "isDM").mockImplementation((threadId) => {
      const fact = originalIsDM(threadId);
      dmFacts.push(fact);
      return fact;
    });
    harness.respond = (path) => {
      if (path !== "/api/v1/rooms.info") return;
      if (failure === "401" || failure === "429" || failure === "500")
        return Response.json({}, { status: Number(failure) });
      if (failure === "malformed") return new Response("not JSON");
      return Response.json({
        success: failure !== "refused",
        room: {
          _id: failure === "mismatch" ? "different-room" : "room",
          t: failure === "unknown" ? "l" : "d",
        },
      });
    };
    try {
      const response = await postRocketChatUpdate(
        rocketChatUpdate(root, {
          tmid: undefined,
          text: mentioned ? "@swarm help" : "plain ask",
          channel_name: "direct",
          room_type: "d",
        }),
      );
      expect(response.status).toBe(mentioned ? 200 : 503);
      await flushChatBuffers();
      expect(await tasks(root)).toHaveLength(mentioned ? 1 : 0);
      if (mentioned) {
        expect(reactions(root)).toHaveLength(1);
        expect(dmFacts.length).toBeGreaterThan(0);
        expect(dmFacts.every((fact) => fact === false)).toBe(true);
        expect(
          harness.calls.slice(before).every((call) => call.path === "/api/v1/chat.react"),
        ).toBe(true);
      } else {
        expect(dmFacts).toEqual([]);
        expect(harness.calls).toHaveLength(before);
      }
    } finally {
      harness.respond = undefined;
      isDM.mockRestore();
    }
  });
}

test("blocked admission creates neither provisional reaction nor warning", async () => {
  const bundle = await loadBundleFixture("minimal");
  const { extension } = await installExtension({
    manifest: { ...bundle.manifest, name: "block-ack-admission" },
    files: {
      "hooks.ts": `import { block, type SwarmExtension } from "swarm-extension";
const extension: SwarmExtension = (api) => { api.on("pre.task.create", () => block("Denied")); };
export default extension;`,
    },
  });
  await enableExtension(extension.id);
  try {
    const before = harness.calls.length;
    await postRocketChatUpdate(rocketChatUpdate("blocked-ack"));
    await flushChatBuffers();
    expect(await tasks("thread-blocked-ack")).toEqual([]);
    expect(harness.calls.slice(before)).toEqual([]);
  } finally {
    await stopExtensionRuntime();
    await getDbClient().run("DELETE FROM extensions WHERE id = ?", [extension.id]);
  }
});

test("late reaction refusal cannot post an old thread warning through a replacement adapter", async () => {
  const originalAdapter = getChatInstance("rocketchat")!.getAdapter("rocketchat");
  let refuse!: () => void;
  const held = new Promise<void>((_, reject) => {
    refuse = () => reject(new Error("late refusal"));
  });
  const add = spyOn(originalAdapter, "addReaction").mockImplementation(async () => {
    await held;
  });
  const { flushAllChatBuffers } = await import("../integrations/chat-sdk/thread-buffer");
  try {
    await postRocketChatUpdate(rocketChatUpdate("old-server-request"));
    await flushAllChatBuffers();
    await stopChatSdk(300);
    await startChatSdk();
    await stopChatRelayWatcher();
    const replacement = getChatInstance("rocketchat")!.getAdapter("rocketchat");
    expect(replacement).not.toBe(originalAdapter);
    const post = spyOn(replacement, "postMessage");
    try {
      refuse();
      expect(await drainBackground(5_000)).toBe(true);
      expect(post).not.toHaveBeenCalled();
    } finally {
      post.mockRestore();
    }
  } finally {
    refuse();
    await drainBackground(5_000);
    add.mockRestore();
  }
});

test("warning delivery failure cannot fail or retry an admitted request", async () => {
  harness.respond = (path) =>
    path === "/api/v1/chat.react" || path === "/api/v1/chat.postMessage"
      ? Response.json({ error: "protected-warning" }, { status: 403 })
      : undefined;
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    await postRocketChatUpdate(rocketChatUpdate("failed-warning"));
    await flushChatBuffers();
    expect(await tasks("thread-failed-warning")).toHaveLength(1);
    expect(reactions("failed-warning")).toHaveLength(1);
    expect(
      harness.calls.filter(
        (call) =>
          call.path === "/api/v1/chat.postMessage" && call.body.tmid === "thread-failed-warning",
      ),
    ).toHaveLength(1);
    expect(warn.mock.calls.flat().join(" ")).not.toContain("protected-warning");
  } finally {
    harness.respond = undefined;
    warn.mockRestore();
  }
});

test("optional held warning cannot spend the pre-flush shutdown budget", async () => {
  const adapter = getChatInstance("rocketchat")!.getAdapter("rocketchat");
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const add = spyOn(adapter, "addReaction").mockRejectedValue(new Error("refused"));
  const post = spyOn(adapter, "postMessage").mockImplementation(async () => {
    await held;
    throw new Error("warning refused");
  });
  const { flushAllChatBuffers } = await import("../integrations/chat-sdk/thread-buffer");
  let observedDrain: Promise<boolean> | undefined;
  try {
    await postRocketChatUpdate(rocketChatUpdate("shutdown-warning"));
    await flushAllChatBuffers();
    // Do not use the harness drain while intentionally holding optional work.
    const { postChatWebhook } = await import("./chat-sdk-harness");
    await postChatWebhook("rocketchat", JSON.stringify(rocketChatUpdate("shutdown-buffered")), {
      "content-type": "application/json",
    });
    observedDrain = drainBackground(10_000);
    const stoppedAt = Date.now();
    await stopChatSdk(300);
    expect(await tasks("thread-shutdown-buffered")).toHaveLength(1);
    expect(Date.now() - stoppedAt).toBeLessThan(200);
  } finally {
    release();
    await drainBackground(5_000);
    await observedDrain;
    add.mockRestore();
    post.mockRestore();
    await startChatSdk();
    await stopChatRelayWatcher();
  }
});

for (const failure of ["403", "refused", "malformed"] as const) {
  test(`${failure}: admission continues and a single safe warning follows one setter attempt`, async () => {
    const messageId = `ack-${failure}`;
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    harness.respond = (path, body) => {
      if (path !== "/api/v1/chat.react" || body.messageId !== messageId) return;
      if (failure === "403") return Response.json({ error: "protected-content" }, { status: 403 });
      return failure === "malformed"
        ? new Response("protected-content")
        : Response.json({ success: false });
    };
    try {
      await postRocketChatUpdate(rocketChatUpdate(messageId));
      await flushChatBuffers();
      expect(await tasks(`thread-${messageId}`)).toHaveLength(1);
      expect(reactions(messageId)).toHaveLength(1);
      expect(
        harness.calls
          .filter(
            (call) =>
              call.path === "/api/v1/chat.postMessage" && call.body.tmid === `thread-${messageId}`,
          )
          .map((call) => call.body.text),
      ).toEqual(["Could not confirm the reaction. Your request was accepted."]);
      expect(warn.mock.calls.flat().join(" ")).not.toContain("protected-content");
    } finally {
      harness.respond = undefined;
      warn.mockRestore();
    }
  });
}

test("held acknowledgement never blocks intake or another thread's result relay", async () => {
  const adapter = getChatInstance("rocketchat")!.getAdapter("rocketchat");
  const original = adapter.addReaction.bind(adapter);
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const add = spyOn(adapter, "addReaction").mockImplementation(async (...args) => {
    if (args[1] === "held-ack") await held;
    await original(...args);
  });
  try {
    await postRocketChatUpdate(rocketChatUpdate("relay-control"));
    await flushChatBuffers();
    const [control] = await tasks("thread-relay-control");
    await postRocketChatUpdate(rocketChatUpdate("held-ack"));
    const { flushAllChatBuffers } = await import("../integrations/chat-sdk/thread-buffer");
    await Promise.race([
      flushAllChatBuffers(),
      Bun.sleep(200).then(() => {
        throw new Error("Admission waited on reaction");
      }),
    ]);
    expect(await tasks("thread-held-ack")).toHaveLength(1);
    await completeTask(control!.id, "Other thread result");
    await processPendingChatRelays();
    expect(
      harness.calls.some((call) => String(call.body.text).includes("Other thread result")),
    ).toBe(true);
  } finally {
    release();
    await drainBackground(5_000);
    add.mockRestore();
  }
});

test("a large batch has constant reaction work; overlapping threads cannot create an unbounded reaction queue", async () => {
  const adapter = getChatInstance("rocketchat")!.getAdapter("rocketchat");
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const add = spyOn(adapter, "addReaction").mockImplementation(async () => {
    await held;
  });
  const { flushAllChatBuffers } = await import("../integrations/chat-sdk/thread-buffer");
  try {
    for (let i = 0; i < 100; i++)
      await postRocketChatUpdate(rocketChatUpdate(`flood-${i}`, { tmid: "flood" }));
    await flushAllChatBuffers();
    expect(await tasks("flood")).toHaveLength(1);
    expect(add).toHaveBeenCalledTimes(1);
    // Invoke the real flush path directly to avoid the harness background drain
    // waiting for deliberately held platform calls.
    const { flushChatThread } = await import("../integrations/chat-sdk/inbound");
    for (let i = 0; i < 12; i++)
      await flushChatThread(
        `rocketchat:room:limit-${i}`,
        [
          {
            messageId: `limit-${i}`,
            channelId: "rocketchat:room",
            text: "@swarm work",
            userId: "rc-human",
            botMentioned: true,
            isDirectMessage: false,
            addressed: "mention",
            attachments: [],
            facts: { from: "Tester", replyToBot: false },
          },
        ],
        false,
      );
    expect(add.mock.calls.length).toBeLessThanOrEqual(4);
  } finally {
    release();
    await drainBackground(5_000);
    add.mockRestore();
  }
});
