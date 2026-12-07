import { afterAll, beforeAll, describe, expect, mock, setDefaultTimeout, test } from "bun:test";
import { unlinkSync } from "node:fs";

// Migrations + mock.module + @slack/bolt resolution can take >5s on cold start
setDefaultTimeout(30_000);

// ─── Mock Slack client (must be before channel-activity import) ─────────────

// Mutable mock implementation — changed per test via reassignment
let historyImpl: (args: Record<string, unknown>) => Promise<{
  messages?: Array<Record<string, unknown>>;
}> = () => Promise.resolve({ messages: [] });

mock.module("../slack/app", () => ({
  getSlackApp: () => ({
    client: {
      auth: { test: () => Promise.resolve({ user_id: "UBOT123" }) },
      conversations: {
        history: (args: Record<string, unknown>) => historyImpl(args),
        list: () =>
          Promise.resolve({
            channels: [
              { id: "C001", name: "general", is_member: true },
              { id: "C002", name: "random", is_member: true },
              { id: "C003", name: "archived", is_member: false },
            ],
            response_metadata: {},
          }),
      },
    },
  }),
}));

import {
  closeDb,
  getAllChannelActivityCursors,
  getChannelActivityCursor,
  initDb,
  upsertChannelActivityCursor,
} from "../be/db";
import { fetchChannelActivity } from "../slack/channel-activity";

const TEST_DB_PATH = `./test-channel-activity-${process.pid}.sqlite`;

beforeAll(() => {
  initDb(TEST_DB_PATH);
});

afterAll(() => {
  closeDb();
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      unlinkSync(`${TEST_DB_PATH}${suffix}`);
    } catch {
      // ignore
    }
  }
});

// ─── DB Functions ──────────────────────────────────────────────────────────────

describe("Channel Activity Cursors — DB functions", () => {
  test("upsertChannelActivityCursor inserts a new cursor", async () => {
    await upsertChannelActivityCursor("C_INSERT_TEST", "1711111111.000001");
    const cursor = await getChannelActivityCursor("C_INSERT_TEST");
    expect(cursor).not.toBeNull();
    expect(cursor!.channelId).toBe("C_INSERT_TEST");
    expect(cursor!.lastSeenTs).toBe("1711111111.000001");
    expect(cursor!.updatedAt).toBeTruthy();
  });

  test("upsertChannelActivityCursor updates existing cursor", async () => {
    await upsertChannelActivityCursor("C_UPDATE_TEST", "1711111111.000001");
    await upsertChannelActivityCursor("C_UPDATE_TEST", "1711111111.000099");
    const after = await getChannelActivityCursor("C_UPDATE_TEST");
    expect(after!.lastSeenTs).toBe("1711111111.000099");
  });

  test("channelId is primary key — no duplicates", async () => {
    await upsertChannelActivityCursor("C_PK_TEST", "1711111111.000001");
    await upsertChannelActivityCursor("C_PK_TEST", "1711111111.000002");
    await upsertChannelActivityCursor("C_PK_TEST", "1711111111.000003");
    const cursors = (await getAllChannelActivityCursors()).filter(
      (c) => c.channelId === "C_PK_TEST",
    );
    expect(cursors.length).toBe(1);
    expect(cursors[0].lastSeenTs).toBe("1711111111.000003");
  });
});

// ─── fetchChannelActivity (mocked Slack) ─────────────────────────────────────

