import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import {
  closeDb,
  completeTask,
  createAgent,
  createTaskExtended,
  initDb,
  startTask,
  updateTaskProgress,
} from "../be/db";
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

function callsTo(method: RegExp, chatId: number): Array<Record<string, unknown>> {
  return harness.mock.calls
    .filter((call) => method.test(call.method))
    .map((call) => call.body as Record<string, unknown>)
    .filter((body) => String(body.chat_id) === String(chatId));
}

const draftsTo = (chatId: number) => callsTo(/^sendMessageDraft$/, chatId);
const sendsTo = (chatId: number) => callsTo(/^send(Rich)?Message$/, chatId);

async function runningChatTask(chatId: number): Promise<AgentTask> {
  const task = await createTaskExtended(`chat task for ${chatId}`, {
    agentId: lead.id,
    source: "chat",
    contextKey: chatSdkContextKey(`telegram:${chatId}`),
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
});
