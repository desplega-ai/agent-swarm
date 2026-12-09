import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { unlinkSync } from "node:fs";
import {
  closeDb,
  createAgent,
  createTaskExtended,
  createUser,
  getDbClient,
  getLatestActiveTaskInThread,
  getMostRecentTaskInThread,
  getSlackTasksInThread,
  initDb,
} from "../be/db";
import { installExtension, setExtensionState } from "../be/extensions/db";
import { type IdentityActor, linkIdentity } from "../be/users";
import { registerLoaded, unregister } from "../extensions/dispatcher";
import { ensureExtensionAgent } from "../extensions/identity";
import { cleanExtensionTmpRoot, loadExtension } from "../extensions/loader";
import { registerMessageHandler } from "../slack/handlers";
import {
  bufferThreadMessage,
  getBufferMessageCount,
  instantFlush,
  isThreadBuffered,
} from "../slack/thread-buffer";
import { loadBundleFixture } from "./fixtures/extensions/load";

process.env.SLACK_RENDER_V2 = "false";

const SYSTEM_ACTOR: IdentityActor = { kind: "system", id: "test" };

const TEST_DB_PATH = "./test-slack-thread-buffer.sqlite";

let reactionCalls: Array<{ channel: string; name: string; timestamp: string }> = [];
const reactionsAdd = async (args: { channel: string; name: string; timestamp: string }) => {
  reactionCalls.push(args);
  return { ok: true };
};
const handlerClient = {
  auth: {
    test: async () => ({ user_id: "U_THREAD_BUFFER_BOT", bot_id: "B_THREAD_BUFFER_BOT" }),
  },
  conversations: {
    replies: async () => ({ messages: [], ok: true }),
  },
  reactions: { add: reactionsAdd },
  users: {
    info: async () => ({ ok: true, user: { profile: {} } }),
  },
};

let messageHandler: ((args: Record<string, unknown>) => Promise<void>) | undefined;
let leadAgent: Awaited<ReturnType<typeof createAgent>>;

beforeAll(async () => {
  initDb(TEST_DB_PATH);
  // Create a lead agent for flush to assign tasks to
  leadAgent = await createAgent({
    name: "lead-agent",
    isLead: true,
    status: "idle",
    capabilities: [],
  });
  registerMessageHandler({
    event: (eventType: string, handler: (args: Record<string, unknown>) => Promise<void>) => {
      if (eventType === "message") messageHandler = handler;
    },
  } as never);
});

afterAll(() => {
  closeDb();
  try {
    unlinkSync(TEST_DB_PATH);
    unlinkSync(`${TEST_DB_PATH}-wal`);
    unlinkSync(`${TEST_DB_PATH}-shm`);
  } catch {
    // ignore if files don't exist
  }
});

async function loadBlockingExtension(reason: string) {
  const bundle = await loadBundleFixture("minimal");
  const name = "slack-buffer-block-test";
  bundle.manifest = { ...bundle.manifest, name };
  bundle.files[bundle.manifest.assets.hooks] = `
import { block, type SwarmExtension } from "swarm-extension";
const extension: SwarmExtension = (api) => {
  api.on("pre.task.create", () => block(${JSON.stringify(reason)}));
};
export default extension;
`;
  const installed = await installExtension(bundle);
  const record = await setExtensionState(installed.extension.id, {
    agentId: await ensureExtensionAgent(name),
  });
  if (!record) throw new Error("Failed to load the blocking Slack test extension");
  const loaded = await loadExtension({ record, ...bundle });
  registerLoaded(loaded);
  return loaded;
}

