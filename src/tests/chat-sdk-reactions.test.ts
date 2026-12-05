import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { unlink } from "node:fs/promises";
import {
  closeDb,
  completeTask,
  createAgent,
  createWorkflow,
  getDbClient,
  initDb,
  startTask,
  upsertKv,
} from "../be/db";
import { installExtension } from "../be/extensions/db";
import { enableExtension, stopExtensionRuntime } from "../extensions/lifecycle";
import { drainBackground } from "../integrations/chat-sdk/background";
import { processPendingChatRelays, stopChatRelayWatcher } from "../integrations/chat-sdk/relay";
import { getChatInstance, startChatSdk, stopChatSdk } from "../integrations/chat-sdk/runtime";
import { chatSdkContextKey } from "../tasks/context-key";
import { getExecutorRegistry } from "../workflows";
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

test("one admitted batch acknowledges only its newest message; delivered results never change it", async () => {
  const tmid = "ack-only";
  await postRocketChatUpdate(rocketChatUpdate("ack-first", { tmid }));
  await postRocketChatUpdate(rocketChatUpdate("ack-last", { tmid }));
  expect(reactions("ack-last")).toEqual([]);
  await flushChatBuffers();
  expect(reactions("ack-first")).toEqual([]);
  expect(reactions("ack-last")).toEqual([
    { messageId: "ack-last", emoji: "eyes", shouldReact: true },
  ]);
  const [task] = await tasks(tmid);
  expect(task).toBeDefined();
  await completeTask(task!.id, "Synthetic result");
  await processPendingChatRelays();
  expect(reactions("ack-last")).toHaveLength(1);
});

