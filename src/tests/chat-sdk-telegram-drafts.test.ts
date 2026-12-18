import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import {
  closeDb,
  completeTask,
  createAgent,
  createTaskExtended,
  failTask,
  initDb,
  skipTask,
  startTask,
  supersedeTask,
  updateTaskProgress,
} from "../be/db";
import { reopenTask } from "../be/db/tasks/reopen";
import { getStorage } from "../be/storage";
import { teardownExtensionPostBridge } from "../extensions/post-bridge";
import { processPendingChatRelays, stopChatRelayWatcher } from "../integrations/chat-sdk/relay";
import { setChatSdkTestHooks } from "../integrations/chat-sdk/test-hooks";
import { chatSdkContextKey } from "../tasks/context-key";
import type { Agent, AgentTask } from "../types";
import { startTelegramHarness, type TelegramHarness } from "./chat-sdk-harness";

const TEST_DB_PATH = "./test-chat-sdk-telegram-drafts.sqlite";
const FLAG = "TELEGRAM_NATIVE_STREAMING_ENABLED";

let harness: TelegramHarness;
let lead: Agent;
let nextChatId = 770_000;

async function removeDbFiles(): Promise<void> {
  for (const suffix of ["", "-wal", "-shm"]) {
    await unlink(`${TEST_DB_PATH}${suffix}`).catch(() => {});
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await sleep(5);
  }
}

function callsTo(method: RegExp, chatId: number): Array<Record<string, unknown>> {
  return harness.mock.calls
    .filter((call) => method.test(call.method))
    .map((call) => call.body as Record<string, unknown>)
    .filter((body) => String(body.chat_id) === String(chatId));
}

const draftsTo = (chatId: number) => callsTo(/^sendMessageDraft$/, chatId);
const sendsTo = (chatId: number) => callsTo(/^send(Rich)?Message$/, chatId);

/**
 * Hold the `nth` task read of `taskId` from now on until `release` runs. The
 * progress handler makes the first read; the draft call before sending, the second.
 */
function holdTaskRead(taskId: string, nth: number) {
  const tasks = getStorage().repos.tasks;
  const original = tasks.findTaskById;
  let seen = 0;
  let release: (() => void) | undefined;
  tasks.findTaskById = async function (this: unknown, ...args) {
    if (args[0] === taskId && ++seen === nth) {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    }
    return original.apply(this, args);
  } as typeof original;
  return {
    held: () => release !== undefined,
    release: () => release?.(),
    restore: () => {
      release?.();
      tasks.findTaskById = original;
    },
  };
}

async function runningChatTask(chatId: number, topicId?: number): Promise<AgentTask> {
  const threadId = topicId === undefined ? `telegram:${chatId}` : `telegram:${chatId}:${topicId}`;
  const task = await createTaskExtended(`chat task for ${threadId}`, {
    agentId: lead.id,
    source: "chat",
    contextKey: chatSdkContextKey(threadId),
  });
  await startTask(task.id);
  return task;
}

async function finishAndRelay(task: AgentTask): Promise<void> {
  await completeTask(task.id, "the final answer");
  await processPendingChatRelays();
}

beforeAll(async () => {
  await removeDbFiles();
  initDb(TEST_DB_PATH);
  lead = await createAgent({
    id: crypto.randomUUID(),
    name: "DraftLead",
    isLead: true,
    status: "idle",
  });
  harness = await startTelegramHarness();
  // Relay ticks are driven by the tests.
  await stopChatRelayWatcher();
});

afterAll(async () => {
  teardownExtensionPostBridge();
  await harness.stop();
  closeDb();
  await removeDbFiles();
});

beforeEach(() => {
  nextChatId += 1;
  setChatSdkTestHooks({ draftMinIntervalMs: 50, draftRenewMs: 100 });
  process.env[FLAG] = "true";
});

afterEach(() => {
  setChatSdkTestHooks({});
  harness.mock.failDrafts(0);
  delete process.env[FLAG];
});

