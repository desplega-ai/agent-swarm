// The UI parser must tag exactly the Claude rows the server stores as
// reasoningKind = 'update': store real lines with createSessionLogs, read them
// back, parse them, and compare row by row.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { normalizeSessionLogs } from "../../apps/ui/src/logs-parser";
import type { SessionLogRecord } from "../../apps/ui/src/logs-parser/types";
import { closeDb, createSessionLogs, getDbClient, getSessionLogsBySession, initDb } from "../be/db";

const TEST_DB_PATH = "./test-reasoning-kind-ui-parity.sqlite";

beforeAll(async () => {
  await initDb(TEST_DB_PATH);
});

afterAll(async () => {
  closeDb();
  for (const suffix of ["", "-wal", "-shm"]) await unlink(TEST_DB_PATH + suffix).catch(() => {});
});

const assistant = (messageId: string, block: unknown) =>
  JSON.stringify({
    type: "assistant",
    message: { id: messageId, role: "assistant", content: [block] },
  });
const think = (text: string, messageId = "msg_1") =>
  assistant(messageId, { type: "thinking", thinking: text });
const toolUse = (messageId = "msg_1") =>
  assistant(messageId, { type: "tool_use", id: "tu_1", name: "Read", input: {} });

async function store(posts: string[][]): Promise<SessionLogRecord[]> {
  const sessionId = crypto.randomUUID();
  for (const lines of posts)
    await createSessionLogs({ sessionId, iteration: 1, cli: "claude", lines });
  return (await getSessionLogsBySession(sessionId, 1)) as SessionLogRecord[];
}

async function storedKinds(logs: SessionLogRecord[]): Promise<Record<string, string>> {
  const rows = await getDbClient().query<{ id: string; reasoningKind: string }>(
    "SELECT id, reasoningKind FROM session_logs WHERE sessionId = ? AND reasoningKind IS NOT NULL",
    [logs[0]?.sessionId],
  );
  return Object.fromEntries(rows.map((r) => [r.id, r.reasoningKind]));
}

function uiKinds(logs: SessionLogRecord[]): Record<string, string> {
  const kinds: Record<string, string> = {};
  for (const item of normalizeSessionLogs(logs).items) {
    if (item.kind === "reasoning") kinds[item.recId] = "reasoning";
    else if (item.kind === "text" && item.progress) kinds[item.recId] = "update";
  }
  return kinds;
}

async function expectParity(posts: string[][], expectedUpdates: number) {
  const logs = await store(posts);
  const stored = await storedKinds(logs);
  expect(uiKinds(logs)).toEqual(stored);
  expect(Object.values(stored).filter((k) => k === "update")).toHaveLength(expectedUpdates);
  return { logs, stored };
}

describe("Claude update tagging: UI parser matches stored reasoningKind", () => {
  test("thinking, thinking, tool_use: the last thinking is an update", async () => {
    await expectParity([[think("plan"), think("Reading config."), toolUse()]], 1);
  });

  test("a run split over two POSTs still yields the update", async () => {
    await expectParity([[think("plan"), think("Reading config.")], [toolUse()]], 1);
  });

  test("a tool_use of another message does not tag this message's thinking", async () => {
    await expectParity([[think("plan"), think("Reading config."), toolUse("msg_2")]], 0);
  });
});