test("plain subscribed !now acknowledges with zap and creates independent work", async () => {
  const tmid = "ack-now";
  await postRocketChatUpdate(rocketChatUpdate("now-owner", { tmid }));
  await flushChatBuffers();
  await postRocketChatUpdate(rocketChatUpdate("now-second", { tmid, text: "!now second" }));
  expect(await drainBackground(5_000)).toBe(true);
  expect(await tasks(tmid)).toHaveLength(2);
  expect(reactions("now-second")).toEqual([
    { messageId: "now-second", emoji: "zap", shouldReact: true },
  ]);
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

test("accepted steering keeps text acknowledgement and adds only an eyes receipt", async () => {
  const tmid = "steering-receipt";
  await postRocketChatUpdate(rocketChatUpdate("steering-owner", { tmid }));
  await flushChatBuffers();
  const [task] = await tasks(tmid);
  await startTask(task!.id);
  await postRocketChatUpdate(rocketChatUpdate("steering-new", { tmid }));
  expect(await drainBackground(5_000)).toBe(true);
  expect(await tasks(tmid)).toHaveLength(1);
  expect(reactions("steering-new")).toEqual([
    { messageId: "steering-new", emoji: "eyes", shouldReact: true },
  ]);
  expect(
    harness.calls.some(
      (call) => call.path === "/api/v1/chat.postMessage" && call.body.tmid === tmid,
    ),
  ).toBe(true);
});

for (const enabled of [true, false]) {
  test(`workflow admission (${enabled}) controls the persistent receipt`, async () => {
    const messageId = `workflow-ack-${enabled}`;
    const workflow = await createWorkflow({ name: messageId, definition: { nodes: [] }, enabled });
    await upsertKv({
      namespace: "integrations:chat:channels",
      key: `rocketchat:workflow-${enabled}`,
      value: { workflowId: workflow.id },
      valueType: "json",
    });
    await postRocketChatUpdate(rocketChatUpdate(messageId, { channel_id: `workflow-${enabled}` }));
    await flushChatBuffers();
    expect(reactions(messageId)).toEqual(
      enabled ? [{ messageId, emoji: "eyes", shouldReact: true }] : [],
    );
  });
}

test("an admitted workflow that fails during execution still gets its acceptance receipt", async () => {
  const workflow = await createWorkflow({
    name: "runtime-failure-receipt",
    definition: { nodes: [{ id: "bad-node", type: "unknown-receipt-executor", config: {} }] },
  });
  await upsertKv({
    namespace: "integrations:chat:channels",
    key: "rocketchat:runtime-failure",
    value: { workflowId: workflow.id },
    valueType: "json",
  });
  await postRocketChatUpdate(
    rocketChatUpdate("runtime-failure", { channel_id: "runtime-failure" }),
  );
  await flushChatBuffers();
  expect(reactions("runtime-failure")).toEqual([
    { messageId: "runtime-failure", emoji: "eyes", shouldReact: true },
  ]);
});

test("workflow setup rejection, including reused failure records, gets no receipt", async () => {
  const workflow = await createWorkflow({
    name: "missing-setup-receipt",
    definition: { nodes: [] },
    requiredParams: ["MISSING_PARAM"],
  });
  await upsertKv({
    namespace: "integrations:chat:channels",
    key: "rocketchat:missing-setup",
    value: { workflowId: workflow.id },
    valueType: "json",
  });
  for (const messageId of ["missing-setup-one", "missing-setup-two"]) {
    await postRocketChatUpdate(rocketChatUpdate(messageId, { channel_id: "missing-setup" }));
    await flushChatBuffers();
    expect(reactions(messageId)).toEqual([]);
  }
  const runs = await getDbClient().query<{ status: string }>(
    "SELECT status FROM workflow_runs WHERE workflowId = ?",
    [workflow.id],
  );
  expect(runs).toEqual([{ status: "failed" }]);
});

test("workflow receipt arrives after admission while the first instant node is still running", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const executor = getExecutorRegistry().get("property-match");
  const run = spyOn(executor, "run").mockImplementation(async () => {
    entered();
    await held;
    return { status: "success", output: {} };
  });
  const workflow = await createWorkflow({
    name: "slow-instant-receipt",
    definition: { nodes: [{ id: "held", type: "property-match", config: {} }] },
  });
  await upsertKv({
    namespace: "integrations:chat:channels",
    key: "rocketchat:slow-instant",
    value: { workflowId: workflow.id },
    valueType: "json",
  });
  const { flushAllChatBuffers } = await import("../integrations/chat-sdk/thread-buffer");
  await postRocketChatUpdate(rocketChatUpdate("slow-instant", { channel_id: "slow-instant" }));
  const flush = flushAllChatBuffers();
  try {
    await started;
    const rows = await getDbClient().query<{ status: string }>(
      "SELECT status FROM workflow_runs WHERE workflowId = ?",
      [workflow.id],
    );
    expect(rows).toEqual([{ status: "running" }]);
    const deadline = Date.now() + 300;
    while (reactions("slow-instant").length === 0 && Date.now() < deadline) await Bun.sleep(5);
    expect(reactions("slow-instant")).toEqual([
      { messageId: "slow-instant", emoji: "eyes", shouldReact: true },
    ]);
  } finally {
    release();
    await flush;
    // Detached execution owns its own walk; let it settle before restoring the
    // executor or allowing the suite to close its database.
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      const row = await getDbClient().get<{ status: string }>(
        "SELECT status FROM workflow_runs WHERE workflowId = ?",
        [workflow.id],
      );
      if (row?.status !== "running") break;
      await Bun.sleep(5);
    }
    await drainBackground(5_000);
    run.mockRestore();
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

test("hook-modified broadcast options need no lifecycle metadata or aggregate", async () => {
  const first = await createAgent({ name: "ReceiptWorkerOne", isLead: false, status: "idle" });
  const second = await createAgent({ name: "ReceiptWorkerTwo", isLead: false, status: "idle" });
  const bundle = await loadBundleFixture("minimal");
  const { extension } = await installExtension({
    manifest: { ...bundle.manifest, name: "modify-receipt-options" },
    files: {
      "hooks.ts": `import { modify, type SwarmExtension } from "swarm-extension";
const extension: SwarmExtension = (api) => { api.on("pre.task.create", () => modify({ tags: ["ops"], taskType: "ops" })); };
export default extension;`,
    },
  });
  await enableExtension(extension.id);
  try {
    await postRocketChatUpdate(
      rocketChatUpdate("broadcast-receipt", {
        text: `@swarm swarm#${first.id} swarm#${second.id} work`,
      }),
    );
    await flushChatBuffers();
    const rows = await tasks("thread-broadcast-receipt");
    expect(rows).toHaveLength(2);
    expect(reactions("broadcast-receipt")).toEqual([
      { messageId: "broadcast-receipt", emoji: "eyes", shouldReact: true },
    ]);
    for (const task of rows) await completeTask(task.id, "Result");
    await processPendingChatRelays();
    expect(reactions("broadcast-receipt")).toHaveLength(1);
  } finally {
    await stopExtensionRuntime();
    await getDbClient().run("DELETE FROM extensions WHERE id = ?", [extension.id]);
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
