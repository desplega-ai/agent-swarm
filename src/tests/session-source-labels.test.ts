import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { closeDb, createAgent, getDbClient, initDb } from "../be/db";
import * as labelsDb from "../be/db/session-labels";
import { flushChatThread } from "../integrations/chat-sdk/inbound";
import type { ChatBufferedMessage } from "../integrations/chat-sdk/thread-buffer";
import * as slackApp from "../slack/app";
import { chatSdkContextKey } from "../tasks/context-key";

const getApp = spyOn(slackApp, "getSlackApp");

beforeAll(async () => {
  initDb(":memory:");
  await createAgent({ id: crypto.randomUUID(), name: "LabelsLead", isLead: true, status: "idle" });
});

beforeEach(async () => {
  getApp.mockReturnValue(null);
  await getDbClient().run("DELETE FROM agent_tasks");
  await getDbClient().run("DELETE FROM kv_entries WHERE namespace = 'session-labels'");
});
afterEach(() => {
  getApp.mockReturnValue(null);
});
afterAll(async () => {
  getApp.mockRestore();
  closeDb();
});

function discordMessage(dm: boolean): ChatBufferedMessage {
  return {
    messageId: crypto.randomUUID(),
    channelId: "discord:guild:channel",
    text: "hello",
    userId: "sender",
    botMentioned: true,
    isDirectMessage: dm,
    addressed: dm ? "dm" : "mention",
    facts: { chatType: dm ? "dm" : undefined, from: "Lena", replyToBot: false },
    attachments: [],
  };
}

test("a label write failure does not fail chat task creation or log the label", async () => {
  const save = spyOn(labelsDb, "rememberSessionLabel").mockRejectedValue(new Error("DM · private"));
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    await flushChatThread("discord:@me:failedlabel", [discordMessage(true)], true);
    const row = await getDbClient().get<{ id: string }>(
      "SELECT id FROM agent_tasks WHERE contextKey = ?",
      [chatSdkContextKey("discord:@me:failedlabel")],
    );
    expect(row?.id).toBeTruthy();
    expect(warn.mock.calls.flat().join(" ")).not.toContain("DM · private");
    expect(save).toHaveBeenCalledTimes(1);
  } finally {
    save.mockRestore();
    warn.mockRestore();
  }
});