describe("Slack thread buffer", () => {
  describe("ADDITIVE_SLACK thread ingress", () => {
    const originalAdditiveSlack = process.env.ADDITIVE_SLACK;
    const originalSteeringEnabled = process.env.STEERING_ENABLED;
    const originalRequireMention = process.env.SLACK_THREAD_FOLLOWUP_REQUIRE_MENTION;

    beforeAll(() => {
      // Unset: the buffer is on by default.
      delete process.env.ADDITIVE_SLACK;
      process.env.STEERING_ENABLED = "false";
      // Pin explicitly rather than relying on it being unset — some environments
      // export this at the OS level, which would silently disable the whole gate.
      process.env.SLACK_THREAD_FOLLOWUP_REQUIRE_MENTION = "false";
    });

    afterAll(() => {
      if (originalAdditiveSlack === undefined) delete process.env.ADDITIVE_SLACK;
      else process.env.ADDITIVE_SLACK = originalAdditiveSlack;
      if (originalSteeringEnabled === undefined) delete process.env.STEERING_ENABLED;
      else process.env.STEERING_ENABLED = originalSteeringEnabled;
      if (originalRequireMention === undefined)
        delete process.env.SLACK_THREAD_FOLLOWUP_REQUIRE_MENTION;
      else process.env.SLACK_THREAD_FOLLOWUP_REQUIRE_MENTION = originalRequireMention;
    });

    beforeEach(() => {
      reactionCalls = [];
    });

    test("does not create a task, buffer, or react for a human reply in a thread with no swarm activity", async () => {
      expect(messageHandler).toBeDefined();
      const channelId = "C_NO_SWARM_ACTIVITY";
      const threadTs = "14000.0001";

      await messageHandler!({
        event: {
          channel: channelId,
          thread_ts: threadTs,
          ts: "14000.0002",
          text: "regular human reply",
          user: "U_HUMAN_NO_SWARM_ACTIVITY",
        },
        body: { event_id: "evt_no_swarm_activity" },
        client: handlerClient,
        say: async () => {},
      });

      // Assert the gate immediately: no buffer entry, no :eyes: reaction —
      // this is the user-visible symptom the fix targets.
      expect(getBufferMessageCount(`${channelId}:${threadTs}`)).toBe(0);
      expect(reactionCalls).toHaveLength(0);

      await instantFlush(`${channelId}:${threadTs}`);

      expect(await getMostRecentTaskInThread(channelId, threadTs)).toBeNull();
    });

    test("does not create a task, buffer, or react to a !now reply in a thread with no swarm activity", async () => {
      expect(messageHandler).toBeDefined();
      const channelId = "C_NOW_NO_SWARM_ACTIVITY";
      const threadTs = "14005.0001";

      await messageHandler!({
        event: {
          channel: channelId,
          thread_ts: threadTs,
          ts: "14005.0002",
          text: "!now unsolicited work",
          user: "U_HUMAN_NOW_NO_SWARM_ACTIVITY",
        },
        body: { event_id: "evt_now_no_swarm_activity" },
        client: handlerClient,
        say: async () => {},
      });

      // HEURISTICS.md: "!now" works only in a thread with swarm activity —
      // an unrelated human reply must not buffer, react, or create a task.
      expect(getBufferMessageCount(`${channelId}:${threadTs}`)).toBe(0);
      expect(reactionCalls).toHaveLength(0);

      await instantFlush(`${channelId}:${threadTs}`);

      expect(await getMostRecentTaskInThread(channelId, threadTs)).toBeNull();
    });

    test("buffers and reacts to a human reply when the thread root was posted by the swarm bot (no task row yet)", async () => {
      expect(messageHandler).toBeDefined();
      const channelId = "C_SWARM_ROOT_NO_TASK";
      const threadTs = "14003.0001";

      const swarmRootClient = {
        ...handlerClient,
        conversations: {
          replies: async () => ({
            ok: true,
            messages: [
              { user: "U_THREAD_BUFFER_BOT", ts: threadTs, text: "proactive swarm message" },
            ],
          }),
        },
      };

      await messageHandler!({
        event: {
          channel: channelId,
          thread_ts: threadTs,
          ts: "14003.0002",
          text: "thanks, following up",
          user: "U_HUMAN_SWARM_ROOT",
        },
        body: { event_id: "evt_swarm_root_no_task" },
        client: swarmRootClient,
        say: async () => {},
      });

      expect(getBufferMessageCount(`${channelId}:${threadTs}`)).toBe(1);
      expect(reactionCalls).toHaveLength(1);
      expect(reactionCalls[0]?.name).toBe("eyes");

      await instantFlush(`${channelId}:${threadTs}`);

      const followUp = await getMostRecentTaskInThread(channelId, threadTs);
      expect(followUp).not.toBeNull();
      expect(followUp!.task).toContain("thanks, following up");
    });

    test("does not buffer, react, or create a task for a threaded reply that mentions another user", async () => {
      expect(messageHandler).toBeDefined();
      const channelId = "C_OTHER_USER_MENTION";
      const threadTs = "14004.0001";
      const existingTask = await createTaskExtended("original swarm task", {
        agentId: leadAgent.id,
        source: "slack",
        slackChannelId: channelId,
        slackThreadTs: threadTs,
      });

      await messageHandler!({
        event: {
          channel: channelId,
          thread_ts: threadTs,
          ts: "14004.0002",
          text: "<@UOTHERBOT> what do you think?",
          user: "U_HUMAN_OTHER_MENTION",
        },
        body: { event_id: "evt_other_user_mention" },
        client: handlerClient,
        say: async () => {},
      });

      expect(getBufferMessageCount(`${channelId}:${threadTs}`)).toBe(0);
      expect(reactionCalls).toHaveLength(0);

      await instantFlush(`${channelId}:${threadTs}`);

      // Still just the pre-existing task — the other-user mention must not
      // create a new follow-up task.
      const latest = await getMostRecentTaskInThread(channelId, threadTs);
      expect(latest?.id).toBe(existingTask.id);
    });

    test("buffers a threaded reply that mentions another user when SLACK_THREAD_WAKE_ON_ANY_MESSAGE=true", async () => {
      expect(messageHandler).toBeDefined();
      const originalWake = process.env.SLACK_THREAD_WAKE_ON_ANY_MESSAGE;
      process.env.SLACK_THREAD_WAKE_ON_ANY_MESSAGE = "true";
      try {
        const channelId = "C_WAKE_ANY_MESSAGE";
        const threadTs = "14005.0001";
        const existingTask = await createTaskExtended("original swarm task", {
          agentId: leadAgent.id,
          source: "slack",
          slackChannelId: channelId,
          slackThreadTs: threadTs,
        });

        await messageHandler!({
          event: {
            channel: channelId,
            thread_ts: threadTs,
            ts: "14005.0002",
            text: "<@UOTHERBOT> what do you think?",
            user: "U_HUMAN_WAKE_ANY",
          },
          body: { event_id: "evt_wake_any_message" },
          client: handlerClient,
          say: async () => {},
        });

        expect(getBufferMessageCount(`${channelId}:${threadTs}`)).toBe(1);
        expect(reactionCalls).toHaveLength(1);

        await instantFlush(`${channelId}:${threadTs}`);

        const followUps = (await getSlackTasksInThread(channelId, threadTs)).filter(
          (task) => task.id !== existingTask.id,
        );
        expect(followUps).toHaveLength(1);
        expect(followUps[0]!.task).toContain("what do you think?");
      } finally {
        if (originalWake === undefined) delete process.env.SLACK_THREAD_WAKE_ON_ANY_MESSAGE;
        else process.env.SLACK_THREAD_WAKE_ON_ANY_MESSAGE = originalWake;
      }
    });

    test("creates a follow-up task for a human reply in a thread with swarm activity", async () => {
      expect(messageHandler).toBeDefined();
      const channelId = "C_SWARM_ACTIVITY";
      const threadTs = "14001.0001";
      const existingTask = await createTaskExtended("original swarm task", {
        agentId: leadAgent.id,
        source: "slack",
        slackChannelId: channelId,
        slackThreadTs: threadTs,
      });

      await messageHandler!({
        event: {
          channel: channelId,
          thread_ts: threadTs,
          ts: "14001.0002",
          text: "regular human follow-up",
          user: "U_HUMAN_SWARM_ACTIVITY",
        },
        body: { event_id: "evt_swarm_activity" },
        client: handlerClient,
        say: async () => {},
      });

      await instantFlush(`${channelId}:${threadTs}`);

      // Task creation can share a timestamp. Identify the new task by its ID.
      const followUps = (await getSlackTasksInThread(channelId, threadTs)).filter(
        (task) => task.id !== existingTask.id,
      );
      expect(followUps).toHaveLength(1);
      const followUp = followUps[0];
      expect(followUp!.task).toContain("[Thread follow-up — 1 message(s) buffered]");
      expect(followUp!.task).toContain("regular human follow-up");
    });

    test("does not create a task for a top-level channel message without a mention", async () => {
      expect(messageHandler).toBeDefined();
      const channelId = "C_TOP_LEVEL_NO_MENTION";
      const ts = "14002.0001";

      await messageHandler!({
        event: {
          channel: channelId,
          ts,
          text: "regular top-level human message",
          user: "U_HUMAN_TOP_LEVEL_NO_MENTION",
        },
        body: { event_id: "evt_top_level_no_mention" },
        client: handlerClient,
        say: async () => {},
      });

      expect(await getMostRecentTaskInThread(channelId, ts)).toBeNull();
    });
  });

  describe("buffer keyed by channelId:threadTs (no cross-thread contamination)", () => {
    test("different threads have independent buffers", async () => {
      await bufferThreadMessage("C200", "2000.0001", "thread A msg", "U1", "2000.0010");
      await bufferThreadMessage("C200", "2000.0002", "thread B msg", "U1", "2000.0020");

      expect(isThreadBuffered("C200", "2000.0001")).toBe(true);
      expect(isThreadBuffered("C200", "2000.0002")).toBe(true);
      expect(getBufferMessageCount("C200:2000.0001")).toBe(1);
      expect(getBufferMessageCount("C200:2000.0002")).toBe(1);
    });

    test("different channels with same threadTs are independent", async () => {
      await bufferThreadMessage("C300", "3000.0001", "channel A msg", "U1", "3000.0010");
      await bufferThreadMessage("C301", "3000.0001", "channel B msg", "U1", "3000.0020");

      expect(getBufferMessageCount("C300:3000.0001")).toBe(1);
      expect(getBufferMessageCount("C301:3000.0001")).toBe(1);
    });
  });

  describe("flush creates correct task with combined description", () => {
    test("instantFlush creates a task with all buffered messages", async () => {
      const channelId = "C600";
      const threadTs = "6000.0001";

      await bufferThreadMessage(channelId, threadTs, "fix the bug", "U1", "6000.0010");
      await bufferThreadMessage(channelId, threadTs, "also check the logs", "U2", "6000.0020");

      await instantFlush(`${channelId}:${threadTs}`);

      // Buffer should be cleaned up
      expect(isThreadBuffered(channelId, threadTs)).toBe(false);
      expect(getBufferMessageCount(`${channelId}:${threadTs}`)).toBe(0);

      // Check the task was created in the DB with correct Slack metadata
      const task = await getLatestActiveTaskInThread(channelId, threadTs);
      expect(task).not.toBeNull();
      expect(task!.task).toContain("fix the bug");
      expect(task!.task).toContain("also check the logs");
      expect(task!.task).toContain("---"); // separator between messages
      expect(task!.task).toContain("2 message(s) buffered");
      expect(task!.source).toBe("slack");
      expect(task!.slackChannelId).toBe(channelId);
      expect(task!.slackThreadTs).toBe(threadTs);
      expect(task!.slackTriggerMessageTs).toBe("6000.0020");
    });

    test("in-body <@U…> mentions are rewritten via the identity primitive — resolved and unknown", async () => {
      const channelId = "C601";
      const threadTs = "6001.0001";
      const linked = await createUser({ name: "Luis", email: "luis-buf@example.com" });
      // Slack user ids are uppercase-alphanumeric only (matches the
      // `/<@([A-Z0-9]+)>/g` mention regex) — no underscores.
      await linkIdentity(linked.id, "slack", "U1000LINKED", SYSTEM_ACTOR);

      await bufferThreadMessage(
        channelId,
        threadTs,
        "cc <@U1000LINKED> and <@U2000UNKNOWN>",
        "U1",
        "6001.0010",
      );

      await instantFlush(`${channelId}:${threadTs}`);

      const task = await getLatestActiveTaskInThread(channelId, threadTs);
      expect(task).not.toBeNull();
      expect(task!.task).toContain("<@U1000LINKED|Luis>");
      expect(task!.task).toContain("<@U2000UNKNOWN> (unknown user)");
    });
  });

  describe("flush does not inherit the latest thread task's outputSchema", () => {
    test("continuation of a schema-carrying worker task is created with none", async () => {
      const channelId = "C750";
      const threadTs = "7500.0001";
      const worker = await createAgent({
        name: "buf-worker-schema",
        isLead: false,
        status: "idle",
        capabilities: [],
      });
      const workerTask = await createTaskExtended("worker task with a contract", {
        agentId: worker.id,
        slackChannelId: channelId,
        slackThreadTs: threadTs,
        outputSchema: { type: "object", properties: { prs: { type: "array" } } },
      });

      await bufferThreadMessage(channelId, threadTs, "status?", "U1", "7500.0010");
      await instantFlush(`${channelId}:${threadTs}`);

      const continuation = await getMostRecentTaskInThread(channelId, threadTs);
      expect(continuation).not.toBeNull();
      expect(continuation!.id).not.toBe(workerTask.id);
      expect(continuation!.source).toBe("slack");
      expect(continuation!.parentTaskId).toBe(workerTask.id);
      expect(continuation!.outputSchema).toBeUndefined();
    });
  });

  describe("instantFlush has no dependsOn regardless of active tasks", () => {
    test("instantFlush skips dependency even when active task exists", async () => {
      const channelId = "C900";
      const threadTs = "9000.0001";

      // Create a worker agent and an active task in this thread
      const worker = await createAgent({
        name: "buf-worker-2",
        isLead: false,
        status: "idle",
        capabilities: [],
      });
      await createTaskExtended("active task", {
        agentId: worker.id,
        source: "slack",
        slackChannelId: channelId,
        slackThreadTs: threadTs,
        slackUserId: "U1",
      });

      // Confirm active task exists
      const latestActive = await getLatestActiveTaskInThread(channelId, threadTs);
      expect(latestActive).not.toBeNull();

      // Buffer and instant flush
      await bufferThreadMessage(channelId, threadTs, "urgent fix", "U1", "9000.0010");
      await instantFlush(`${channelId}:${threadTs}`);

      // The newest task in this thread is the flushed one (latest by createdAt)
      const newestTask = await getLatestActiveTaskInThread(channelId, threadTs);
      expect(newestTask).not.toBeNull();
      // Verify it's the flushed task by checking content
      expect(newestTask!.task).toContain("urgent fix");
      // instantFlush creates with immediate=true -> no dependsOn
      expect(newestTask!.dependsOn).toEqual([]);
    });
  });

  test(
    "logs a blocked pre-task.create once at info level with its reason scrubbed",
    async () => {
      const secret = `ghp_${"Z".repeat(36)}`;
      const extensionName = "slack-buffer-block-test";
      const loaded = await loadBlockingExtension(`Ticket required: ${secret}`);
      const info = spyOn(console, "info").mockImplementation(() => {});
      const error = spyOn(console, "error").mockImplementation(() => {});
      const channelId = "C_BLOCKED_FLUSH";
      const threadTs = "14000.0001";

      try {
        await bufferThreadMessage(channelId, threadTs, "follow-up", "U1", "14000.0002");
        await instantFlush(`${channelId}:${threadTs}`);

        expect(info).toHaveBeenCalledTimes(1);
        expect(info.mock.calls[0]?.[0]).toBe("[Slack] pre.task.create blocked:");
        expect(info.mock.calls[0]?.[1]).toBe(extensionName);
        expect(String(info.mock.calls[0]?.[2])).toContain("[REDACTED:");
        expect(String(info.mock.calls[0]?.[2])).not.toContain(secret);
        expect(error).not.toHaveBeenCalled();
        expect(await getMostRecentTaskInThread(channelId, threadTs)).toBeNull();
      } finally {
        unregister(loaded.record.id);
        await loaded.dispose();
        info.mockRestore();
        error.mockRestore();
        await cleanExtensionTmpRoot();
      }
    },
    { timeout: 15_000 },
  );

  test(
    "does not treat unexpected task creation errors as blocked",
    async () => {
      const triggerName = "fail_slack_buffer_task_creation";
      const failure = "simulated Slack task creation failure";
      const channelId = "C_UNEXPECTED_FLUSH";
      const threadTs = "14000.0003";
      const info = spyOn(console, "info").mockImplementation(() => {});
      const error = spyOn(console, "error").mockImplementation(() => {});

      try {
        await getDbClient().run(`DROP TRIGGER IF EXISTS ${triggerName}`);
        await getDbClient().run(`
          CREATE TRIGGER ${triggerName}
          BEFORE INSERT ON agent_tasks
          WHEN NEW.slackChannelId = '${channelId}'
          BEGIN
            SELECT RAISE(ABORT, '${failure}');
          END
        `);

        await bufferThreadMessage(channelId, threadTs, "follow-up", "U1", "14000.0004");
        await instantFlush(`${channelId}:${threadTs}`);

        expect(info).not.toHaveBeenCalled();
        expect(error).toHaveBeenCalledTimes(1);
        expect(String(error.mock.calls[0]?.[1])).toContain(failure);
        expect(await getMostRecentTaskInThread(channelId, threadTs)).toBeNull();
      } finally {
        await getDbClient().run(`DROP TRIGGER IF EXISTS ${triggerName}`);
        info.mockRestore();
        error.mockRestore();
      }
    },
    { timeout: 15_000 },
  );
});
