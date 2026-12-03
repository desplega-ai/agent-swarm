import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { unlink } from "node:fs/promises";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  abandonSlackOutcomeDelivery,
  cancelTask,
  closeDb,
  completeTask,
  createAgent,
  createInboxMessage,
  createLogEntry,
  createScheduledTask,
  createTaskExtended,
  ensureSlackDelegationActivation,
  ensureSlackRenderV2Activation,
  failTask,
  getDb,
  getDbClient,
  getInboxMessageById,
  getLogsByEventType,
  getSlackOutcomeMessage,
  getSlackRenderV2ActivatedAt,
  getSlackTreeMessage,
  getSlackTreeMessageByThread,
  getSlackTreeMessages,
  getTaskById,
  initDb,
  insertTaskAttachment,
  isPendingSlackMessage,
  markTaskSlackReplySent,
  noteSlackOutcomeDeliveryFailure,
  recordSlackMessage,
  reserveSlackMessage,
  skipTask,
  startTask,
  supersedeTask,
  updateAgentProfile,
  upsertSwarmConfig,
} from "../be/db";
import { getSlackProcessingThreads } from "../be/db/slack-trees";
import { getStorage } from "../be/storage";
import { upsertTaskCitations } from "../be/task-citations";
import { upsertTaskUiSpec } from "../be/task-ui-spec";
import { createStandaloneScheduleTask } from "../scheduler/schedule-task";
import { getTaskLink, MAX_SECTION_LENGTH } from "../slack/blocks";
import {
  _noteOutcomeDeliveryFailureForTests,
  _resetSlackRenderV2ForTests,
  callSlackWithRetry,
  childOutcomeContent,
  ensureSlackThreadTree,
  flushSlackRenderV2DirtyThreads,
  formatV2Duration,
  isSlackRenderV2Enabled,
  isTerminalSlackError,
  markSlackThreadDirty,
  processSlackRenderV2,
  refreshSlackOutcomeCard,
  renderThreadTree,
  slackErrorSummary,
  streamOutcomeCard,
  withStatusLead,
} from "../slack/render-v2";
import { getAgentDisplayName, getAgentEmoji } from "../slack/responses";
import { syncSlackTreeVisibility } from "../slack/tree-visibility";
import { slackContextKey } from "../tasks/context-key";
import { registerSlackReplyTool } from "../tools/slack-reply";
import type { AgentTask, TaskAttachment } from "../types";
import { validateTaskUiSpec } from "../ui-spec/validate";
import { clearVolatileSecretsForTesting } from "../utils/secret-scrubber";

const TEST_DB_PATH = "./test-slack-render-v2.sqlite";
const calls: Array<{ method: string; payload: Record<string, unknown> }> = [];
let treeCounter = 0;
let outcomeCounter = 0;
let stopCallsUntilFailure: number | undefined;
let permalinkFailuresRemaining = 0;
let slackAddressSequence = 0;
let missingMessageTs: string | undefined;
let updateFailuresRemaining = 0;
let startStreamFailuresRemaining = 0;
// A `chat.update` that answers with a Slack verdict other than 404 — the
// permanent, non-retryable class (`cant_update_message`, `channel_not_found`).
let rejectedUpdateTs: string | undefined;
let rejectedDeleteTs: string | undefined;
let rejectedUpdateCode = "cant_update_message";
let rejectedUpdateMessages: string[] = [];
// A `chat.stopStream` that answers with a Slack API verdict (e.g. the
// documented `rate_limited` spelling), distinct from `stopCallsUntilFailure`'s
// bare, uncoded failure.
let rejectedStopTs: string | undefined;
let rejectedStopCode = "rate_limited";
let postMessageErrorCode: string | undefined;
// A message whose blocks hold this block type is refused with
// `rejectedBlockCode`, as Slack refuses blocks it cannot render.
let rejectedBlockType: string | undefined;
let rejectedBlockCode = "invalid_blocks";
let disableRenderAfterMethod: string | undefined;

type RemoteMessage = {
  channel: string;
  threadTs: string;
  ts: string;
  text: string;
  metadata?: { event_type?: string; event_payload?: Record<string, unknown> };
  streaming?: boolean;
};

const remoteMessages = new Map<string, RemoteMessage>();

function remoteKey(channel: string, ts: string): string {
  return `${channel}:${ts}`;
}

function seedRemoteSlackMessage(channel: string, threadTs: string, ts: string, text: string): void {
  remoteMessages.set(remoteKey(channel, ts), { channel, threadTs, ts, text });
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for test condition");
    await Bun.sleep(5);
  }
}

let nextUpdateBarrier:
  | { started: ReturnType<typeof deferred>; released: ReturnType<typeof deferred> }
  | undefined;

function uniqueSlackAddress(label: string): { channelId: string; threadTs: string } {
  slackAddressSequence++;
  return {
    channelId: `${label}_${slackAddressSequence}`,
    threadTs: `${slackAddressSequence}.1`,
  };
}

/**
 * Backdates `lastUpdatedAt` directly via SQL so a closure appears quiet (or
 * timed out) without a wall-clock sleep — `closureState` reads real time via
 * `new Date()`, so tests inject "elapsed time" by moving the stored
 * timestamp into the past instead.
 */
async function backdateLastUpdated(taskIds: string[], secondsAgo: number): Promise<void> {
  const ts = new Date(Date.now() - secondsAgo * 1_000).toISOString();
  for (const id of taskIds) {
    await getDbClient().run(`UPDATE agent_tasks SET lastUpdatedAt = ? WHERE id = ?`, [ts, id]);
  }
}

/** Lets a test hold one Slack call open (after it is recorded) to observe overlap. */
let apiCallGate: ((method: string) => Promise<void>) | undefined;

const mockApiCall = mock(async (method: string, payload: Record<string, unknown>) => {
  calls.push({ method, payload });
  await apiCallGate?.(method);
  if (
    rejectedBlockType &&
    ["chat.postMessage", "chat.stopStream", "chat.update"].includes(method) &&
    (payload.blocks as { type?: string }[] | undefined)?.some(
      (block) => block.type === rejectedBlockType,
    )
  ) {
    throw { data: { error: rejectedBlockCode } };
  }
  if (method === disableRenderAfterMethod) {
    disableRenderAfterMethod = undefined;
    process.env.SLACK_RENDER_V2 = "false";
  }
  if (method === "conversations.replies") {
    const includeAllMetadata = payload.include_all_metadata === true;
    return {
      ok: true,
      messages: [...remoteMessages.values()]
        .filter((message) => message.channel === payload.channel && message.threadTs === payload.ts)
        .map((message) => ({
          ...message,
          metadata: message.metadata
            ? {
                event_type: message.metadata.event_type,
                ...(includeAllMetadata ? { event_payload: message.metadata.event_payload } : {}),
              }
            : undefined,
        })),
      response_metadata: { next_cursor: "" },
    };
  }
  if (method === "chat.postMessage") {
    if (
      postMessageErrorCode &&
      (payload.blocks as { type?: string }[] | undefined)?.[0]?.type === "markdown"
    ) {
      throw { data: { error: postMessageErrorCode } };
    }
    const ts = `tree.${++treeCounter}`;
    remoteMessages.set(remoteKey(String(payload.channel), ts), {
      channel: String(payload.channel),
      threadTs: String(payload.thread_ts),
      ts,
      text: String(payload.text ?? ""),
      metadata: payload.metadata as RemoteMessage["metadata"],
    });
    return { ok: true, ts };
  }
  if (method === "chat.startStream") {
    if (startStreamFailuresRemaining > 0) {
      startStreamFailuresRemaining--;
      throw { data: { error: "user_not_found" } };
    }
    if (String(payload.markdown_text ?? "").length > 12_000) {
      throw new Error("markdown_text exceeded Slack's streaming limit");
    }
    const ts = `outcome.${++outcomeCounter}`;
    remoteMessages.set(remoteKey(String(payload.channel), ts), {
      channel: String(payload.channel),
      threadTs: String(payload.thread_ts),
      ts,
      text: String(payload.markdown_text ?? ""),
      streaming: true,
    });
    return { ok: true, ts };
  }
  if (method === "chat.appendStream") {
    const message = remoteMessages.get(remoteKey(String(payload.channel), String(payload.ts)));
    if (!message) throw { data: { error: "message_not_found" } };
    message.text += String(payload.markdown_text ?? "");
    return { ok: true };
  }
  if (method === "chat.stopStream") {
    if (stopCallsUntilFailure !== undefined) {
      if (stopCallsUntilFailure === 0) {
        stopCallsUntilFailure = undefined;
        throw new Error("temporary stop failure");
      }
      stopCallsUntilFailure--;
    }
    if (rejectedStopTs === payload.ts) throw { data: { error: rejectedStopCode } };
    const message = remoteMessages.get(remoteKey(String(payload.channel), String(payload.ts)));
    if (!message) throw { data: { error: "message_not_found" } };
    if (!message.streaming) throw { data: { error: "message_not_in_streaming_state" } };
    message.streaming = false;
    return { ok: true };
  }
  if (method === "chat.getPermalink") {
    if (permalinkFailuresRemaining > 0) {
      permalinkFailuresRemaining--;
      throw new Error("temporary permalink failure");
    }
    if (
      missingMessageTs === payload.message_ts ||
      !remoteMessages.has(remoteKey(String(payload.channel), String(payload.message_ts)))
    ) {
      throw { data: { error: "message_not_found" } };
    }
    return {
      ok: true,
      permalink: `https://workspace.slack.com/archives/${payload.channel}/p${String(payload.message_ts).replaceAll(".", "")}`,
    };
  }
  if (method === "chat.update") {
    if (updateFailuresRemaining > 0) {
      updateFailuresRemaining--;
      throw new Error("temporary update failure");
    }
    if (missingMessageTs === payload.ts) throw { data: { error: "message_not_found" } };
    if (rejectedUpdateTs === payload.ts)
      throw {
        data: {
          error: rejectedUpdateCode,
          response_metadata: { messages: rejectedUpdateMessages },
        },
      };
    const message = remoteMessages.get(remoteKey(String(payload.channel), String(payload.ts)));
    if (!message) throw { data: { error: "message_not_found" } };
    if (message.streaming) throw { data: { error: "streaming_state_conflict" } };
    const barrier = nextUpdateBarrier;
    if (barrier) {
      nextUpdateBarrier = undefined;
      barrier.started.resolve();
      await barrier.released.promise;
    }
    message.text = String(payload.text ?? "");
    return { ok: true };
  }
  if (method === "chat.delete") {
    if (rejectedDeleteTs === payload.ts) throw { data: { error: "cant_delete_message" } };
    const key = remoteKey(String(payload.channel), String(payload.ts));
    if (!remoteMessages.delete(key)) throw { data: { error: "message_not_found" } };
    return { ok: true };
  }
  if (method === "auth.test") return { ok: true, team_id: "T_TEST" };
  return { ok: true };
});

mock.module("../slack/app", () => ({
  getSlackApp: () => ({
    client: {
      apiCall: mockApiCall,
      chat: {
        postMessage: (payload: Record<string, unknown>) => mockApiCall("chat.postMessage", payload),
      },
      reactions: {
        add: (payload: Record<string, unknown>) => mockApiCall("reactions.add", payload),
        remove: (payload: Record<string, unknown>) => mockApiCall("reactions.remove", payload),
      },
    },
  }),
}));

async function removeDbFiles() {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await unlink(`${TEST_DB_PATH}${suffix}`);
    } catch {}
  }
}

let originalCombEnabled: string | undefined;

beforeAll(() => {
  originalCombEnabled = process.env.COMB_ENABLED;
  delete process.env.COMB_ENABLED;
  process.env.APP_URL = "https://app.agent-swarm.dev";
  process.env.SLACK_RENDER_V2 = "true";
});

beforeEach(async () => {
  clearVolatileSecretsForTesting();
  process.env.SLACK_RENDER_V2_DELEGATION = "false";
  // On by default; the block-order assertions here predate the 👍/👎 row.
  process.env.SLACK_FEEDBACK_BUTTONS = "false";
  closeDb();
  await removeDbFiles();
  initDb(TEST_DB_PATH);
  await ensureSlackRenderV2Activation();
  calls.length = 0;
  apiCallGate = undefined;
  remoteMessages.clear();
  treeCounter = 0;
  outcomeCounter = 0;
  mockApiCall.mockClear();
  stopCallsUntilFailure = undefined;
  permalinkFailuresRemaining = 0;
  missingMessageTs = undefined;
  updateFailuresRemaining = 0;
  rejectedUpdateTs = undefined;
  rejectedDeleteTs = undefined;
  rejectedUpdateCode = "cant_update_message";
  rejectedUpdateMessages = [];
  rejectedStopTs = undefined;
  rejectedStopCode = "rate_limited";
  postMessageErrorCode = undefined;
  rejectedBlockType = undefined;
  rejectedBlockCode = "invalid_blocks";
  disableRenderAfterMethod = undefined;
  nextUpdateBarrier = undefined;
  _resetSlackRenderV2ForTests();
});

afterAll(async () => {
  if (originalCombEnabled === undefined) delete process.env.COMB_ENABLED;
  else process.env.COMB_ENABLED = originalCombEnabled;
  _resetSlackRenderV2ForTests();
  closeDb();
  await removeDbFiles();
});

/**
 * Raw SQL edits of slack_render_v2_state bypass the repository's 30 s read cache, and a
 * render pass no longer writes the row, so nothing else drops it. The ensure call does
 * (its INSERT is a no-op when the row exists).
 */
async function dropRenderV2StateCache(): Promise<void> {
  await getStorage().repos.slack.ensureRenderV2Activation(new Date().toISOString());
}

describe("Slack error classification", () => {
  test.each([
    "msg_too_long",
    "streaming_state_conflict",
    "message_not_found",
    "channel_not_found",
    "cant_update_message",
    "user_not_found",
  ])("%s is terminal", (code) => {
    expect(isTerminalSlackError({ data: { error: code } })).toBe(true);
  });

  test.each([
    "ratelimited",
    "rate_limited",
    "internal_error",
    "service_unavailable",
    "fatal_error",
    "request_timeout",
  ])("%s is transient", (code) => {
    expect(isTerminalSlackError({ data: { error: code } })).toBe(false);
  });

  test("an error with no Slack code is transient", () => {
    expect(isTerminalSlackError(new Error("socket hang up"))).toBe(false);
  });

  test("slackErrorSummary joins the code and response messages", () => {
    expect(
      slackErrorSummary({
        data: { error: "msg_too_long", response_metadata: { messages: ["[ERROR] text too long"] } },
      }),
    ).toBe("msg_too_long: [ERROR] text too long");
  });
});

