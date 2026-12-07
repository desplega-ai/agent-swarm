import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { WebClient } from "@slack/web-api";
import { closeDb, createAgent, initDb } from "../be/db";
import { createChannel, inviteToChannel } from "../slack/channel-lifecycle";
import { registerSlackArchiveChannelTool } from "../tools/slack-archive-channel";
import { registerSlackCreateChannelTool } from "../tools/slack-create-channel";
import { registerSlackInviteToChannelTool } from "../tools/slack-invite-to-channel";

const TEST_DB_PATH = "./test-slack-channel-lifecycle.sqlite";
const LEAD_ID = "aaaaaaaa-0000-4000-8000-000000000121";

const mockCreate = mock(() => Promise.resolve({ channel: { id: "C123", name: "project-alpha" } }));
const mockInvite = mock(() => Promise.resolve({ ok: true }));
const mockArchive = mock(() => Promise.resolve({ ok: true }));

mock.module("../slack/app", () => ({
  getSlackApp: () => ({
    client: {
      conversations: {
        create: mockCreate,
        invite: mockInvite,
        archive: mockArchive,
      },
    },
  }),
}));

function makePlatformError(code: string, needed?: string): Error {
  const error = new Error(`An API error occurred: ${code}`);
  (error as unknown as { data: { error: string; needed?: string } }).data = { error: code, needed };
  return error;
}

function makeClient(
  overrides: { create?: () => unknown; invite?: () => unknown; archive?: () => unknown } = {},
) {
  const create = mock(
    overrides.create ?? (() => Promise.resolve({ channel: { id: "C123", name: "project-alpha" } })),
  );
  const invite = mock(overrides.invite ?? (() => Promise.resolve({ ok: true })));
  const archive = mock(overrides.archive ?? (() => Promise.resolve({ ok: true })));
  const client = { conversations: { create, invite, archive } } as unknown as WebClient;

  return { client, create, invite, archive };
}

async function removeDbFiles(): Promise<void> {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await unlink(TEST_DB_PATH + suffix);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

beforeAll(async () => {
  await removeDbFiles();
  closeDb();
  initDb(TEST_DB_PATH);
  await createAgent({ id: LEAD_ID, name: "Slack Lifecycle Lead", isLead: true, status: "idle" });

  const server = new McpServer({ name: "slack-channel-lifecycle-test", version: "1.0.0" });
  registerSlackCreateChannelTool(server);
  registerSlackInviteToChannelTool(server);
  registerSlackArchiveChannelTool(server);
});

afterAll(async () => {
  closeDb();
  await removeDbFiles();
});

describe("Slack channel lifecycle", () => {
  test("creates a channel with the normalized name and returns it", async () => {
    const { client, create } = makeClient();

    const result = await createChannel(client, { name: "Project.Alpha", isPrivate: true });

    expect(result).toEqual({ channelId: "C123", name: "project-alpha" });
    expect(create).toHaveBeenCalledWith({ name: "project-alpha", is_private: true });
  });

  test("retries a mixed already_in_channel batch so new users are still invited", async () => {
    const inviteResults = [
      () => {
        throw makePlatformError("already_in_channel");
      },
      () => {
        throw makePlatformError("already_in_channel");
      },
      () => Promise.resolve({ ok: true }),
    ];
    const { client, invite } = makeClient({
      invite: () => inviteResults.shift()?.(),
    });

    const result = await inviteToChannel(client, "C123", ["U1", "U2"]);

    expect(result).toEqual({ alreadyInChannel: false });
    expect(invite).toHaveBeenNthCalledWith(2, { channel: "C123", users: "U1" });
    expect(invite).toHaveBeenNthCalledWith(3, { channel: "C123", users: "U2" });
  });
});