describe("Telegram native draft streaming", () => {
  test("flag off: no draft, the final answer posts as before", async () => {
    delete process.env[FLAG];
    const chatId = nextChatId;
    const task = await runningChatTask(chatId);
    await updateTaskProgress(task.id, "reading the repo");
    await sleep(200);
    expect(draftsTo(chatId)).toHaveLength(0);

    await finishAndRelay(task);
    expect(sendsTo(chatId)).toHaveLength(1);
  });

  test("flag on: progress drafts, renewal, then the final post and no more drafts", async () => {
    const chatId = nextChatId;
    const task = await runningChatTask(chatId);
    await updateTaskProgress(task.id, "reading the repo");
    await sleep(250);

    const drafts = draftsTo(chatId);
    // The first frame plus at least one renewal before Telegram's 30 s expiry.
    expect(drafts.length).toBeGreaterThanOrEqual(2);
    expect(String(drafts[0]?.text)).toContain("DraftLead");
    expect(String(drafts[0]?.text)).toContain("reading the repo");
    expect(Number(drafts[0]?.draft_id)).toBeGreaterThan(0);
    expect(new Set(drafts.map((d) => d.draft_id)).size).toBe(1);
    expect(sendsTo(chatId)).toHaveLength(0);

    await finishAndRelay(task);
    expect(sendsTo(chatId)).toHaveLength(1);
    const afterFinish = draftsTo(chatId).length;
    await sleep(250);
    expect(draftsTo(chatId)).toHaveLength(afterFinish);
  });

  test("the task tag setting off drops the tag from drafts too", async () => {
    process.env.CHAT_SDK_TELEGRAM_TASK_TAG_ENABLED = "false";
    try {
      const chatId = nextChatId;
      const task = await runningChatTask(chatId, 7);
      await updateTaskProgress(task.id, "⏳ Querying the db");
      await waitFor(() => draftsTo(chatId).length > 0);

      expect(String(draftsTo(chatId)[0]?.text)).toBe("⏳ Querying the db");
      await finishAndRelay(task);
    } finally {
      delete process.env.CHAT_SDK_TELEGRAM_TASK_TAG_ENABLED;
    }
  });

  test("updates closer than the minimum interval are throttled to the latest text", async () => {
    setChatSdkTestHooks({ draftMinIntervalMs: 300, draftRenewMs: 10_000 });
    const chatId = nextChatId;
    const task = await runningChatTask(chatId);
    await updateTaskProgress(task.id, "step one");
    await sleep(80);
    await updateTaskProgress(task.id, "step two");
    await updateTaskProgress(task.id, "step three");
    await sleep(80);
    expect(draftsTo(chatId).map((d) => d.text)).toHaveLength(1);

    await sleep(300);
    const texts = draftsTo(chatId).map((d) => String(d.text));
    expect(texts).toHaveLength(2);
    expect(texts[1]).toContain("step three");
    await finishAndRelay(task);
  });

  test("group chats get no draft", async () => {
    const chatId = -nextChatId;
    const task = await runningChatTask(chatId);
    await updateTaskProgress(task.id, "reading the repo");
    await sleep(200);
    expect(draftsTo(chatId)).toHaveLength(0);
    await finishAndRelay(task);
    expect(sendsTo(chatId)).toHaveLength(1);
  });

  test("a failed draft call stops drafts for the task and the final answer still posts", async () => {
    harness.mock.failDrafts(1);
    const chatId = nextChatId;
    const task = await runningChatTask(chatId);
    await updateTaskProgress(task.id, "reading the repo");
    await sleep(150);
    expect(draftsTo(chatId)).toHaveLength(1);

    await updateTaskProgress(task.id, "writing the fix");
    await sleep(150);
    expect(draftsTo(chatId)).toHaveLength(1);

    await finishAndRelay(task);
    expect(sendsTo(chatId)).toHaveLength(1);
  });

  test("a progress read still pending when the task ends draws nothing after the final post", async () => {
    const chatId = nextChatId;
    const task = await runningChatTask(chatId);
    const agents = getStorage().repos.agents;
    const original = agents.findAgentById;
    let releaseRead: (() => void) | undefined;
    agents.findAgentById = async function (this: unknown, ...args) {
      agents.findAgentById = original;
      await new Promise<void>((resolve) => {
        releaseRead = resolve;
      });
      return original.apply(this, args);
    } as typeof original;
    try {
      await updateTaskProgress(task.id, "reading the repo");
      await waitFor(() => releaseRead !== undefined);

      await finishAndRelay(task);
      expect(sendsTo(chatId)).toHaveLength(1);
      const atFinal = draftsTo(chatId).length;
      releaseRead?.();
      await sleep(250);
      expect(draftsTo(chatId)).toHaveLength(atFinal);
    } finally {
      agents.findAgentById = original;
    }
  });

  for (const [ending, end] of [
    ["skipped", (id: string) => skipTask(id, "not for me")],
    ["superseded", (id: string) => supersedeTask(id, { reason: "replaced", resumeTaskId: null })],
  ] as const) {
    test(`a ${ending} task stops renewing its draft`, async () => {
      const chatId = nextChatId;
      const task = await runningChatTask(chatId);
      await updateTaskProgress(task.id, "reading the repo");
      await waitFor(() => draftsTo(chatId).length >= 1);

      await end(task.id);
      await sleep(20);
      const atEnd = draftsTo(chatId).length;
      await sleep(250);
      expect(draftsTo(chatId)).toHaveLength(atEnd);
    });
  }

  test("a rejected draft call stops only the task that sent it", async () => {
    const chatId = nextChatId;
    const a = await runningChatTask(chatId);
    const b = await runningChatTask(chatId);
    const releaseA = harness.mock.holdNextDraft();
    await updateTaskProgress(a.id, "A one");
    await waitFor(() => draftsTo(chatId).length === 1);
    await updateTaskProgress(b.id, "B one");
    await sleep(20);
    releaseA(true);
    await sleep(150);

    const afterReject = draftsTo(chatId).length;
    await updateTaskProgress(b.id, "B two");
    await sleep(120);
    await updateTaskProgress(a.id, "A two");
    await sleep(120);
    const later = draftsTo(chatId)
      .slice(afterReject)
      .map((d) => String(d.text));
    expect(later.some((text) => text.includes("B two"))).toBe(true);
    expect(later.some((text) => text.includes("A two"))).toBe(false);

    await finishAndRelay(a);
    await finishAndRelay(b);
  });

  test("a rejected call drops its task's queued draft, and the draft it replaced shows again", async () => {
    // A cooldown long enough that both queued drafts are still waiting when the first call fails.
    setChatSdkTestHooks({ draftMinIntervalMs: 400, draftRenewMs: 100 });
    const chatId = nextChatId;
    const a = await runningChatTask(chatId);
    const b = await runningChatTask(chatId);
    const releaseA = harness.mock.holdNextDraft();
    await updateTaskProgress(a.id, "A one");
    await waitFor(() => draftsTo(chatId).length === 1);
    await updateTaskProgress(b.id, "B one");
    await updateTaskProgress(a.id, "A two");
    await sleep(50);
    expect(draftsTo(chatId)).toHaveLength(1);
    releaseA(true);
    await sleep(700);

    const later = draftsTo(chatId)
      .slice(1)
      .map((d) => String(d.text));
    expect(later.filter((text) => text.includes("A two"))).toHaveLength(0);
    expect(later.some((text) => text.includes("B one"))).toBe(true);

    await finishAndRelay(a);
    await finishAndRelay(b);
  });

  test("a draft replaced while its task read is pending is not sent", async () => {
    setChatSdkTestHooks({ draftMinIntervalMs: 50, draftRenewMs: 10_000 });
    const chatId = nextChatId;
    const a = await runningChatTask(chatId);
    const b = await runningChatTask(chatId);
    const hold = holdTaskRead(a.id, 2);
    try {
      await updateTaskProgress(a.id, "A one");
      await waitFor(hold.held);
      await updateTaskProgress(b.id, "B one");
      await waitFor(() => draftsTo(chatId).length === 1);
      // Past B's cooldown, so only the ownership check can stop A.
      await sleep(100);
      hold.release();
      await sleep(150);
      const texts = draftsTo(chatId).map((d) => String(d.text));
      expect(texts.filter((text) => text.includes("A one"))).toHaveLength(0);
      expect(texts[0]).toContain("B one");
    } finally {
      hold.restore();
    }
    await finishAndRelay(a);
    await finishAndRelay(b);
  });

  test("a draft call rejected after its task failed does not silence the task once reopened", async () => {
    const chatId = nextChatId;
    const task = await runningChatTask(chatId);
    const release = harness.mock.holdNextDraft();
    await updateTaskProgress(task.id, "first run");
    await waitFor(() => draftsTo(chatId).length === 1);

    await failTask(task.id, "boom");
    await processPendingChatRelays();
    release(true);
    await sleep(150);

    expect((await reopenTask(task.id, { agentId: lead.id })).ok).toBe(true);
    expect(await startTask(task.id)).not.toBeNull();
    await updateTaskProgress(task.id, "second run");
    await waitFor(() => draftsTo(chatId).some((d) => String(d.text).includes("second run")));
    await finishAndRelay(task);
  });

  test("a progress read overtaken by a newer one of its task never shows its older text", async () => {
    setChatSdkTestHooks({ draftMinIntervalMs: 50, draftRenewMs: 10_000 });
    const chatId = nextChatId;
    const a = await runningChatTask(chatId);
    const b = await runningChatTask(chatId);
    const hold = holdTaskRead(a.id, 1);
    try {
      await updateTaskProgress(a.id, "A one");
      await waitFor(hold.held);
      await updateTaskProgress(a.id, "A two");
      await updateTaskProgress(b.id, "B one");
      hold.release();
      await sleep(200);
      await updateTaskProgress(b.id, "B two");
      await sleep(150);

      const beforeFinish = draftsTo(chatId).length;
      await finishAndRelay(b);
      await sleep(200);
      const restored = draftsTo(chatId)
        .slice(beforeFinish)
        .map((d) => String(d.text));
      expect(restored.length).toBeGreaterThan(0);
      expect(restored.every((text) => text.includes("A two"))).toBe(true);
      expect(draftsTo(chatId).some((d) => String(d.text).includes("A one"))).toBe(false);
    } finally {
      hold.restore();
    }
    await finishAndRelay(a);
  });

  test("the per-chat cooldown holds when the next task in the chat starts", async () => {
    setChatSdkTestHooks({ draftMinIntervalMs: 600, draftRenewMs: 10_000 });
    const chatId = nextChatId;
    const a = await runningChatTask(chatId);
    await updateTaskProgress(a.id, "A one");
    await waitFor(() => draftsTo(chatId).length === 1);
    await finishAndRelay(a);

    const b = await runningChatTask(chatId);
    await updateTaskProgress(b.id, "B one");
    await sleep(200);
    expect(draftsTo(chatId)).toHaveLength(1);
    await sleep(600);
    expect(draftsTo(chatId)).toHaveLength(2);
    expect(String(draftsTo(chatId)[1]?.text)).toContain("B one");
    await finishAndRelay(b);
  });

  test("topics of one private chat share its cooldown and keep their own thread", async () => {
    setChatSdkTestHooks({ draftMinIntervalMs: 600, draftRenewMs: 10_000 });
    const chatId = nextChatId;
    const a = await runningChatTask(chatId, 41);
    const b = await runningChatTask(chatId, 42);
    await updateTaskProgress(a.id, "topic 41");
    await updateTaskProgress(b.id, "topic 42");
    await sleep(200);
    expect(draftsTo(chatId)).toHaveLength(1);
    await sleep(600);
    const drafts = draftsTo(chatId);
    expect(drafts).toHaveLength(2);
    const byTopic = new Map(drafts.map((d) => [Number(d.message_thread_id), String(d.text)]));
    expect(byTopic.get(41)).toContain("topic 41");
    expect(byTopic.get(42)).toContain("topic 42");

    await finishAndRelay(a);
    await finishAndRelay(b);
    await sleep(200);
    expect(draftsTo(chatId)).toHaveLength(2);
  });

  test("a topic's send delayed by its task read still waits out the chat cooldown", async () => {
    setChatSdkTestHooks({ draftMinIntervalMs: 400, draftRenewMs: 10_000 });
    const chatId = nextChatId;
    const a = await runningChatTask(chatId, 41);
    const b = await runningChatTask(chatId, 42);
    const hold = holdTaskRead(a.id, 2);
    try {
      await updateTaskProgress(a.id, "topic 41");
      await waitFor(hold.held);
      await updateTaskProgress(b.id, "topic 42");
      await waitFor(() => draftsTo(chatId).length === 1);
      const firstAt = Date.now();
      hold.release();
      await sleep(100);
      expect(draftsTo(chatId)).toHaveLength(1);
      await waitFor(() => draftsTo(chatId).length === 2);
      expect(Date.now() - firstAt).toBeGreaterThanOrEqual(350);
      const texts = draftsTo(chatId).map((d) => String(d.text));
      expect(texts[0]).toContain("topic 42");
      expect(texts[1]).toContain("topic 41");
    } finally {
      hold.restore();
    }
    await finishAndRelay(a);
    await finishAndRelay(b);
  });
});
