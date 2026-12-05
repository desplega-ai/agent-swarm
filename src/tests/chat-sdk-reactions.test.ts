import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { unlink } from "node:fs/promises";
import {
  cancelTask,
  closeDb,
  completeTask,
  createAgent,
  createTaskExtended,
  createWorkflow,
  createWorkflowRun,
  failTask,
  getDbClient,
  getTaskById,
  initDb,
  startTask,
  supersedeTask,
  upsertKv,
} from "../be/db";
import { installExtension } from "../be/extensions/db";
import { enableExtension, stopExtensionRuntime } from "../extensions/lifecycle";
import * as chatAttachments from "../integrations/chat-sdk/attachments";
import {
  CHAT_CHANNEL_SETTINGS_NAMESPACE,
  clearChatMessageReactions,
  setChatMessageReaction,
  warnChatReactionFailure,
} from "../integrations/chat-sdk/reactions";
import { processPendingChatRelays, stopChatRelayWatcher } from "../integrations/chat-sdk/relay";
import { CHAT_CHANNELS_NAMESPACE } from "../integrations/chat-sdk/router";
import { getChatInstance, startChatSdk, stopChatSdk } from "../integrations/chat-sdk/runtime";
import { SqliteChatState } from "../integrations/chat-sdk/state";
import { chatSdkContextKey } from "../tasks/context-key";
import {
  flushChatBuffers,
  postRocketChatUpdate,
  type RocketChatHarness,
  rocketChatUpdate,
  startRocketChatHarness,
} from "./chat-sdk-harness";
import { loadBundleFixture } from "./fixtures/extensions/load";

const DB_PATH = "./test-chat-sdk-reactions.sqlite";
let harness: RocketChatHarness;
let leadId: string;

async function removeDbFiles() {
  for (const suffix of ["", "-wal", "-shm"]) await unlink(`${DB_PATH}${suffix}`).catch(() => {});
}

async function tasksIn(threadId: string) {
  return getDbClient().query<{ id: string; agentId: string }>(
    "SELECT id, agentId FROM agent_tasks WHERE source = 'chat' AND contextKey = ?",
    [chatSdkContextKey(threadId)],
  );
}

function settersOn(messageId: string) {
  return harness.calls
    .filter((call) => call.path === "/api/v1/chat.react" && call.body.messageId === messageId)
    .map((call) => call.body);
}

beforeAll(async () => {
  await removeDbFiles();
  initDb(DB_PATH);
  leadId = (await createAgent({ name: "ReactionLead", isLead: true, status: "idle" })).id;
  harness = await startRocketChatHarness();
  await stopChatRelayWatcher();
});

afterAll(async () => {
  await harness?.stop();
  closeDb();
  await removeDbFiles();
});

