import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { closeDb, completeTask, createAgent, getDbClient, initDb } from "../be/db";
import { installExtension } from "../be/extensions/db";
import { enableExtension, stopExtensionRuntime } from "../extensions/lifecycle";
import { drainBackground } from "../integrations/chat-sdk/background";
import { processPendingChatRelays, stopChatRelayWatcher } from "../integrations/chat-sdk/relay";
import { getChatInstance, startChatSdk, stopChatSdk } from "../integrations/chat-sdk/runtime";
import { chatSdkContextKey } from "../tasks/context-key";
import {
  flushChatBuffers,
  postRocketChatUpdate,
  type RocketChatHarness,
  rocketChatUpdate,
  startRocketChatHarness,
} from "./chat-sdk-harness";
import { loadBundleFixture } from "./fixtures/extensions/load";

const DB = "./test-chat-sdk-reactions.sqlite";
let harness: RocketChatHarness;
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
  await createAgent({ name: "AckLead", isLead: true, status: "idle" });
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
  expect((await postRocketChatUpdate(rocketChatUpdate("wrong", { token: "wrong" }))).status).toBe(
    401,
  );
  await postRocketChatUpdate(rocketChatUpdate("self", { user_id: "rc-bot" }));
  await flushChatBuffers();
  expect(harness.calls.slice(before)).toEqual([]);
  expect(await tasks("thread-wrong")).toEqual([]);
});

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