describe("Channel Activity — fetchChannelActivity", () => {
  test("cold-start: channels without cursor get seed cursors, no messages", async () => {
    historyImpl = () =>
      Promise.resolve({
        messages: [{ ts: "1711000000.000100", user: "U123", text: "Latest" }],
      });

    const result = await fetchChannelActivity(new Map());

    // Cold start should NOT return messages (prevents flood)
    expect(result.messages).toHaveLength(0);
    // Should have seed cursors for bot-member channels (C001 and C002; C003 is_member=false)
    expect(result.seedCursors.size).toBe(2);
    expect(result.seedCursors.get("C001")).toBe("1711000000.000100");
    expect(result.seedCursors.get("C002")).toBe("1711000000.000100");
  });

  test("incremental: returns messages newer than cursor, sorted oldest-first", async () => {
    historyImpl = () =>
      Promise.resolve({
        messages: [
          { ts: "1711000000.000050", user: "U123", text: "At cursor" },
          { ts: "1711000000.000060", user: "U456", text: "Newer 2" },
          { ts: "1711000000.000055", user: "U789", text: "Newer 1" },
        ],
      });

    const cursors = new Map([
      ["C001", "1711000000.000050"],
      ["C002", "1711000000.000050"],
    ]);
    const result = await fetchChannelActivity(cursors);

    // Cursor message skipped, 2 newer per channel × 2 channels = 4
    const c001msgs = result.messages.filter((m) => m.channelId === "C001");
    expect(c001msgs).toHaveLength(2);
    // Sorted oldest-first
    expect(Number.parseFloat(result.messages[0].ts)).toBeLessThanOrEqual(
      Number.parseFloat(result.messages[result.messages.length - 1].ts),
    );
  });

  test("filters bot messages, thread replies, empty text, own bot user", async () => {
    historyImpl = () =>
      Promise.resolve({
        messages: [
          { ts: "1711000000.000051", user: "U123", text: "Valid message" },
          { ts: "1711000000.000052", user: "U456", text: "Bot msg", bot_id: "B001" },
          { ts: "1711000000.000053", user: "U789", text: "Bot subtype", subtype: "bot_message" },
          { ts: "1711000000.000054", user: "UBOT123", text: "Own bot msg" },
          { ts: "1711000000.000055", user: "U111", text: "" },
          {
            ts: "1711000000.000056",
            user: "U222",
            text: "Thread reply",
            thread_ts: "1711000000.000001",
          },
          {
            ts: "1711000000.000057",
            user: "U333",
            text: "Thread parent",
            thread_ts: "1711000000.000057",
          },
          { ts: "1711000000.000058", user: undefined, text: "No user" },
        ],
      });

    const cursors = new Map([["C001", "1711000000.000050"]]);
    const result = await fetchChannelActivity(cursors, ["C001"]);

    const texts = result.messages.map((m) => m.text);
    expect(texts).toContain("Valid message");
    expect(texts).toContain("Thread parent");
    expect(texts).not.toContain("Bot msg");
    expect(texts).not.toContain("Bot subtype");
    expect(texts).not.toContain("Own bot msg");
    expect(texts).not.toContain("Thread reply");
    expect(texts).not.toContain("No user");

    // With a sender allowlist, only listed users reach the lead.
    process.env.SLACK_ALLOWED_USER_IDS = "U333";
    try {
      const filtered = await fetchChannelActivity(cursors, ["C001"]);
      expect(filtered.messages.map((m) => m.text)).toEqual(["Thread parent"]);
    } finally {
      delete process.env.SLACK_ALLOWED_USER_IDS;
    }
  });

  test("allowedChannelIds restricts which channels are processed", async () => {
    historyImpl = () =>
      Promise.resolve({
        messages: [{ ts: "1711000000.000100", user: "U123", text: "Hello" }],
      });

    const cursors = new Map([
      ["C001", "1711000000.000050"],
      ["C002", "1711000000.000050"],
    ]);
    const result = await fetchChannelActivity(cursors, ["C001"]);

    const channelIds = new Set(result.messages.map((m) => m.channelId));
    expect(channelIds.has("C001")).toBe(true);
    expect(channelIds.has("C002")).toBe(false);
  });

  test("gracefully handles errors from conversations.history", async () => {
    historyImpl = () => Promise.reject(new Error("channel_not_found"));

    const cursors = new Map([["C001", "1711000000.000050"]]);
    const result = await fetchChannelActivity(cursors, ["C001"]);

    // Should not throw — errors are caught and logged
    expect(result.messages).toHaveLength(0);
  });
});