describe("Rocket.Chat lifecycle through the shared Chat SDK", () => {
  test("a subscribed plain !now follow-up gets zap without a dependency", async () => {
    const tmid = "plain-now-review";
    await postRocketChatUpdate(rocketChatUpdate("plain-now-owner", { tmid }));
    await flushChatBuffers();
    await postRocketChatUpdate(rocketChatUpdate("plain-now-second", { tmid, text: "!now second" }));
    const tasks = await tasksIn(`rocketchat:room:${tmid}`);
    expect(tasks).toHaveLength(2);
    const second = await getTaskById(tasks[1]!.id);
    expect(second?.dependsOn ?? []).toEqual([]);
    expect(settersOn("plain-now-second").filter((call) => call.shouldReact === true)).toEqual([
      { messageId: "plain-now-second", emoji: "zap", shouldReact: true },
    ]);
  });

  test("a slow !now reaction cannot let the timer claim a dependent batch", async () => {
    const tmid = "slow-now-review";
    await postRocketChatUpdate(rocketChatUpdate("slow-now-owner", { tmid }));
    await flushChatBuffers();
    const adapter = getChatInstance("rocketchat")!.getAdapter("rocketchat");
    const original = adapter.addReaction.bind(adapter);
    const add = spyOn(adapter, "addReaction").mockImplementation(async (...args) => {
      if (args[1] === "slow-now-second") await Bun.sleep(125);
      await original(...args);
    });
    process.env.CHAT_SDK_BUFFER_MS = "20";
    try {
      await postRocketChatUpdate(
        rocketChatUpdate("slow-now-second", { tmid, text: "@swarm !now second" }),
      );
      await flushChatBuffers();
      const tasks = await tasksIn(`rocketchat:room:${tmid}`);
      expect(tasks).toHaveLength(2);
      expect((await getTaskById(tasks[1]!.id))?.dependsOn ?? []).toEqual([]);
    } finally {
      add.mockRestore();
      process.env.CHAT_SDK_BUFFER_MS = "60000";
    }
  });

  test("a blocked replayed original ask keeps its running lifecycle reaction", async () => {
    const messageId = "blocked-edit-review";
    await postRocketChatUpdate(rocketChatUpdate(messageId));
    await flushChatBuffers();
    const [task] = await tasksIn(`rocketchat:room:thread-${messageId}`);
    await startTask(task!.id);
    await new SqliteChatState().delete(`dedupe:rocketchat:${messageId}`);
    const bundle = await loadBundleFixture("steering-policy");
    const { extension } = await installExtension({ ...bundle, config: { action: "block" } });
    await enableExtension(extension.id);
    const before = settersOn(messageId).slice();
    try {
      await postRocketChatUpdate(rocketChatUpdate(messageId, { text: "@swarm blocked edit" }));
      expect((await getTaskById(task!.id))?.status).toBe("in_progress");
      expect(settersOn(messageId)).toEqual(before);
      expect(harness.reactions.get(messageId)?.get("eyes")?.has("swarm")).toBe(true);
      await postRocketChatUpdate(
        rocketChatUpdate("blocked-edit-new", { tmid: `thread-${messageId}` }),
      );
      expect(settersOn("blocked-edit-new").at(-1)).toEqual({
        messageId: "blocked-edit-new",
        emoji: "-1",
        shouldReact: true,
      });
    } finally {
      await stopExtensionRuntime();
      await getDbClient().run("DELETE FROM extensions WHERE id = ?", [extension.id]);
    }
  });

  for (const admission of ["accepted", "skipped", "disabled", "cooldown"] as const) {
    for (const failure of ["acceptance", "cleanup"] as const) {
      test(`workflow ${admission} with uncertain ${failure} warns only after admission`, async () => {
        const messageId = `workflow-${admission}-${failure}`;
        const channelId = `room-${messageId}`;
        const workflow = await createWorkflow({
          name: messageId,
          definition: { nodes: [] },
          enabled: admission !== "disabled",
          triggers:
            admission === "skipped"
              ? [{ type: "webhook", filter: { headers: { "x-required": "yes" } } }]
              : [],
          cooldown: admission === "cooldown" ? { hours: 1 } : undefined,
        });
        if (admission === "cooldown") {
          await createWorkflowRun({ id: crypto.randomUUID(), workflowId: workflow.id });
        }
        await upsertKv({
          namespace: CHAT_CHANNELS_NAMESPACE,
          key: `rocketchat:${channelId}`,
          value: { workflowId: workflow.id },
          valueType: "json",
        });
        harness.respond = (path, body) =>
          failure === "acceptance" &&
          path === "/api/v1/chat.react" &&
          body.messageId === messageId &&
          body.shouldReact === true
            ? Response.json({ success: false })
            : undefined;
        try {
          const update = rocketChatUpdate(messageId, { channel_id: channelId });
          await postRocketChatUpdate(update);
          if (failure === "cleanup") {
            expect(harness.reactions.get(messageId)?.get("eyes")?.has("swarm")).toBe(true);
            harness.respond = (path, body) =>
              path === "/api/v1/chat.react" && body.messageId === messageId
                ? Response.json({ success: false })
                : undefined;
          }
          const beforeFlush = settersOn(messageId).length;
          await flushChatBuffers();
          if (failure === "cleanup") {
            expect(settersOn(messageId).slice(beforeFlush)).toEqual([
              { messageId, emoji: "eyes", shouldReact: false },
            ]);
          }
          const posts = harness.calls.filter(
            (call) =>
              call.path === "/api/v1/chat.postMessage" && call.body.tmid === `thread-${messageId}`,
          );
          expect(posts.map((call) => call.body.text)).toEqual(
            admission === "accepted"
              ? ["Could not clear the reaction. Your workflow request was accepted."]
              : [],
          );
          const runs = await getDbClient().query<{ status: string }>(
            "SELECT status FROM workflow_runs WHERE workflowId = ?",
            [workflow.id],
          );
          expect(runs).toHaveLength(
            admission === "cooldown" ? 2 : admission === "accepted" ? 1 : 0,
          );
          if (admission === "cooldown")
            expect(runs.some((run) => run.status === "skipped")).toBe(true);
          const attempts = settersOn(messageId).length;
          await postRocketChatUpdate(update);
          await flushChatBuffers();
          expect(settersOn(messageId)).toHaveLength(attempts);
        } finally {
          harness.respond = undefined;
        }
      });
    }
  }

  test("a mention creates a task and accepts the exact incoming message by default", async () => {
    const messageId = "acceptance";
    expect((await postRocketChatUpdate(rocketChatUpdate(messageId))).status).toBe(200);
    await flushChatBuffers();
    const tasks = await tasksIn(`rocketchat:room:thread-${messageId}`);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]!.agentId).toBe(leadId);
    expect((await getTaskById(tasks[0]!.id))?.mentionMessageId).toBe(messageId);
    expect(settersOn(messageId)).toContainEqual({ messageId, emoji: "eyes", shouldReact: true });
  });

  test("wrong webhook token and self messages create no task, reaction or warning", async () => {
    const callsBefore = harness.calls.length;
    expect(
      (await postRocketChatUpdate(rocketChatUpdate("wrong-token", { token: "wrong" }))).status,
    ).toBe(401);
    expect(
      (await postRocketChatUpdate(rocketChatUpdate("self", { user_id: "rc-bot" }))).status,
    ).toBe(200);
    await flushChatBuffers();
    expect(await tasksIn("rocketchat:room:thread-wrong-token")).toEqual([]);
    expect(await tasksIn("rocketchat:room:thread-self")).toEqual([]);
    expect(harness.calls.slice(callsBefore)).toEqual([]);
  });

  for (const [status, emoji] of [
    ["completed", "+1"],
    ["failed", "-1"],
    ["cancelled", "-1"],
  ] as const) {
    test(`${status} delivery replaces the bot's lifecycle reaction, not a person's`, async () => {
      const messageId = `terminal-${status}`;
      harness.reactions.set(
        messageId,
        new Map([
          ["eyes", new Set(["tester"])],
          ["heart", new Set(["swarm"])],
        ]),
      );
      await postRocketChatUpdate(rocketChatUpdate(messageId));
      await flushChatBuffers();
      const [task] = await tasksIn(`rocketchat:room:thread-${messageId}`);
      await startTask(task!.id);
      if (status === "completed") await completeTask(task!.id, "Synthetic result.");
      else if (status === "failed") await failTask(task!.id, "Synthetic failure.");
      else await cancelTask(task!.id);
      await processPendingChatRelays();
      const buckets = harness.reactions.get(messageId)!;
      expect([...buckets.get("eyes")!]).toEqual(["tester"]);
      expect([...buckets.get(emoji)!]).toEqual(["swarm"]);
      expect([...buckets.get("heart")!]).toEqual(["swarm"]);
      const posts = () => harness.calls.filter((call) => call.path === "/api/v1/chat.postMessage");
      const count = posts().length;
      expect(count).toBeGreaterThan(0);
      await processPendingChatRelays();
      expect(posts()).toHaveLength(count);
    });
  }

  test("buffer cleanup keeps only the newest message's bot reaction", async () => {
    const tmid = "buffer-root";
    await postRocketChatUpdate(rocketChatUpdate("buffer-first", { tmid }));
    await postRocketChatUpdate(rocketChatUpdate("buffer-last", { tmid }));
    await flushChatBuffers();
    const tasks = await tasksIn(`rocketchat:room:${tmid}`);
    expect(tasks).toHaveLength(1);
    expect((await getTaskById(tasks[0]!.id))?.mentionMessageId).toBe("buffer-last");
    expect(harness.reactions.get("buffer-first")?.get("eyes")?.has("swarm")).toBe(false);
    expect(harness.reactions.get("buffer-last")?.get("eyes")?.has("swarm")).toBe(true);
    expect(settersOn("buffer-last").filter((body) => body.shouldReact === true)).toHaveLength(1);
  });

  test("!now and steering use the existing events, with opt-in text acknowledgements", async () => {
    const tmid = "steering-root";
    await postRocketChatUpdate(rocketChatUpdate("now", { tmid, text: "@swarm !now ship it" }));
    expect(settersOn("now")).toContainEqual({ messageId: "now", emoji: "zap", shouldReact: true });
    const [task] = await tasksIn(`rocketchat:room:${tmid}`);
    await startTask(task!.id);
    const postCount = () =>
      harness.calls.filter((call) => call.path === "/api/v1/chat.postMessage").length;
    const before = postCount();
    await postRocketChatUpdate(rocketChatUpdate("steer", { tmid, text: "@swarm include tests" }));
    expect(settersOn("steer")).toContainEqual({
      messageId: "steer",
      emoji: "writing_hand",
      shouldReact: true,
    });
    expect(postCount()).toBe(before);
    expect(await tasksIn(`rocketchat:room:${tmid}`)).toHaveLength(1);
    const rows = await getDbClient().query<{ body: string }>(
      "SELECT body FROM task_steering_messages WHERE task_id = ?",
      [task!.id],
    );
    expect(rows.map((row) => row.body)).toEqual(["include tests"]);
    await upsertKv({
      namespace: CHAT_CHANNEL_SETTINGS_NAMESPACE,
      key: "rocketchat:room",
      value: { textAcks: true },
      valueType: "json",
    });
    try {
      await postRocketChatUpdate(rocketChatUpdate("steer-text", { tmid, text: "@swarm and docs" }));
      expect(postCount()).toBe(before + 1);
    } finally {
      await upsertKv({
        namespace: CHAT_CHANNEL_SETTINGS_NAMESPACE,
        key: "rocketchat:room",
        value: {},
        valueType: "json",
      });
    }
  });

  for (const status of ["completed", "failed"] as const) {
    test(`replaying an edited original ask cannot steer over its ${status} lifecycle anchor`, async () => {
      const messageId = `edited-ask-${status}`;
      const tmid = `thread-${messageId}`;
      await postRocketChatUpdate(rocketChatUpdate(messageId));
      await flushChatBuffers();
      const [task] = await tasksIn(`rocketchat:room:${tmid}`);
      await startTask(task!.id);
      // Equivalent to the SDK's ten-minute dedupe entry expiring before a
      // Run On Edits webhook re-delivers the original platform message ID.
      await new SqliteChatState().delete(`dedupe:rocketchat:${messageId}`);
      const before = settersOn(messageId).slice();
      await postRocketChatUpdate(rocketChatUpdate(messageId, { text: "@swarm edited correction" }));
      expect(
        await getDbClient().query("SELECT body FROM task_steering_messages WHERE task_id = ?", [
          task!.id,
        ]),
      ).toHaveLength(1);
      expect(settersOn(messageId)).toEqual(before);
      if (status === "completed") await completeTask(task!.id, "Edited request completed.");
      else await failTask(task!.id, "Edited request failed.");
      await processPendingChatRelays();
      const emoji = status === "completed" ? "+1" : "-1";
      expect(harness.reactions.get(messageId)?.get(emoji)?.has("swarm")).toBe(true);
      expect(harness.reactions.get(messageId)?.get("writing_hand")?.has("swarm") ?? false).toBe(
        false,
      );
    });

    test(`a delayed steering write cannot overwrite the ${status} ask's terminal reaction`, async () => {
      const tmid = `steering-terminal-${status}`;
      const askId = `${tmid}-ask`;
      const steerId = `${tmid}-steer`;
      const terminalEmoji = status === "completed" ? "+1" : "-1";
      await postRocketChatUpdate(rocketChatUpdate(askId, { tmid }));
      await flushChatBuffers();
      const [task] = await tasksIn(`rocketchat:room:${tmid}`);
      expect((await getTaskById(task!.id))?.mentionMessageId).toBe(askId);
      await startTask(task!.id);

      const adapter = getChatInstance("rocketchat")!.getAdapter("rocketchat");
      const original = adapter.removeReaction.bind(adapter);
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let entered!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      // Pause precisely before the steering transition removes the terminal
      // emoji named in the review. The destination must remain the steer ID.
      let paused = false;
      const remove = spyOn(adapter, "removeReaction").mockImplementation(
        async (thread, id, emoji) => {
          if (
            !paused &&
            (id === steerId || id === askId) &&
            emoji === (status === "completed" ? "thumbs_up" : "thumbs_down")
          ) {
            paused = true;
            entered();
            await held;
          }
          await original(thread, id, emoji);
        },
      );
      const pendingSteer = postRocketChatUpdate(rocketChatUpdate(steerId, { tmid }));
      try {
        await started;
        if (status === "completed") await completeTask(task!.id, "Result while steering is held.");
        else await failTask(task!.id, "Failure while steering is held.");
        await processPendingChatRelays();
        expect(harness.reactions.get(askId)?.get(terminalEmoji)?.has("swarm")).toBe(true);
        const askCalls = settersOn(askId).slice();
        release();
        await pendingSteer;
        expect(settersOn(askId)).toEqual(askCalls);
        expect(harness.reactions.get(askId)?.get(terminalEmoji)?.has("swarm")).toBe(true);
        expect(harness.reactions.get(askId)?.get("writing_hand")?.has("swarm") ?? false).toBe(
          false,
        );
        expect(harness.reactions.get(steerId)?.get("writing_hand")?.has("swarm")).toBe(true);
        expect((await getTaskById(task!.id))?.mentionMessageId).toBe(askId);
      } finally {
        release();
        await pendingSteer;
        remove.mockRestore();
      }
    });
  }

  test("workflow dispatch without a task relay clears provisional acceptance", async () => {
    await upsertKv({
      namespace: CHAT_CHANNELS_NAMESPACE,
      key: "rocketchat:workflow-room",
      value: { workflowId: "missing-workflow" },
      valueType: "json",
    });
    await postRocketChatUpdate(rocketChatUpdate("workflow", { channel_id: "workflow-room" }));
    await flushChatBuffers();
    expect(await tasksIn("rocketchat:workflow-room:thread-workflow")).toEqual([]);
    expect(harness.reactions.get("workflow")?.get("eyes")?.has("swarm")).toBe(false);
  });

  test("cleanup removes only known lifecycle emoji belonging to the bot", async () => {
    const messageId = "cleanup";
    harness.reactions.set(
      messageId,
      new Map([
        ["zap", new Set(["swarm", "tester"])],
        ["heart", new Set(["swarm"])],
      ]),
    );
    await clearChatMessageReactions("rocketchat", "rocketchat:room", [messageId]);
    expect([...harness.reactions.get(messageId)!.get("zap")!]).toEqual(["tester"]);
    expect([...harness.reactions.get(messageId)!.get("heart")!]).toEqual(["swarm"]);
  });

  test("every event resolves to a Rocket.Chat shortcode without changing generic setters", async () => {
    for (const [event, emoji] of [
      ["accepted", "eyes"],
      ["buffered", "eyes"],
      ["now", "zap"],
      ["steered", "writing_hand"],
      ["completed", "+1"],
      ["failed", "-1"],
    ] as const) {
      const messageId = `event-${event}`;
      await setChatMessageReaction("rocketchat", "rocketchat:room", messageId, event);
      expect(settersOn(messageId).filter((body) => body.shouldReact === true)).toEqual([
        { messageId, emoji, shouldReact: true },
      ]);
    }
    const adapter = getChatInstance("rocketchat")!.getAdapter("rocketchat");
    await adapter.addReaction("rocketchat:room", "generic", "heart");
    expect(settersOn("generic")).toEqual([
      { messageId: "generic", emoji: "heart", shouldReact: true },
    ]);
  });

  test("direct worker and broadcast reuse message anchors; delegation creates no acceptance", async () => {
    const worker = await createAgent({ name: "ReactionWorker", isLead: false, status: "idle" });
    const secondWorker = await createAgent({
      name: "ReactionWorkerTwo",
      isLead: false,
      status: "idle",
    });
    await postRocketChatUpdate(
      rocketChatUpdate("direct", { text: `@swarm swarm#${worker.id} build it` }),
    );
    await flushChatBuffers();
    const [direct] = await tasksIn("rocketchat:room:thread-direct");
    expect(direct?.agentId).toBe(worker.id);
    expect((await getTaskById(direct!.id))?.mentionMessageId).toBe("direct");
    expect(settersOn("direct").filter((body) => body.shouldReact === true)).toHaveLength(1);

    await postRocketChatUpdate(
      rocketChatUpdate("broadcast", { text: "@swarm swarm#all build it" }),
    );
    await flushChatBuffers();
    const broadcast = await tasksIn("rocketchat:room:thread-broadcast");
    expect(broadcast.map((task) => task.agentId).sort()).toEqual(
      [worker.id, secondWorker.id].sort(),
    );
    for (const task of broadcast)
      expect((await getTaskById(task.id))?.mentionMessageId).toBe("broadcast");
    expect(settersOn("broadcast").filter((body) => body.shouldReact === true)).toHaveLength(1);

    const before = harness.calls.length;
    await createTaskExtended("Delegated work", {
      agentId: secondWorker.id,
      parentTaskId: direct!.id,
    });
    expect(harness.calls).toHaveLength(before);
  });

  for (const outcomes of [
    ["failed", "completed"],
    ["completed", "failed"],
    ["completed", "completed"],
    ["cancelled", "completed"],
  ] as const) {
    test(`broadcast ${outcomes.join(" then ")} reacts only after every result is delivered`, async () => {
      const messageId = `broadcast-${outcomes.join("-")}`;
      await postRocketChatUpdate(
        rocketChatUpdate(messageId, { text: "@swarm swarm#all check it" }),
      );
      await flushChatBuffers();
      const tasks = await tasksIn(`rocketchat:room:thread-${messageId}`);
      expect(tasks).toHaveLength(2);
      const finish = async (index: number) => {
        const task = tasks[index]!;
        await startTask(task.id);
        const status = outcomes[index];
        if (status === "completed") await completeTask(task.id, `result-${index}`);
        else if (status === "failed") await failTask(task.id, `failure-${index}`);
        else await cancelTask(task.id);
      };
      await finish(0);
      await processPendingChatRelays();
      const delivered = await getDbClient().get<{
        delivered_at: string | null;
        attempt_count: number;
      }>("SELECT delivered_at, attempt_count FROM chat_relay_obligations WHERE task_id = ?", [
        tasks[0]!.id,
      ]);
      expect(delivered?.delivered_at).not.toBeNull();
      expect(delivered?.attempt_count).toBe(1);
      const postsBeforePoll = harness.calls.filter(
        (call) =>
          call.path === "/api/v1/chat.postMessage" && call.body.tmid === `thread-${messageId}`,
      ).length;
      await processPendingChatRelays(Date.now() + 60_000);
      expect(
        harness.calls.filter(
          (call) =>
            call.path === "/api/v1/chat.postMessage" && call.body.tmid === `thread-${messageId}`,
        ),
      ).toHaveLength(postsBeforePoll);
      expect(harness.reactions.get(messageId)?.get("eyes")?.has("swarm")).toBe(true);
      expect(settersOn(messageId).filter((call) => call.shouldReact === true)).toHaveLength(1);
      const earlySummary = await createTaskExtended("Early lead summary", {
        agentId: leadId,
        source: "system",
        taskType: "follow-up",
        parentTaskId: tasks[0]!.id,
      });
      await completeTask(earlySummary.id, "Other sibling still running");
      await processPendingChatRelays();
      expect(settersOn(messageId).filter((call) => call.shouldReact === true)).toHaveLength(1);
      await finish(1);
      // A terminal task is not enough: its result must be accepted by the platform.
      harness.respond = (path, body) =>
        path === "/api/v1/chat.postMessage" && body.tmid === `thread-${messageId}`
          ? Response.json({ success: false }, { status: 503 })
          : undefined;
      try {
        await processPendingChatRelays();
        expect(harness.reactions.get(messageId)?.get("eyes")?.has("swarm")).toBe(true);
      } finally {
        harness.respond = undefined;
      }
      await processPendingChatRelays(Date.now() + 60_000);
      const emoji = outcomes.every((status) => status === "completed") ? "+1" : "-1";
      expect(harness.reactions.get(messageId)?.get(emoji)?.has("swarm")).toBe(true);
      expect(harness.reactions.get(messageId)?.get("eyes")?.has("swarm")).toBe(false);
      expect(settersOn(messageId).filter((call) => call.shouldReact === true)).toHaveLength(2);
      const calls = settersOn(messageId).length;
      await processPendingChatRelays(Date.now() + 120_000);
      expect(settersOn(messageId)).toHaveLength(calls);
      const followUp = await createTaskExtended("Later lead summary", {
        agentId: leadId,
        source: "system",
        taskType: "follow-up",
        parentTaskId: tasks[0]!.id,
      });
      await startTask(followUp.id);
      await completeTask(followUp.id, "Summary must not erase a sibling failure");
      await processPendingChatRelays(Date.now() + 180_000);
      expect(settersOn(messageId)).toHaveLength(calls);
    });
  }

  for (const admitted of [1, 2]) {
    test(`a partial broadcast with ${admitted} admitted branch(es) never reports overall success after restart`, async () => {
      const messageId = `partial-fanout-${admitted}`;
      const workers = await Promise.all(
        Array.from({ length: admitted + 1 }, (_, i) =>
          createAgent({ name: `${messageId}-${i}`, isLead: true, status: "idle" }),
        ),
      );
      const bundle = await loadBundleFixture("minimal");
      const { extension } = await installExtension({
        manifest: { ...bundle.manifest, name: messageId },
        files: {
          "hooks.ts": `import { block, type SwarmExtension } from "swarm-extension";
const extension: SwarmExtension = (api) => {
  api.on("pre.task.create", (event) => {
    if (event.options.agentId === "${workers.at(-1)!.id}") return block("Rejected broadcast branch");
  });
};
export default extension;`,
        },
      });
      await enableExtension(extension.id);
      try {
        // Explicit multi-agent routing has the same target.matches fan-out as swarm#all.
        await postRocketChatUpdate(
          rocketChatUpdate(messageId, {
            text: `@swarm ${workers.map((worker) => `swarm#${worker.id}`).join(" ")} check it`,
          }),
        );
        await flushChatBuffers();
      } finally {
        await stopExtensionRuntime();
        await getDbClient().run("DELETE FROM extensions WHERE id = ?", [extension.id]);
      }
      const tasks = await tasksIn(`rocketchat:room:thread-${messageId}`);
      expect(tasks).toHaveLength(admitted);
      await stopChatSdk();
      await startChatSdk();
      await stopChatRelayWatcher();
      for (const task of tasks) await completeTask(task.id, "Admitted branch succeeded");
      await processPendingChatRelays();
      const added = settersOn(messageId).filter((call) => call.shouldReact === true);
      expect(added.map((call) => call.emoji)).toEqual(["eyes"]);
      const delivered = await getDbClient().query<{ delivered_at: string | null }>(
        "SELECT delivered_at FROM chat_relay_obligations WHERE task_id IN (SELECT id FROM agent_tasks WHERE mentionMessageId = ?)",
        [messageId],
      );
      expect(delivered).toHaveLength(admitted);
      expect(delivered.every((row) => row.delivered_at !== null)).toBe(true);
    });
  }

  test("broadcast relay cannot observe a partially created fan-out", async () => {
    const messageId = "broadcast-admission-race";
    await postRocketChatUpdate(rocketChatUpdate(messageId, { text: "@swarm swarm#all check it" }));
    const create = chatAttachments.createChatTaskWithFiles;
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let count = 0;
    const createSpy = spyOn(chatAttachments, "createChatTaskWithFiles").mockImplementation(
      async (...args) => {
        if (++count === 2) {
          entered();
          await held;
        }
        return create(...args);
      },
    );
    const flush = flushChatBuffers();
    let relay: Promise<void> | undefined;
    try {
      await started;
      const [first] = await tasksIn(`rocketchat:room:thread-${messageId}`);
      await startTask(first!.id);
      await completeTask(first!.id, "Fast worker result");
      relay = processPendingChatRelays();
      await Bun.sleep(20);
      expect(harness.reactions.get(messageId)?.get("eyes")?.has("swarm")).toBe(true);
      release();
      await flush;
      await relay;
      expect(await tasksIn(`rocketchat:room:thread-${messageId}`)).toHaveLength(2);
      expect(harness.reactions.get(messageId)?.get("eyes")?.has("swarm")).toBe(true);
    } finally {
      release();
      await flush;
      await relay;
      createSpy.mockRestore();
    }
  });

  for (const kind of ["follow-up", "resume", "deferred"] as const) {
    test(`a single ask preserves its existing ${kind} terminal lifecycle`, async () => {
      const messageId = `single-${kind}`;
      await postRocketChatUpdate(rocketChatUpdate(messageId));
      await flushChatBuffers();
      const [task] = await tasksIn(`rocketchat:room:thread-${messageId}`);
      if (kind === "deferred")
        await completeTask(task!.id, "Waiting", { deferredAt: new Date().toISOString() });
      else if (kind === "resume")
        await supersedeTask(task!.id, { reason: "graceful_shutdown", resumeTaskId: null });
      else {
        await failTask(task!.id, "First answer failed");
        await processPendingChatRelays();
      }
      const continuation = await createTaskExtended("Continuation", {
        agentId: leadId,
        source: kind === "deferred" ? "schedule" : "system",
        taskType: kind,
        parentTaskId: task!.id,
      });
      await completeTask(continuation.id, "Final answer");
      await processPendingChatRelays();
      expect(harness.reactions.get(messageId)?.get("+1")?.has("swarm")).toBe(true);
    });
  }

  for (const kind of ["resume", "deferred", "rerouted-resume"] as const) {
    test(`broadcast ${kind} waits for the continued branch's actual delivery`, async () => {
      const messageId = `broadcast-${kind}`;
      await postRocketChatUpdate(
        rocketChatUpdate(messageId, { text: "@swarm swarm#all check it" }),
      );
      await flushChatBuffers();
      const [first, second] = await tasksIn(`rocketchat:room:thread-${messageId}`);
      // Resume relay is lead-only in the existing contract; retain the branch
      // identity while using a lead-owned task for this continuation fixture.
      await getDbClient().run("UPDATE agent_tasks SET agentId = ? WHERE id = ?", [
        leadId,
        second!.id,
      ]);
      if (kind === "deferred")
        await completeTask(second!.id, "Waiting", { deferredAt: new Date().toISOString() });
      else await supersedeTask(second!.id, { reason: "graceful_shutdown", resumeTaskId: null });
      await failTask(first!.id, "Sibling failure");
      await processPendingChatRelays();
      expect(harness.reactions.get(messageId)?.get("eyes")?.has("swarm")).toBe(true);
      const continuation = await createTaskExtended("Continued branch", {
        agentId:
          kind === "rerouted-resume"
            ? (await createAgent({ name: "RecoveryLead", isLead: true, status: "idle" })).id
            : leadId,
        source: kind === "deferred" ? "schedule" : "system",
        taskType: kind === "rerouted-resume" ? "resume" : kind,
        parentTaskId: second!.id,
      });
      await completeTask(continuation.id, "Continued answer delivered");
      await processPendingChatRelays();
      expect(harness.reactions.get(messageId)?.get("-1")?.has("swarm")).toBe(true);
      expect(harness.reactions.get(messageId)?.get("eyes")?.has("swarm")).toBe(false);
    });
  }

  test("relay aborted during an intake flush wait claims no new obligation", async () => {
    const messageId = "broadcast-abort";
    await postRocketChatUpdate(
      rocketChatUpdate(messageId, { text: "@swarm swarm#all abort test" }),
    );
    const create = chatAttachments.createChatTaskWithFiles;
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let count = 0;
    const createSpy = spyOn(chatAttachments, "createChatTaskWithFiles").mockImplementation(
      async (...args) => {
        if (++count === 2) {
          entered();
          await held;
        }
        return create(...args);
      },
    );
    const flush = flushChatBuffers();
    let relay: Promise<void> | undefined;
    try {
      await started;
      const [first] = await tasksIn(`rocketchat:room:thread-${messageId}`);
      await completeTask(first!.id, "Ready before abort");
      const controller = new AbortController();
      relay = processPendingChatRelays(Date.now(), controller.signal);
      await Bun.sleep(20);
      controller.abort();
      release();
      await flush;
      await relay;
      const row = await getDbClient().get<{ attempt_count: number }>(
        "SELECT attempt_count FROM chat_relay_obligations WHERE task_id = ?",
        [first!.id],
      );
      expect(row?.attempt_count).toBe(0);
    } finally {
      release();
      await flush;
      await relay;
      createSpy.mockRestore();
    }
  });

  test("SDK deduplicates the same webhook message before lifecycle handling", async () => {
    const update = rocketChatUpdate("duplicate");
    await postRocketChatUpdate(update);
    await postRocketChatUpdate(update);
    await flushChatBuffers();
    expect(await tasksIn("rocketchat:room:thread-duplicate")).toHaveLength(1);
    expect(settersOn("duplicate").filter((body) => body.shouldReact === true)).toHaveLength(1);
  });

  test("an unsupported adapter does not react or post a warning", async () => {
    const before = harness.calls.length;
    await setChatMessageReaction("unsupported", "unsupported:room", "message", "accepted");
    await clearChatMessageReactions("unsupported", "unsupported:room", ["message"]);
    expect(harness.calls).toHaveLength(before);
  });

  for (const failure of ["403", "refused", "malformed", "unexpected", "timeout"] as const) {
    test(`${failure}: acceptance fails open, warns once after admission, and never replays the setter`, async () => {
      const messageId = `failure-${failure}`;
      const warnings: string[] = [];
      const warn = spyOn(console, "warn").mockImplementation((...args) =>
        warnings.push(args.join(" ")),
      );
      const adapter = getChatInstance("rocketchat")!.getAdapter("rocketchat");
      let attempts = 0;
      const add = spyOn(adapter, "addReaction");
      if (failure === "timeout")
        add.mockImplementation(async () => {
          attempts++;
          throw new DOMException("secret-user-content rc-token", "TimeoutError");
        });
      harness.respond = (path, body) => {
        if (
          path !== "/api/v1/chat.react" ||
          body.messageId !== messageId ||
          body.shouldReact !== true
        )
          return;
        attempts++;
        if (failure === "403")
          return Response.json({ error: "secret-user-content rc-token" }, { status: 403 });
        if (failure === "refused")
          return Response.json({ success: false, error: "secret-user-content rc-token" });
        if (failure === "malformed") return new Response("secret-user-content rc-token");
        return Response.json({ unexpected: "secret-user-content rc-token" });
      };
      try {
        const update = rocketChatUpdate(messageId);
        await postRocketChatUpdate(update);
        expect(
          harness.calls.filter(
            (call) =>
              call.path === "/api/v1/chat.postMessage" && call.body.tmid === `thread-${messageId}`,
          ),
        ).toEqual([]);
        await flushChatBuffers();
        expect(await tasksIn(`rocketchat:room:thread-${messageId}`)).toHaveLength(1);
        const notes = () =>
          harness.calls.filter(
            (call) =>
              call.path === "/api/v1/chat.postMessage" && call.body.tmid === `thread-${messageId}`,
          );
        expect(notes().map((call) => call.body.text)).toEqual([
          "Could not confirm the reaction. Your request was accepted.",
        ]);
        await postRocketChatUpdate(update);
        await flushChatBuffers();
        expect(notes()).toHaveLength(1);
        expect(attempts).toBe(1);
        expect(warnings.join("\n")).not.toContain("secret-user-content");
        expect(warnings.join("\n")).not.toContain("rc-token");
      } finally {
        harness.respond = undefined;
        add.mockRestore();
        warn.mockRestore();
      }
    });
  }

  test("terminal reaction and warning failures cannot re-send the delivered result", async () => {
    const messageId = "terminal-warning-failed";
    await postRocketChatUpdate(rocketChatUpdate(messageId));
    await flushChatBuffers();
    const [task] = await tasksIn(`rocketchat:room:thread-${messageId}`);
    await startTask(task!.id);
    await completeTask(task!.id, "Delivered synthetic result.");
    harness.respond = (path, body) => {
      if (path === "/api/v1/chat.react" && body.messageId === messageId)
        return Response.json({ success: false });
      if (path === "/api/v1/chat.postMessage" && String(body.text).startsWith("Could not update"))
        return Response.json({ error: "protected-content" }, { status: 500 });
    };
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await processPendingChatRelays();
      const posts = () =>
        harness.calls.filter(
          (call) =>
            call.path === "/api/v1/chat.postMessage" && call.body.tmid === `thread-${messageId}`,
        );
      expect(posts().map((call) => call.body.text)).toEqual([
        expect.stringContaining("Delivered synthetic result."),
        "Could not update the reaction. The result is posted above.",
      ]);
      await processPendingChatRelays(Date.now() + 60_000);
      expect(posts()).toHaveLength(2);
      expect((await getTaskById(task!.id))?.status).toBe("completed");
      expect(warn.mock.calls.flat().join(" ")).not.toContain("protected-content");
    } finally {
      harness.respond = undefined;
      warn.mockRestore();
    }
  });

  test("an admitted steer warns once on reaction refusal and never becomes a new task", async () => {
    const tmid = "steer-failure";
    await postRocketChatUpdate(rocketChatUpdate("steer-setup", { tmid }));
    await flushChatBuffers();
    const [task] = await tasksIn(`rocketchat:room:${tmid}`);
    await startTask(task!.id);
    harness.respond = (path) =>
      path === "/api/v1/chat.react" ? Response.json({ success: false }) : undefined;
    try {
      await postRocketChatUpdate(
        rocketChatUpdate("steer-failure", { tmid, text: "@swarm include tests" }),
      );
      expect(await tasksIn(`rocketchat:room:${tmid}`)).toHaveLength(1);
      expect(
        await getDbClient().query("SELECT body FROM task_steering_messages WHERE task_id = ?", [
          task!.id,
        ]),
      ).toHaveLength(1);
      expect(
        harness.calls
          .filter((call) => call.path === "/api/v1/chat.postMessage" && call.body.tmid === tmid)
          .map((call) => call.body.text),
      ).toEqual(["Could not confirm the reaction. Your request was accepted."]);
    } finally {
      harness.respond = undefined;
    }
  });

  for (const event of ["pre.chat.route", "pre.task.create", "pre.task.steer"] as const) {
    test(`${event} block is not bypassed and reaction failure sends no processing warning`, async () => {
      const messageId = `blocked-${event.replaceAll(".", "-")}`;
      const tmid = `thread-${messageId}`;
      if (event === "pre.task.steer") {
        await postRocketChatUpdate(rocketChatUpdate(`${messageId}-setup`, { tmid }));
        await flushChatBuffers();
        const [task] = await tasksIn(`rocketchat:room:${tmid}`);
        await startTask(task!.id);
      }
      const bundle = await loadBundleFixture("minimal");
      const { extension } = await installExtension({
        manifest: { ...bundle.manifest, name: `block-${messageId}` },
        files: {
          "hooks.ts": `import { block, type SwarmExtension } from "swarm-extension";
const extension: SwarmExtension = (api) => { api.on("${event}", () => block("Denied by fixture")); };
export default extension;`,
        },
      });
      await enableExtension(extension.id);
      harness.respond = (path) =>
        path === "/api/v1/chat.react" ? Response.json({ success: false }) : undefined;
      try {
        await postRocketChatUpdate(rocketChatUpdate(messageId, { tmid }));
        const attempted = settersOn(messageId).slice();
        await flushChatBuffers();
        expect(settersOn(messageId)).toEqual(attempted);
        const tasks = await tasksIn(`rocketchat:room:${tmid}`);
        expect(tasks).toHaveLength(event === "pre.task.steer" ? 1 : 0);
        if (event === "pre.task.steer")
          expect(
            await getDbClient().query("SELECT body FROM task_steering_messages WHERE task_id = ?", [
              tasks[0]!.id,
            ]),
          ).toEqual([]);
        expect(
          harness.calls.filter(
            (call) => call.path === "/api/v1/chat.postMessage" && call.body.tmid === tmid,
          ),
        ).toEqual([]);
      } finally {
        harness.respond = undefined;
        await stopExtensionRuntime();
        await getDbClient().run("DELETE FROM extensions WHERE id = ?", [extension.id]);
      }
    });
  }

  test("one buffer flush coalesces reaction failures into one warning, including cleanup failure", async () => {
    const tmid = "failed-buffer";
    harness.respond = (path, body) =>
      path === "/api/v1/chat.react" && body.shouldReact === true
        ? Response.json({ success: false })
        : undefined;
    try {
      await postRocketChatUpdate(rocketChatUpdate("failed-buffer-first", { tmid }));
      await postRocketChatUpdate(rocketChatUpdate("failed-buffer-last", { tmid }));
      // Refuse cleanup too, without retrying the unknown acceptance.
      harness.respond = (path) =>
        path === "/api/v1/chat.react" ? Response.json({ success: false }) : undefined;
      await flushChatBuffers();
      expect(await tasksIn(`rocketchat:room:${tmid}`)).toHaveLength(1);
      expect(
        harness.calls.filter(
          (call) => call.path === "/api/v1/chat.postMessage" && call.body.tmid === tmid,
        ),
      ).toHaveLength(1);
      expect(
        settersOn("failed-buffer-first").filter((body) => body.shouldReact === true),
      ).toHaveLength(1);
      expect(
        settersOn("failed-buffer-last").filter((body) => body.shouldReact === true),
      ).toHaveLength(1);
    } finally {
      harness.respond = undefined;
    }
  });

  for (const failedStep of ["add", "remove"] as const) {
    for (const route of ["task", "workflow"] as const) {
      test(`${route} cleanup never writes again to an uncertain ${failedStep} anchor`, async () => {
        const messageId = `uncertain-${failedStep}-${route}`;
        const channelId = `room-${messageId}`;
        const tmid = `thread-${messageId}`;
        if (route === "workflow") {
          await upsertKv({
            namespace: CHAT_CHANNELS_NAMESPACE,
            key: `rocketchat:${channelId}`,
            value: { workflowId: "missing-workflow" },
            valueType: "json",
          });
        }
        harness.respond = (path, body) =>
          path === "/api/v1/chat.react" &&
          body.messageId === messageId &&
          body.shouldReact === (failedStep === "add")
            ? Response.json({ success: false })
            : undefined;
        try {
          await postRocketChatUpdate(rocketChatUpdate(messageId, { channel_id: channelId, tmid }));
          const attempted = settersOn(messageId).slice();
          expect(attempted.length).toBeGreaterThan(0);
          await postRocketChatUpdate(
            rocketChatUpdate(`${messageId}-newest`, { channel_id: channelId, tmid }),
          );
          await flushChatBuffers();
          expect(settersOn(messageId)).toEqual(attempted);
        } finally {
          harness.respond = undefined;
        }
      });
    }
  }

  test("rejected task creation does not compensate an uncertain deferred acceptance", async () => {
    const tmid = "uncertain-deferred-admission";
    await postRocketChatUpdate(rocketChatUpdate("deferred-owner", { tmid }));
    await flushChatBuffers();
    const bundle = await loadBundleFixture("minimal");
    const { extension } = await installExtension({
      manifest: { ...bundle.manifest, name: "block-deferred-admission" },
      files: {
        "hooks.ts": `import { block, type SwarmExtension } from "swarm-extension";
const extension: SwarmExtension = (api) => { api.on("pre.task.create", () => block("Denied")); };
export default extension;`,
      },
    });
    await enableExtension(extension.id);
    harness.respond = (path, body) =>
      path === "/api/v1/chat.react" &&
      body.messageId === "deferred-uncertain" &&
      body.shouldReact === true
        ? Response.json({ success: false })
        : undefined;
    try {
      await postRocketChatUpdate(
        rocketChatUpdate("deferred-uncertain", { tmid, text: "unaddressed follow-up" }),
      );
      expect(settersOn("deferred-uncertain")).toEqual([]);
      await flushChatBuffers();
      const calls = settersOn("deferred-uncertain");
      expect(calls.at(-1)?.shouldReact).toBe(true);
      expect(calls.filter((body) => body.shouldReact === true)).toHaveLength(1);
      expect(await tasksIn(`rocketchat:room:${tmid}`)).toHaveLength(1);
    } finally {
      harness.respond = undefined;
      await stopExtensionRuntime();
      await getDbClient().run("DELETE FROM extensions WHERE id = ?", [extension.id]);
    }
  });

  test("task rejection does not repeat an earlier buffer cleanup attempt", async () => {
    const tmid = "cleanup-once-admission";
    await postRocketChatUpdate(rocketChatUpdate("cleanup-once-first", { tmid }));
    await postRocketChatUpdate(rocketChatUpdate("cleanup-once-last", { tmid }));
    const bundle = await loadBundleFixture("minimal");
    const { extension } = await installExtension({
      manifest: { ...bundle.manifest, name: "block-cleanup-once" },
      files: {
        "hooks.ts": `import { block, type SwarmExtension } from "swarm-extension";
const extension: SwarmExtension = (api) => { api.on("pre.task.create", () => block("Denied")); };
export default extension;`,
      },
    });
    await enableExtension(extension.id);
    const before = settersOn("cleanup-once-first").length;
    harness.respond = (path, body) =>
      path === "/api/v1/chat.react" && body.messageId === "cleanup-once-first"
        ? Response.json({ success: false })
        : undefined;
    try {
      await flushChatBuffers();
      expect(settersOn("cleanup-once-first").slice(before)).toHaveLength(1);
      expect(await tasksIn(`rocketchat:room:${tmid}`)).toEqual([]);
    } finally {
      harness.respond = undefined;
      await stopExtensionRuntime();
      await getDbClient().run("DELETE FROM extensions WHERE id = ?", [extension.id]);
    }
  });

  test("task rejection clears confirmed reactions on every buffered message exactly once", async () => {
    const tmid = "confirmed-cleanup-admission";
    const messageIds = ["confirmed-cleanup-first", "confirmed-cleanup-last"];
    for (const messageId of messageIds) {
      await postRocketChatUpdate(rocketChatUpdate(messageId, { tmid }));
      expect(harness.reactions.get(messageId)?.get("eyes")?.has("swarm")).toBe(true);
    }
    const bundle = await loadBundleFixture("minimal");
    const { extension } = await installExtension({
      manifest: { ...bundle.manifest, name: "block-confirmed-cleanup" },
      files: {
        "hooks.ts": `import { block, type SwarmExtension } from "swarm-extension";
const extension: SwarmExtension = (api) => { api.on("pre.task.create", () => block("Denied")); };
export default extension;`,
      },
    });
    await enableExtension(extension.id);
    const before = new Map(messageIds.map((id) => [id, settersOn(id).length]));
    try {
      await flushChatBuffers();
      expect(await tasksIn(`rocketchat:room:${tmid}`)).toEqual([]);
      for (const messageId of messageIds) {
        expect(harness.reactions.get(messageId)?.get("eyes")?.has("swarm")).toBe(false);
        const cleanup = settersOn(messageId).slice(before.get(messageId));
        expect(cleanup).toHaveLength(5);
        expect(cleanup.every((body) => body.shouldReact === false)).toBe(true);
        expect(new Set(cleanup.map((body) => body.emoji)).size).toBe(5);
      }
    } finally {
      await stopExtensionRuntime();
      await getDbClient().run("DELETE FROM extensions WHERE id = ?", [extension.id]);
    }
  });

  test("an unanswered warning cannot hang intake or relay and is not retried", async () => {
    const adapter = getChatInstance("rocketchat")!.getAdapter("rocketchat");
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const post = spyOn(adapter, "postMessage").mockImplementation(async () => {
      await held;
      throw new Error("protected-warning-content");
    });
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await Promise.race([
        warnChatReactionFailure("rocketchat", "rocketchat:room"),
        Bun.sleep(2_000).then(() => {
          throw new Error("Warning held processing open");
        }),
      ]);
      expect(post).toHaveBeenCalledTimes(1);
    } finally {
      release();
      await Bun.sleep(0);
      post.mockRestore();
      warn.mockRestore();
    }
  });

  test("a task cannot relay a terminal reaction before deferred acceptance finishes", async () => {
    const tmid = "acceptance-race";
    await postRocketChatUpdate(rocketChatUpdate("race-owner", { tmid }));
    await flushChatBuffers();
    await postRocketChatUpdate(rocketChatUpdate("race-first", { tmid }));
    await postRocketChatUpdate(
      rocketChatUpdate("race-last", { tmid, text: "unaddressed follow-up" }),
    );
    const adapter = getChatInstance("rocketchat")!.getAdapter("rocketchat");
    const original = adapter.removeReaction.bind(adapter);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const remove = spyOn(adapter, "removeReaction").mockImplementation(
      async (thread, id, emoji) => {
        if (id === "race-first") {
          entered();
          await held;
        }
        await original(thread, id, emoji);
      },
    );
    const flush = flushChatBuffers();
    try {
      await started;
      expect(await tasksIn(`rocketchat:room:${tmid}`)).toHaveLength(1);
    } finally {
      release();
      await flush;
      remove.mockRestore();
    }
    const tasks = await tasksIn(`rocketchat:room:${tmid}`);
    expect(tasks).toHaveLength(2);
    const next = tasks.find((task) => task.id !== tasks[0]!.id)!;
    await startTask(next.id);
    await completeTask(next.id, "Race result");
    await processPendingChatRelays();
    expect(harness.reactions.get("race-last")?.get("+1")?.has("swarm")).toBe(true);
    expect(harness.reactions.get("race-last")?.get("eyes")?.has("swarm")).toBe(false);
  });
});