describe("Slack renderer v2", () => {
  test("settles the accepted-message reaction after streaming a terminal outcome", async () => {
    const lead = await createAgent({ name: "Reaction Lead", isLead: true, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_RENDER_REACTION");
    const triggerTs = `${slackAddressSequence}.2`;
    const ask = await createTaskExtended("terminal reaction ask", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      slackTriggerMessageTs: triggerTs,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    await startTask(ask.id);
    await ensureSlackThreadTree([ask.id]);
    await completeTask(ask.id, "Done");
    calls.length = 0;

    await processSlackRenderV2();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(calls.filter((call) => call.method === "reactions.remove")).toHaveLength(4);
    expect(calls).toContainEqual({
      method: "reactions.add",
      payload: { channel: channelId, name: "white_check_mark", timestamp: triggerTs },
    });
  });

  test("starts Slack's native working status with the tree and clears it after the outcome card", async () => {
    const lead = await createAgent({ name: "Status Lead", isLead: true, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_RENDER_STATUS");
    const setStatusCalls = () =>
      calls.filter((call) => call.method === "agents.sessions.setStatus");
    const ask = await createTaskExtended("status ask", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    await startTask(ask.id);
    calls.length = 0;

    await ensureSlackThreadTree([ask.id]);
    expect(setStatusCalls().map((call) => call.payload)).toEqual([
      { channel_id: channelId, thread_ts: threadTs, status: "processing" },
    ]);

    // Ticks while the ask runs keep the state without new calls.
    await processSlackRenderV2();
    await processSlackRenderV2();
    expect(setStatusCalls()).toHaveLength(1);

    await completeTask(ask.id, "Done");
    calls.length = 0;
    await processSlackRenderV2();
    await new Promise((resolve) => setTimeout(resolve, 0));

    const methods = calls.map((call) => call.method);
    expect(setStatusCalls().map((call) => call.payload.status)).toEqual(["active"]);
    // Cleared after the card landed, not before, and once.
    expect(methods.indexOf("agents.sessions.setStatus")).toBeGreaterThan(
      methods.indexOf("chat.stopStream"),
    );
    expect(methods).not.toContain("assistant.threads.setStatus");
  });

  test("writes the native status while the tree and the outcome permalink are in flight", async () => {
    const lead = await createAgent({ name: "Overlap Lead", isLead: true, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_RENDER_OVERLAP");
    const ask = await createTaskExtended("overlap ask", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    await startTask(ask.id);

    // Hold each status write until `partner` has been sent since the last
    // `since` call (or a fallback timer fires). Serial code sends `partner`
    // only after the status write returns.
    const overlapsWith = (partner: string, since?: string) => {
      const seen: boolean[] = [];
      apiCallGate = async (method) => {
        if (method !== "agents.sessions.setStatus") return;
        const from = since
          ? calls.findLastIndex((call) => call.method === since) + 1
          : calls.length - 1;
        const sent = () => calls.slice(from).some((call) => call.method === partner);
        await waitFor(sent, 500).catch(() => {});
        seen.push(sent());
      };
      return seen;
    };

    calls.length = 0;
    const treeOverlap = overlapsWith("chat.postMessage");
    await ensureSlackThreadTree([ask.id]);
    expect(treeOverlap).toEqual([true]);

    await completeTask(ask.id, "Done");
    calls.length = 0;
    const permalinkOverlap = overlapsWith("chat.getPermalink", "chat.stopStream");
    await processSlackRenderV2();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(permalinkOverlap).toEqual([true]);
  });

  describe("native status budget across one render tick", () => {
    const setStatusCalls = () =>
      calls.filter((call) => call.method === "agents.sessions.setStatus");

    async function slackAsks(count: number, prefix: string) {
      const lead = await createAgent({ name: `${prefix} Lead`, isLead: true, status: "idle" });
      const asks = [];
      for (let i = 0; i < count; i++) {
        const { channelId, threadTs } = uniqueSlackAddress(`${prefix}_${i}`);
        const ask = await createTaskExtended(`${prefix} ask ${i}`, {
          agentId: lead.id,
          source: "slack",
          slackChannelId: channelId,
          slackThreadTs: threadTs,
          contextKey: slackContextKey({ channelId, threadTs }),
        });
        asks.push({ ask, channelId, threadTs });
      }
      return asks;
    }

    test("tree creation for a burst of new asks starts at most eight status writes per tick", async () => {
      const asks = await slackAsks(12, "C_BURST_TREE");
      calls.length = 0;

      await processSlackRenderV2();
      expect(setStatusCalls()).toHaveLength(8);
      expect(setStatusCalls().every((call) => call.payload.status === "processing")).toBe(true);

      // The threads the cap left out catch up on the next tick, each written once.
      await processSlackRenderV2();
      const written = setStatusCalls().map((call) => call.payload.thread_ts);
      expect(written).toHaveLength(12);
      expect(new Set(written)).toEqual(new Set(asks.map((a) => a.threadTs)));
    });

    test("outcome delivery shares the same budget and the rest clear on the next tick", async () => {
      const asks = await slackAsks(10, "C_BURST_OUTCOME");
      for (const { ask } of asks) await startTask(ask.id);
      // Trees and the initial processing writes happen outside a render tick.
      for (const { ask } of asks) await ensureSlackThreadTree([ask.id]);
      for (const { ask } of asks) await completeTask(ask.id, "Done");
      calls.length = 0;

      await processSlackRenderV2();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(setStatusCalls()).toHaveLength(8);
      expect(setStatusCalls().every((call) => call.payload.status === "active")).toBe(true);

      await processSlackRenderV2();
      await new Promise((resolve) => setTimeout(resolve, 0));
      const cleared = setStatusCalls().map((call) => call.payload.thread_ts);
      expect(cleared).toHaveLength(10);
      expect(new Set(cleared)).toEqual(new Set(asks.map((a) => a.threadTs)));
    });
  });

  for (const delegationEnabled of [false, true]) {
    test(`relays a deferred schedule continuation with delegation=${delegationEnabled}`, async () => {
      process.env.SLACK_RENDER_V2_DELEGATION = String(delegationEnabled);
      if (delegationEnabled) await ensureSlackDelegationActivation();
      const lead = await createAgent({ name: "Continuation Lead", isLead: true, status: "idle" });
      const { channelId, threadTs } = uniqueSlackAddress("C_CONTINUATION");
      const ask = await createTaskExtended("answer when ready", {
        agentId: lead.id,
        source: "slack",
        slackChannelId: channelId,
        slackThreadTs: threadTs,
        contextKey: slackContextKey({ channelId, threadTs }),
      });
      await startTask(ask.id);
      await completeTask(ask.id, "Waiting for the result.", { addTags: ["deferred"] });
      await backdateLastUpdated([ask.id], 20);
      await processSlackRenderV2();
      expect((await getSlackOutcomeMessage(ask.id))?.finalizedAt).toBeTruthy();

      const schedule = await createScheduledTask({
        name: "deferred-answer",
        scheduleType: "one_time",
        taskTemplate: "Deliver the result",
        taskType: "deferred",
        tags: ["deferred"],
        parentTaskId: ask.id,
        targetAgentId: lead.id,
        createdByAgentId: lead.id,
        nextRunAt: new Date().toISOString(),
      });
      const continuation = await createStandaloneScheduleTask(schedule);
      expect(continuation.source).toBe("schedule");
      expect(continuation.scheduleId).toBe(schedule.id);
      expect(continuation.slackChannelId).toBe(channelId);
      expect(continuation.slackThreadTs).toBe(threadTs);
      await startTask(continuation.id);
      await processSlackRenderV2();
      expect(await getSlackOutcomeMessage(continuation.id)).toBeNull();
      await completeTask(continuation.id, "Here is the complete answer.");
      calls.length = 0;

      await processSlackRenderV2();
      await processSlackRenderV2();

      expect((await getSlackOutcomeMessage(continuation.id))?.finalizedAt).toBeTruthy();
      const streams = calls.filter((call) => call.method === "chat.startStream");
      expect(streams).toHaveLength(1);
      expect(streams[0]?.payload).toMatchObject({
        channel: channelId,
        thread_ts: threadTs,
        markdown_text: "✅ Here is the complete answer.",
      });
    });
  }

  describe("outcome window", () => {
    async function finishedWakeInThread(label: string) {
      const lead = await createAgent({ name: `${label} Lead`, isLead: true, status: "idle" });
      const { channelId, threadTs } = uniqueSlackAddress(`C_${label}`);
      const ask = await createTaskExtended("answer when ready", {
        agentId: lead.id,
        source: "slack",
        slackChannelId: channelId,
        slackThreadTs: threadTs,
        contextKey: slackContextKey({ channelId, threadTs }),
      });
      await startTask(ask.id);
      await completeTask(ask.id, "Waiting for the result.", { addTags: ["deferred"] });
      await backdateLastUpdated([ask.id], 20);
      await processSlackRenderV2();
      const schedule = await createScheduledTask({
        name: `deferred-${label}`,
        scheduleType: "one_time",
        taskTemplate: "Deliver the result",
        taskType: "deferred",
        tags: ["deferred"],
        parentTaskId: ask.id,
        targetAgentId: lead.id,
        createdByAgentId: lead.id,
        nextRunAt: new Date().toISOString(),
      });
      const wake = await createStandaloneScheduleTask(schedule);
      await startTask(wake.id);
      return { lead, ask, wake, channelId, threadTs };
    }

    async function backdateFinished(taskIds: string[], daysAgo: number): Promise<void> {
      const ts = new Date(Date.now() - daysAgo * 86_400_000).toISOString();
      for (const id of taskIds) {
        await getDbClient().run(
          "UPDATE agent_tasks SET finishedAt = ?, lastUpdatedAt = ? WHERE id = ?",
          [ts, ts, id],
        );
      }
    }

    function sweepWindow() {
      const now = Date.now();
      return {
        finishedAfter: new Date(now - 4 * 3_600_000).toISOString(),
        closureActiveAfter: new Date(now - 8 * 3_600_000).toISOString(),
        delegationEnabled: false,
      };
    }

    test("a Lead wake that finished long ago gets no card from the sweep or a new thread event", async () => {
      const { lead, wake, channelId, threadTs } = await finishedWakeInThread("STALE_WAKE");
      await completeTask(wake.id, "The answer, two months late.");
      await backdateFinished([wake.id], 60);
      const swept = await getSlackProcessingThreads(false, false, sweepWindow());
      expect(swept).not.toContainEqual({ channelId, threadTs });
      calls.length = 0;

      await processSlackRenderV2();
      await processSlackRenderV2();
      // A new ask in the same old thread renders the thread again.
      const followUp = await createTaskExtended("one more question", {
        agentId: lead.id,
        source: "slack",
        slackChannelId: channelId,
        slackThreadTs: threadTs,
        contextKey: slackContextKey({ channelId, threadTs }),
      });
      await startTask(followUp.id);
      await completeTask(followUp.id, "Fresh answer.");
      await backdateLastUpdated([followUp.id], 20);
      await processSlackRenderV2();

      expect(await getSlackOutcomeMessage(wake.id)).toBeNull();
      expect((await getSlackOutcomeMessage(followUp.id))?.finalizedAt).toBeTruthy();
      const streams = calls.filter((call) => call.method === "chat.startStream");
      expect(streams.map((call) => call.payload.markdown_text)).toEqual(["✅ Fresh answer."]);
    });

    test("an ask that finished long ago gets no card when its thread renders again", async () => {
      const lead = await createAgent({ name: "Old Ask Lead", isLead: true, status: "idle" });
      const { channelId, threadTs } = uniqueSlackAddress("C_STALE_ASK");
      const ask = await createTaskExtended("old question", {
        agentId: lead.id,
        source: "slack",
        slackChannelId: channelId,
        slackThreadTs: threadTs,
        contextKey: slackContextKey({ channelId, threadTs }),
      });
      await startTask(ask.id);
      await completeTask(ask.id, "Old answer.");
      await backdateFinished([ask.id], 30);
      calls.length = 0;

      await processSlackRenderV2();

      expect(await getSlackOutcomeMessage(ask.id)).toBeNull();
      expect(calls.filter((call) => call.method === "chat.startStream")).toHaveLength(0);
    });

    for (const delegationEnabled of [false, true]) {
      test(`upgrading an install with uncarded terminal history posts no old cards, delegation=${delegationEnabled}`, async () => {
        process.env.SLACK_RENDER_V2_DELEGATION = String(delegationEnabled);
        const lead = await createAgent({ name: "Upgrade Lead", isLead: true, status: "idle" });
        const worker = await createAgent({ name: "Upgrade Worker", isLead: false, status: "idle" });
        const longAgo = new Date(Date.now() - 30 * 86_400_000).toISOString();
        // Pre-upgrade state: render v2 and delegation active for months, no
        // reconcile cursor, and terminal Slack history with no outcome card,
        // slackReplySent = 0 and no relay obligation.
        await getDbClient().run(
          `UPDATE slack_render_v2_state SET activated_at = ?, delegation_activated_at = ?,
             reconcile_cursors = '{}' WHERE id = 1`,
          ["2000-01-01T00:00:00.000Z", "2000-01-01T00:00:00.000Z"],
        );
        await dropRenderV2StateCache();
        const insert = getDb().query(`INSERT INTO agent_tasks
          (id, task, status, source, agentId, taskType, parentTaskId, slackChannelId, slackThreadTs,
           output, createdAt, lastUpdatedAt, finishedAt)
          VALUES (?, 'old work', 'completed', ?, ?, ?, ?, ?, ?, 'old answer', ?, ?, ?)`);
        getDb()
          .transaction(() => {
            for (let i = 0; i < 60; i++) {
              const channelId = `C_UPGRADE_${i}`;
              const ask = crypto.randomUUID();
              insert.run(
                ask,
                "slack",
                lead.id,
                null,
                null,
                channelId,
                "1.0",
                longAgo,
                longAgo,
                longAgo,
              );
              insert.run(
                crypto.randomUUID(),
                "schedule",
                lead.id,
                "deferred",
                ask,
                channelId,
                "1.0",
                longAgo,
                longAgo,
                longAgo,
              );
              insert.run(
                crypto.randomUUID(),
                "mcp",
                worker.id,
                null,
                ask,
                channelId,
                "1.0",
                longAgo,
                longAgo,
                longAgo,
              );
            }
          })
          .immediate();
        calls.length = 0;

        // 180 terminal rows at 50 per page: four ticks lap the terminal cursor.
        for (let tick = 0; tick < 4; tick++) await processSlackRenderV2();

        const outcomes = await getDbClient().get<{ n: number }>(
          "SELECT COUNT(*) AS n FROM slack_messages WHERE kind = 'outcome'",
        );
        expect(outcomes?.n).toBe(0);
        expect(calls.filter((call) => call.method === "chat.startStream")).toHaveLength(0);

        // A task that finishes after the upgrade still gets its card.
        const { channelId, threadTs } = uniqueSlackAddress("C_AFTER_UPGRADE");
        const fresh = await createTaskExtended("new question", {
          agentId: lead.id,
          source: "slack",
          slackChannelId: channelId,
          slackThreadTs: threadTs,
          contextKey: slackContextKey({ channelId, threadTs }),
        });
        await startTask(fresh.id);
        await completeTask(fresh.id, "New answer.");
        await backdateLastUpdated([fresh.id], 20);
        // No event bus here, so the sweep finds it within one lap of the cursor.
        for (let tick = 0; tick < 5; tick++) await processSlackRenderV2();

        expect((await getSlackOutcomeMessage(fresh.id))?.finalizedAt).toBeTruthy();
        expect(calls.filter((call) => call.method === "chat.startStream")).toHaveLength(1);
      });
    }

    for (const answeredBy of ["agent reply", "outcome card", "own slack-reply"] as const) {
      test(`a fresh Lead wake already answered by ${answeredBy} gets no card`, async () => {
        const { lead, ask, wake, channelId, threadTs } = await finishedWakeInThread(
          answeredBy.replace(/\W/g, "_").toUpperCase(),
        );
        if (answeredBy === "own slack-reply") {
          await markTaskSlackReplySent(wake.id);
        } else {
          const other =
            answeredBy === "agent reply"
              ? ask
              : await createTaskExtended("another lead answer", {
                  agentId: lead.id,
                  source: "mcp",
                  slackChannelId: channelId,
                  slackThreadTs: threadTs,
                });
          // A finished task, so the sweep's active page does not flag the thread for it.
          if (other.id !== ask.id) await completeTask(other.id, "Already answered.");
          await recordSlackMessage({
            contextKey: slackContextKey({ channelId, threadTs }),
            channelId,
            threadTs,
            ts: `${slackAddressSequence}.77`,
            kind: answeredBy === "agent reply" ? "agent" : "outcome",
            taskId: other.id,
            finalized: true,
          });
        }
        await completeTask(wake.id, "Same answer again.");
        const swept = await getSlackProcessingThreads(false, false, sweepWindow());
        expect(swept).not.toContainEqual({ channelId, threadTs });
        calls.length = 0;

        await processSlackRenderV2();

        expect(await getSlackOutcomeMessage(wake.id)).toBeNull();
        expect(calls.filter((call) => call.method === "chat.startStream")).toHaveLength(0);
      });
    }
  });

  for (const delegationEnabled of [false, true]) {
    for (const status of ["completed", "failed"] as const) {
      test(`worker deferred ${status} wake posts no outcome with delegation=${delegationEnabled}`, async () => {
        process.env.SLACK_RENDER_V2_DELEGATION = String(delegationEnabled);
        if (delegationEnabled) await ensureSlackDelegationActivation();
        const worker = await createAgent({ name: "Fast Coder", isLead: false, status: "idle" });
        const { channelId, threadTs } = uniqueSlackAddress("C_WORKER_WAKE");
        const wake = await createTaskExtended("Check PR #2136 CI at the expected head", {
          agentId: worker.id,
          source: "schedule",
          taskType: "deferred",
          slackChannelId: channelId,
          slackThreadTs: threadTs,
          contextKey: slackContextKey({ channelId, threadTs }),
        });
        await startTask(wake.id);
        await ensureSlackThreadTree([wake.id]);
        await processSlackRenderV2();
        if (status === "failed") {
          await failTask(wake.id, "CI is failing at expected head");
        } else {
          await completeTask(wake.id, "CI is green at expected head");
        }
        calls.length = 0;

        await processSlackRenderV2();
        await processSlackRenderV2();

        expect(await getSlackOutcomeMessage(wake.id)).toBeNull();
        expect(calls.filter((call) => call.method === "chat.startStream")).toHaveLength(0);
      });
    }
  }

  test("does not relay an ordinary scheduled task without Slack context", async () => {
    const schedule = await createScheduledTask({
      name: "ordinary-maintenance",
      scheduleType: "one_time",
      taskTemplate: "Run maintenance",
      taskType: "maintenance",
      nextRunAt: new Date().toISOString(),
    });
    const task = await createStandaloneScheduleTask(schedule);
    await startTask(task.id);
    await completeTask(task.id, "Maintenance completed.");
    await processSlackRenderV2();
    expect(await getSlackOutcomeMessage(task.id)).toBeNull();
    expect(calls).toHaveLength(0);
  });

  test("defaults on and accepts an explicit opt-out", () => {
    const previous = process.env.SLACK_RENDER_V2;
    delete process.env.SLACK_RENDER_V2;
    expect(isSlackRenderV2Enabled()).toBe(true);
    process.env.SLACK_RENDER_V2 = "false";
    expect(isSlackRenderV2Enabled()).toBe(false);
    if (previous === undefined) delete process.env.SLACK_RENDER_V2;
    else process.env.SLACK_RENDER_V2 = previous;
  });

  test("does not backfill historical Slack tasks when v2 is first enabled", async () => {
    const lead = await createAgent({ name: "Upgrade Lead", isLead: true, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_UPGRADE_HISTORY");
    const ask = await createTaskExtended("historical ask", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    await startTask(ask.id);
    await completeTask(ask.id, "This historical result must not be replayed.");
    await getDbClient().run(
      `UPDATE agent_tasks SET createdAt = ?, lastUpdatedAt = ? WHERE id = ?`,
      ["2025-01-01T00:00:00.000Z", "2025-01-01T00:01:00.000Z", ask.id],
    );
    await getDbClient().run(`DELETE FROM slack_render_v2_state`);
    await dropRenderV2StateCache();
    calls.length = 0;

    await processSlackRenderV2();

    expect(await getSlackRenderV2ActivatedAt()).not.toBeNull();
    expect(await getDbClient().query(`SELECT * FROM slack_messages`)).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });

  test("reuses the persisted activation watermark after a restart", async () => {
    const testGlobals = globalThis as typeof globalThis & {
      __testMigrationTemplate?: Uint8Array;
    };
    const migrationTemplate = testGlobals.__testMigrationTemplate;
    closeDb();
    await removeDbFiles();
    delete testGlobals.__testMigrationTemplate;
    try {
      initDb(TEST_DB_PATH);
      const lead = await createAgent({ name: "Restart Lead", isLead: true, status: "idle" });
      const { channelId, threadTs } = uniqueSlackAddress("C_RESTART_HISTORY");
      const ask = await createTaskExtended("old ask before restart", {
        agentId: lead.id,
        source: "slack",
        slackChannelId: channelId,
        slackThreadTs: threadTs,
        contextKey: slackContextKey({ channelId, threadTs }),
      });
      await startTask(ask.id);
      await getDbClient().run(
        `UPDATE agent_tasks SET createdAt = ?, lastUpdatedAt = ? WHERE id = ?`,
        ["2025-02-01T00:00:00.000Z", "2025-02-01T00:01:00.000Z", ask.id],
      );

      await processSlackRenderV2();
      const firstActivation = await getSlackRenderV2ActivatedAt();
      closeDb();
      initDb(TEST_DB_PATH);
      _resetSlackRenderV2ForTests();
      calls.length = 0;

      await processSlackRenderV2();

      expect(firstActivation).not.toBeNull();
      expect(await getSlackRenderV2ActivatedAt()).toBe(firstActivation);
      expect(calls).toHaveLength(0);
    } finally {
      closeDb();
      if (migrationTemplate) testGlobals.__testMigrationTemplate = migrationTemplate;
      await removeDbFiles();
    }
  });

  test("keeps an accidental old tree active only for post-activation asks", async () => {
    const lead = await createAgent({ name: "Existing Tree Lead", isLead: true, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_EXISTING_TREE");
    const contextKey = slackContextKey({ channelId, threadTs });
    const oldAsk = await createTaskExtended("old ask with an accidental tree", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey,
    });
    await startTask(oldAsk.id);
    const tree = await ensureSlackThreadTree([oldAsk.id]);
    await completeTask(oldAsk.id, "Old outcome must remain suppressed.");
    await getDbClient().run(`UPDATE agent_tasks SET createdAt = ? WHERE id = ?`, [
      "2025-03-01T00:00:00.000Z",
      oldAsk.id,
    ]);
    await getDbClient().run(`UPDATE slack_render_v2_state SET activated_at = ? WHERE id = 1`, [
      "2026-01-01T00:00:00.000Z",
    ]);
    await dropRenderV2StateCache();
    const newAsk = await createTaskExtended("new ask in the existing thread", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey,
    });
    await startTask(newAsk.id);
    await completeTask(newAsk.id, "Only this new outcome should be rendered.");
    calls.length = 0;
    _resetSlackRenderV2ForTests();

    await processSlackRenderV2();

    expect((await getSlackTreeMessageByThread(channelId, threadTs))?.id).toBe(tree?.id);
    expect(await getSlackOutcomeMessage(oldAsk.id)).toBeNull();
    expect((await getSlackOutcomeMessage(newAsk.id))?.finalizedAt).toBeDefined();
    expect(calls.filter((call) => call.method === "chat.startStream")).toHaveLength(1);
  });

  test("does not verify an old missing outcome when new active work awakens its tree", async () => {
    const lead = await createAgent({
      name: "Active Existing Tree Lead",
      isLead: true,
      status: "idle",
    });
    const { channelId, threadTs } = uniqueSlackAddress("C_ACTIVE_EXISTING_TREE");
    const contextKey = slackContextKey({ channelId, threadTs });
    const oldAsk = await createTaskExtended("old terminal ask without an outcome", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey,
    });
    await startTask(oldAsk.id);
    const tree = await ensureSlackThreadTree([oldAsk.id]);
    await completeTask(oldAsk.id, "This old outcome must not trigger tree verification.");
    await getDbClient().run(`UPDATE agent_tasks SET createdAt = ? WHERE id = ?`, [
      "2025-04-01T00:00:00.000Z",
      oldAsk.id,
    ]);
    await getDbClient().run(`UPDATE slack_render_v2_state SET activated_at = ? WHERE id = 1`, [
      "2026-01-01T00:00:00.000Z",
    ]);
    await dropRenderV2StateCache();
    const activeAsk = await createTaskExtended("new active ask in the old thread", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey,
    });
    await startTask(activeAsk.id);
    calls.length = 0;
    _resetSlackRenderV2ForTests();

    await processSlackRenderV2();

    expect(calls.some((call) => call.method === "chat.getPermalink")).toBe(false);
    expect(calls.some((call) => call.method === "chat.postMessage")).toBe(false);
    expect((await getSlackTreeMessageByThread(channelId, threadTs))?.id).toBe(tree?.id);
    expect(await getSlackOutcomeMessage(oldAsk.id)).toBeNull();
  });

  test("stops an in-flight discovery pass after v2 is disabled", async () => {
    const lead = await createAgent({ name: "Kill Switch Lead", isLead: true, status: "idle" });
    for (const label of ["first", "second"]) {
      const { channelId, threadTs } = uniqueSlackAddress(`C_KILL_${label}`);
      const ask = await createTaskExtended(`${label} ask`, {
        agentId: lead.id,
        source: "slack",
        slackChannelId: channelId,
        slackThreadTs: threadTs,
        contextKey: slackContextKey({ channelId, threadTs }),
      });
      await startTask(ask.id);
    }
    disableRenderAfterMethod = "chat.postMessage";

    try {
      await processSlackRenderV2();
      expect(calls.filter((call) => call.method === "chat.postMessage")).toHaveLength(1);
      expect(
        await getDbClient().query(`SELECT * FROM slack_messages WHERE kind = 'tree'`),
      ).toHaveLength(1);
    } finally {
      process.env.SLACK_RENDER_V2 = "true";
    }
  });

  test("retries Slack rate limits using the advertised backoff", async () => {
    const apiCall = mock()
      .mockRejectedValueOnce({ code: "slack_webapi_rate_limited_error", retryAfter: 0 })
      .mockResolvedValueOnce({ ok: true, ts: "retried.1" });

    const result = await callSlackWithRetry(
      { apiCall } as unknown as Parameters<typeof callSlackWithRetry>[0],
      "chat.update",
      { channel: "C_RETRY", ts: "1.1", text: "updated" },
    );

    expect(result.ts).toBe("retried.1");
    expect(apiCall).toHaveBeenCalledTimes(2);
  });

  test("persists the tree timestamp before permalink resolution and reuses it on retry", async () => {
    const lead = await createAgent({ name: "Permalink Lead", isLead: true, status: "idle" });
    const channelId = "C_TREE_PERMALINK";
    const threadTs = "150.1";
    const contextKey = slackContextKey({ channelId, threadTs });
    const ask = await createTaskExtended("permalink recovery", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey,
    });
    permalinkFailuresRemaining = 1;

    await expect(ensureSlackThreadTree([ask.id])).rejects.toThrow("temporary permalink failure");
    const persisted = await getSlackTreeMessage(contextKey);
    expect(persisted?.ts).toBeDefined();
    expect(persisted?.permalink).toBeUndefined();
    expect(calls.filter((call) => call.method === "chat.postMessage")).toHaveLength(1);
    expect(calls.find((call) => call.method === "chat.postMessage")?.payload).toMatchObject({
      unfurl_links: false,
      unfurl_media: false,
      username: getAgentDisplayName(lead),
      icon_emoji: getAgentEmoji(lead),
    });

    calls.length = 0;
    const recovered = await ensureSlackThreadTree([ask.id]);
    expect(recovered?.ts).toBe(persisted?.ts);
    expect(recovered?.permalink).toContain("workspace.slack.com");
    expect(calls.some((call) => call.method === "chat.postMessage")).toBe(false);
    _resetSlackRenderV2ForTests();
  });

  test("reconciles a tree accepted before its timestamp bind without reposting", async () => {
    const lead = await createAgent({ name: "Tree Crash Lead", isLead: true, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_TREE_BIND_CRASH");
    const contextKey = slackContextKey({ channelId, threadTs });
    const ask = await createTaskExtended("survive tree bind crash", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey,
    });
    await startTask(ask.id);
    await getDbClient().run(`CREATE TRIGGER fail_tree_timestamp_bind
      BEFORE UPDATE OF ts ON slack_messages
      WHEN OLD.kind = 'tree' AND OLD.ts LIKE 'pending:%'
      BEGIN SELECT RAISE(ABORT, 'simulated tree bind crash'); END`);

    await expect(ensureSlackThreadTree([ask.id])).rejects.toThrow("simulated tree bind crash");
    const pending = (await getSlackTreeMessage(contextKey))!;
    expect(isPendingSlackMessage(pending)).toBe(true);
    expect(calls.filter((call) => call.method === "chat.postMessage")).toHaveLength(1);
    expect(
      [...remoteMessages.values()].filter((message) => message.channel === channelId),
    ).toHaveLength(1);

    await getDbClient().run("DROP TRIGGER fail_tree_timestamp_bind");
    await completeTask(ask.id, "The tree state changed while its timestamp was not bound.");
    calls.length = 0;
    const recovered = await ensureSlackThreadTree([ask.id]);

    expect(isPendingSlackMessage(recovered!)).toBe(false);
    expect(recovered?.id).toBe(pending.id);
    expect(calls.some((call) => call.method === "chat.postMessage")).toBe(false);
    const replies = calls.find((call) => call.method === "conversations.replies");
    expect(replies?.payload.include_all_metadata).toBe(true);
    expect(calls.find((call) => call.method === "chat.update")?.payload).toMatchObject({
      unfurl_links: false,
      unfurl_media: false,
    });
    const remote = remoteMessages.get(remoteKey(channelId, recovered!.ts));
    expect(remote?.text).toContain("✅");
    expect(
      [...remoteMessages.values()].filter((message) => message.channel === channelId),
    ).toHaveLength(1);
  });

  test("reuses the physical thread tree when a later task has a different context key", async () => {
    const lead = await createAgent({ name: "Thread Identity Lead", isLead: true, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_THREAD_IDENTITY");
    const first = await createTaskExtended("first context", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey: `custom:first:${channelId}`,
    });
    const second = await createTaskExtended("second context", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey: `custom:second:${channelId}`,
    });

    const [tree, reused] = await Promise.all([
      ensureSlackThreadTree([first.id]),
      ensureSlackThreadTree([second.id]),
    ]);

    expect(reused?.id).toBe(tree?.id);
    expect(calls.filter((call) => call.method === "chat.postMessage")).toHaveLength(1);
    await failTask(first.id, "test cleanup");
    await failTask(second.id, "test cleanup");
  });

  test("formats compact elapsed time without spaces", () => {
    const start = new Date("2026-07-31T20:00:00.000Z");
    expect(formatV2Duration(start, new Date("2026-07-31T20:07:51.000Z"))).toBe("7m51s");
    expect(formatV2Duration(start, new Date("2026-07-31T20:16:01.000Z"))).toBe("16m01s");
    expect(formatV2Duration(start, new Date("2026-07-31T20:12:00.000Z"))).toBe("12m");
  });

  test("renders the frozen context tree without permalink backlinks", async () => {
    const lead = await createAgent({ name: "Lead", isLead: true, status: "idle" });
    const researcher = await createAgent({ name: "Researcher", isLead: false, status: "idle" });
    const contextKey = slackContextKey({ channelId: "C_TREE_SHAPE", threadTs: "100.1" });
    const ask = await createTaskExtended("format tests", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: "C_TREE_SHAPE",
      slackThreadTs: "100.1",
      slackTriggerMessageTs: "100.2",
      contextKey,
    });
    const child = await createTaskExtended("research exact Slack API behavior", {
      agentId: researcher.id,
      source: "mcp",
      parentTaskId: ask.id,
      followUpConfig: { disabled: true },
    });
    const grandchild = await createTaskExtended("verify payload", {
      agentId: researcher.id,
      source: "mcp",
      parentTaskId: child.id,
      followUpConfig: { disabled: true },
    });
    const secondAsk = await createTaskExtended("this PR", {
      agentId: lead.id,
      source: "slack",
      parentTaskId: grandchild.id,
      slackChannelId: "C_TREE_SHAPE",
      slackThreadTs: "100.1",
      slackTriggerMessageTs: "100.3",
      contextKey,
    });
    expect((await getTaskById(ask.id))?.slackTriggerMessageTs).toBe("100.2");
    expect((await getTaskById(child.id))?.slackTriggerMessageTs).toBeUndefined();
    expect((await getTaskById(grandchild.id))?.slackTriggerMessageTs).toBeUndefined();
    const fixedStart = new Date("2026-07-31T20:00:00.000Z").toISOString();
    const now = new Date("2026-07-31T20:08:05.000Z");
    const finishedAt = new Date("2026-07-31T20:04:00.000Z").toISOString();
    const outcomeUrl = "https://workspace.slack.com/archives/C_TREE_SHAPE/p1004";
    const triggerLinks = new Map([
      [ask.id, "https://workspace.slack.com/archives/C_TREE_SHAPE/p1002"],
      [secondAsk.id, "https://workspace.slack.com/archives/C_TREE_SHAPE/p1003"],
    ]);
    const text = await renderThreadTree(
      [
        { ...ask, createdAt: fixedStart },
        { ...child, createdAt: fixedStart, progress: "Reading **Slack docs** carefully" },
        {
          ...grandchild,
          createdAt: fixedStart,
          status: "completed" as const,
          finishedAt,
        },
        {
          ...secondAsk,
          task: "<thread_context>\nold context\n</thread_context>\n\n[Thread follow-up — 1 message(s) buffered]\n\nship this PR",
          createdAt: fixedStart,
        },
      ],
      new Map([[grandchild.id, outcomeUrl]]),
      now,
      triggerLinks,
    );

    expect(text).toBe(
      [
        "🧵 🔄 working — 8m05s",
        ` ↳ ▶️ format tests · 8m05s · <https://app.agent-swarm.dev/tasks/${ask.id}|\`${ask.id.slice(0, 8)}\`>`,
        `    ↳ ▶️ Researcher · 8m05s · <https://app.agent-swarm.dev/tasks/${child.id}|\`${child.id.slice(0, 8)}\`> · Reading *Slack docs* carefully…`,
        `       ↳ ✅ Researcher · 4m · <https://app.agent-swarm.dev/tasks/${grandchild.id}|\`${grandchild.id.slice(0, 8)}\`>`,
        ` ↳ ▶️ ship this PR · 8m05s · <https://app.agent-swarm.dev/tasks/${secondAsk.id}|\`${secondAsk.id.slice(0, 8)}\`>`,
      ].join("\n"),
    );
  });

  test("glyphs: running vs stalled in_progress, and a pending task blocked on a dependency", async () => {
    const lead = await createAgent({ name: "Glyph Lead", isLead: true, status: "idle" });
    const worker = await createAgent({ name: "Glyph Worker", isLead: false, status: "idle" });
    const ask = await createTaskExtended("glyph ask", { agentId: lead.id, source: "slack" });
    const freshRunning = await createTaskExtended("fresh running child", {
      agentId: worker.id,
      source: "mcp",
      parentTaskId: ask.id,
      followUpConfig: { disabled: true },
    });
    const stalledRunning = await createTaskExtended("stalled running child", {
      agentId: worker.id,
      source: "mcp",
      parentTaskId: ask.id,
      followUpConfig: { disabled: true },
    });
    const blocker = await createTaskExtended("blocker", { agentId: worker.id, source: "mcp" });
    const blockedChild = await createTaskExtended("blocked child", {
      agentId: worker.id,
      source: "mcp",
      parentTaskId: ask.id,
      dependsOn: [blocker.id],
      followUpConfig: { disabled: true },
    });

    const now = new Date();
    const sixteenMinAgo = new Date(now.getTime() - 16 * 60_000).toISOString();

    const text = await renderThreadTree(
      [
        { ...ask, status: "pending" as const },
        { ...freshRunning, status: "in_progress" as const, lastUpdatedAt: now.toISOString() },
        { ...stalledRunning, status: "in_progress" as const, lastUpdatedAt: sixteenMinAgo },
        { ...blockedChild, status: "pending" as const },
      ],
      new Map(),
      now,
    );

    const lines = text.split("\n");
    const freshLine = lines.find((line) => line.includes(getTaskLink(freshRunning.id)));
    const stalledLine = lines.find((line) => line.includes(getTaskLink(stalledRunning.id)));
    const blockedLine = lines.find((line) => line.includes(getTaskLink(blockedChild.id)));
    expect(freshLine).toContain("🔄");
    expect(stalledLine).toContain("⚠️");
    expect(blockedLine).toContain("⛔");
  });

  test.each([
    [undefined, 15],
    ["", 15],
    [" ", 15],
    ["-1", 15],
    ["0", 15],
    ["NaN", 15],
    ["invalid", 15],
    ["Infinity", 15],
    ["-Infinity", 15],
    ["1e309", 15],
    ["5", 5],
    ["30", 30],
    ["0.5", 0.5],
  ] as const)("SLACK_TREE_STALL_MIN=%s uses the expected stall threshold", async (value, minutes) => {
    const previous = process.env.SLACK_TREE_STALL_MIN;
    try {
      if (value === undefined) delete process.env.SLACK_TREE_STALL_MIN;
      else process.env.SLACK_TREE_STALL_MIN = value;

      const ask = await createTaskExtended("stall threshold ask", { source: "slack" });
      const now = new Date();
      for (const [idleMs, stalled] of [
        [0, false],
        [minutes * 60_000 - 1, false],
        [minutes * 60_000, true],
      ] as const) {
        const text = await renderThreadTree(
          [
            {
              ...ask,
              status: "in_progress" as const,
              lastUpdatedAt: new Date(now.getTime() - idleMs).toISOString(),
            },
          ],
          new Map(),
          now,
        );
        expect(text.split("\n")[0]).toStartWith(stalled ? "🧵 ⚠️ stalled" : "🧵 🔄 working");
        const taskLine = text.split("\n").find((line) => line.includes(getTaskLink(ask.id)));
        expect(taskLine).toContain(stalled ? "⚠️" : "🔄");
      }
    } finally {
      if (previous === undefined) delete process.env.SLACK_TREE_STALL_MIN;
      else process.env.SLACK_TREE_STALL_MIN = previous;
    }
  });

  test("header transitions from active to stalled to done", async () => {
    const lead = await createAgent({ name: "Header Lead", isLead: true, status: "idle" });
    const worker = await createAgent({ name: "Header Worker", isLead: false, status: "idle" });
    const ask = await createTaskExtended("header ask", { agentId: lead.id, source: "slack" });
    const child = await createTaskExtended("header child", {
      agentId: worker.id,
      source: "mcp",
      parentTaskId: ask.id,
      followUpConfig: { disabled: true },
    });
    const now = new Date();

    const activeText = await renderThreadTree(
      [
        { ...ask, status: "in_progress" as const, lastUpdatedAt: now.toISOString() },
        { ...child, status: "in_progress" as const, lastUpdatedAt: now.toISOString() },
      ],
      new Map(),
      now,
    );
    expect(activeText.startsWith("🧵 🔄 working")).toBe(true);

    const sixteenMinAgo = new Date(now.getTime() - 16 * 60_000).toISOString();
    const stalledText = await renderThreadTree(
      [
        { ...ask, status: "in_progress" as const, lastUpdatedAt: now.toISOString() },
        { ...child, status: "in_progress" as const, lastUpdatedAt: sixteenMinAgo },
      ],
      new Map(),
      now,
    );
    expect(stalledText.startsWith("🧵 ⚠️ stalled")).toBe(true);

    const doneText = await renderThreadTree(
      [
        {
          ...ask,
          status: "completed" as const,
          lastUpdatedAt: now.toISOString(),
          finishedAt: now.toISOString(),
        },
        {
          ...child,
          status: "completed" as const,
          lastUpdatedAt: now.toISOString(),
          finishedAt: now.toISOString(),
        },
      ],
      new Map(),
      now,
    );
    expect(doneText.startsWith("🧵 ✅ done")).toBe(true);
  });

  test("the completed glyph follows SLACK_STATUS_ICON_COMPLETED in tree, header and cards", async () => {
    const lead = await createAgent({ name: "Icon Lead", isLead: true, status: "idle" });
    const ask = await createTaskExtended("icon ask", { agentId: lead.id, source: "slack" });
    const now = new Date();
    const done = {
      ...ask,
      status: "completed" as const,
      output: "Shipped.",
      lastUpdatedAt: now.toISOString(),
      finishedAt: now.toISOString(),
    };

    const defaultTree = await renderThreadTree([done], new Map(), now);
    expect(defaultTree.startsWith("🧵 ✅ done")).toBe(true);
    expect(defaultTree).toContain("↳ ✅ ");
    expect(await childOutcomeContent(done, false)).toBe("↳ ✅ Icon Lead — result: Shipped.");

    process.env.SLACK_STATUS_ICON_COMPLETED = ":bee-lgtm:";
    try {
      const tree = await renderThreadTree([done], new Map(), now);
      expect(tree.startsWith("🧵 :bee-lgtm: done")).toBe(true);
      expect(tree).toContain("↳ :bee-lgtm: ");
      expect(tree).not.toContain("✅");
      expect(await childOutcomeContent(done, false)).toBe(
        "↳ :bee-lgtm: Icon Lead — result: Shipped.",
      );
      expect(await childOutcomeContent(done, true)).toBe("↳ :bee-lgtm: Icon Lead completed");

      process.env.SLACK_STATUS_ICON_COMPLETED = "";
      const withoutIcon = await renderThreadTree([done], new Map(), now);
      expect(withoutIcon.startsWith("🧵 done")).toBe(true);
      expect(withoutIcon).toContain("↳ ");
      expect(withoutIcon).not.toContain("↳  ");
      expect(await childOutcomeContent(done, false)).toBe("↳ Icon Lead — result: Shipped.");
      expect(await childOutcomeContent(done, true)).toBe("↳ Icon Lead completed");

      // Only the completed glyph moves; failure keeps its own icon.
      expect(
        await childOutcomeContent({ ...done, status: "failed", failureReason: "boom" }, false),
      ).toBe("↳ ❌ Icon Lead — failed: boom");
    } finally {
      delete process.env.SLACK_STATUS_ICON_COMPLETED;
    }
  });

  test("a parked deferral reads waiting, and done once its wake-up settles", async () => {
    const lead = await createAgent({ name: "Parked Header Lead", isLead: true, status: "idle" });
    const ask = await createTaskExtended("parked header ask", {
      agentId: lead.id,
      source: "slack",
    });
    const now = new Date();
    const parked = {
      ...ask,
      status: "completed" as const,
      deferredAt: now.toISOString(),
      lastUpdatedAt: now.toISOString(),
      finishedAt: now.toISOString(),
    };

    // Stored `completed`, but nothing has answered the ask yet.
    const waitingText = await renderThreadTree([parked], new Map(), now);
    expect(waitingText.startsWith("🧵 ⏳ waiting")).toBe(true);
    expect(waitingText).toContain("↳ ⏳ parked header ask");

    const wake = {
      ...parked,
      id: crypto.randomUUID(),
      source: "schedule" as const,
      taskType: "deferred",
      parentTaskId: ask.id,
      deferredAt: undefined,
    };
    const doneText = await renderThreadTree([parked, wake], new Map(), now);
    expect(doneText.startsWith("🧵 ✅ done")).toBe(true);
    // The ask's own line settles with its wake-up, not only the header.
    expect(doneText).not.toContain("⏳");
    expect(doneText).toContain("↳ ✅ parked header ask");
  });

  test("does not resolve or render direct-trigger permalink backlinks", async () => {
    const lead = await createAgent({ name: "Trigger Lead", isLead: true, status: "idle" });
    const worker = await createAgent({ name: "Trigger Worker", isLead: false, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_TRIGGER_LINKS");
    const contextKey = slackContextKey({ channelId, threadTs });
    const firstTs = `${slackAddressSequence}.2`;
    const secondTs = `${slackAddressSequence}.3`;
    seedRemoteSlackMessage(channelId, threadTs, firstTs, "first human ask");
    seedRemoteSlackMessage(channelId, threadTs, secondTs, "second human ask");
    const first = await createTaskExtended("first human ask", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      slackTriggerMessageTs: firstTs,
      contextKey,
    });
    const child = await createTaskExtended("delegated work", {
      agentId: worker.id,
      source: "mcp",
      parentTaskId: first.id,
      followUpConfig: { disabled: true },
    });
    const second = await createTaskExtended("second human ask", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      slackTriggerMessageTs: secondTs,
      contextKey,
    });

    await ensureSlackThreadTree([first.id, child.id, second.id]);

    const posted = calls.find((call) => call.method === "chat.postMessage")!;
    expect(posted.payload.text).not.toContain(`p${firstTs.replaceAll(".", "")}|↵>`);
    expect(posted.payload.text).not.toContain(`p${secondTs.replaceAll(".", "")}|↵>`);
    expect(String(posted.payload.text)).not.toContain("|↵>");
    expect(String(posted.payload.text)).not.toContain("↩");
    expect(String(posted.payload.text)).not.toContain(":leftwards_arrow_with_hook:");
    expect(calls.filter((call) => call.method === "chat.getPermalink")).toHaveLength(1);
    const blocks = posted.payload.blocks as Array<{
      type: string;
      elements: Array<{ type: string; text: string }>;
    }>;
    expect(blocks.every((block) => block.type === "context")).toBe(true);
    expect(blocks.every((block) => block.elements[0]?.type === "mrkdwn")).toBe(true);
  });

  test("collapses older tasks before a persistent tree exceeds Slack's section limit", async () => {
    const lead = await createAgent({ name: "Overflow Lead", isLead: true, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_TREE_OVERFLOW");
    const tasks: AgentTask[] = [];
    for (let index = 0; index < 80; index++) {
      tasks.push(
        await createTaskExtended(`overflow task ${index} ${"x".repeat(60)}`, {
          agentId: lead.id,
          source: "slack",
          slackChannelId: channelId,
          slackThreadTs: threadTs,
          contextKey: slackContextKey({ channelId, threadTs }),
        }),
      );
    }

    await ensureSlackThreadTree([tasks.at(-1)!.id]);

    const posted = calls.find(
      (call) => call.method === "chat.postMessage" && call.payload.channel === channelId,
    )!;
    const text = posted.payload.text as string;
    const blocks = posted.payload.blocks as Array<{ elements: Array<{ text: string }> }>;
    expect(text.length).toBeLessThanOrEqual(MAX_SECTION_LENGTH);
    expect(blocks[0]?.elements[0]?.text).toBe(text);
    expect(text).toContain("older tasks collapsed");
    expect(text).toContain(tasks.at(-1)!.id.slice(0, 8));
    expect(text).not.toContain(tasks[1]!.id.slice(0, 8));
    expect(text.split("\n").filter((line) => line.startsWith(" ↳"))).not.toHaveLength(0);
    expect(text).not.toMatch(/[├└│]/);

    for (const task of tasks) await failTask(task.id, "test cleanup");
  });

  test("caps a pathological tree line and keeps the newest task in valid sections", async () => {
    const lead = await createAgent({ name: "Pathological Lead", isLead: true, status: "idle" });
    const worker = await createAgent({
      name: `Worker ${"x".repeat(5_000)}`,
      isLead: false,
      status: "idle",
    });
    const { channelId, threadTs } = uniqueSlackAddress("C_TREE_LONG_LINE");
    const contextKey = slackContextKey({ channelId, threadTs });
    const ask = await createTaskExtended("pathological tree line", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey,
    });
    const child = await createTaskExtended("render the long worker label", {
      agentId: worker.id,
      source: "mcp",
      parentTaskId: ask.id,
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey,
      followUpConfig: { disabled: true },
    });

    await ensureSlackThreadTree([child.id]);

    const posted = calls.find((call) => call.method === "chat.postMessage")!;
    const blocks = posted.payload.blocks as Array<{ elements: Array<{ text: string }> }>;
    expect(blocks.every((block) => block.elements[0]!.text.length <= MAX_SECTION_LENGTH)).toBe(
      true,
    );
    expect(blocks.map((block) => block.elements[0]!.text).join("\n")).toContain(
      child.id.slice(0, 8),
    );
  });

  test("discovers an ask that completed before the first poll and emits one tree and card", async () => {
    const lead = await createAgent({ name: "Fast Terminal Lead", isLead: true, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_FAST_TERMINAL");
    const ask = await createTaskExtended("finish before renderer poll", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    await startTask(ask.id);
    await completeTask(ask.id, "Finished before the renderer observed the in-progress state.");

    await processSlackRenderV2();

    expect(calls.filter((call) => call.method === "chat.postMessage")).toHaveLength(1);
    expect(calls.filter((call) => call.method === "chat.startStream")).toHaveLength(1);
    expect(calls.some((call) => call.method === "conversations.replies")).toBe(false);
    expect(await getSlackTreeMessageByThread(channelId, threadTs)).not.toBeNull();
    expect((await getSlackOutcomeMessage(ask.id))?.finalizedAt).toBeDefined();
  });

  test("reconciles a started outcome before its timestamp bind without a duplicate stream", async () => {
    const lead = await createAgent({ name: "Outcome Crash Lead", isLead: true, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_OUTCOME_BIND_CRASH");
    const ask = await createTaskExtended("survive outcome bind crash", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    await startTask(ask.id);
    await ensureSlackThreadTree([ask.id]);
    await completeTask(ask.id, "Recover this outcome through its presentation text.");
    await getDbClient().run(`CREATE TRIGGER fail_outcome_timestamp_bind
      BEFORE UPDATE OF ts ON slack_messages
      WHEN OLD.kind = 'outcome' AND OLD.ts LIKE 'pending:%'
      BEGIN SELECT RAISE(ABORT, 'simulated outcome bind crash'); END`);
    calls.length = 0;
    _resetSlackRenderV2ForTests();

    await processSlackRenderV2();

    const pending = (await getSlackOutcomeMessage(ask.id))!;
    expect(isPendingSlackMessage(pending)).toBe(true);
    expect(calls.filter((call) => call.method === "chat.startStream")).toHaveLength(1);
    const firstChunk = calls.find((call) => call.method === "chat.startStream")?.payload
      .markdown_text;
    expect(typeof firstChunk).toBe("string");
    expect(remoteMessages.get(remoteKey(channelId, `outcome.${outcomeCounter}`))?.text).toBe(
      firstChunk,
    );
    await getDbClient().run("DROP TRIGGER fail_outcome_timestamp_bind");
    calls.length = 0;
    _resetSlackRenderV2ForTests();

    await processSlackRenderV2();

    expect(calls.some((call) => call.method === "chat.startStream")).toBe(false);
    expect(calls.some((call) => call.method === "conversations.replies")).toBe(true);
    expect((await getSlackOutcomeMessage(ask.id))?.id).toBe(pending.id);
    expect((await getSlackOutcomeMessage(ask.id))?.finalizedAt).toBeDefined();
    expect(
      [...remoteMessages.values()].filter(
        (message) => message.channel === channelId && message.ts.startsWith("outcome."),
      ),
    ).toHaveLength(1);
  });

  test("reuses one persisted tree and streams one immutable outcome before linking it", async () => {
    const lead = await createAgent({ name: "Lead v2", isLead: true, status: "idle" });
    const worker = await createAgent({ name: "Researcher v2", isLead: false, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_RENDER_V2");
    const contextKey = slackContextKey({ channelId, threadTs });
    const ask = await createTaskExtended("ship Slack renderer", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      slackUserId: "U_REQUESTER",
      contextKey,
    });
    const child = await createTaskExtended("research implementation", {
      agentId: worker.id,
      source: "mcp",
      parentTaskId: ask.id,
      followUpConfig: { disabled: true },
    });
    await startTask(ask.id);
    await startTask(child.id);

    const firstTree = await ensureSlackThreadTree([ask.id, child.id]);
    expect(firstTree?.kind).toBe("tree");
    expect((await getSlackTreeMessage(contextKey))?.ts).toBe(firstTree?.ts);
    expect(calls.filter((call) => call.method === "chat.postMessage")).toHaveLength(1);

    const secondAsk = await createTaskExtended("follow-up ask", {
      agentId: lead.id,
      source: "slack",
      parentTaskId: ask.id,
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      slackUserId: "U_REQUESTER",
      contextKey,
    });
    const reusedTree = await ensureSlackThreadTree([secondAsk.id]);
    expect(reusedTree?.id).toBe(firstTree?.id);
    expect(calls.filter((call) => call.method === "chat.postMessage")).toHaveLength(1);

    await completeTask(child.id, "PRIVATE RAW WORKER OUTPUT THAT MUST NOT REACH SLACK");
    await completeTask(
      ask.id,
      "Implemented the Slack renderer and opened a focused pull request.\n\n\n\nSecond paragraph that must be rendered.   ",
    );
    calls.length = 0;
    _resetSlackRenderV2ForTests();

    await processSlackRenderV2();

    const chatSequence = calls
      .filter((call) => call.payload.channel === channelId)
      .map((call) => call.method)
      .filter((method) => method.startsWith("chat."));
    expect(chatSequence).toEqual([
      "chat.startStream",
      "chat.stopStream",
      "chat.getPermalink",
      "chat.update",
    ]);

    const started = calls.find(
      (call) => call.method === "chat.startStream" && call.payload.channel === channelId,
    )!;
    const outcomeChunks = calls
      .filter((call) => call.payload.channel === channelId && call.method === "chat.startStream")
      .map((call) => String(call.payload.markdown_text));
    const outcomeBody = outcomeChunks.join("");
    expect(outcomeChunks).toHaveLength(1);
    expect(outcomeBody).toBe(
      "✅ Implemented the Slack renderer and opened a focused pull request.\n\nSecond paragraph that must be rendered.",
    );
    expect(started.payload.channel).toBe(channelId);
    expect(started.payload.thread_ts).toBe(threadTs);
    expect(started.payload.recipient_user_id).toBe("U_REQUESTER");
    expect(started.payload.recipient_team_id).toBe("T_TEST");
    expect(started.payload).not.toHaveProperty("blocks");
    expect(calls.some((call) => call.method === "chat.appendStream")).toBe(false);
    const stopped = calls.find(
      (call) => call.method === "chat.stopStream" && call.payload.channel === channelId,
    )!;
    expect(stopped.payload.markdown_text).toBeUndefined();
    const completedAsk = (await getTaskById(ask.id))!;
    const duration = formatV2Duration(
      new Date(completedAsk.createdAt),
      new Date(completedAsk.finishedAt ?? completedAsk.lastUpdatedAt),
    );
    expect(stopped.payload.blocks).toEqual([
      {
        type: "context",
        elements: [
          {
            type: "mrkdwn",
            text: `${duration} · 1 worker · ${getTaskLink(ask.id)}`,
          },
        ],
      },
    ]);

    const treeUpdate = calls.find(
      (call) => call.method === "chat.update" && call.payload.channel === channelId,
    )!;
    expect(treeUpdate.payload.ts).toBe(firstTree?.ts);
    expect(treeUpdate.payload).toMatchObject({
      unfurl_links: false,
      unfurl_media: false,
    });
    expect(treeUpdate.payload.text).not.toContain("workspace.slack.com");
    expect(treeUpdate.payload.text).not.toContain("|result>");
    expect(treeUpdate.payload.text).not.toContain("PRIVATE RAW WORKER OUTPUT");
    expect(treeUpdate.payload.text).not.toContain("Tasks completed:");
    expect(
      calls.some((call) => call.method === "chat.update" && call.payload.ts === "outcome.1"),
    ).toBe(false);

    const outcome = await getSlackOutcomeMessage(ask.id);
    expect(outcome?.kind).toBe("outcome");
    expect(outcome?.finalizedAt).toBeDefined();
    expect(outcome?.permalink).toContain("outcome1");
  });

  test.each([
    false,
    true,
  ])("slack-reply renders citations with custom blocks=%s", async (withBlocks) => {
    const agent = await createAgent({ name: "Citation reply", isLead: false, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_CITATION_REPLY");
    const task = await createTaskExtended("Cited reply", {
      agentId: agent.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
    });
    await upsertTaskCitations(task.id, [
      { index: 1, kind: "url", ref: "https://example.com/", label: "Evidence" },
    ]);
    const server = new McpServer({ name: "citation-reply", version: "1" });
    registerSlackReplyTool(server);
    const tool = (
      server as unknown as {
        _registeredTools: Record<
          string,
          { handler: (args: unknown, meta: unknown) => Promise<unknown> }
        >;
      }
    )._registeredTools["slack-reply"]!;
    await tool.handler(
      {
        taskId: task.id,
        message: "Claim [citation:1] [citation:9] remains",
        ...(withBlocks
          ? {
              blocks: [
                {
                  type: "section",
                  text: { type: "mrkdwn", text: "Claim [citation:1] [citation:9] remains" },
                },
              ],
            }
          : {}),
      },
      { requestInfo: { headers: { "x-agent-id": agent.id } } },
    );
    const payload = calls.find((call) => call.method === "chat.postMessage")?.payload;
    expect(payload?.text).toContain("<https://example.com/|[1]>");
    // Sources are a caption: never in the body or the notification text.
    expect(payload?.text).not.toContain("Sources");
    const blocks = payload?.blocks as { type: string; text?: { text: string } }[];
    expect(JSON.stringify(blocks.filter((block) => block.type !== "context"))).not.toContain(
      "Sources",
    );
    expect(blocks).toContainEqual({
      type: "context",
      elements: [{ type: "mrkdwn", text: "Sources: <https://example.com/|[1]> Evidence" }],
    });
    expect(JSON.stringify(payload?.blocks)).not.toContain("[citation:");
    expect(JSON.stringify(payload?.blocks)).not.toContain("[9]");
    expect(payload?.text).toContain("|[1]> remains");
  });

  test("slack-reply rejects a mixed inbox/task context before reading or posting task citations", async () => {
    const owner = await createAgent({ name: "Citation owner", isLead: false, status: "idle" });
    const caller = await createAgent({ name: "Inbox caller", isLead: false, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_MIXED_CITATIONS");
    const inbox = await createInboxMessage(caller.id, "Reply here", {
      slackChannelId: channelId,
      slackThreadTs: threadTs,
    });
    const task = await createTaskExtended("Private source", {
      agentId: owner.id,
      source: "system",
    });
    await upsertTaskCitations(task.id, [
      { index: 1, kind: "url", ref: "https://example.com/private", label: "Private evidence" },
    ]);
    const server = new McpServer({ name: "mixed-citation-reply", version: "1" });
    registerSlackReplyTool(server);
    const handler = (
      server as unknown as {
        _registeredTools: Record<
          string,
          {
            handler: (
              args: unknown,
              meta: unknown,
            ) => Promise<{ structuredContent: { success: boolean; message: string } }>;
          }
        >;
      }
    )._registeredTools["slack-reply"]!.handler;
    const meta = { requestInfo: { headers: { "x-agent-id": caller.id } } };
    const result = await handler(
      { inboxMessageId: inbox.id, taskId: task.id, message: "Claim [citation:1]" },
      meta,
    );
    expect(result.structuredContent.success).toBe(false);
    expect(result.structuredContent.message).toContain("not both");
    expect(calls.some((call) => call.method === "chat.postMessage")).toBe(false);
    expect((await getInboxMessageById(inbox.id))?.status).toBe("unread");
    expect((await getTaskById(task.id))?.slackReplySent).toBe(false);

    // The authorized inbox path still works and never pulls another task's sources.
    const authorized = await handler(
      { inboxMessageId: inbox.id, message: "Reply [citation:1] here" },
      meta,
    );
    expect(authorized.structuredContent.success).toBe(true);
    const payload = calls.find((call) => call.method === "chat.postMessage")?.payload;
    expect(payload?.text).toBe("Reply here");
    expect(JSON.stringify(payload)).not.toContain("Private evidence");
    expect((await getInboxMessageById(inbox.id))?.status).toBe("responded");
  });

  test("slack-reply drops invalid sources and markers from every custom text object", async () => {
    const agent = await createAgent({
      name: "Invalid citation reply",
      isLead: false,
      status: "idle",
    });
    const { channelId, threadTs } = uniqueSlackAddress("C_BAD_CITATION_REPLY");
    const task = await createTaskExtended("Invalid cited reply", {
      agentId: agent.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
    });
    await upsertTaskCitations(task.id, [
      { index: 1, kind: "page", ref: "missing-page", label: "Bad evidence" },
    ]);
    const server = new McpServer({ name: "invalid-citation-reply", version: "1" });
    registerSlackReplyTool(server);
    const tool = (
      server as unknown as {
        _registeredTools: Record<
          string,
          {
            handler: (args: unknown, meta: unknown) => Promise<unknown>;
          }
        >;
      }
    )._registeredTools["slack-reply"]!;
    await tool.handler(
      {
        taskId: task.id,
        message: "Claim [citation:1] [citation:9] remains",
        blocks: [
          { type: "header", text: { type: "plain_text", text: "Heading [citation:1]" } },
          {
            type: "section",
            text: { type: "mrkdwn", text: "Claim [citation:1] [citation:9] remains" },
          },
          {
            type: "rich_text",
            elements: [
              {
                type: "rich_text_section",
                elements: [{ type: "text", text: "Rich [citation:9] text" }],
              },
            ],
          },
        ],
      },
      { requestInfo: { headers: { "x-agent-id": agent.id } } },
    );
    const payload = calls.find((call) => call.method === "chat.postMessage")?.payload;
    expect(payload?.text).toBe("Claim remains");
    const rendered = JSON.stringify(payload?.blocks);
    expect(rendered).toContain('"text":"Heading"');
    expect(rendered).toContain('"text":"Claim remains"');
    expect(rendered).toContain('"text":"Rich text"');
    expect(rendered).not.toContain("citation:");
    expect(rendered).not.toContain("Bad evidence");
    expect(rendered).not.toContain("Sources:");
    expect(payload?.blocks).toHaveLength(3);
  });

  test("outcome cards resolve stored citations and strip unknown markers", async () => {
    const lead = await createAgent({ name: "Citation Lead", isLead: true, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_CITATIONS");
    const ask = await createTaskExtended("Cited outcome", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    await startTask(ask.id);
    await upsertTaskCitations(ask.id, [
      { index: 1, kind: "url", ref: "https://example.com/", label: "Evidence" },
    ]);
    await completeTask(ask.id, "Supported [citation:1], unknown [citation:9].");
    await backdateLastUpdated([ask.id], 20);
    await processSlackRenderV2();
    const content = calls.find((call) => call.method === "chat.startStream")?.payload.markdown_text;
    expect(content).toBe("✅ Supported <https://example.com/|[1]>, unknown.");
  });

  test("outcome cards caption sources and attachments under the answer, footer last", async () => {
    const originalHost = process.env.AGENT_FS_LIVE_URL;
    process.env.AGENT_FS_LIVE_URL = "https://files.example.test";
    try {
      const lead = await createAgent({ name: "Caption Lead", isLead: true, status: "idle" });
      const { channelId, threadTs } = uniqueSlackAddress("C_CAPTIONS");
      const ask = await createTaskExtended("Captioned outcome", {
        agentId: lead.id,
        source: "slack",
        slackChannelId: channelId,
        slackThreadTs: threadTs,
        contextKey: slackContextKey({ channelId, threadTs }),
      });
      await startTask(ask.id);
      await upsertTaskCitations(ask.id, [
        { index: 1, kind: "url", ref: "https://example.com/a", label: "Cited" },
        { index: 2, kind: "url", ref: "https://example.com/b", label: "Whole answer" },
      ]);
      await insertTaskAttachment({
        taskId: ask.id,
        agentId: lead.id,
        kind: "url",
        name: "report.md",
        url: "https://example.com/report.md",
        isPrimary: true,
      });
      await completeTask(ask.id, "The answer [citation:1].");
      await backdateLastUpdated([ask.id], 20);
      await processSlackRenderV2();

      const started = calls.find((call) => call.method === "chat.startStream");
      expect(started?.payload.markdown_text).toBe("✅ The answer <https://example.com/a|[1]>.");
      const stopped = calls.find((call) => call.method === "chat.stopStream");
      const blocks = stopped?.payload.blocks as { type: string; elements: { text: string }[] }[];
      expect(blocks.every((block) => block.type === "context")).toBe(true);
      expect(blocks.map((block) => block.elements.map((element) => element.text))).toEqual([
        ["Sources: <https://example.com/a|[1]> Cited"],
        ["General sources: <https://example.com/b|[2]> Whole answer"],
        ["Links: 🌐 <https://example.com/report.md|report.md>"],
        [expect.stringContaining(ask.id.slice(0, 8))],
      ]);
    } finally {
      if (originalHost === undefined) delete process.env.AGENT_FS_LIVE_URL;
      else process.env.AGENT_FS_LIVE_URL = originalHost;
    }
  });

  test("outcome cards link bare URLs in the answer and show each URL once", async () => {
    const lead = await createAgent({ name: "Magic Link Lead", isLead: true, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_MAGIC_LINKS");
    const ask = await createTaskExtended("Magic links", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    await startTask(ask.id);
    await upsertTaskCitations(ask.id, [
      { index: 1, kind: "url", ref: "https://github.com/o/r/pull/42", label: "The PR" },
    ]);
    // The cited PR is the primary attachment: it shows as a source only.
    await insertTaskAttachment({
      taskId: ask.id,
      agentId: lead.id,
      kind: "url",
      name: "PR",
      url: "https://github.com/o/r/pull/42/",
      isPrimary: true,
    });
    await completeTask(
      ask.id,
      "Merged [citation:1]. Report: https://docs.example.test/a/b/report.md. Keep `https://code.example.test/x`, [docs](https://docs.example.test/d) and <https://slack.example.test/s|s>.",
    );
    await backdateLastUpdated([ask.id], 20);
    await processSlackRenderV2();

    const started = calls.find((call) => call.method === "chat.startStream");
    expect(started?.payload.markdown_text).toBe(
      "✅ Merged <https://github.com/o/r/pull/42|[1]>. Report: <https://docs.example.test/a/b/report.md|docs.example.test/…/report.md>. Keep `https://code.example.test/x`, [docs](https://docs.example.test/d) and <https://slack.example.test/s|s>.",
    );
    const stopped = calls.find((call) => call.method === "chat.stopStream");
    const blocks = stopped?.payload.blocks as { type: string; elements: { text: string }[] }[];
    expect(blocks.map((block) => block.elements.map((element) => element.text))).toEqual([
      ["Sources: <https://github.com/o/r/pull/42|[1]> The PR"],
      [expect.stringContaining(ask.id.slice(0, 8))],
    ]);
  });

  test("the postMessage fallback keeps captions out of the notification text", async () => {
    const lead = await createAgent({ name: "Fallback Lead", isLead: true, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_CAPTION_FALLBACK");
    const ask = await createTaskExtended("Fallback outcome", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    await startTask(ask.id);
    await upsertTaskCitations(ask.id, [
      { index: 1, kind: "url", ref: "https://example.com/", label: "Evidence" },
    ]);
    await completeTask(ask.id, "Supported [citation:1].");
    await backdateLastUpdated([ask.id], 20);
    await ensureSlackThreadTree([ask.id]);
    calls.length = 0;
    startStreamFailuresRemaining = 1;
    try {
      await processSlackRenderV2();
    } finally {
      startStreamFailuresRemaining = 0;
    }

    const posted = calls.find(
      (call) =>
        call.method === "chat.postMessage" &&
        call.payload.text !== undefined &&
        String(call.payload.text).startsWith("✅"),
    );
    const answer = "✅ Supported <https://example.com/|[1]>.";
    expect(posted?.payload.text).toBe(answer);
    const blocks = posted?.payload.blocks as { type: string; text?: string }[];
    expect(blocks[0]).toEqual({ type: "markdown", text: answer });
    expect(blocks.slice(1).every((block) => block.type === "context")).toBe(true);
    expect(JSON.stringify(blocks.slice(1))).toContain(
      "Sources: <https://example.com/|[1]> Evidence",
    );
  });

  test("a URL Slack icon reaches the stream and its postMessage fallback", async () => {
    const lead = await createAgent({ name: "Owl Lead", isLead: true, status: "idle" });
    const iconUrl = "https://example.com/owl.png";
    await updateAgentProfile(lead.id, { slackIcon: { type: "url", url: iconUrl } });
    const { channelId, threadTs } = uniqueSlackAddress("C_ICON_URL");
    const ask = await createTaskExtended("Owl outcome", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    await startTask(ask.id);
    await completeTask(ask.id, "Hoot.");
    await backdateLastUpdated([ask.id], 20);
    await ensureSlackThreadTree([ask.id]);
    calls.length = 0;
    startStreamFailuresRemaining = 1;
    try {
      await processSlackRenderV2();
    } finally {
      startStreamFailuresRemaining = 0;
    }

    const stream = calls.find((call) => call.method === "chat.startStream");
    const fallback = calls.find(
      (call) => call.method === "chat.postMessage" && String(call.payload.text).startsWith("✅"),
    );
    for (const payload of [stream?.payload, fallback?.payload]) {
      expect(payload?.icon_url).toBe(iconUrl);
      expect(payload).not.toHaveProperty("icon_emoji");
    }
  });

  test("preserves complete native Markdown beyond the Block Kit text ceiling", async () => {
    const lead = await createAgent({ name: "Markdown Lead", isLead: true, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_OUTCOME_MARKDOWN");
    const ask = await createTaskExtended("preserve native Markdown", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    const output = [
      "# Complete result",
      "",
      "**Bold text** and [a labeled link](https://example.com/result).",
      "",
      "- first item",
      "  - nested item",
      "",
      "```ts",
      'const message = "preserved";',
      "```",
      "",
      `Long section: ${"native markdown remains intact. ".repeat(150)}`,
    ].join("\n");
    expect(output.length).toBeGreaterThan(3_000);
    expect(output.length).toBeLessThan(12_000);
    await startTask(ask.id);
    await ensureSlackThreadTree([ask.id]);
    await completeTask(ask.id, output);
    calls.length = 0;
    _resetSlackRenderV2ForTests();

    await processSlackRenderV2();

    const started = calls.find((call) => call.method === "chat.startStream");
    expect(started?.payload.markdown_text).toBe(`✅\n\n${output.trim()}`);
    expect(calls.some((call) => call.method === "chat.appendStream")).toBe(false);
  });

  test.each<{
    label: string;
    attachment: Partial<TaskAttachment> & Pick<TaskAttachment, "kind" | "name">;
    expected: string;
  }>([
    {
      label: "plain ASCII positive control",
      attachment: { kind: "agent-fs", name: "report.txt", path: "/reports/report.txt" },
      expected:
        "Links: 📄 <https://files.example.test/file/~/org-1/drive-1/reports/report.txt|report.txt>",
    },
    {
      label: "raw path spaces and parentheses",
      attachment: { kind: "agent-fs", name: "final report", path: "/shared reports/final (v1).md" },
      expected:
        "Links: 📄 <https://files.example.test/file/~/org-1/drive-1/shared%20reports/final%20(v1).md|final report>",
    },
    {
      label: "already encoded positive control",
      attachment: { kind: "agent-fs", name: "report", path: "/reports/final%20%28v1%29.md" },
      expected:
        "Links: 📄 <https://files.example.test/file/~/org-1/drive-1/reports/final%20%28v1%29.md|report>",
    },
    {
      label: "label delimiters, backslashes, and whitespace",
      attachment: {
        kind: "url",
        name: " \t[report] <final> & (copy)\\\r\n\t two  ",
        url: "https://example.test/report",
      },
      expected: "Links: 🌐 <https://example.test/report|[report] &lt;final&gt; &amp; (copy)\\ two>",
    },
    {
      label: "URL positive control with an IPv6 host",
      attachment: { kind: "url", name: "report", url: "http://[::1]/report.txt?q=a%20b&x=1#part" },
      expected: "Links: 🌐 <http://[::1]/report.txt?q=a%20b&x=1#part|report>",
    },
    {
      label: "URL delimiters with existing escapes and query parameters",
      attachment: {
        kind: "url",
        name: "report",
        url: "https://example.test/a%20b) [c]<(d)>|\\file?q=one two&x=1#part",
      },
      expected:
        "Links: 🌐 <https://example.test/a%20b)%20[c]%3C(d)%3E%7C%5Cfile?q=one%20two&x=1#part|report>",
    },
    {
      label: "non-HTTP fallback stays omitted",
      attachment: { kind: "url", name: "report", url: "agent-fs:/reports/report.md" },
      expected: "",
    },
  ])("captions safe attachment links: $label", async ({ attachment, expected }) => {
    const originalHost = process.env.AGENT_FS_LIVE_URL;
    process.env.AGENT_FS_LIVE_URL = "https://files.example.test";
    try {
      const lead = await createAgent({ name: "Attachment Lead", isLead: true, status: "idle" });
      const { channelId, threadTs } = uniqueSlackAddress("C_OUTCOME_ATTACHMENT");
      const ask = await createTaskExtended("render attachment link", {
        agentId: lead.id,
        source: "slack",
        slackChannelId: channelId,
        slackThreadTs: threadTs,
        contextKey: slackContextKey({ channelId, threadTs }),
      });
      for (const intent of ["user-upload", "slack-file"]) {
        await insertTaskAttachment({
          taskId: ask.id,
          name: "input.png",
          kind: "url",
          url: "https://example.com/input.png",
          intent,
          isPrimary: true,
        });
      }
      await insertTaskAttachment({
        ...attachment,
        taskId: ask.id,
        agentId: lead.id,
        orgId: "org-1",
        driveId: "drive-1",
        isPrimary: true,
      });
      await startTask(ask.id);
      await ensureSlackThreadTree([ask.id]);
      await completeTask(ask.id, "Done");
      calls.length = 0;
      _resetSlackRenderV2ForTests();

      await processSlackRenderV2();

      // The attachment is a caption under the answer, never part of the streamed text.
      const started = calls.find((call) => call.method === "chat.startStream");
      expect(started?.payload.markdown_text).toBe("✅ Done");
      const stopped = calls.find((call) => call.method === "chat.stopStream");
      const captions = (stopped?.payload.blocks as { type: string; elements: { text: string }[] }[])
        .filter((block) => block.type === "context")
        .map((block) => block.elements.map((element) => element.text).join(" "));
      expect(captions.filter((text) => text.startsWith("Links:"))).toEqual(
        expected ? [expected] : [],
      );
    } finally {
      if (originalHost === undefined) delete process.env.AGENT_FS_LIVE_URL;
      else process.env.AGENT_FS_LIVE_URL = originalHost;
    }
  });

  test("truncates oversized Markdown before a code fence and links the full task", async () => {
    const lead = await createAgent({ name: "Overflow Lead", isLead: true, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_OUTCOME_OVERFLOW");
    const ask = await createTaskExtended("truncate oversized Markdown safely", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    const safeParagraphs = Array.from(
      { length: 60 },
      (_, index) =>
        `Safe paragraph ${index}: every complete sentence stays intact at a line boundary before overflow.`,
    ).join("\n\n");
    const oversizedFence = `\`\`\`ts\n${"const omitted = true;\n".repeat(500)}\`\`\``;
    const output = [
      "# Full result",
      "",
      "```ts",
      "const included = true;",
      "```",
      "",
      safeParagraphs,
      "",
      oversizedFence,
    ].join("\n");
    expect(output.length).toBeGreaterThan(12_000);
    await startTask(ask.id);
    await ensureSlackThreadTree([ask.id]);
    await completeTask(ask.id, output);
    calls.length = 0;
    _resetSlackRenderV2ForTests();

    await processSlackRenderV2();

    const started = calls.find((call) => call.method === "chat.startStream");
    const markdown = String(started?.payload.markdown_text);
    const suffix = `… [View full task output](https://app.agent-swarm.dev/tasks/${ask.id})`;
    expect(markdown.length).toBeLessThanOrEqual(12_000);
    expect(markdown).toEndWith(suffix);
    expect(markdown).toContain("Safe paragraph 59:");
    expect(markdown).not.toContain("const omitted = true;");
    expect(markdown.match(/^```/gm)).toHaveLength(2);
    expect(markdown.slice(0, -suffix.length).trimEnd()).toEndWith("before overflow.");
    expect(calls.some((call) => call.method === "chat.appendStream")).toBe(false);
    expect((await getSlackOutcomeMessage(ask.id))?.finalizedAt).toBeDefined();
  });

  test("streams the complete failed outcome with its reason", async () => {
    const lead = await createAgent({ name: "Failure Lead", isLead: true, status: "idle" });
    const channelId = "C_RENDER_FAILURE";
    const threadTs = "400.1";
    const ask = await createTaskExtended("failing ask", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    await startTask(ask.id);
    const tree = await ensureSlackThreadTree([ask.id]);
    await Bun.sleep(2);
    const reason = `expected test failure ${"detail ".repeat(200)}`;
    await failTask(ask.id, reason);
    calls.length = 0;
    _resetSlackRenderV2ForTests();

    await processSlackRenderV2();

    const started = calls.find((call) => call.method === "chat.startStream");
    expect(started?.payload.markdown_text).toContain("❌ **Failed:**");
    const outcome = await getSlackOutcomeMessage(ask.id);
    const remote = remoteMessages.get(remoteKey(channelId, outcome!.ts));
    expect(remote?.text).toBe(`❌ **Failed:** ${reason.trim()}`);
    expect(remote?.text).not.toContain(getTaskLink(ask.id));
    expect(calls.some((call) => call.method === "chat.appendStream")).toBe(false);
    const update = calls.find(
      (call) => call.method === "chat.update" && call.payload.ts === tree?.ts,
    );
    expect(update?.payload.ts).toBe(tree?.ts);
    expect(update?.payload.text).toContain("↳ ❌ failing ask");
    expect(update?.payload.text).not.toContain("workspace.slack.com");
  });

  test("renders cancellation distinctly and carries the complete reason", async () => {
    const lead = await createAgent({ name: "Cancellation Lead", isLead: true, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_RENDER_CANCELLED");
    const ask = await createTaskExtended("cancelled ask", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    await startTask(ask.id);
    const tree = await ensureSlackThreadTree([ask.id]);
    await cancelTask(ask.id, `requester changed direction ${"context ".repeat(200)}`);
    calls.length = 0;
    _resetSlackRenderV2ForTests();

    await processSlackRenderV2();

    const started = calls.find((call) => call.method === "chat.startStream");
    expect(started?.payload.markdown_text).toContain("🚫 **Cancelled:**");
    const outcome = (await getSlackOutcomeMessage(ask.id))!;
    const remote = remoteMessages.get(remoteKey(channelId, outcome.ts));
    expect(remote?.text).toBe(
      `🚫 **Cancelled:** requester changed direction ${"context ".repeat(200)}`.trim(),
    );
    expect(remote?.text).not.toContain(getTaskLink(ask.id));
    expect(calls.some((call) => call.method === "chat.appendStream")).toBe(false);
    const update = calls.find(
      (call) => call.method === "chat.update" && call.payload.ts === tree?.ts,
    );
    expect(update?.payload.text).toContain("↳ 🚫 cancelled ask");
  });

  test("serializes concurrent tree writers and leaves the newest terminal state visible", async () => {
    const lead = await createAgent({
      name: "Concurrent Writer Lead",
      isLead: true,
      status: "idle",
    });
    const { channelId, threadTs } = uniqueSlackAddress("C_TREE_WRITER_RACE");
    const ask = await createTaskExtended("serialize tree writers", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    await startTask(ask.id);
    const tree = await ensureSlackThreadTree([ask.id]);
    _resetSlackRenderV2ForTests();
    calls.length = 0;
    nextUpdateBarrier = { started: deferred(), released: deferred() };
    const barrier = nextUpdateBarrier;

    await ensureSlackThreadTree([ask.id]);
    await barrier.started.promise;
    await completeTask(ask.id, "The serialized writer must retain this result link.");
    const processing = processSlackRenderV2();
    await waitFor(() => calls.some((call) => call.method === "chat.stopStream"));
    barrier.released.resolve();
    await processing;

    const remoteTree = remoteMessages.get(remoteKey(channelId, tree!.ts));
    expect(remoteTree?.text).toContain(`↳ ✅ serialize tree writers`);
    expect(remoteTree?.text).not.toContain("workspace.slack.com");
    const updates = calls.filter((call) => call.method === "chat.update");
    expect(updates).toHaveLength(2);
    expect(updates.at(-1)?.payload.text).toContain(`↳ ✅ serialize tree writers`);
    expect(updates.at(-1)?.payload.text).not.toContain("workspace.slack.com");
  });

  test("replaces a deleted tree exactly once after message_not_found", async () => {
    const lead = await createAgent({ name: "Deleted Tree Lead", isLead: true, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_TREE_DELETED");
    const ask = await createTaskExtended("replace deleted tree", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    await startTask(ask.id);
    const original = await ensureSlackThreadTree([ask.id]);
    _resetSlackRenderV2ForTests();
    await completeTask(ask.id, "Create an outcome, then replace the deleted tree.");
    missingMessageTs = original!.ts;
    calls.length = 0;

    await processSlackRenderV2();

    const replacement = (await getSlackTreeMessageByThread(channelId, threadTs))!;
    expect(replacement.id).not.toBe(original?.id);
    expect(replacement.ts).not.toBe(original?.ts);
    expect(calls.filter((call) => call.method === "chat.postMessage")).toHaveLength(1);
    const remoteTree = remoteMessages.get(remoteKey(channelId, replacement.ts));
    expect(remoteTree?.text).toContain(`↳ ✅ replace deleted tree`);
    expect(remoteTree?.text).not.toContain("workspace.slack.com");
    const stopped = calls.find((call) => call.method === "chat.stopStream");
    expect(JSON.stringify(stopped?.payload.blocks)).not.toContain(replacement.permalink!);
    expect(JSON.stringify(stopped?.payload.blocks)).toContain(getTaskLink(ask.id));

    calls.length = 0;
    await processSlackRenderV2();
    expect(calls.some((call) => call.method === "chat.postMessage")).toBe(false);
  });

  test("advances the tree watermark for an identical snapshot without a Slack update", async () => {
    const worker = await createAgent({ name: "Watermark Worker", isLead: false, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_TREE_WATERMARK_NOOP");
    const task = await createTaskExtended("settle identical tree state", {
      agentId: worker.id,
      source: "mcp",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey: slackContextKey({ channelId, threadTs }),
      followUpConfig: { disabled: true },
    });
    await startTask(task.id);
    await failTask(task.id, "stable terminal snapshot");
    const tree = await ensureSlackThreadTree([task.id]);
    await Bun.sleep(2);
    await getDbClient().run(`UPDATE agent_tasks SET lastUpdatedAt = ? WHERE id = ?`, [
      new Date().toISOString(),
      task.id,
    ]);
    calls.length = 0;

    await processSlackRenderV2();

    expect(calls.some((call) => call.method === "chat.update")).toBe(false);
    expect((await getSlackTreeMessageByThread(channelId, threadTs))?.updatedAt).not.toBe(
      tree?.updatedAt,
    );
    expect(await getSlackTreeMessages()).toHaveLength(0);
  });

  test("does not advance the tree watermark when Slack update fails", async () => {
    const worker = await createAgent({
      name: "Retry Watermark Worker",
      isLead: false,
      status: "idle",
    });
    const { channelId, threadTs } = uniqueSlackAddress("C_TREE_WATERMARK_RETRY");
    const task = await createTaskExtended("retry failed tree update", {
      agentId: worker.id,
      source: "mcp",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey: slackContextKey({ channelId, threadTs }),
      followUpConfig: { disabled: true },
    });
    await startTask(task.id);
    const tree = await ensureSlackThreadTree([task.id]);
    _resetSlackRenderV2ForTests();
    // The stale-tree query compares `task.lastUpdatedAt > tree.updated_at` at
    // millisecond resolution; failing the task in the same millisecond the tree
    // was rendered makes the renderer see nothing to do (flaked ~1 in 3 runs).
    await Bun.sleep(2);
    await failTask(task.id, "state that must be retried");
    updateFailuresRemaining = 1;
    calls.length = 0;

    await processSlackRenderV2();

    expect((await getSlackTreeMessageByThread(channelId, threadTs))?.updatedAt).toBe(
      tree?.updatedAt,
    );
    expect(calls.filter((call) => call.method === "chat.update")).toHaveLength(1);
    calls.length = 0;
    await processSlackRenderV2();
    expect(calls.filter((call) => call.method === "chat.update")).toHaveLength(1);
    expect((await getSlackTreeMessageByThread(channelId, threadTs))?.updatedAt).not.toBe(
      tree?.updatedAt,
    );
  });

  test("resumes an unfinished outcome by physical thread across context keys", async () => {
    const lead = await createAgent({ name: "Recovery Lead", isLead: true, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_RENDER_RECOVERY");
    const firstAsk = await createTaskExtended("establish the physical thread tree", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey: `custom:first:${channelId}`,
    });
    await startTask(firstAsk.id);
    const tree = await ensureSlackThreadTree([firstAsk.id]);
    await failTask(firstAsk.id, "test setup");
    _resetSlackRenderV2ForTests();
    await processSlackRenderV2();

    const ask = await createTaskExtended("recover streamed outcome", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey: `custom:later:${channelId}`,
    });
    await startTask(ask.id);
    expect((await ensureSlackThreadTree([ask.id]))?.id).toBe(tree?.id);
    await completeTask(ask.id, "Recovered the outcome stream after a temporary interruption.");
    calls.length = 0;
    _resetSlackRenderV2ForTests();
    stopCallsUntilFailure = 0;

    await processSlackRenderV2();

    const interrupted = await getSlackOutcomeMessage(ask.id);
    expect(interrupted?.contextKey).not.toBe(tree?.contextKey);
    expect(interrupted?.channelId).toBe(tree?.channelId);
    expect(interrupted?.threadTs).toBe(tree?.threadTs);
    expect(interrupted?.finalizedAt).toBeUndefined();
    expect(interrupted?.streamChunksAppended).toBe(1);
    expect(calls.filter((call) => call.method === "chat.startStream")).toHaveLength(1);
    expect(calls.some((call) => call.method === "chat.appendStream")).toBe(false);

    calls.length = 0;
    _resetSlackRenderV2ForTests();
    await processSlackRenderV2();

    expect(calls.some((call) => call.method === "chat.startStream")).toBe(false);
    expect(calls.some((call) => call.method === "chat.appendStream")).toBe(false);
    expect(calls.some((call) => call.method === "chat.stopStream")).toBe(true);
    expect((await getSlackOutcomeMessage(ask.id))?.finalizedAt).toBeDefined();
  });

  test("posts no outcome card when the agent already replied, and still settles the reaction", async () => {
    const lead = await createAgent({ name: "Reply Lead", isLead: true, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_RENDER_REPLY_SENT");
    const triggerTs = `${slackAddressSequence}.2`;
    const ask = await createTaskExtended("ask with an inline reply", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      slackTriggerMessageTs: triggerTs,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    await startTask(ask.id);
    await ensureSlackThreadTree([ask.id]);
    await markTaskSlackReplySent(ask.id);
    await completeTask(ask.id, "PRIVATE OUTPUT ALREADY POSTED VIA SLACK-REPLY, MUST NOT REPEAT");
    calls.length = 0;
    _resetSlackRenderV2ForTests();

    await processSlackRenderV2();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(calls.some((call) => call.method === "chat.startStream")).toBe(false);
    expect(calls.some((call) => call.method === "chat.postMessage")).toBe(false);
    expect(JSON.stringify(calls)).not.toContain("PRIVATE OUTPUT");
    expect(calls).toContainEqual({
      method: "reactions.add",
      payload: { channel: channelId, name: "white_check_mark", timestamp: triggerTs },
    });
    const card = await getSlackOutcomeMessage(ask.id);
    expect(card?.finalizedAt).toBeUndefined();
    expect(card?.deliveryAbandonedAt).toBeDefined();
    expect(card?.deliveryLastError).toStartWith("slack_reply_sent:");

    calls.length = 0;
    _resetSlackRenderV2ForTests();
    await processSlackRenderV2();
    expect(calls.some((call) => call.method === "chat.startStream")).toBe(false);
  });

  test.each([
    { status: "failed", expected: "❌ **Failed:** build broke" },
    { status: "cancelled", expected: "🚫 **Cancelled:** stopped by the requester" },
  ] as const)("still posts the $status card after a slack-reply", async ({ status, expected }) => {
    const lead = await createAgent({ name: `Reply ${status} Lead`, isLead: true, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress(`C_RENDER_REPLY_${status.toUpperCase()}`);
    const ask = await createTaskExtended(`ask that ends ${status} after a reply`, {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    await startTask(ask.id);
    await ensureSlackThreadTree([ask.id]);
    await markTaskSlackReplySent(ask.id);
    if (status === "failed") await failTask(ask.id, "build broke");
    else await cancelTask(ask.id, "stopped by the requester");
    calls.length = 0;
    _resetSlackRenderV2ForTests();

    await processSlackRenderV2();

    const started = calls.find((call) => call.method === "chat.startStream");
    expect(started?.payload.markdown_text).toBe(expected);
    expect((await getSlackOutcomeMessage(ask.id))?.finalizedAt).toBeDefined();
  });

  test("keeps the minimal card when the agent replied but the task has an output attachment", async () => {
    const lead = await createAgent({ name: "Reply Attachment Lead", isLead: true, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_RENDER_REPLY_ATTACHMENT");
    const ask = await createTaskExtended("ask with an inline reply and a file", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    await startTask(ask.id);
    await ensureSlackThreadTree([ask.id]);
    await insertTaskAttachment({
      taskId: ask.id,
      agentId: lead.id,
      kind: "url",
      name: "report.md",
      url: "https://example.com/report.md",
      isPrimary: true,
    });
    await markTaskSlackReplySent(ask.id);
    await completeTask(ask.id, "PRIVATE OUTPUT ALREADY POSTED VIA SLACK-REPLY, MUST NOT REPEAT");
    calls.length = 0;
    _resetSlackRenderV2ForTests();

    await processSlackRenderV2();

    const started = calls.find((call) => call.method === "chat.startStream");
    expect(started?.payload.markdown_text).toBe(`✅ ${lead.name} completed`);
    expect(started?.payload).toMatchObject({
      username: getAgentDisplayName(lead),
      icon_emoji: getAgentEmoji(lead),
    });
    const stopped = calls.find((call) => call.method === "chat.stopStream")!;
    expect(JSON.stringify(stopped.payload.blocks)).toContain("https://example.com/report.md");
    expect(JSON.stringify(calls)).not.toContain("PRIVATE OUTPUT");
    expect((await getSlackOutcomeMessage(ask.id))?.finalizedAt).toBeDefined();
  });

  test("redacts a runtime-rotated config secret from persisted output and its Slack outcome", async () => {
    const lead = await createAgent({ name: "Rotating Secret Lead", isLead: true, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_RENDER_ROTATED_SECRET");
    const ask = await createTaskExtended("rotate a secret before completing", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    const secret = `rotated-directory-token-${crypto.randomUUID()}`;
    const redacted = "[REDACTED:config:AUTOINFRA_DIRECTORY_ACCESS_VALUE]";

    await upsertSwarmConfig({
      scope: "global",
      key: "AUTOINFRA_DIRECTORY_ACCESS_VALUE",
      value: secret,
      isSecret: true,
    });
    await startTask(ask.id);
    await ensureSlackThreadTree([ask.id]);
    await completeTask(ask.id, `Artifact: https://example.test/downloads/${secret}/result.json`);

    const persistedOutput = (await getTaskById(ask.id))?.output;
    expect(persistedOutput).toBe(
      `Artifact: https://example.test/downloads/${redacted}/result.json`,
    );
    expect(persistedOutput).not.toContain(secret);

    calls.length = 0;
    _resetSlackRenderV2ForTests();
    await processSlackRenderV2();

    const started = calls.find((call) => call.method === "chat.startStream");
    expect(started?.payload.markdown_text).toBe(
      `✅ Artifact: https://example.test/downloads/${redacted}/result.json`,
    );
    expect(started?.payload.markdown_text).not.toContain(secret);
  });

  test("re-reads slackReplySent inside streamOutcomeCard to avoid a stale caller snapshot", async () => {
    const lead = await createAgent({ name: "Stale Snapshot Lead", isLead: true, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_RENDER_STALE_SNAPSHOT");
    const ask = await createTaskExtended("ask observed before its reply landed", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    await startTask(ask.id);
    await ensureSlackThreadTree([ask.id]);
    await completeTask(ask.id, "PRIVATE OUTPUT THAT MUST NOT LEAK IF THE REPLY LANDS LATER");
    // Simulate a stale snapshot: the caller fetched this task before slack-reply committed.
    const staleSnapshot = { ...(await getTaskById(ask.id))!, slackReplySent: false };
    await markTaskSlackReplySent(ask.id);
    calls.length = 0;

    const outcome = await streamOutcomeCard(staleSnapshot);

    const started = calls.find((call) => call.method === "chat.startStream");
    expect(started?.payload.markdown_text).toBe(`✅ ${lead.name} completed`);
    expect(started?.payload.markdown_text).not.toContain("PRIVATE OUTPUT");
    expect(outcome?.finalizedAt).toBeDefined();
  });

  test("renders a legacy deferral as ⏳ without its ETA, even after a slack-reply", async () => {
    const lead = await createAgent({ name: "Deferring Lead", isLead: true, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_RENDER_DEFER_AFTER_REPLY");
    const ask = await createTaskExtended("defer after replying by hand", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    await startTask(ask.id);
    await ensureSlackThreadTree([ask.id]);
    // Agent posts a hand-written slack-reply first (e.g. a transcription),
    // then defer-task completes the task with the engine-authored deferral
    // line and tags it "deferred" (mirrors defer-task.ts's completeTask call).
    await markTaskSlackReplySent(ask.id);
    const deferralLine =
      "Deferred until today 17:30:19 UTC ([715bf847](https://app.agent-swarm.dev/schedules/715bf847-fe3e-40e9-9fef-3297a62d9afd)) -> checking the new defer card";
    await completeTask(ask.id, deferralLine, { addTags: ["deferred"] });
    calls.length = 0;
    _resetSlackRenderV2ForTests();

    await processSlackRenderV2();

    const started = calls.find((call) => call.method === "chat.startStream");
    // ⏳ not ✅: the ask was parked, not answered. The ETA, the agent's
    // internal note, and the schedule link are all dropped from Slack.
    expect(started?.payload.markdown_text).toBe("⏳ Checking back later");
    expect(JSON.stringify(calls)).not.toContain("17:30");
    expect(JSON.stringify(calls)).not.toContain("checking the new defer card");
    expect(JSON.stringify(calls)).not.toContain("715bf847-fe3e");
    expect(JSON.stringify(calls)).not.toContain("Deferred until");
    expect((await getTaskById(ask.id))?.output).toBe(deferralLine);
    expect(started?.payload.markdown_text).not.toBe(`✅ ${lead.name} completed`);
  });

  test("a deferral card opens with ⏳ and closes in place when the wake-up settles", async () => {
    const lead = await createAgent({ name: "Parking Lead", isLead: true, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_DEFER_RESOLVE");
    const ask = await createTaskExtended("answer when the build is done", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    await startTask(ask.id);
    // Mirrors defer-task.ts: the human card as stored output, plus the marker
    // that tells "parked" from "done" on a row whose status is `completed`.
    await completeTask(ask.id, "Opaque task output", {
      addTags: ["deferred"],
      deferredAt: new Date().toISOString(),
      deferralCard: {
        deferralTemplate: "Another update {when}.",
        deferralTimezone: "UTC",
        deferralDefaultTimezone: "UTC",
      },
      deferredUntil: "2030-01-15T03:00:00.000Z",
    });
    await backdateLastUpdated([ask.id], 20);
    calls.length = 0;
    await processSlackRenderV2();

    const opening = calls.find((call) => call.method === "chat.startStream");
    expect(opening?.payload.markdown_text).toBe("⏳ Another update Jan 15 03:00.");
    const card = await getSlackOutcomeMessage(ask.id);
    expect(card?.finalizedAt).toBeTruthy();
    expect(card?.deferralResolvedAt).toBeUndefined();

    // The wake-up task runs and finishes.
    const schedule = await createScheduledTask({
      name: "deferred-resolve",
      scheduleType: "one_time",
      taskTemplate: "Deliver the result",
      taskType: "deferred",
      tags: ["deferred"],
      parentTaskId: ask.id,
      targetAgentId: lead.id,
      createdByAgentId: lead.id,
      nextRunAt: new Date().toISOString(),
    });
    const wake = await createStandaloneScheduleTask(schedule);
    await startTask(wake.id);
    await completeTask(wake.id, "The build passed.");
    calls.length = 0;
    await processSlackRenderV2();

    // The SAME message is rewritten — no new opening card for the ask.
    const rewrite = calls.find(
      (call) => call.method === "chat.update" && call.payload.ts === card?.ts,
    );
    expect(rewrite).toBeDefined();
    expect(rewrite?.payload.text).toBe("✅ The build passed.");
    expect(rewrite?.payload.blocks).toEqual([{ type: "markdown", text: "✅ The build passed." }]);
    expect(rewrite?.payload.text).not.toContain("Another update");
    expect((await getSlackOutcomeMessage(ask.id))?.deferralResolvedAt).toBeTruthy();
    // The rewrite IS the wake-up's answer: no second card repeating it.
    expect(calls.filter((call) => call.method === "chat.startStream")).toHaveLength(0);
    expect(await getSlackOutcomeMessage(wake.id)).toBeNull();

    // Idempotent: a second tick must not rewrite it again.
    calls.length = 0;
    await processSlackRenderV2();
    expect(
      calls.filter((call) => call.method === "chat.update" && call.payload.ts === card?.ts),
    ).toHaveLength(0);
  });

  test("a parked ask keeps 👀 and settles to ✅ only when its wake-up answers", async () => {
    const lead = await createAgent({ name: "Parked Reaction Lead", isLead: true, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_DEFER_REACTION");
    const triggerTs = `${slackAddressSequence}.2`;
    const ask = await createTaskExtended("answer when the build is done", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      slackTriggerMessageTs: triggerTs,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    await startTask(ask.id);
    await completeTask(ask.id, "Checking back today at 18:38", {
      addTags: ["deferred"],
      deferredAt: new Date().toISOString(),
    });
    await backdateLastUpdated([ask.id], 20);
    calls.length = 0;
    await processSlackRenderV2();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const doneReaction = {
      method: "reactions.add",
      payload: { channel: channelId, name: "white_check_mark", timestamp: triggerTs },
    };
    expect(calls).not.toContainEqual(doneReaction);

    const schedule = await createScheduledTask({
      name: "deferred-reaction",
      scheduleType: "one_time",
      taskTemplate: "Deliver the result",
      taskType: "deferred",
      tags: ["deferred"],
      parentTaskId: ask.id,
      targetAgentId: lead.id,
      createdByAgentId: lead.id,
      nextRunAt: new Date().toISOString(),
    });
    const wake = await createStandaloneScheduleTask(schedule);
    // The wake-up does not inherit the trigger ts; the reaction path walks back.
    expect(wake.slackTriggerMessageTs).toBeUndefined();
    await startTask(wake.id);
    await completeTask(wake.id, "The build passed.");
    calls.length = 0;
    await processSlackRenderV2();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toContainEqual(doneReaction);
  });

  test("re-defers retain one ⏳ card through multiple wakes and the final result", async () => {
    const lead = await createAgent({ name: "Chained Lead", isLead: true, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_DEFER_CHAIN");
    const ask = await createTaskExtended("answer when the build is done", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    await startTask(ask.id);
    await completeTask(ask.id, "Checking back today at 18:38", {
      addTags: ["deferred"],
      deferredAt: new Date().toISOString(),
    });
    await backdateLastUpdated([ask.id], 20);
    await processSlackRenderV2();
    const card = await getSlackOutcomeMessage(ask.id);

    const schedule = await createScheduledTask({
      name: "deferred-chain",
      scheduleType: "one_time",
      taskTemplate: "Deliver the result",
      taskType: "deferred",
      tags: ["deferred"],
      parentTaskId: ask.id,
      targetAgentId: lead.id,
      createdByAgentId: lead.id,
      nextRunAt: new Date().toISOString(),
    });
    const wake = await createStandaloneScheduleTask(schedule);
    await startTask(wake.id);
    await completeTask(wake.id, "Checking back today at 20:00", {
      addTags: ["deferred"],
      deferredAt: new Date().toISOString(),
    });
    calls.length = 0;
    await processSlackRenderV2();

    expect(calls.filter((call) => call.method === "chat.startStream")).toHaveLength(0);
    expect(await getSlackOutcomeMessage(wake.id)).toBeNull();
    const rewrite = calls.find(
      (call) => call.method === "chat.update" && call.payload.ts === card?.ts,
    );
    expect(rewrite?.payload.text).toBe("⏳ Checking back later");
    expect((await getSlackOutcomeMessage(ask.id))?.deferralResolvedAt).toBeUndefined();

    const nextSchedule = await createScheduledTask({
      ...schedule,
      name: "deferred-chain-next",
      parentTaskId: wake.id,
    });
    const nextWake = await createStandaloneScheduleTask(nextSchedule);
    await startTask(nextWake.id);
    await completeTask(nextWake.id, "Waiting on Builder — or today at 21:00 at the latest", {
      addTags: ["deferred"],
      deferredAt: new Date().toISOString(),
    });
    calls.length = 0;
    await processSlackRenderV2();
    expect(calls.filter((call) => call.method === "chat.startStream")).toHaveLength(0);
    expect(
      calls.find((call) => call.method === "chat.update" && call.payload.ts === card?.ts)?.payload
        .text,
    ).toBe("⏳ Waiting on Builder");

    calls.length = 0;
    await processSlackRenderV2();
    expect(
      calls.filter((call) => call.method === "chat.update" && call.payload.ts === card?.ts),
    ).toHaveLength(0);

    const finalSchedule = await createScheduledTask({
      ...schedule,
      name: "deferred-chain-final",
      parentTaskId: nextWake.id,
    });
    const finalWake = await createStandaloneScheduleTask(finalSchedule);
    await startTask(finalWake.id);
    await completeTask(finalWake.id, "The build passed.");
    calls.length = 0;
    await processSlackRenderV2();
    expect(calls.filter((call) => call.method === "chat.startStream")).toHaveLength(0);
    expect(
      calls.find((call) => call.method === "chat.update" && call.payload.ts === card?.ts)?.payload
        .text,
    ).toContain("The build passed.");
    expect((await getSlackOutcomeMessage(ask.id))?.deferralResolvedAt).toBeTruthy();
    calls.length = 0;
    await processSlackRenderV2();
    expect(
      calls.filter((call) => call.method === "chat.update" && call.payload.ts === card?.ts),
    ).toHaveLength(0);
  });

  test("a wake-up that failed closes the deferral card as failed, not as done", async () => {
    const lead = await createAgent({ name: "Failing Wake Lead", isLead: true, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_DEFER_RESOLVE_FAIL");
    const ask = await createTaskExtended("answer later", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    await startTask(ask.id);
    await completeTask(ask.id, "Waiting on Researcher — or today at 18:38 at the latest", {
      addTags: ["deferred"],
      deferredAt: new Date().toISOString(),
      deferredUntil: "2030-07-15T16:38:00.000Z",
    });
    await backdateLastUpdated([ask.id], 20);
    calls.length = 0;
    await processSlackRenderV2();
    const card = await getSlackOutcomeMessage(ask.id);
    const opening = calls.find((call) => call.method === "chat.startStream");
    expect(opening?.payload.markdown_text).toBe(
      "⏳ Waiting on Researcher · resumes by 07-15 16:38 UTC",
    );
    expect(JSON.stringify(calls)).not.toContain("at the latest");

    const schedule = await createScheduledTask({
      name: "deferred-resolve-fail",
      scheduleType: "one_time",
      taskTemplate: "Deliver the result",
      taskType: "deferred",
      tags: ["deferred"],
      parentTaskId: ask.id,
      targetAgentId: lead.id,
      createdByAgentId: lead.id,
      nextRunAt: new Date().toISOString(),
    });
    const wake = await createStandaloneScheduleTask(schedule);
    await startTask(wake.id);
    await failTask(wake.id, "the build never finished");
    calls.length = 0;
    await processSlackRenderV2();

    const rewrite = calls.find(
      (call) => call.method === "chat.update" && call.payload.ts === card?.ts,
    );
    expect(rewrite?.payload.text).toContain("❌");
    expect(rewrite?.payload.text).toContain("the build never finished");
    expect(rewrite?.payload.text).not.toContain("Waiting on Researcher");
    expect(calls.filter((call) => call.method === "chat.startStream")).toHaveLength(0);
  });

  test("a skipped wake-up closes the deferral card silently and settles the ask with the skip reaction", async () => {
    const lead = await createAgent({ name: "Skipping Wake Lead", isLead: true, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_DEFER_RESOLVE_SKIP");
    const triggerTs = `${slackAddressSequence}.2`;
    const ask = await createTaskExtended("answer later", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      slackTriggerMessageTs: triggerTs,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    await startTask(ask.id);
    await completeTask(ask.id, "Waiting on Researcher — or today at 18:38 at the latest", {
      addTags: ["deferred"],
      deferredAt: new Date().toISOString(),
    });
    await backdateLastUpdated([ask.id], 20);
    await processSlackRenderV2();
    const card = await getSlackOutcomeMessage(ask.id);
    expect(card?.ts).toBeTruthy();

    const schedule = await createScheduledTask({
      name: "deferred-resolve-skip",
      scheduleType: "one_time",
      taskTemplate: "Deliver the result",
      taskType: "deferred",
      tags: ["deferred"],
      parentTaskId: ask.id,
      targetAgentId: lead.id,
      createdByAgentId: lead.id,
      nextRunAt: new Date().toISOString(),
    });
    const wake = await createStandaloneScheduleTask(schedule);
    await startTask(wake.id);
    await skipTask(wake.id, "Researcher already answered in the thread.");
    calls.length = 0;
    await processSlackRenderV2();
    await processSlackRenderV2();
    await new Promise((resolve) => setTimeout(resolve, 0));

    // The ⏳ card is edited in place to the skip, which notifies no one.
    const rewrite = calls.find(
      (call) => call.method === "chat.update" && call.payload.ts === card?.ts,
    );
    expect(rewrite?.payload.text).toContain(":mute: **Skipped:**");
    expect(rewrite?.payload.text).toContain("Researcher already answered in the thread.");
    expect(rewrite?.payload.text).not.toContain("Waiting on Researcher");
    expect((await getSlackOutcomeMessage(ask.id))?.deferralResolvedAt).toBeTruthy();
    // No new message: no outcome card for the wake-up, no stream, no post.
    expect(await getSlackOutcomeMessage(wake.id)).toBeNull();
    expect(
      calls.filter(
        (call) => call.method === "chat.startStream" || call.method === "chat.postMessage",
      ),
    ).toHaveLength(0);
    // The completed deferral does not mask the skip: 👀 goes, :mute: lands.
    expect(calls).toContainEqual({
      method: "reactions.add",
      payload: { channel: channelId, name: "mute", timestamp: triggerTs },
    });
    expect(calls).toContainEqual({
      method: "reactions.remove",
      payload: { channel: channelId, name: "eyes", timestamp: triggerTs },
    });
    expect(
      calls.filter(
        (call) => call.method === "reactions.add" && call.payload.name === "white_check_mark",
      ),
    ).toHaveLength(0);
  });

  test("a deferral whose wake-up is still running keeps its ⏳ card untouched", async () => {
    const lead = await createAgent({ name: "Pending Wake Lead", isLead: true, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_DEFER_STILL_WAITING");
    const ask = await createTaskExtended("answer eventually", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    await startTask(ask.id);
    await completeTask(ask.id, "Checking back today at 18:38", {
      addTags: ["deferred"],
      deferredAt: new Date().toISOString(),
    });
    await backdateLastUpdated([ask.id], 20);
    await processSlackRenderV2();
    const card = await getSlackOutcomeMessage(ask.id);

    const schedule = await createScheduledTask({
      name: "deferred-still-running",
      scheduleType: "one_time",
      taskTemplate: "Deliver the result",
      taskType: "deferred",
      tags: ["deferred"],
      parentTaskId: ask.id,
      targetAgentId: lead.id,
      createdByAgentId: lead.id,
      nextRunAt: new Date().toISOString(),
    });
    const wake = await createStandaloneScheduleTask(schedule);
    await startTask(wake.id);
    calls.length = 0;
    await processSlackRenderV2();

    expect(
      calls.filter((call) => call.method === "chat.update" && call.payload.ts === card?.ts),
    ).toHaveLength(0);
    expect((await getSlackOutcomeMessage(ask.id))?.deferralResolvedAt).toBeUndefined();
  });

  /**
   * Sets up a deferral card whose wake-up has already settled, so the next
   * tick is the one that tries to rewrite the card in place.
   */
  async function resolvableDeferralCard(label: string, { slackReply = false } = {}) {
    const lead = await createAgent({ name: `${label} Lead`, isLead: true, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress(label);
    const ask = await createTaskExtended("answer when the build is done", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    await startTask(ask.id);
    await completeTask(ask.id, "Checking back today at 18:38", {
      addTags: ["deferred"],
      deferredAt: new Date().toISOString(),
    });
    await backdateLastUpdated([ask.id], 20);
    await processSlackRenderV2();
    const card = await getSlackOutcomeMessage(ask.id);

    const schedule = await createScheduledTask({
      name: `${label}-resolve`,
      scheduleType: "one_time",
      taskTemplate: "Deliver the result",
      taskType: "deferred",
      tags: ["deferred"],
      parentTaskId: ask.id,
      targetAgentId: lead.id,
      createdByAgentId: lead.id,
      nextRunAt: new Date().toISOString(),
    });
    const wake = await createStandaloneScheduleTask(schedule);
    await startTask(wake.id);
    if (slackReply) await markTaskSlackReplySent(wake.id);
    await completeTask(wake.id, "The build passed.");
    return { askId: ask.id, wakeId: wake.id, ts: card!.ts };
  }

  test("a deferral card whose wake-up answered with slack-reply is deleted, not rewritten", async () => {
    const card = await resolvableDeferralCard("C_DEFER_REPLIED", { slackReply: true });
    calls.length = 0;
    await processSlackRenderV2();

    expect(calls).toContainEqual({
      method: "chat.delete",
      payload: { channel: expect.any(String), ts: card.ts },
    });
    expect(
      calls.filter((call) => call.method === "chat.update" && call.payload.ts === card.ts),
    ).toHaveLength(0);
    const resolved = await getSlackOutcomeMessage(card.askId);
    expect(resolved?.deferralResolvedAt).toBeTruthy();
    expect(resolved?.deferralAbandonedAt).toBeUndefined();
    // The reply is the answer: the wake-up posts no card of its own either.
    expect(calls.filter((call) => call.method === "chat.startStream")).toHaveLength(0);
    expect(await getSlackOutcomeMessage(card.wakeId)).toBeNull();

    calls.length = 0;
    await processSlackRenderV2();
    expect(calls.filter((call) => call.method === "chat.delete")).toHaveLength(0);
  });

  test("a replied deferral card that Slack will not delete is rewritten instead", async () => {
    const card = await resolvableDeferralCard("C_DEFER_NO_DELETE", { slackReply: true });
    rejectedDeleteTs = card.ts;
    calls.length = 0;
    await processSlackRenderV2();

    const rewrite = calls.find(
      (call) => call.method === "chat.update" && call.payload.ts === card.ts,
    );
    expect(String(rewrite?.payload.text)).toEndWith("completed");
    expect((await getSlackOutcomeMessage(card.askId))?.deferralResolvedAt).toBeTruthy();
  });

  test("a deferral card Slack refuses for good stops being retried", async () => {
    const card = await resolvableDeferralCard("C_DEFER_REJECTED");
    // Not a 404: the message is still there, Slack just will not accept the
    // rewrite. The old code logged this and left the row eligible, so the
    // same doomed chat.update ran on every single tick from then on.
    rejectedUpdateTs = card.ts;
    calls.length = 0;
    await processSlackRenderV2();
    expect(
      calls.filter((call) => call.method === "chat.update" && call.payload.ts === card.ts),
    ).toHaveLength(1);
    const abandoned = await getSlackOutcomeMessage(card.askId);
    expect(abandoned?.deferralResolvedAt).toBeTruthy();
    expect(abandoned?.deferralAbandonedAt).toBeTruthy();

    calls.length = 0;
    await processSlackRenderV2();
    await processSlackRenderV2();
    expect(
      calls.filter((call) => call.method === "chat.update" && call.payload.ts === card.ts),
    ).toHaveLength(0);
    // The answer never reached the card, so the wake-up delivers it itself.
    const fallback = calls.filter((call) => call.method === "chat.startStream");
    expect(fallback).toHaveLength(1);
    expect(fallback[0]?.payload.markdown_text).toBe("✅ The build passed.");
    expect((await getSlackOutcomeMessage(card.wakeId))?.finalizedAt).toBeTruthy();
  });

  test("a deferral card failing for an unclassifiable reason is retried, but bounded", async () => {
    const card = await resolvableDeferralCard("C_DEFER_BOUNDED");
    // No Slack verdict attached, so this class stays retryable — up to a
    // ceiling. Keep the failure count far above the ceiling to prove the
    // ceiling, not the mock, is what ends it.
    updateFailuresRemaining = 100;
    const attempts = () =>
      calls.filter((call) => call.method === "chat.update" && call.payload.ts === card.ts).length;

    calls.length = 0;
    for (let tick = 0; tick < 4; tick++) await processSlackRenderV2();
    expect(attempts()).toBe(4);
    expect((await getSlackOutcomeMessage(card.askId))?.deferralResolvedAt).toBeUndefined();

    await processSlackRenderV2();
    expect(attempts()).toBe(5);
    expect((await getSlackOutcomeMessage(card.askId))?.deferralResolvedAt).toBeTruthy();

    calls.length = 0;
    await processSlackRenderV2();
    await processSlackRenderV2();
    expect(attempts()).toBe(0);
  });

  test("a legacy deferral with no pending text still posts a waiting card", async () => {
    const { channelId, threadTs } = uniqueSlackAddress("C_ETA_ONLY");
    const ask = await createTaskExtended("wait", {
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
    });
    await startTask(ask.id);
    await completeTask(
      ask.id,
      "Deferred until today 17:30 UTC ([12345678](https://example.com/schedules/12345678)) -> ",
      { addTags: ["deferred"] },
    );
    calls.length = 0;
    await processSlackRenderV2();
    // An empty legacy notice still posts a card — a thread that says nothing
    // is the bug — but without its ETA.
    const started = calls.find((call) => call.method === "chat.startStream");
    expect(started?.payload.markdown_text).toBe("⏳ Checking back later");
  });

  test("refreshes a stream started with stale content before finalizing it", async () => {
    const lead = await createAgent({ name: "Refresh Lead", isLead: true, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_RENDER_REFRESH_STALE");
    const ask = await createTaskExtended("ask whose reply lands mid-stream", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    await startTask(ask.id);
    await ensureSlackThreadTree([ask.id]);
    await completeTask(ask.id, "PRIVATE OUTPUT THAT MUST NOT SURVIVE A LATE SLACK-REPLY");
    calls.length = 0;
    _resetSlackRenderV2ForTests();
    // The stream starts with the full (pre-reply) output, then the process fails
    // before chat.stopStream — leaving an unfinalized stream with stale content.
    stopCallsUntilFailure = 0;

    await processSlackRenderV2();

    const interrupted = await getSlackOutcomeMessage(ask.id);
    expect(interrupted?.finalizedAt).toBeUndefined();
    const startedFirst = calls.find((call) => call.method === "chat.startStream");
    expect(startedFirst?.payload.markdown_text).toContain("PRIVATE OUTPUT");
    expect(remoteMessages.get(remoteKey(channelId, interrupted!.ts))?.text).toContain(
      "PRIVATE OUTPUT",
    );

    // The agent's slack-reply lands after the stream started but before the retry.
    await markTaskSlackReplySent(ask.id);
    calls.length = 0;
    _resetSlackRenderV2ForTests();

    await processSlackRenderV2();

    expect(calls.some((call) => call.method === "chat.startStream")).toBe(false);
    const refreshed = calls.find(
      (call) => call.method === "chat.update" && call.payload.ts === interrupted?.ts,
    );
    expect(refreshed?.payload.text).toBe(`✅ ${lead.name} completed`);
    expect(refreshed?.payload.text).not.toContain("PRIVATE OUTPUT");
    expect(remoteMessages.get(remoteKey(channelId, interrupted!.ts))?.text).not.toContain(
      "PRIVATE OUTPUT",
    );
    expect((await getSlackOutcomeMessage(ask.id))?.finalizedAt).toBeDefined();
    expect(
      calls
        .filter((c) => c.payload.ts === interrupted!.ts || c.payload.message_ts === interrupted!.ts)
        .map((c) => c.method),
    ).toEqual(["chat.stopStream", "chat.update", "chat.getPermalink"]);
  });

  test("an outcome stream with empty text left open by an earlier process is stopped, then filled", async () => {
    const lead = await createAgent({ name: "Empty Stream Lead", isLead: true, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_RENDER_EMPTY_STREAM");
    const ask = await createTaskExtended("ask whose stream was left open and empty", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    await startTask(ask.id);
    await ensureSlackThreadTree([ask.id]);
    await completeTask(ask.id, "The answer.");
    calls.length = 0;
    _resetSlackRenderV2ForTests();
    stopCallsUntilFailure = 0;

    await processSlackRenderV2();

    const interrupted = await getSlackOutcomeMessage(ask.id);
    remoteMessages.get(remoteKey(channelId, interrupted!.ts))!.text = "";
    calls.length = 0;
    _resetSlackRenderV2ForTests();

    await processSlackRenderV2();

    const remote = remoteMessages.get(remoteKey(channelId, interrupted!.ts));
    expect(remote?.streaming).toBe(false);
    expect(remote?.text).toBe("✅ The answer.");
    expect((await getSlackOutcomeMessage(ask.id))?.finalizedAt).toBeDefined();
  });
});

describe("Outcome delivery give-up", () => {
  /** A completed ask whose stream was started, then orphaned before chat.stopStream. */
  async function orphanedOutcomeStream(label: string) {
    const lead = await createAgent({ name: `${label} Lead`, isLead: true, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress(label);
    const ask = await createTaskExtended("answer", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    await startTask(ask.id);
    await ensureSlackThreadTree([ask.id]);
    await completeTask(ask.id, "The answer.");
    stopCallsUntilFailure = 0;
    await processSlackRenderV2();
    const card = (await getSlackOutcomeMessage(ask.id))!;
    calls.length = 0;
    _resetSlackRenderV2ForTests();
    return { askId: ask.id, channelId, threadTs, ts: card.ts };
  }

  test.each([
    "msg_too_long",
    "streaming_state_conflict",
  ])("a %s verdict on the outcome card ends delivery on the first attempt", async (code) => {
    const { askId, ts } = await orphanedOutcomeStream(`C_GIVEUP_${code}`);
    rejectedUpdateTs = ts;
    rejectedUpdateCode = code;

    await processSlackRenderV2();

    expect(calls.filter((c) => c.method === "chat.update" && c.payload.ts === ts)).toHaveLength(1);
    const card = await getSlackOutcomeMessage(askId);
    expect(card?.deliveryAbandonedAt).toBeDefined();
    // orphanedOutcomeStream's own setup tick already burns 1 attempt (the
    // injected chat.stopStream failure it uses to leave the stream open),
    // so the terminal verdict below lands on attempt 2, not attempt 1.
    expect(card?.deliveryAttempts).toBe(2);
    expect(card?.deliveryLastError?.startsWith(code)).toBe(true);
    const warnings = calls.filter(
      (c) =>
        c.method === "chat.postMessage" &&
        String(c.payload.text ?? "").startsWith(
          `⚠️ Couldn't deliver this task's reply after 2 attempt(s) (${code}`,
        ),
    );
    expect(warnings).toHaveLength(1);

    _resetSlackRenderV2ForTests();
    await processSlackRenderV2();
    await processSlackRenderV2();

    expect(calls.filter((c) => c.method === "chat.update" && c.payload.ts === ts)).toHaveLength(1);
    expect(
      calls.filter(
        (c) => c.method === "chat.postMessage" && String(c.payload.text ?? "").startsWith("⚠️"),
      ),
    ).toHaveLength(1);
  });

  test("a rate_limited verdict on chat.stopStream stays retryable and succeeds once the limit clears", async () => {
    const { askId, ts } = await orphanedOutcomeStream("C_GIVEUP_RATE_LIMITED");
    rejectedStopTs = ts;

    await processSlackRenderV2();

    // orphanedOutcomeStream's own setup tick already burns 1 attempt, so the
    // rate_limited verdict lands on attempt 2 — and, being transient, must
    // not abandon delivery there.
    let card = await getSlackOutcomeMessage(askId);
    expect(card?.deliveryAbandonedAt).toBeUndefined();
    expect(card?.deliveryAttempts).toBe(2);
    expect(card?.deliveryLastError?.startsWith("rate_limited")).toBe(true);
    expect(
      calls.some(
        (c) => c.method === "chat.postMessage" && String(c.payload.text ?? "").startsWith("⚠️"),
      ),
    ).toBe(false);

    // The rate limit clears; the next attempt succeeds and finalizes the card.
    rejectedStopTs = undefined;
    _resetSlackRenderV2ForTests();
    await processSlackRenderV2();

    card = await getSlackOutcomeMessage(askId);
    expect(card?.deliveryAbandonedAt).toBeUndefined();
    expect(card?.finalizedAt).toBeDefined();
    expect(calls.filter((c) => c.method === "chat.update" && c.payload.ts === ts)).toHaveLength(1);
  });

  test("an unclassifiable outcome failure is retried across restarts, bounded by the persisted count", async () => {
    // orphanedOutcomeStream's own setup tick already burns 1 attempt, so 3
    // more (not 4) reach attempt 4, and a 4th (not 5th) reaches the ceiling.
    const { askId } = await orphanedOutcomeStream("C_GIVEUP_PERSIST");
    updateFailuresRemaining = 100;

    for (let tick = 1; tick <= 3; tick++) {
      _resetSlackRenderV2ForTests();
      await processSlackRenderV2();
    }
    let card = await getSlackOutcomeMessage(askId);
    expect(card?.deliveryAttempts).toBe(4);
    expect(card?.deliveryAbandonedAt).toBeUndefined();
    expect(calls.filter((c) => c.method === "chat.postMessage")).toHaveLength(0);

    _resetSlackRenderV2ForTests();
    await processSlackRenderV2();
    card = await getSlackOutcomeMessage(askId);
    expect(card?.deliveryAttempts).toBe(5);
    expect(card?.deliveryAbandonedAt).toBeDefined();
    const warnings = calls.filter(
      (c) =>
        c.method === "chat.postMessage" &&
        String(c.payload.text ?? "").includes("after 5 attempt(s)"),
    );
    expect(warnings).toHaveLength(1);

    const cardTs = card?.ts;
    calls.length = 0;
    _resetSlackRenderV2ForTests();
    await processSlackRenderV2();
    await processSlackRenderV2();
    // Scoped to the abandoned card's own ts: the tree message keeps updating
    // independently and is not part of this card's delivery gate.
    expect(calls.some((c) => c.method === "chat.update" && c.payload.ts === cardTs)).toBe(false);
    expect(calls.some((c) => c.method === "chat.startStream")).toBe(false);
    expect(
      calls.some(
        (c) => c.method === "chat.postMessage" && String(c.payload.text ?? "").startsWith("⚠️"),
      ),
    ).toBe(false);
  });

  test("the give-up transition is claimed by exactly one caller", async () => {
    const { askId } = await orphanedOutcomeStream("C_GIVEUP_ONCE");
    const first = await abandonSlackOutcomeDelivery(askId, "x");
    const second = await abandonSlackOutcomeDelivery(askId, "x");
    expect(first?.deliveryAbandonedAt).toBeDefined();
    expect(second).toBeNull();
  });

  test("a delivery that fails before any stream exists still persists its give-up", async () => {
    const lead = await createAgent({ name: "No Row Lead", isLead: true, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_GIVEUP_NO_ROW");
    const ask = await createTaskExtended("answer", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    await startTask(ask.id);
    await ensureSlackThreadTree([ask.id]);
    await completeTask(ask.id, "The answer.");
    calls.length = 0;
    startStreamFailuresRemaining = 1;
    postMessageErrorCode = "channel_not_found";

    await processSlackRenderV2();

    const card = await getSlackOutcomeMessage(ask.id);
    expect(card?.ts.startsWith("pending:")).toBe(true);
    expect(card?.deliveryAbandonedAt).toBeDefined();
    expect(
      calls.filter(
        (c) => c.method === "chat.postMessage" && String(c.payload.text ?? "").startsWith("⚠️"),
      ),
    ).toHaveLength(1);

    calls.length = 0;
    _resetSlackRenderV2ForTests();
    await processSlackRenderV2();
    expect(calls.some((c) => c.method === "chat.startStream")).toBe(false);
  });

  test("a delivery failure logs Slack's code and response messages, scrubbed", async () => {
    const { ts } = await orphanedOutcomeStream("C_GIVEUP_LOG");
    rejectedUpdateTs = ts;
    rejectedUpdateCode = "msg_too_long";
    rejectedUpdateMessages = ["[ERROR] text too long", "token xoxb-1234567890-abcdefghij"];
    const logged = spyOn(console, "error").mockImplementation(() => {});
    try {
      await processSlackRenderV2();
      const joined = logged.mock.calls.map((call) => call.map(String).join(" ")).join("\n");
      expect(joined).toContain(`"code":"msg_too_long"`);
      expect(joined).toContain("text too long");
      expect(joined).not.toContain("xoxb-1234567890");
    } finally {
      logged.mockRestore();
    }
  });

  test("a non-terminal failure waits before the next attempt", async () => {
    const { ts } = await orphanedOutcomeStream("C_GIVEUP_BACKOFF");
    updateFailuresRemaining = 100;

    await processSlackRenderV2();
    await processSlackRenderV2();

    expect(calls.filter((c) => c.method === "chat.update" && c.payload.ts === ts)).toHaveLength(1);
  });

  test("recovers a card crashed between the attempts ceiling and the abandon transition", async () => {
    const { askId } = await orphanedOutcomeStream("C_GIVEUP_STUCK");
    // Simulate a crash: delivery_attempts reached the ceiling via
    // noteSlackOutcomeDeliveryFailure, but abandonSlackOutcomeDelivery never
    // ran, leaving delivery_abandoned_at NULL. Without the fix,
    // outcomeDeliveryGate's attempts check would block this card forever.
    for (let i = 0; i < 4; i++) {
      await noteSlackOutcomeDeliveryFailure(askId, "boom");
    }
    let card = await getSlackOutcomeMessage(askId);
    expect(card?.deliveryAttempts).toBe(5);
    expect(card?.deliveryAbandonedAt).toBeUndefined();

    calls.length = 0;
    await processSlackRenderV2();

    card = await getSlackOutcomeMessage(askId);
    expect(card?.deliveryAbandonedAt).toBeDefined();
    expect(card?.deliveryAttempts).toBe(5);
    expect(calls.some((c) => c.method === "chat.startStream")).toBe(false);
    const warnings = calls.filter(
      (c) => c.method === "chat.postMessage" && String(c.payload.text ?? "").startsWith("⚠️"),
    );
    expect(warnings).toHaveLength(1);

    calls.length = 0;
    await processSlackRenderV2();
    await processSlackRenderV2();
    expect(
      calls.filter(
        (c) => c.method === "chat.postMessage" && String(c.payload.text ?? "").startsWith("⚠️"),
      ),
    ).toHaveLength(0);
  });

  test("scrubs a secret-shaped error from the persisted give-up and its Slack warning", async () => {
    const { askId, ts } = await orphanedOutcomeStream("C_GIVEUP_SCRUB_PERSIST");
    rejectedUpdateTs = ts;
    rejectedUpdateCode = "msg_too_long";
    rejectedUpdateMessages = ["token xoxb-1234567890-abcdefghij"];

    await processSlackRenderV2();

    const card = await getSlackOutcomeMessage(askId);
    expect(card?.deliveryAbandonedAt).toBeDefined();
    expect(card?.deliveryLastError).not.toContain("xoxb-1234567890");
    const warning = calls.find(
      (c) => c.method === "chat.postMessage" && String(c.payload.text ?? "").startsWith("⚠️"),
    );
    expect(warning).toBeDefined();
    expect(String(warning?.payload.text)).not.toContain("xoxb-1234567890");
  });

  test("a reservation from the failure path is not reconciled against an identical older message", async () => {
    const lead = await createAgent({ name: "Recon Lead", isLead: true, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_RECON");
    const contextKey = slackContextKey({ channelId, threadTs });

    // taskA posts first and settles normally; its outcome text will be
    // identical to taskB's, since both complete with the same output.
    const taskA = await createTaskExtended("answer", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey,
    });
    await startTask(taskA.id);
    await ensureSlackThreadTree([taskA.id]);
    await completeTask(taskA.id, "The answer.");
    await processSlackRenderV2();
    const cardA = await getSlackOutcomeMessage(taskA.id);
    expect(cardA?.finalizedAt).toBeDefined();

    const taskB0 = await createTaskExtended("answer", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey,
    });
    await startTask(taskB0.id);
    await completeTask(taskB0.id, "The answer.");
    const taskB = (await getTaskById(taskB0.id))!;

    // Simulate a failure before streamOutcomeCard's own reservation (e.g. a
    // DB read throwing while building content) — noteOutcomeDeliveryFailure
    // eagerly reserves a row with no Slack call ever attempted.
    await _noteOutcomeDeliveryFailureForTests(taskB, new Error("content build blew up"));
    const reservedB = await getSlackOutcomeMessage(taskB.id);
    expect(reservedB?.ts.startsWith("pending:")).toBe(true);
    expect(reservedB?.deliveryAttempts).toBe(1);

    calls.length = 0;
    const outcome = await streamOutcomeCard(taskB);

    // Without the fix, this reconciles by presentation text against taskA's
    // identical, unrelated message instead of posting a fresh one.
    expect(calls.some((c) => c.method === "conversations.replies")).toBe(false);
    expect(calls.some((c) => c.method === "chat.startStream")).toBe(true);
    expect(outcome?.finalizedAt).toBeDefined();
    expect(outcome?.ts).not.toBe(cardA?.ts);
  });

  test("a restart-cleared reservation marker is still not reconciled against an identical older message", async () => {
    const lead = await createAgent({ name: "Recon Restart Lead", isLead: true, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_RECON_RESTART");
    const contextKey = slackContextKey({ channelId, threadTs });

    const taskA = await createTaskExtended("answer", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey,
    });
    await startTask(taskA.id);
    await ensureSlackThreadTree([taskA.id]);
    await completeTask(taskA.id, "The answer.");
    await processSlackRenderV2();
    const cardA = await getSlackOutcomeMessage(taskA.id);
    expect(cardA?.finalizedAt).toBeDefined();

    const taskB0 = await createTaskExtended("answer", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey,
    });
    await startTask(taskB0.id);
    await completeTask(taskB0.id, "The answer.");
    const taskB = (await getTaskById(taskB0.id))!;

    await _noteOutcomeDeliveryFailureForTests(taskB, new Error("content build blew up"));

    calls.length = 0;
    // A process restart clears the in-memory `outcomeReservedWithoutAttempt`
    // marker, so the reconciliation search runs and finds taskA's identical
    // message. The DB-truth ownership check must still reject binding onto
    // it — without it, this throws `UNIQUE constraint failed:
    // slack_messages.channel_id, slack_messages.ts` at bindSlackMessageTimestamp.
    _resetSlackRenderV2ForTests();
    const outcome = await streamOutcomeCard(taskB);

    expect(calls.some((c) => c.method === "conversations.replies")).toBe(true);
    expect(calls.some((c) => c.method === "chat.startStream")).toBe(true);
    expect(outcome?.finalizedAt).toBeDefined();
    expect(outcome?.ts).not.toBe(cardA?.ts);
  });
});

describe("Slack renderer v2 delegation (SLACK_RENDER_V2_DELEGATION)", () => {
  beforeEach(async () => {
    process.env.SLACK_RENDER_V2_DELEGATION = "true";
    // Pre-activate so every fixture task, created after this point, is a
    // post-activation task — matching how a real deployment (flag flipped
    // on, then work dispatched) behaves. The lazy activation call inside
    // processSlackRenderV2 is a no-op once this row already exists.
    await ensureSlackDelegationActivation();
  });

  afterEach(() => {
    delete process.env.SLACK_RENDER_V2_DELEGATION;
    delete process.env.SLACK_CONCLUSION_SETTLE_SEC;
    delete process.env.SLACK_CONCLUSION_TIMEOUT_MIN;
  });

  // --- T3: child result cards ---------------------------------------------

  test("follow-up and reroute-decision children never get a card; a resume child does", async () => {
    const lead = await createAgent({ name: "Tasktype Lead", isLead: true, status: "idle" });
    const worker = await createAgent({ name: "Tasktype Worker", isLead: false, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_TASKTYPE");
    const ask = await createTaskExtended("tasktype ask", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    await startTask(ask.id);

    // A worker-owned follow-up isolates the child-card filter: a Lead
    // follow-up gets its own outcome card (e2e slack-lead-follow-up-card).
    const followUp = await createTaskExtended("[Thread follow-up] wrap up", {
      agentId: worker.id,
      source: "system",
      taskType: "follow-up",
      parentTaskId: ask.id,
      followUpConfig: { disabled: true },
    });
    await startTask(followUp.id);
    await completeTask(followUp.id, "follow-up output");

    const reroute = await createTaskExtended("reroute decision", {
      agentId: lead.id,
      source: "system",
      taskType: "reroute-decision",
      parentTaskId: ask.id,
      followUpConfig: { disabled: true },
    });
    await startTask(reroute.id);
    await completeTask(reroute.id, "reroute output");

    const crashed = await createTaskExtended("crashed work", {
      agentId: worker.id,
      source: "mcp",
      parentTaskId: ask.id,
      followUpConfig: { disabled: true },
    });
    await startTask(crashed.id);
    const resume = await createTaskExtended("resume the crashed work", {
      agentId: worker.id,
      source: "system",
      taskType: "resume",
      parentTaskId: crashed.id,
      followUpConfig: { disabled: true },
    });
    await supersedeTask(crashed.id, { reason: "crash_recovery", resumeTaskId: resume.id });
    await startTask(resume.id);
    await completeTask(resume.id, "resume result");
    calls.length = 0;

    await processSlackRenderV2();
    await processSlackRenderV2();
    await processSlackRenderV2();

    expect(await getSlackOutcomeMessage(followUp.id)).toBeNull();
    expect(await getSlackOutcomeMessage(reroute.id)).toBeNull();
    expect((await getSlackOutcomeMessage(resume.id))?.finalizedAt).toBeDefined();
  });

  test("a child that already sent its own Slack reply does not get a card", async () => {
    const lead = await createAgent({ name: "Replied Lead", isLead: true, status: "idle" });
    const worker = await createAgent({ name: "Replied Worker", isLead: false, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_REPLIED_CHILD");
    const ask = await createTaskExtended("replied ask", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    await startTask(ask.id);
    const child = await createTaskExtended("child that already replied", {
      agentId: worker.id,
      source: "mcp",
      parentTaskId: ask.id,
      followUpConfig: { disabled: true },
    });
    await startTask(child.id);
    await markTaskSlackReplySent(child.id);
    await completeTask(child.id, "Child output that duplicates the Slack reply.");
    calls.length = 0;

    await processSlackRenderV2();

    expect(await getSlackOutcomeMessage(child.id)).toBeNull();
  });

  test("a render pass reads the thread's outcome cards and tasks once, not once per member", async () => {
    const lead = await createAgent({ name: "Batch Lead", isLead: true, status: "idle" });
    const worker = await createAgent({ name: "Batch Worker", isLead: false, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_BATCH_READS");
    const ask = await createTaskExtended("ask with many children", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    await startTask(ask.id);
    const children: AgentTask[] = [];
    for (let i = 0; i < 8; i++) {
      const child = await createTaskExtended(`child ${i}`, {
        agentId: worker.id,
        source: "mcp",
        parentTaskId: ask.id,
        followUpConfig: { disabled: true },
      });
      await startTask(child.id);
      // Three finish (one tick's child-card cap), five keep running.
      if (i < 3) await completeTask(child.id, `child ${i} result`);
      children.push(child);
    }
    await processSlackRenderV2();
    expect(await getSlackTreeMessageByThread(channelId, threadTs)).not.toBeNull();
    for (const child of children.slice(0, 3)) {
      expect((await getSlackOutcomeMessage(child.id))?.finalizedAt).toBeDefined();
    }

    const repos = getStorage().repos;
    const perMemberCards = spyOn(repos.slack, "findSlackOutcomeByTask");
    const batchedCards = spyOn(repos.slack, "findSlackOutcomesByTaskIds");
    const taskReads = spyOn(repos.tasks, "findTaskById");
    const threadListings = spyOn(repos.tasks, "listTasksInSlackThread");
    const visibilityReads = spyOn(repos.slack, "getTreeVisibility");
    try {
      markSlackThreadDirty(channelId, threadTs);
      await flushSlackRenderV2DirtyThreads();
      // Before: one card read per member per loop, one task read per thread task,
      // and the listing and visibility read again by the tree path.
      expect(perMemberCards).not.toHaveBeenCalled();
      expect(batchedCards).toHaveBeenCalledTimes(1);
      expect(taskReads).not.toHaveBeenCalled();
      // The second listing is the status sync after closeSlackTreeIfSettled, whose
      // UPDATE names agent_tasks and so moves the task write epoch.
      expect(threadListings).toHaveBeenCalledTimes(2);
      expect(visibilityReads).toHaveBeenCalledTimes(1);
    } finally {
      for (const spy of [perMemberCards, batchedCards, taskReads, threadListings, visibilityReads])
        spy.mockRestore();
    }
  });

  test("a repeat pass on a quiet thread writes no activation row and reads its tree once", async () => {
    const lead = await createAgent({ name: "Quiet Lead", isLead: true, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_QUIET_PASS");
    const ask = await createTaskExtended("ask that keeps running", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    await startTask(ask.id);
    await processSlackRenderV2();
    expect(await getSlackTreeMessageByThread(channelId, threadTs)).not.toBeNull();

    const repos = getStorage().repos;
    const activationWrites = spyOn(repos.slack, "ensureRenderV2Activation");
    const treeReads = spyOn(repos.slack, "findSlackTreeByThread");
    try {
      markSlackThreadDirty(channelId, threadTs);
      await flushSlackRenderV2DirtyThreads();
      // Before: one INSERT ... ON CONFLICT DO NOTHING per pass (it also dropped the state
      // cache, so the activation read after it hit the database), and the tree row read twice.
      expect(activationWrites).not.toHaveBeenCalled();
      expect(treeReads).toHaveBeenCalledTimes(1);
    } finally {
      activationWrites.mockRestore();
      treeReads.mockRestore();
    }
  });

  test("re-reads slackReplySent inside streamOutcomeCard so a child card doesn't duplicate a late Slack reply", async () => {
    const lead = await createAgent({
      name: "Child Stale Snapshot Lead",
      isLead: true,
      status: "idle",
    });
    const worker = await createAgent({
      name: "Child Stale Snapshot Worker",
      isLead: false,
      status: "idle",
    });
    const { channelId, threadTs } = uniqueSlackAddress("C_CHILD_STALE_SNAPSHOT");
    const ask = await createTaskExtended("ask with a child whose reply lands before its card", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    await startTask(ask.id);
    await ensureSlackThreadTree([ask.id]);
    const child = await createTaskExtended("child whose reply lands before its card", {
      agentId: worker.id,
      source: "mcp",
      parentTaskId: ask.id,
      followUpConfig: { disabled: true },
    });
    await startTask(child.id);
    await completeTask(child.id, "PRIVATE CHILD OUTPUT THAT MUST NOT DUPLICATE THE REPLY");
    // Simulate the render loop's tick-start snapshot: fetched before slack-reply
    // committed, same technique as the ask-level "stale snapshot" test above.
    const staleChildSnapshot = { ...(await getTaskById(child.id))!, slackReplySent: false };
    await markTaskSlackReplySent(child.id);
    calls.length = 0;

    const outcome = await streamOutcomeCard(staleChildSnapshot, {
      buildContent: childOutcomeContent,
    });

    const started = calls.find((call) => call.method === "chat.startStream");
    expect(started?.payload.markdown_text).toBe(`↳ ✅ ${worker.name} completed`);
    expect(started?.payload.markdown_text).not.toContain("PRIVATE CHILD OUTPUT");
    expect(outcome?.finalizedAt).toBeDefined();
  });

  test("5 simultaneous children post 3 then 2 across 2 ticks", async () => {
    const lead = await createAgent({ name: "Burst Lead", isLead: true, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_BURST_5");
    const ask = await createTaskExtended("burst ask", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    await startTask(ask.id);
    const children: AgentTask[] = [];
    for (let index = 0; index < 5; index++) {
      const worker = await createAgent({
        name: `Burst Worker ${index}`,
        isLead: false,
        status: "idle",
      });
      const child = await createTaskExtended(`burst child ${index}`, {
        agentId: worker.id,
        source: "mcp",
        parentTaskId: ask.id,
        followUpConfig: { disabled: true },
      });
      await startTask(child.id);
      await completeTask(child.id, `child ${index} output`);
      children.push(child);
    }
    calls.length = 0;

    await processSlackRenderV2();
    expect(calls.filter((call) => call.method === "chat.startStream")).toHaveLength(3);

    calls.length = 0;
    await processSlackRenderV2();
    expect(calls.filter((call) => call.method === "chat.startStream")).toHaveLength(2);

    calls.length = 0;
    await processSlackRenderV2();
    expect(calls.filter((call) => call.method === "chat.startStream")).toHaveLength(0);

    for (const child of children) {
      expect((await getSlackOutcomeMessage(child.id))?.finalizedAt).toBeDefined();
    }
  });

  test("12 children stop at the 10-card-per-ask cap", async () => {
    const lead = await createAgent({ name: "Cap Lead", isLead: true, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_CAP_12");
    const ask = await createTaskExtended("cap ask", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    await startTask(ask.id);
    const children: AgentTask[] = [];
    for (let index = 0; index < 12; index++) {
      const worker = await createAgent({
        name: `Cap Worker ${index}`,
        isLead: false,
        status: "idle",
      });
      const child = await createTaskExtended(`cap child ${index}`, {
        agentId: worker.id,
        source: "mcp",
        parentTaskId: ask.id,
        followUpConfig: { disabled: true },
      });
      await startTask(child.id);
      await completeTask(child.id, `child ${index} output`);
      children.push(child);
    }
    calls.length = 0;

    for (let tick = 0; tick < 6; tick++) {
      await processSlackRenderV2();
    }

    const cardedCount = (
      await Promise.all(children.map((child) => getSlackOutcomeMessage(child.id)))
    ).filter((card) => card?.finalizedAt).length;
    expect(cardedCount).toBe(10);
  });

  test("flag off: a completed child gets no card, matching today's behavior", async () => {
    process.env.SLACK_RENDER_V2_DELEGATION = "false";
    const lead = await createAgent({ name: "Flag Off Lead", isLead: true, status: "idle" });
    const worker = await createAgent({ name: "Flag Off Worker", isLead: false, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_FLAG_OFF");
    const ask = await createTaskExtended("flag off ask", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    await startTask(ask.id);
    const child = await createTaskExtended("flag off child", {
      agentId: worker.id,
      source: "mcp",
      parentTaskId: ask.id,
      followUpConfig: { disabled: true },
    });
    await startTask(child.id);
    await completeTask(child.id, "child output");
    calls.length = 0;

    await processSlackRenderV2();

    expect(await getSlackOutcomeMessage(child.id)).toBeNull();
  });

  test("does not apply delegation cards to tasks created before activation", async () => {
    const lead = await createAgent({ name: "Legacy Lead", isLead: true, status: "idle" });
    const worker = await createAgent({ name: "Legacy Worker", isLead: false, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_LEGACY_ACTIVATION");
    const ask = await createTaskExtended("legacy ask", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    await startTask(ask.id);
    const child = await createTaskExtended("legacy child", {
      agentId: worker.id,
      source: "mcp",
      parentTaskId: ask.id,
      followUpConfig: { disabled: true },
    });
    await startTask(child.id);
    await completeTask(child.id, "Legacy child result.");
    await completeTask(ask.id, "Legacy ask result.");
    await getDbClient().run(
      `UPDATE slack_render_v2_state SET delegation_activated_at = ? WHERE id = 1`,
      ["2099-01-01T00:00:00.000Z"],
    );
    await dropRenderV2StateCache();

    await processSlackRenderV2();
    expect((await getSlackOutcomeMessage(ask.id))?.finalizedAt).toBeDefined();
    expect(await getSlackOutcomeMessage(child.id)).toBeNull();
  });

  test("acceptance: 1 ask + 2 completed mcp children yields exactly 2 finalized child rows and 2 slack_delivery logs; re-tick adds nothing", async () => {
    const lead = await createAgent({ name: "Acceptance T3 Lead", isLead: true, status: "idle" });
    const workerA = await createAgent({
      name: "Acceptance T3 Worker A",
      isLead: false,
      status: "idle",
    });
    const workerB = await createAgent({
      name: "Acceptance T3 Worker B",
      isLead: false,
      status: "idle",
    });
    const { channelId, threadTs } = uniqueSlackAddress("C_T3_ACCEPTANCE");
    const ask = await createTaskExtended("acceptance ask", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    await startTask(ask.id);
    const childA = await createTaskExtended("child A", {
      agentId: workerA.id,
      source: "mcp",
      parentTaskId: ask.id,
      followUpConfig: { disabled: true },
    });
    const childB = await createTaskExtended("child B", {
      agentId: workerB.id,
      source: "mcp",
      parentTaskId: ask.id,
      followUpConfig: { disabled: true },
    });
    await startTask(childA.id);
    await completeTask(childA.id, "A done.");
    await startTask(childB.id);
    await completeTask(childB.id, "B done.");
    calls.length = 0;

    await processSlackRenderV2();

    const rows = await getDbClient().query<{ permalink: string | null }>(
      `SELECT permalink FROM slack_messages WHERE kind = 'outcome' AND task_id IN (?, ?)`,
      [childA.id, childB.id],
    );
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => !!row.permalink)).toBe(true);
    const deliveryLogs = (await getLogsByEventType("slack_delivery")).filter((log) =>
      [childA.id, childB.id].includes(log.taskId ?? ""),
    );
    expect(deliveryLogs).toHaveLength(2);

    calls.length = 0;
    await processSlackRenderV2();
    expect(calls.filter((call) => call.method === "chat.startStream")).toHaveLength(0);
  });

  // --- T4: deferred conclusion, timeout, reaction gate --------------------

  test("an ask that completes while a child still runs posts no card and no reaction across ticks", async () => {
    const lead = await createAgent({ name: "Open Lead", isLead: true, status: "idle" });
    const worker = await createAgent({ name: "Open Worker", isLead: false, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_OPEN_CLOSURE");
    const triggerTs = `${slackAddressSequence}.9`;
    const ask = await createTaskExtended("open ask", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      slackTriggerMessageTs: triggerTs,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    await startTask(ask.id);
    const child = await createTaskExtended("still running child", {
      agentId: worker.id,
      source: "mcp",
      parentTaskId: ask.id,
      followUpConfig: { disabled: true },
    });
    await startTask(child.id);
    await completeTask(ask.id, "Ask output while the child keeps working.");
    calls.length = 0;

    for (let tick = 0; tick < 5; tick++) {
      await processSlackRenderV2();
    }

    expect(await getSlackOutcomeMessage(ask.id)).toBeNull();
    expect(
      calls.some(
        (call) =>
          call.method === "reactions.add" &&
          ["white_check_mark", "x", "warning"].includes(String(call.payload.name)),
      ),
    ).toBe(false);
  });

  test("child completes, follow-up completes, and the settle window elapses: conclusion card with Results, reaction white_check_mark", async () => {
    const lead = await createAgent({ name: "Settle Lead", isLead: true, status: "idle" });
    const worker = await createAgent({ name: "Settle Worker", isLead: false, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_SETTLE");
    const triggerTs = `${slackAddressSequence}.9`;
    const ask = await createTaskExtended("settle ask", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      slackTriggerMessageTs: triggerTs,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    await startTask(ask.id);
    const child = await createTaskExtended("do the work", {
      agentId: worker.id,
      source: "mcp",
      parentTaskId: ask.id,
      followUpConfig: { disabled: true },
    });
    await startTask(child.id);
    await completeTask(child.id, "Child result body.");
    calls.length = 0;

    // Tick 1: the ask is still open, so only the child's own card posts —
    // this is what gives the conclusion card a permalink to link to below.
    await processSlackRenderV2();
    const childCard = await getSlackOutcomeMessage(child.id);
    expect(childCard?.finalizedAt).toBeDefined();
    expect(await getSlackOutcomeMessage(ask.id)).toBeNull();

    const followUp = await createTaskExtended("[Thread follow-up] wrap up", {
      agentId: lead.id,
      source: "system",
      taskType: "follow-up",
      parentTaskId: child.id,
      followUpConfig: { disabled: true },
    });
    await startTask(followUp.id);
    await completeTask(followUp.id, "wrap-up done");
    await completeTask(ask.id, "Ask completed.");
    await backdateLastUpdated([ask.id, child.id, followUp.id], 60);
    calls.length = 0;

    // Tick 2: the closure is all-terminal and quiet — the conclusion posts.
    await processSlackRenderV2();

    const askCard = await getSlackOutcomeMessage(ask.id);
    expect(askCard?.finalizedAt).toBeDefined();
    expect(askCard?.conclusionKind).toBe("complete");
    const conclusionStream = calls.find(
      (call) =>
        call.method === "chat.startStream" &&
        String(call.payload.markdown_text).includes("**Results**"),
    );
    expect(conclusionStream).toBeDefined();
    expect(String(conclusionStream?.payload.markdown_text)).toContain(
      `↳ ✅ ${worker.name} — [result](${childCard!.permalink})`,
    );
    expect(calls).toContainEqual({
      method: "reactions.add",
      payload: { channel: channelId, name: "white_check_mark", timestamp: triggerTs },
    });
  });

  test("one failed child produces reaction x", async () => {
    const lead = await createAgent({ name: "Fail Lead", isLead: true, status: "idle" });
    const worker = await createAgent({ name: "Fail Worker", isLead: false, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_FAIL_CHILD");
    const triggerTs = `${slackAddressSequence}.9`;
    const ask = await createTaskExtended("fail ask", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      slackTriggerMessageTs: triggerTs,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    await startTask(ask.id);
    const child = await createTaskExtended("do the failing work", {
      agentId: worker.id,
      source: "mcp",
      parentTaskId: ask.id,
      followUpConfig: { disabled: true },
    });
    await startTask(child.id);
    await failTask(child.id, "It broke.");
    await completeTask(ask.id, "Ask completed despite the failure.");
    await backdateLastUpdated([ask.id, child.id], 60);
    calls.length = 0;

    await processSlackRenderV2();

    expect(calls).toContainEqual({
      method: "reactions.add",
      payload: { channel: channelId, name: "x", timestamp: triggerTs },
    });
    expect((await getSlackOutcomeMessage(ask.id))?.conclusionKind).toBe("complete");
  });

  test("cancelled closure members have no card, appear in Results, and do not fail the conclusion", async () => {
    const lead = await createAgent({ name: "Cancel Lead", isLead: true, status: "idle" });
    const worker = await createAgent({ name: "Cancel Worker", isLead: false, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_CANCELLED_MEMBER");
    const triggerTs = `${slackAddressSequence}.9`;
    const ask = await createTaskExtended("cancelled member ask", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      slackTriggerMessageTs: triggerTs,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    await startTask(ask.id);
    const child = await createTaskExtended("cancelled member", {
      agentId: worker.id,
      source: "mcp",
      parentTaskId: ask.id,
      followUpConfig: { disabled: true },
    });
    await cancelTask(child.id, "No longer needed.");
    await completeTask(ask.id, "Ask completed.");
    await backdateLastUpdated([ask.id, child.id], 60);
    calls.length = 0;

    await processSlackRenderV2();
    expect(await getSlackOutcomeMessage(child.id)).toBeNull();
    expect((await getSlackOutcomeMessage(ask.id))?.conclusionKind).toBe("complete");
    const conclusion = calls.find(
      (call) =>
        call.method === "chat.startStream" &&
        String(call.payload.markdown_text).includes("**Results**"),
    );
    expect(String(conclusion?.payload.markdown_text)).toContain("Cancel Worker");
    expect(calls).toContainEqual({
      method: "reactions.add",
      payload: { channel: channelId, name: "white_check_mark", timestamp: triggerTs },
    });
  });

  test("a deferred conclusion finalizes the acknowledgement reaction on a steer message", async () => {
    const lead = await createAgent({ name: "Steer Reaction Lead", isLead: true, status: "idle" });
    const worker = await createAgent({
      name: "Steer Reaction Worker",
      isLead: false,
      status: "idle",
    });
    const { channelId, threadTs } = uniqueSlackAddress("C_STEER_REACTION");
    const ask = await createTaskExtended("steer reaction ask", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      slackTriggerMessageTs: `${slackAddressSequence}.9`,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    await startTask(ask.id);
    const child = await createTaskExtended("steer reaction child", {
      agentId: worker.id,
      source: "mcp",
      parentTaskId: ask.id,
      followUpConfig: { disabled: true },
    });
    await startTask(child.id);
    await completeTask(child.id, "Child result.");
    await completeTask(ask.id, "Ask result.");
    await createLogEntry({
      eventType: "task_steering",
      taskId: ask.id,
      newValue: "slack_reaction",
      metadata: { slackChannelId: channelId, slackMessageTs: `${slackAddressSequence}.8` },
    });
    await backdateLastUpdated([ask.id, child.id], 60);
    calls.length = 0;

    await processSlackRenderV2();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(calls).toContainEqual({
      method: "reactions.add",
      payload: {
        channel: channelId,
        name: "white_check_mark",
        timestamp: `${slackAddressSequence}.8`,
      },
    });
  });

  test("an abandoned child idle past the timeout concludes with timeout, warning, and the member listed", async () => {
    process.env.SLACK_CONCLUSION_TIMEOUT_MIN = "1";
    const lead = await createAgent({ name: "Timeout Lead", isLead: true, status: "idle" });
    const worker = await createAgent({ name: "Timeout Worker", isLead: false, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_TIMEOUT");
    const triggerTs = `${slackAddressSequence}.9`;
    const ask = await createTaskExtended("timeout ask", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      slackTriggerMessageTs: triggerTs,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    await startTask(ask.id);
    const child = await createTaskExtended("stuck work", {
      agentId: worker.id,
      source: "mcp",
      parentTaskId: ask.id,
      followUpConfig: { disabled: true },
    });
    await startTask(child.id);
    await completeTask(ask.id, "Ask completed; the child never finished.");
    await backdateLastUpdated([ask.id, child.id], 120);
    calls.length = 0;

    await processSlackRenderV2();

    const askCard = await getSlackOutcomeMessage(ask.id);
    expect(askCard?.finalizedAt).toBeDefined();
    expect(askCard?.conclusionKind).toBe("timeout");
    expect(calls).toContainEqual({
      method: "reactions.add",
      payload: { channel: channelId, name: "warning", timestamp: triggerTs },
    });
    const conclusionStream = calls.find(
      (call) =>
        call.method === "chat.startStream" &&
        String(call.payload.markdown_text).includes("Concluded with unfinished work"),
    );
    expect(conclusionStream).toBeDefined();
    expect(String(conclusionStream?.payload.markdown_text)).toContain(getTaskLink(child.id));
  });

  test("a negative settle window falls back to the default, so a just-terminal closure still waits it out", async () => {
    process.env.SLACK_CONCLUSION_SETTLE_SEC = "-1";
    const lead = await createAgent({ name: "Negative Settle Lead", isLead: true, status: "idle" });
    const worker = await createAgent({
      name: "Negative Settle Worker",
      isLead: false,
      status: "idle",
    });
    const { channelId, threadTs } = uniqueSlackAddress("C_NEGATIVE_SETTLE");
    const ask = await createTaskExtended("negative settle ask", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    await startTask(ask.id);
    const child = await createTaskExtended("settle child work", {
      agentId: worker.id,
      source: "mcp",
      parentTaskId: ask.id,
      followUpConfig: { disabled: true },
    });
    await startTask(child.id);
    await completeTask(child.id, "Child result body.");
    calls.length = 0;

    // Tick 1: the child gets its own card; the ask is still open, so no conclusion.
    await processSlackRenderV2();
    expect((await getSlackOutcomeMessage(child.id))?.finalizedAt).toBeDefined();
    expect(await getSlackOutcomeMessage(ask.id)).toBeNull();

    // Every member is terminal but the closure has been quiet for 2s only. A
    // negative settle window must not read as "already quiet long enough".
    await completeTask(ask.id, "Ask completed.");
    await backdateLastUpdated([ask.id, child.id], 2);
    calls.length = 0;

    await processSlackRenderV2();
    expect(await getSlackOutcomeMessage(ask.id)).toBeNull();

    // The fallback is the documented 10s, so 30s of quiet does conclude.
    await backdateLastUpdated([ask.id, child.id], 30);
    await processSlackRenderV2();
    expect((await getSlackOutcomeMessage(ask.id))?.conclusionKind).toBe("complete");
  });

  test("a negative timeout falls back to the default, so a fresh unfinished closure is not timed out at once", async () => {
    process.env.SLACK_CONCLUSION_TIMEOUT_MIN = "-1";
    const lead = await createAgent({ name: "Negative Timeout Lead", isLead: true, status: "idle" });
    const worker = await createAgent({
      name: "Negative Timeout Worker",
      isLead: false,
      status: "idle",
    });
    const { channelId, threadTs } = uniqueSlackAddress("C_NEGATIVE_TIMEOUT");
    const ask = await createTaskExtended("negative timeout ask", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    await startTask(ask.id);
    const child = await createTaskExtended("still running work", {
      agentId: worker.id,
      source: "mcp",
      parentTaskId: ask.id,
      followUpConfig: { disabled: true },
    });
    await startTask(child.id);
    await completeTask(ask.id, "Ask done; the child never finished.");
    await backdateLastUpdated([ask.id, child.id], 2);
    calls.length = 0;

    // 2s of idle is nowhere near the 240min fallback, so no timeout card.
    await processSlackRenderV2();
    expect(await getSlackOutcomeMessage(ask.id)).toBeNull();

    // Past the documented 240min default the closure does conclude as timed out.
    await backdateLastUpdated([ask.id, child.id], 260 * 60);
    await processSlackRenderV2();
    expect((await getSlackOutcomeMessage(ask.id))?.conclusionKind).toBe("timeout");
  });

  test("a stale in-progress ask times out without a completed outcome", async () => {
    process.env.SLACK_CONCLUSION_TIMEOUT_MIN = "1";
    const lead = await createAgent({ name: "Stale Ask Lead", isLead: true, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_STALE_ASK_TIMEOUT");
    const ask = await createTaskExtended("stale in-progress ask", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    await startTask(ask.id);
    await backdateLastUpdated([ask.id], 120);
    calls.length = 0;

    await processSlackRenderV2();

    const askCard = await getSlackOutcomeMessage(ask.id);
    expect(askCard?.conclusionKind).toBe("timeout");
    const conclusionStream = calls.find((call) => call.method === "chat.startStream");
    const body = String(conclusionStream?.payload.markdown_text);
    expect(body).toContain("Concluded with unfinished work");
    expect(body).toContain("Still in progress");
    expect(body).toContain(getTaskLink(ask.id));
    expect(body).not.toContain("✅");
  });

  test("a superseded member's resume chain gates the conclusion until the resume ends", async () => {
    const lead = await createAgent({ name: "Resume Gate Lead", isLead: true, status: "idle" });
    const worker = await createAgent({ name: "Resume Gate Worker", isLead: false, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_RESUME_GATE");
    const ask = await createTaskExtended("resume gate ask", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    await startTask(ask.id);
    const crashed = await createTaskExtended("work that crashes", {
      agentId: worker.id,
      source: "mcp",
      parentTaskId: ask.id,
      followUpConfig: { disabled: true },
    });
    await startTask(crashed.id);
    const resume = await createTaskExtended("resume the crashed work", {
      agentId: worker.id,
      source: "system",
      taskType: "resume",
      parentTaskId: crashed.id,
      followUpConfig: { disabled: true },
    });
    await supersedeTask(crashed.id, { reason: "crash_recovery", resumeTaskId: resume.id });
    await startTask(resume.id);
    await completeTask(ask.id, "Ask completed while the resume is still running.");
    await backdateLastUpdated([ask.id, crashed.id], 60);
    calls.length = 0;

    await processSlackRenderV2();
    expect(await getSlackOutcomeMessage(ask.id)).toBeNull();

    await completeTask(resume.id, "Resume finished.");
    await backdateLastUpdated([ask.id, crashed.id, resume.id], 60);
    calls.length = 0;

    await processSlackRenderV2();
    expect((await getSlackOutcomeMessage(ask.id))?.finalizedAt).toBeDefined();
  });

  test("two asks in one thread resolve independently", async () => {
    const lead = await createAgent({ name: "Independent Lead", isLead: true, status: "idle" });
    const worker = await createAgent({ name: "Independent Worker", isLead: false, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_TWO_ASKS");
    const contextKey = slackContextKey({ channelId, threadTs });
    const first = await createTaskExtended("first ask", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      slackTriggerMessageTs: `${slackAddressSequence}.8`,
      contextKey,
    });
    await startTask(first.id);
    const firstChild = await createTaskExtended("first child", {
      agentId: worker.id,
      source: "mcp",
      parentTaskId: first.id,
      followUpConfig: { disabled: true },
    });
    await startTask(firstChild.id);
    await completeTask(firstChild.id, "First child done.");
    await completeTask(first.id, "First ask done.");
    await backdateLastUpdated([first.id, firstChild.id], 60);

    const second = await createTaskExtended("second ask", {
      agentId: lead.id,
      source: "slack",
      parentTaskId: first.id,
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      slackTriggerMessageTs: `${slackAddressSequence}.9`,
      contextKey,
    });
    await startTask(second.id);
    const secondChild = await createTaskExtended("second child, still running", {
      agentId: worker.id,
      source: "mcp",
      parentTaskId: second.id,
      followUpConfig: { disabled: true },
    });
    await startTask(secondChild.id);
    await completeTask(second.id, "Second ask done, but its child is still running.");
    calls.length = 0;

    await processSlackRenderV2();

    expect((await getSlackOutcomeMessage(first.id))?.finalizedAt).toBeDefined();
    expect(await getSlackOutcomeMessage(second.id)).toBeNull();
  });

  test("rollback: flipping the flag off finalizes a deferred ask immediately under the old rule", async () => {
    const lead = await createAgent({ name: "Rollback Lead", isLead: true, status: "idle" });
    const worker = await createAgent({ name: "Rollback Worker", isLead: false, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_ROLLBACK");
    const triggerTs = `${slackAddressSequence}.9`;
    const ask = await createTaskExtended("rollback ask", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      slackTriggerMessageTs: triggerTs,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    await startTask(ask.id);
    const child = await createTaskExtended("child still running at rollback", {
      agentId: worker.id,
      source: "mcp",
      parentTaskId: ask.id,
      followUpConfig: { disabled: true },
    });
    await startTask(child.id);
    await completeTask(ask.id, "Ask completed before the rollback.");
    calls.length = 0;

    await processSlackRenderV2();
    expect(await getSlackOutcomeMessage(ask.id)).toBeNull();

    // Rollback: the flag flips off mid-defer. The child is still running,
    // but the old rule only ever looked at tasks sharing the ask's own
    // trigger timestamp — the child never gets one — so it finalizes now.
    process.env.SLACK_RENDER_V2_DELEGATION = "false";
    calls.length = 0;

    await processSlackRenderV2();

    const askCard = await getSlackOutcomeMessage(ask.id);
    expect(askCard?.finalizedAt).toBeDefined();
    expect(askCard?.conclusionKind).toBeUndefined();
    expect(calls).toContainEqual({
      method: "reactions.add",
      payload: { channel: channelId, name: "white_check_mark", timestamp: triggerTs },
    });
  });

  test("ask and child both terminal before the first tick: conclusion still links the child's permalink, not a digest", async () => {
    const lead = await createAgent({ name: "First Tick Lead", isLead: true, status: "idle" });
    const worker = await createAgent({ name: "First Tick Worker", isLead: false, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_FIRST_TICK");
    const triggerTs = `${slackAddressSequence}.9`;
    const ask = await createTaskExtended("first tick ask", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      slackTriggerMessageTs: triggerTs,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    await startTask(ask.id);
    const child = await createTaskExtended("first tick child", {
      agentId: worker.id,
      source: "mcp",
      parentTaskId: ask.id,
      followUpConfig: { disabled: true },
    });
    await startTask(child.id);
    // Both members reach a terminal state before processSlackRenderV2 ever
    // runs for this thread — there is no earlier tick in which the child
    // could have picked up its own card first.
    await completeTask(child.id, "Child result body.");
    await completeTask(ask.id, "Ask completed.");
    await backdateLastUpdated([ask.id, child.id], 60);
    calls.length = 0;

    await processSlackRenderV2();

    const childCard = await getSlackOutcomeMessage(child.id);
    expect(childCard?.finalizedAt).toBeDefined();
    const askCard = await getSlackOutcomeMessage(ask.id);
    expect(askCard?.finalizedAt).toBeDefined();
    expect(askCard?.conclusionKind).toBe("complete");
    const conclusionStream = calls.find(
      (call) =>
        call.method === "chat.startStream" &&
        String(call.payload.markdown_text).includes("**Results**"),
    );
    expect(conclusionStream).toBeDefined();
    expect(String(conclusionStream?.payload.markdown_text)).toContain(childCard!.permalink);
    expect(String(conclusionStream?.payload.markdown_text)).not.toContain(getTaskLink(child.id));
  });

  test("defers a conclusion until overflow child cards are posted", async () => {
    const lead = await createAgent({ name: "Overflow Lead", isLead: true, status: "idle" });
    const worker = await createAgent({ name: "Overflow Worker", isLead: false, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_OVERFLOW_ORDER");
    const ask = await createTaskExtended("overflow ask", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    await startTask(ask.id);
    const children = [];
    for (let index = 0; index < 4; index++) {
      const child = await createTaskExtended(`overflow child ${index}`, {
        agentId: worker.id,
        source: "mcp",
        parentTaskId: ask.id,
        followUpConfig: { disabled: true },
      });
      await startTask(child.id);
      await completeTask(child.id, `Child ${index} result.`);
      children.push(child);
    }
    await completeTask(ask.id, "Ask completed.");
    await backdateLastUpdated([ask.id, ...children.map((child) => child.id)], 60);
    calls.length = 0;

    await processSlackRenderV2();
    expect(await getSlackOutcomeMessage(ask.id)).toBeNull();
    expect(
      (await Promise.all(children.map((child) => getSlackOutcomeMessage(child.id)))).filter(
        (card) => card?.finalizedAt,
      ),
    ).toHaveLength(3);

    calls.length = 0;
    await processSlackRenderV2();
    const askCard = await getSlackOutcomeMessage(ask.id);
    expect(askCard?.finalizedAt).toBeDefined();
    expect(
      (await Promise.all(children.map((child) => getSlackOutcomeMessage(child.id)))).filter(
        (card) => card?.finalizedAt,
      ),
    ).toHaveLength(4);
    const conclusion = calls.find(
      (call) =>
        call.method === "chat.startStream" &&
        String(call.payload.markdown_text).includes("**Results**"),
    );
    expect(conclusion).toBeDefined();
    for (const child of children) {
      expect(String(conclusion?.payload.markdown_text)).toContain(
        (await getSlackOutcomeMessage(child.id))?.permalink,
      );
    }
  });
});

describe("withStatusLead", () => {
  test.each([
    ["✅", "Hybrid and graph already match.", "✅ Hybrid and graph already match."],
    ["⏳", "Checking back at 18:00.", "⏳ Checking back at 18:00."],
    ["❌ **Failed:**", "build broke", "❌ **Failed:** build broke"],
    [
      "🚫 **Cancelled:**",
      "requester changed direction",
      "🚫 **Cancelled:** requester changed direction",
    ],
    [
      "↳ ✅ Worker — result:",
      "Opened PR.\n\nDetails.",
      "↳ ✅ Worker — result: Opened PR.\n\nDetails.",
    ],
    ["✅", "\n\n  Leading blank lines drop.", "✅ Leading blank lines drop."],
    ["✅", "**Bold** opener stays inline.", "✅ **Bold** opener stays inline."],
    ["✅", "1.5x faster than before.", "✅ 1.5x faster than before."],
  ])("inlines %p with a plain opener", (lead, body, expected) => {
    expect(withStatusLead(lead, body)).toBe(expected);
  });

  test.each([
    ["code fence", "```ts\nconst x = 1;\n```"],
    ["tilde fence", "~~~\nraw\n~~~"],
    ["dash list", "- first\n- second"],
    ["star list", "* first"],
    ["ordered list", "1. first\n2. second"],
    ["blockquote", "> quoted"],
    ["heading", "# Title\n\nBody"],
    ["table", "| a | b |\n| - | - |"],
    ["thematic break", "---\nafter"],
    ["indented code", "    indented"],
  ])("keeps the blank line before a %s", (_name, body) => {
    expect(withStatusLead("✅", body)).toBe(`✅\n\n${body}`);
    expect(withStatusLead("❌ **Failed:**", body)).toBe(`❌ **Failed:**\n\n${body}`);
  });
});

// --- Task UI specs on the outcome card ---------------------------------------

const UI_SPEC_FIXTURE_DIR = `${import.meta.dir}/fixtures/ui-spec-slack`;
// UPDATE_UI_SPEC_FIXTURES=1 rewrites the expected payloads from the current
// render instead of comparing against them.
const updateUiSpecFixtures = process.env.UPDATE_UI_SPEC_FIXTURES === "1";

type UiSpecFixture = {
  uiSpec: { spec: { root: string; elements: Record<string, unknown> } };
  [key: string]: unknown;
};

async function readUiSpecFixture(name: string): Promise<UiSpecFixture> {
  return (await Bun.file(`${UI_SPEC_FIXTURE_DIR}/${name}.json`).json()) as UiSpecFixture;
}

/** Compares `expected` with the fixture's fields, or writes them in update mode. */
async function matchUiSpecFixture(
  name: string,
  fixture: UiSpecFixture,
  expected: Record<string, unknown>,
): Promise<void> {
  if (updateUiSpecFixtures) {
    await Bun.write(
      `${UI_SPEC_FIXTURE_DIR}/${name}.json`,
      `${JSON.stringify({ ...fixture, ...expected }, null, 2)}\n`,
    );
    return;
  }
  for (const [key, value] of Object.entries(expected)) expect(fixture[key]).toEqual(value);
}

/** Stores a spec the way store-progress does: validated, with its fallback text. */
async function storeUiSpec(taskId: string, fixture: UiSpecFixture): Promise<string> {
  const validated = validateTaskUiSpec(fixture.uiSpec, { taskId, actionsEnabled: false });
  if (!validated.ok) throw new Error(validated.issues.join("; "));
  await upsertTaskUiSpec(taskId, { spec: validated.spec, fallbackText: validated.fallbackText });
  return validated.fallbackText;
}

async function slackAskTask(label: string) {
  const lead = await createAgent({ name: `${label} Lead`, isLead: true, status: "idle" });
  const { channelId, threadTs } = uniqueSlackAddress(`C_${label.toUpperCase()}`);
  const ask = await createTaskExtended(`${label} ask`, {
    agentId: lead.id,
    source: "slack",
    slackChannelId: channelId,
    slackThreadTs: threadTs,
    contextKey: slackContextKey({ channelId, threadTs }),
  });
  await startTask(ask.id);
  return { lead, ask };
}

type Block = { type: string; [key: string]: unknown };

function stopStreamCalls(): Array<{ method: string; payload: Record<string, unknown> }> {
  return calls.filter((call) => call.method === "chat.stopStream");
}

function isFooter(block: Block | undefined, taskId: string): boolean {
  return block?.type === "context" && JSON.stringify(block).includes(taskId.slice(0, 8));
}

describe("Slack outcome card from a task uiSpec", () => {
  beforeEach(() => {
    process.env.UI_SPEC_ENABLED = "true";
  });

  afterEach(() => {
    delete process.env.UI_SPEC_ENABLED;
  });

  test.each([
    "deploys",
    "video",
    "incident",
  ])("%s: the spec blocks go first in chat.stopStream, the footer last", async (name) => {
    const fixture = await readUiSpecFixture(name);
    const { ask } = await slackAskTask(`Card ${name}`);
    const fallbackText = await storeUiSpec(ask.id, fixture);
    await completeTask(ask.id, "Here is the summary.");
    await backdateLastUpdated([ask.id], 20);
    calls.length = 0;
    await processSlackRenderV2();

    const started = calls.find((call) => call.method === "chat.startStream");
    // Notifications carry the answer alone: no card text in the stream.
    expect(started?.payload.markdown_text).toBe("✅ Here is the summary.");
    expect(calls.some((call) => call.method === "chat.appendStream")).toBe(false);

    const stops = stopStreamCalls();
    expect(stops).toHaveLength(1);
    expect(stops[0]?.payload.markdown_text).toBeUndefined();
    const blocks = stops[0]?.payload.blocks as Block[];
    expect(isFooter(blocks.at(-1), ask.id)).toBe(true);
    await matchUiSpecFixture(name, fixture, { specBlocks: blocks.slice(0, -1), fallbackText });
  });

  test("the video example renders in the required block order, with a 5-row table", async () => {
    const fixture = await readUiSpecFixture("video");
    const { ask } = await slackAskTask("Card order");
    await storeUiSpec(ask.id, fixture);
    await completeTask(ask.id, "Q3 is up.");
    await backdateLastUpdated([ask.id], 20);
    await processSlackRenderV2();

    const blocks = stopStreamCalls()[0]?.payload.blocks as Block[];
    expect(blocks.map((block) => block.type)).toEqual([
      "header",
      "actions",
      "section",
      "data_visualization",
      "data_visualization",
      "section",
      "data_table",
      "actions",
      "context",
      "context",
    ]);
    expect((blocks[2] as { fields?: unknown[] }).fields).toHaveLength(6);
    const table = blocks.find((block) => block.type === "data_table") as Block & {
      rows: unknown[];
    };
    expect(table.rows).toHaveLength(5);
    expect(table).not.toHaveProperty("page_size");
  });

  test("with UI_SPEC_ENABLED off the stored spec is ignored", async () => {
    const fixture = await readUiSpecFixture("deploys");
    const { ask } = await slackAskTask("Card off");
    await storeUiSpec(ask.id, fixture);
    await completeTask(ask.id, "Deploys are up.");
    await backdateLastUpdated([ask.id], 20);
    process.env.UI_SPEC_ENABLED = "false";
    calls.length = 0;
    await processSlackRenderV2();

    const stops = stopStreamCalls();
    expect(stops).toHaveLength(1);
    const blocks = stops[0]?.payload.blocks as Block[];
    expect(blocks).toHaveLength(1);
    expect(isFooter(blocks[0], ask.id)).toBe(true);
    expect(stops[0]?.payload.markdown_text).toBeUndefined();
  });

  test("Slack refusing the card blocks retries once without them, with the fallback text", async () => {
    const fixture = await readUiSpecFixture("video");
    const { ask } = await slackAskTask("Card refused");
    const fallbackText = await storeUiSpec(ask.id, fixture);
    await completeTask(ask.id, "Q3 is up.");
    await backdateLastUpdated([ask.id], 20);
    rejectedBlockType = "data_table";
    calls.length = 0;
    await processSlackRenderV2();

    const stops = stopStreamCalls();
    expect(stops).toHaveLength(2);
    const [first, retry] = stops as [(typeof stops)[0], (typeof stops)[0]];
    expect((first.payload.blocks as Block[]).some((block) => block.type === "data_table")).toBe(
      true,
    );
    const retryBlocks = retry.payload.blocks as Block[];
    expect(retryBlocks).toHaveLength(1);
    expect(isFooter(retryBlocks[0], ask.id)).toBe(true);
    expect(retry.payload.markdown_text).toBe(`\n\n${fallbackText}`);
    expect((await getSlackOutcomeMessage(ask.id))?.finalizedAt).toBeTruthy();
    await matchUiSpecFixture(
      "video-rejected-by-slack",
      await readUiSpecFixture("video-rejected-by-slack"),
      {
        slackError: "invalid_blocks",
        firstCallBlockTypes: (first.payload.blocks as Block[]).map((block) => block.type),
        retryCallBlockTypes: retryBlocks.map((block) => block.type),
        retryMarkdownText: retry.payload.markdown_text,
      },
    );
  });

  test("the chat.postMessage fallback also retries without the card blocks", async () => {
    const fixture = await readUiSpecFixture("deploys");
    const { ask } = await slackAskTask("Card post refused");
    const fallbackText = await storeUiSpec(ask.id, fixture);
    await completeTask(ask.id, "Deploys are up.");
    await backdateLastUpdated([ask.id], 20);
    await ensureSlackThreadTree([ask.id]);
    rejectedBlockType = "data_table";
    rejectedBlockCode = "msg_blocks_too_long";
    startStreamFailuresRemaining = 1;
    calls.length = 0;
    try {
      await processSlackRenderV2();
    } finally {
      startStreamFailuresRemaining = 0;
    }

    const posts = calls.filter(
      (call) =>
        call.method === "chat.postMessage" &&
        (call.payload.blocks as Block[] | undefined)?.[0]?.type === "markdown",
    );
    expect(posts).toHaveLength(2);
    const text = `✅ Deploys are up.\n\n${fallbackText}`;
    expect(posts[1]?.payload.text).toBe(text);
    const blocks = posts[1]?.payload.blocks as Block[];
    expect(blocks[0]).toEqual({ type: "markdown", text });
    expect(blocks.some((block) => block.type === "data_table")).toBe(false);
  });

  test("a stored spec that no longer converts shows its fallback text under the answer", async () => {
    const fixture = await readUiSpecFixture("three-charts-stale");
    const { ask } = await slackAskTask("Card stale");
    // Stored straight to the table: validation refuses 3 charts today, so
    // this stands for a spec that a later package version stopped accepting.
    const storedFallbackText = "*Q3 revenue at a glance*\nRevenue: $4.2M (+18%)";
    await upsertTaskUiSpec(ask.id, { spec: fixture.uiSpec.spec, fallbackText: storedFallbackText });
    await completeTask(ask.id, "Q3 is up.");
    await backdateLastUpdated([ask.id], 20);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    calls.length = 0;
    try {
      await processSlackRenderV2();
    } finally {
      warn.mockRestore();
    }

    const stops = stopStreamCalls();
    expect(stops).toHaveLength(1);
    const blocks = stops[0]?.payload.blocks as Block[];
    expect(blocks).toHaveLength(1);
    expect(isFooter(blocks[0], ask.id)).toBe(true);
    expect(stops[0]?.payload.markdown_text).toBe(`\n\n${storedFallbackText}`);
    await matchUiSpecFixture("three-charts-stale", fixture, {
      renderIssues: ["at most 2 Chart per message"],
      storedFallbackText,
      specBlocks: [],
      stopStreamMarkdownText: stops[0]?.payload.markdown_text,
    });
  });

  test("refreshSlackOutcomeCard edits the settled outcome message with the new card", async () => {
    const { ask } = await slackAskTask("Card refresh");
    await storeUiSpec(ask.id, await readUiSpecFixture("deploys"));
    await completeTask(ask.id, "Deploys are up.");
    await backdateLastUpdated([ask.id], 20);
    await processSlackRenderV2();
    const outcome = await getSlackOutcomeMessage(ask.id);
    expect(outcome?.finalizedAt).toBeTruthy();

    await storeUiSpec(ask.id, await readUiSpecFixture("video"));
    calls.length = 0;
    expect(await refreshSlackOutcomeCard(ask.id)).toBe(true);

    const updates = calls.filter((call) => call.method === "chat.update");
    expect(updates).toHaveLength(1);
    expect(updates[0]?.payload.ts).toBe(outcome?.ts);
    const blocks = updates[0]?.payload.blocks as Block[];
    expect(blocks[0]).toEqual({ type: "markdown", text: "✅ Deploys are up." });
    expect(blocks.some((block) => block.type === "data_table")).toBe(true);
    expect(isFooter(blocks.at(-1), ask.id)).toBe(true);
  });

  test("refreshSlackOutcomeCard falls back to the card text when Slack refuses the blocks", async () => {
    const { ask } = await slackAskTask("Card refresh refused");
    await completeTask(ask.id, "Q3 is up.");
    await backdateLastUpdated([ask.id], 20);
    await processSlackRenderV2();
    const fallbackText = await storeUiSpec(ask.id, await readUiSpecFixture("video"));
    rejectedBlockType = "data_table";
    calls.length = 0;
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await refreshSlackOutcomeCard(ask.id)).toBe(true);
    } finally {
      warn.mockRestore();
    }

    const updates = calls.filter((call) => call.method === "chat.update");
    expect(updates).toHaveLength(2);
    const text = `✅ Q3 is up.\n\n${fallbackText}`;
    expect(updates[1]?.payload.text).toBe(text);
    const blocks = updates[1]?.payload.blocks as Block[];
    expect(blocks[0]).toEqual({ type: "markdown", text });
    expect(blocks.some((block) => block.type === "data_table")).toBe(false);
  });

  test("refreshSlackOutcomeCard skips a task with no settled outcome message", async () => {
    const { ask } = await slackAskTask("Card refresh none");
    calls.length = 0;
    expect(await refreshSlackOutcomeCard(ask.id)).toBe(false);
    expect(calls).toHaveLength(0);
  });

  test("an ask card never shows a worker child's spec", async () => {
    const { ask } = await slackAskTask("Card child");
    const worker = await createAgent({ name: "Card Child Worker", isLead: false, status: "idle" });
    const child = await createTaskExtended("build the card", {
      agentId: worker.id,
      source: "mcp",
      parentTaskId: ask.id,
      followUpConfig: { disabled: true },
    });
    await startTask(child.id);
    await storeUiSpec(child.id, await readUiSpecFixture("deploys"));
    await completeTask(child.id, "Card built.");
    await completeTask(ask.id, "Deploys are up.");
    await backdateLastUpdated([ask.id, child.id], 20);
    calls.length = 0;
    await processSlackRenderV2();

    const askStop = stopStreamCalls().find((call) =>
      isFooter((call.payload.blocks as Block[]).at(-1), ask.id),
    );
    const blocks = askStop?.payload.blocks as Block[];
    expect(blocks.map((block) => block.type)).toEqual(["context"]);
  });

  test("a deferral card rewrite puts the wake-up's spec between the answer and the captions", async () => {
    const fixture = await readUiSpecFixture("deploys");
    const { lead, ask } = await slackAskTask("Card deferral");
    await completeTask(ask.id, "Checking back today at 18:38", {
      addTags: ["deferred"],
      deferredAt: new Date().toISOString(),
    });
    await backdateLastUpdated([ask.id], 20);
    await processSlackRenderV2();
    const card = await getSlackOutcomeMessage(ask.id);

    const schedule = await createScheduledTask({
      name: "deferred-ui-spec",
      scheduleType: "one_time",
      taskTemplate: "Deliver the result",
      taskType: "deferred",
      tags: ["deferred"],
      parentTaskId: ask.id,
      targetAgentId: lead.id,
      createdByAgentId: lead.id,
      nextRunAt: new Date().toISOString(),
    });
    const wake = await createStandaloneScheduleTask(schedule);
    await startTask(wake.id);
    await storeUiSpec(wake.id, fixture);
    await completeTask(wake.id, "Deploys are up.");
    calls.length = 0;
    await processSlackRenderV2();

    const rewrite = calls.find(
      (call) => call.method === "chat.update" && call.payload.ts === card?.ts,
    );
    const blocks = rewrite?.payload.blocks as Block[];
    expect(blocks[0]).toEqual({ type: "markdown", text: "✅ Deploys are up." });
    expect(blocks.slice(1)).toEqual(fixture.specBlocks as Block[]);
  });

  describe("with SLACK_RENDER_V2_DELEGATION", () => {
    beforeEach(async () => {
      process.env.SLACK_RENDER_V2_DELEGATION = "true";
      await ensureSlackDelegationActivation();
    });

    afterEach(() => {
      delete process.env.SLACK_RENDER_V2_DELEGATION;
    });

    test("a worker's child card begins its blocks with the worker's spec", async () => {
      const fixture = await readUiSpecFixture("deploys");
      const { ask } = await slackAskTask("Card delegated");
      const worker = await createAgent({
        name: "Card Delegated Worker",
        isLead: false,
        status: "idle",
      });
      const child = await createTaskExtended("build the delegated card", {
        agentId: worker.id,
        source: "mcp",
        parentTaskId: ask.id,
        followUpConfig: { disabled: true },
      });
      await startTask(child.id);
      await storeUiSpec(child.id, fixture);
      await completeTask(child.id, "Card built.");
      calls.length = 0;
      await processSlackRenderV2();

      const childStop = stopStreamCalls().find((call) =>
        isFooter((call.payload.blocks as Block[]).at(-1), child.id),
      );
      const blocks = childStop?.payload.blocks as Block[];
      expect(blocks.slice(0, -1)).toEqual(fixture.specBlocks as Block[]);
    });
  });
});

describe("optional Slack V2 task tree", () => {
  const original = process.env.SLACK_RENDER_V2_TASK_TREE_ENABLED;
  afterEach(() => {
    if (original === undefined) delete process.env.SLACK_RENDER_V2_TASK_TREE_ENABLED;
    else process.env.SLACK_RENDER_V2_TASK_TREE_ENABLED = original;
    process.env.SLACK_RENDER_V2 = "true";
  });

  async function runningAsk(label: string) {
    const lead = await createAgent({ name: label, isLead: true, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress("C_OPTIONAL_TREE");
    const task = await createTaskExtended(label, {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      slackTriggerMessageTs: threadTs,
    });
    await startTask(task.id);
    return { task, channelId, threadTs };
  }

  test("hidden from acceptance through completion: status, card and reaction survive", async () => {
    process.env.SLACK_RENDER_V2_TASK_TREE_ENABLED = "false";
    const { task, channelId, threadTs } = await runningAsk("hidden result");
    expect(await ensureSlackThreadTree([task.id])).toBeNull();
    expect(calls.some((call) => call.method === "agents.sessions.setStatus")).toBe(true);
    await completeTask(task.id, "The tree is optional, the answer is not.");
    await processSlackRenderV2();
    expect(await getSlackTreeMessageByThread(channelId, threadTs)).toBeNull();
    expect((await getSlackOutcomeMessage(task.id))?.finalizedAt).toBeDefined();
    expect(calls.some((call) => call.method === "reactions.add")).toBe(true);
    expect(calls.filter((call) => call.method === "chat.postMessage")).toHaveLength(0);
    expect(calls.filter((call) => call.method === "chat.update")).toHaveLength(0);
    _resetSlackRenderV2ForTests();
    await processSlackRenderV2();
    expect(calls.filter((call) => call.method === "chat.startStream")).toHaveLength(1);
  });

  for (const enabled of ["false", "true"]) {
    test(`an old ask cannot suppress a new outcome with tree visibility ${enabled}`, async () => {
      process.env.SLACK_RENDER_V2_TASK_TREE_ENABLED = enabled;
      await syncSlackTreeVisibility();
      const { task, channelId, threadTs } = await runningAsk("new ask in legacy thread");
      const old = await createTaskExtended("legacy ask", {
        agentId: task.agentId!,
        source: "slack",
        slackChannelId: channelId,
        slackThreadTs: threadTs,
      });
      await startTask(old.id);
      await completeTask(old.id, "old answer");
      getDb().run("UPDATE agent_tasks SET createdAt = '2000-01-01T00:00:00.000Z' WHERE id = ?", [
        old.id,
      ]);
      await completeTask(task.id, "new answer");
      calls.length = 0;
      await processSlackRenderV2();
      expect((await getSlackOutcomeMessage(task.id))?.finalizedAt).toBeDefined();
      expect(await getSlackOutcomeMessage(old.id)).toBeNull();
      expect(calls.some((call) => call.method === "reactions.add")).toBe(true);
      expect(await getSlackTreeMessageByThread(channelId, threadTs)).toBeNull();
    });
  }

  test("unchanged visibility observation makes no writes", async () => {
    process.env.SLACK_RENDER_V2_TASK_TREE_ENABLED = "true";
    await syncSlackTreeVisibility();
    const changes = () =>
      (getDb().query("SELECT total_changes() AS count").get() as { count: number }).count;
    const before = changes();
    for (let i = 0; i < 10; i++) await syncSlackTreeVisibility();
    expect(changes()).toBe(before);
  });

  test("off freezes history and on resumes only the active thread across restart", async () => {
    process.env.SLACK_RENDER_V2_TASK_TREE_ENABLED = "true";
    const done = await runningAsk("completed while hidden");
    const active = await runningAsk("still active");
    const tree = (await ensureSlackThreadTree([done.task.id]))!;
    await ensureSlackThreadTree([active.task.id]);
    const historicalText = remoteMessages.get(remoteKey(done.channelId, tree.ts))?.text;
    process.env.SLACK_RENDER_V2_TASK_TREE_ENABLED = "false";
    await syncSlackTreeVisibility();
    await completeTask(done.task.id, "hidden completion");
    await processSlackRenderV2();
    await Bun.sleep(2);
    process.env.SLACK_RENDER_V2_TASK_TREE_ENABLED = "true";
    const cutoff = await syncSlackTreeVisibility();
    expect(cutoff).not.toBeNull();
    _resetSlackRenderV2ForTests();
    // initDb restores the test template; reopen a snapshot of this database instead.
    const globals = globalThis as typeof globalThis & { __testMigrationTemplate?: Uint8Array };
    const originalTemplate = globals.__testMigrationTemplate;
    globals.__testMigrationTemplate = getDb().serialize();
    closeDb();
    try {
      initDb(TEST_DB_PATH);
    } finally {
      globals.__testMigrationTemplate = originalTemplate;
    }
    expect(await syncSlackTreeVisibility()).toBe(cutoff);
    calls.length = 0;
    await processSlackRenderV2();
    expect(remoteMessages.get(remoteKey(done.channelId, tree.ts))?.text).toBe(historicalText);
    expect(
      calls.filter(
        (call) => call.payload.channel === done.channelId && call.method.startsWith("chat."),
      ),
    ).toHaveLength(0);
    expect((await getSlackOutcomeMessage(done.task.id))?.finalizedAt).toBeDefined();
    expect(await getSlackTreeMessageByThread(active.channelId, active.threadTs)).not.toBeNull();
  });

  test("no tree is backfilled for a hidden completion even when its outcome still needs recovery", async () => {
    process.env.SLACK_RENDER_V2_TASK_TREE_ENABLED = "false";
    const { task, channelId, threadTs } = await runningAsk("recover outcome without backfill");
    await ensureSlackThreadTree([task.id]);
    await completeTask(task.id, "delayed answer");
    await Bun.sleep(2);
    process.env.SLACK_RENDER_V2_TASK_TREE_ENABLED = "true";
    await syncSlackTreeVisibility();
    _resetSlackRenderV2ForTests();
    await processSlackRenderV2();
    expect((await getSlackOutcomeMessage(task.id))?.finalizedAt).toBeDefined();
    expect(await getSlackTreeMessageByThread(channelId, threadTs)).toBeNull();
  });

  test("a broken tree permalink cannot prevent outcome delivery", async () => {
    const { task, channelId, threadTs } = await runningAsk("tree lookup fails");
    permalinkFailuresRemaining = 1;
    await expect(ensureSlackThreadTree([task.id])).rejects.toThrow();
    expect((await getSlackTreeMessageByThread(channelId, threadTs))?.permalink).toBeUndefined();
    await completeTask(task.id, "answer despite tree failure");
    await processSlackRenderV2();
    expect((await getSlackOutcomeMessage(task.id))?.finalizedAt).toBeDefined();
  });

  test("disabling cancels queued debounce updates", async () => {
    const { task } = await runningAsk("cancel queued update");
    await ensureSlackThreadTree([task.id]);
    await ensureSlackThreadTree([task.id]);
    process.env.SLACK_RENDER_V2_TASK_TREE_ENABLED = "false";
    await syncSlackTreeVisibility();
    calls.length = 0;
    await Bun.sleep(550);
    expect(calls).toHaveLength(0);
  });

  test("a dispatched tree post is bound after disabling and reused on re-enable", async () => {
    const { task, channelId, threadTs } = await runningAsk("in-flight tree");
    const started = deferred();
    const release = deferred();
    apiCallGate = async (method) => {
      if (method === "chat.postMessage") {
        started.resolve();
        await release.promise;
      }
    };
    const posting = ensureSlackThreadTree([task.id]);
    await started.promise;
    process.env.SLACK_RENDER_V2_TASK_TREE_ENABLED = "false";
    await syncSlackTreeVisibility();
    release.resolve();
    expect(await posting).toBeNull();
    const bound = await getSlackTreeMessageByThread(channelId, threadTs);
    expect(bound).not.toBeNull();
    expect(isPendingSlackMessage(bound!)).toBe(false);
    apiCallGate = undefined;
    process.env.SLACK_RENDER_V2_TASK_TREE_ENABLED = "true";
    await syncSlackTreeVisibility();
    await processSlackRenderV2();
    expect((await getSlackTreeMessageByThread(channelId, threadTs))?.ts).toBe(bound?.ts);
    expect(calls.filter((call) => call.method === "chat.postMessage")).toHaveLength(1);
  });

  test("disabling during rate-limit backoff prevents the tree retry", async () => {
    const { task } = await runningAsk("cancel retry");
    apiCallGate = async (method) => {
      if (method !== "chat.postMessage") return;
      process.env.SLACK_RENDER_V2_TASK_TREE_ENABLED = "false";
      await syncSlackTreeVisibility();
      throw { code: "slack_webapi_rate_limited_error", retryAfter: 0.01 };
    };
    expect(await ensureSlackThreadTree([task.id])).toBeNull();
    expect(calls.filter((call) => call.method === "chat.postMessage")).toHaveLength(1);
  });

  test("an off/on during outcome delivery keeps the new tree cutoff, so no tree is backfilled", async () => {
    process.env.SLACK_RENDER_V2_TASK_TREE_ENABLED = "true";
    await syncSlackTreeVisibility();
    const { task, channelId, threadTs } = await runningAsk("toggle during outcome");
    await completeTask(task.id, "answer before toggle");
    let toggled = false;
    apiCallGate = async (method) => {
      if (method !== "chat.startStream" || toggled) return;
      toggled = true;
      process.env.SLACK_RENDER_V2_TASK_TREE_ENABLED = "false";
      await syncSlackTreeVisibility();
      await Bun.sleep(5);
      process.env.SLACK_RENDER_V2_TASK_TREE_ENABLED = "true";
      expect(await syncSlackTreeVisibility()).not.toBeNull();
    };
    await processSlackRenderV2();
    expect(toggled).toBe(true);
    expect((await getSlackOutcomeMessage(task.id))?.finalizedAt).toBeDefined();
    expect(await getSlackTreeMessageByThread(channelId, threadTs)).toBeNull();
  });

  test("an off/on while one thread delivers keeps the new cutoff for the next thread too", async () => {
    process.env.SLACK_RENDER_V2_TASK_TREE_ENABLED = "true";
    await syncSlackTreeVisibility();
    const first = await runningAsk("toggle first thread");
    const second = await runningAsk("toggle second thread");
    await completeTask(first.task.id, "first answer");
    await completeTask(second.task.id, "second answer");
    let toggled = false;
    apiCallGate = async (method) => {
      if (method !== "chat.startStream" || toggled) return;
      toggled = true;
      process.env.SLACK_RENDER_V2_TASK_TREE_ENABLED = "false";
      await syncSlackTreeVisibility();
      await Bun.sleep(5);
      process.env.SLACK_RENDER_V2_TASK_TREE_ENABLED = "true";
      expect(await syncSlackTreeVisibility()).not.toBeNull();
    };
    await processSlackRenderV2();
    expect(toggled).toBe(true);
    for (const ask of [first, second]) {
      expect((await getSlackOutcomeMessage(ask.task.id))?.finalizedAt).toBeDefined();
      expect(await getSlackTreeMessageByThread(ask.channelId, ask.threadTs)).toBeNull();
    }
  });

  test("hidden delegation delivers child cards before conclusions", async () => {
    process.env.SLACK_RENDER_V2_TASK_TREE_ENABLED = "false";
    process.env.SLACK_RENDER_V2_DELEGATION = "true";
    await ensureSlackDelegationActivation();
    const { task, channelId, threadTs } = await runningAsk("delegated without tree");
    const worker = await createAgent({ name: "hidden worker", isLead: false, status: "idle" });
    const child = await createTaskExtended("hidden child", {
      agentId: worker.id,
      parentTaskId: task.id,
      source: "mcp",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
    });
    await startTask(child.id);
    await completeTask(child.id, "child answer");
    await completeTask(task.id, "parent answer");
    await getDbClient().run("UPDATE agent_tasks SET lastUpdatedAt = ? WHERE id IN (?, ?)", [
      new Date(Date.now() - 20_000).toISOString(),
      task.id,
      child.id,
    ]);
    await processSlackRenderV2();
    expect((await getSlackOutcomeMessage(child.id))?.finalizedAt).toBeDefined();
    expect((await getSlackOutcomeMessage(task.id))?.finalizedAt).toBeDefined();
    expect(await getSlackTreeMessageByThread(channelId, threadTs)).toBeNull();
    const streams = calls.filter((call) => call.method === "chat.startStream");
    expect(streams).toHaveLength(2);
    expect(String(streams[0]?.payload.markdown_text)).toContain("child answer");
  });
});

// With the default 240-minute conclusion timeout the card window is 4 hours,
// and a closure stays eligible while it changed in the last 8 hours.
describe("Slack outcome window across closures, deliveries and wakes", () => {
  afterEach(() => {
    delete process.env.SLACK_RENDER_V2_DELEGATION;
  });

  function hoursAgo(hours: number): string {
    return new Date(Date.now() - hours * 3_600_000).toISOString();
  }

  async function endedAt(taskIds: string[], hours: number): Promise<void> {
    const ts = hoursAgo(hours);
    for (const id of taskIds) {
      await getDbClient().run(
        "UPDATE agent_tasks SET finishedAt = ?, lastUpdatedAt = ? WHERE id = ?",
        [ts, ts, id],
      );
    }
  }

  async function slackAsk(label: string, extra: { slackTriggerMessageTs?: string } = {}) {
    const lead = await createAgent({ name: `${label} Lead`, isLead: true, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress(`C_${label}`);
    const ask = await createTaskExtended(`${label} ask`, {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      contextKey: slackContextKey({ channelId, threadTs }),
      ...extra,
    });
    await startTask(ask.id);
    return { lead, ask, channelId, threadTs };
  }

  async function delegatedAsk(label: string, childCount = 1) {
    process.env.SLACK_RENDER_V2_DELEGATION = "true";
    await ensureSlackDelegationActivation();
    const base = await slackAsk(label);
    const worker = await createAgent({ name: `${label} Worker`, isLead: false, status: "idle" });
    const children: AgentTask[] = [];
    for (let i = 0; i < childCount; i++) {
      const child = await createTaskExtended(`${label} child ${i}`, {
        agentId: worker.id,
        source: "mcp",
        parentTaskId: base.ask.id,
        followUpConfig: { disabled: true },
      });
      await startTask(child.id);
      children.push(child);
    }
    return { ...base, children };
  }

  function streamTexts(): string[] {
    return calls
      .filter((call) => call.method === "chat.startStream")
      .map((call) => String(call.payload.markdown_text));
  }

  test("a child that ended before the window does not hold back a fresh complete conclusion", async () => {
    const { ask, children } = await delegatedAsk("EXPIRED_CHILD_COMPLETE");
    const [child] = children;
    await completeTask(child!.id, "Earlier child result.");
    await completeTask(ask.id, "Fresh conclusion.");
    await endedAt([child!.id], 5);
    await backdateLastUpdated([ask.id], 20);
    calls.length = 0;

    for (let tick = 0; tick < 3; tick++) await processSlackRenderV2();

    const conclusion = await getSlackOutcomeMessage(ask.id);
    expect(conclusion?.finalizedAt).toBeTruthy();
    expect(conclusion?.conclusionKind).toBe("complete");
    expect(await getSlackOutcomeMessage(child!.id)).toBeNull();
    expect(streamTexts()).toHaveLength(1);
  });

  test("a child that ended before the window does not hold back a timeout conclusion", async () => {
    const { ask, children } = await delegatedAsk("EXPIRED_CHILD_TIMEOUT", 2);
    const [expired, stuck] = children;
    await completeTask(expired!.id, "Earlier child result.");
    await completeTask(ask.id, "Waiting on the children.");
    // Idle past the 240-minute timeout, still inside the 8-hour closure window.
    await endedAt([ask.id, expired!.id], 5);
    await backdateLastUpdated([stuck!.id], 5 * 3600);
    calls.length = 0;

    await processSlackRenderV2();

    const conclusion = await getSlackOutcomeMessage(ask.id);
    expect(conclusion?.finalizedAt).toBeTruthy();
    expect(conclusion?.conclusionKind).toBe("timeout");
    expect(await getSlackOutcomeMessage(expired!.id)).toBeNull();
    expect(streamTexts()).toHaveLength(1);
  });

  test("an old child's in-flight card still holds back the conclusion until it lands", async () => {
    const { ask, children } = await delegatedAsk("INFLIGHT_CHILD");
    const [child] = children;
    await completeTask(child!.id, "Child answer in flight.");
    await completeTask(ask.id, "Fresh conclusion.");
    await backdateLastUpdated([ask.id, child!.id], 20);
    calls.length = 0;
    // The child's stream starts but never finalizes, then the child ages out.
    stopCallsUntilFailure = 0;
    await processSlackRenderV2();
    expect((await getSlackOutcomeMessage(child!.id))?.finalizedAt).toBeUndefined();
    await endedAt([child!.id], 5);

    // The child's retry is in backoff, so this tick only sees its open card.
    await processSlackRenderV2();
    expect(await getSlackOutcomeMessage(ask.id)).toBeNull();

    _resetSlackRenderV2ForTests();
    for (let tick = 0; tick < 3; tick++) await processSlackRenderV2();

    expect((await getSlackOutcomeMessage(child!.id))?.finalizedAt).toBeTruthy();
    expect((await getSlackOutcomeMessage(ask.id))?.conclusionKind).toBe("complete");
    const texts = streamTexts();
    expect(texts).toHaveLength(2);
    expect(texts[0]).toContain("Child answer in flight.");
  });

  test("a closure timeout stays eligible after the ask leaves the direct card window", async () => {
    const { ask, children } = await delegatedAsk("CLOSURE_TIMEOUT");
    await completeTask(ask.id, "Waiting on child.");
    await getDbClient().run("UPDATE agent_tasks SET finishedAt = ? WHERE id = ?", [
      hoursAgo(5),
      ask.id,
    ]);
    await backdateLastUpdated([ask.id, children[0]!.id], 5 * 3600);

    await processSlackRenderV2();

    expect((await getSlackOutcomeMessage(ask.id))?.conclusionKind).toBe("timeout");
  });

  test("an old card whose stream never finalized still finishes", async () => {
    const { ask } = await slackAsk("OLD_STREAM");
    await completeTask(ask.id, "Retried result.");
    stopCallsUntilFailure = 0;
    await processSlackRenderV2();
    expect((await getSlackOutcomeMessage(ask.id))?.finalizedAt).toBeUndefined();
    await endedAt([ask.id], 5);
    stopCallsUntilFailure = undefined;
    _resetSlackRenderV2ForTests();

    await processSlackRenderV2();

    expect((await getSlackOutcomeMessage(ask.id))?.finalizedAt).toBeTruthy();
  });

  test("an old card reservation is still delivered", async () => {
    const { ask, channelId, threadTs } = await slackAsk("OLD_RESERVATION");
    await completeTask(ask.id, "Reserved result.");
    await reserveSlackMessage({
      contextKey: slackContextKey({ channelId, threadTs }),
      channelId,
      threadTs,
      kind: "outcome",
      taskId: ask.id,
    });
    await endedAt([ask.id], 5);

    await processSlackRenderV2();

    expect((await getSlackOutcomeMessage(ask.id))?.finalizedAt).toBeTruthy();
  });

  test("an answered Lead wake that ended before the window settles its trigger and posts no card", async () => {
    const trigger = `${slackAddressSequence + 1}.9`;
    const { lead, ask, channelId, threadTs } = await slackAsk("OLD_ANSWERED_WAKE", {
      slackTriggerMessageTs: trigger,
    });
    await completeTask(ask.id, "Waiting.", { addTags: ["deferred"] });
    const wake = await createTaskExtended("deferred wake", {
      agentId: lead.id,
      source: "schedule",
      taskType: "deferred",
      parentTaskId: ask.id,
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      followUpConfig: { disabled: true },
    });
    await startTask(wake.id);
    await markTaskSlackReplySent(wake.id);
    await completeTask(wake.id, "Already replied.");
    await endedAt([ask.id, wake.id], 5);
    calls.length = 0;

    markSlackThreadDirty(channelId, threadTs);
    await flushSlackRenderV2DirtyThreads();
    await Bun.sleep(0);

    expect(calls).toContainEqual({
      method: "reactions.add",
      payload: { channel: channelId, name: "white_check_mark", timestamp: trigger },
    });
    expect(await getSlackOutcomeMessage(wake.id)).toBeNull();
    expect(await getSlackOutcomeMessage(ask.id)).toBeNull();
    expect(streamTexts()).toHaveLength(0);
  });
});

describe("quiet Lead threads (SLACK_RENDER_V2_QUIET_LEAD_THREADS)", () => {
  beforeEach(() => {
    process.env.SLACK_RENDER_V2_QUIET_LEAD_THREADS = "true";
  });
  afterEach(() => {
    delete process.env.SLACK_RENDER_V2_QUIET_LEAD_THREADS;
  });

  async function leadAsk(label: string) {
    const lead = await createAgent({ name: `${label} Lead`, isLead: true, status: "idle" });
    const { channelId, threadTs } = uniqueSlackAddress(label);
    const triggerTs = `${slackAddressSequence}.2`;
    const ask = await createTaskExtended("answer when the review is in", {
      agentId: lead.id,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      slackTriggerMessageTs: triggerTs,
      contextKey: slackContextKey({ channelId, threadTs }),
    });
    await startTask(ask.id);
    return { lead, ask, channelId, threadTs, triggerTs };
  }

  test("a Lead deferral posts no waiting card, and its wake-up still answers", async () => {
    const { lead, ask, channelId, triggerTs } = await leadAsk("C_QUIET_DEFER");
    await completeTask(ask.id, "Waiting on Reviewer — or today at 18:38 at the latest", {
      addTags: ["deferred"],
      deferredAt: new Date().toISOString(),
    });
    await backdateLastUpdated([ask.id], 20);
    calls.length = 0;
    await processSlackRenderV2();

    expect(calls.filter((call) => call.method === "chat.startStream")).toHaveLength(0);
    expect((await getSlackOutcomeMessage(ask.id))?.deliveryAbandonedAt).toBeTruthy();
    const doneReaction = {
      method: "reactions.add",
      payload: { channel: channelId, name: "white_check_mark", timestamp: triggerTs },
    };
    expect(calls).not.toContainEqual(doneReaction);

    const schedule = await createScheduledTask({
      name: "quiet-wake",
      scheduleType: "one_time",
      taskTemplate: "Deliver the result",
      taskType: "deferred",
      tags: ["deferred"],
      parentTaskId: ask.id,
      targetAgentId: lead.id,
      createdByAgentId: lead.id,
      nextRunAt: new Date().toISOString(),
    });
    const wake = await createStandaloneScheduleTask(schedule);
    await startTask(wake.id);
    await completeTask(wake.id, "The review passed.");
    calls.length = 0;
    await processSlackRenderV2();
    await new Promise((resolve) => setTimeout(resolve, 0));

    const streams = calls.filter((call) => call.method === "chat.startStream");
    expect(streams.map((call) => call.payload.markdown_text)).toEqual(["✅ The review passed."]);
    expect(calls).toContainEqual(doneReaction);
  });

  test("a Lead follow-up that ends without a reply posts no card; a failed one still does", async () => {
    const { lead, ask, channelId, threadTs } = await leadAsk("C_QUIET_FOLLOW_UP");
    await completeTask(ask.id, "Asked two workers.");
    await processSlackRenderV2();
    calls.length = 0;

    const followUps = [];
    for (const status of ["completed", "failed"] as const) {
      const followUp = await createTaskExtended(`[Follow-up] ${status}`, {
        agentId: lead.id,
        source: "system",
        taskType: "follow-up",
        parentTaskId: ask.id,
        slackChannelId: channelId,
        slackThreadTs: threadTs,
        followUpConfig: { disabled: true },
      });
      await startTask(followUp.id);
      if (status === "completed") {
        await completeTask(followUp.id, "I posted nothing in Slack: one worker is still running.");
      } else {
        await failTask(followUp.id, "Could not read the worker result.");
      }
      followUps.push(followUp);
    }
    await processSlackRenderV2();

    const streams = calls.filter((call) => call.method === "chat.startStream");
    expect(streams.map((call) => call.payload.markdown_text)).toEqual([
      "❌ **Failed:** Could not read the worker result.",
    ]);
    expect((await getSlackOutcomeMessage(followUps[0]!.id))?.deliveryAbandonedAt).toBeTruthy();
  });

  test("a Lead resume that answers without a reply still posts its card", async () => {
    const { lead, ask, channelId, threadTs } = await leadAsk("C_QUIET_RESUME");
    await failTask(ask.id, "The worker restarted.");
    await processSlackRenderV2();
    calls.length = 0;

    const resume = await createTaskExtended("[Resume] answer when the review is in", {
      agentId: lead.id,
      source: "system",
      taskType: "resume",
      parentTaskId: ask.id,
      slackChannelId: channelId,
      slackThreadTs: threadTs,
      followUpConfig: { disabled: true },
    });
    await startTask(resume.id);
    await completeTask(resume.id, "The review passed.");
    await processSlackRenderV2();

    const streams = calls.filter((call) => call.method === "chat.startStream");
    expect(streams.map((call) => call.payload.markdown_text)).toEqual(["✅ The review passed."]);
  });
});
