import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { unlinkSync } from "node:fs";
import { closeDb, createAgent, getLeadAgent, initDb } from "../be/db";
import { extractTaskFromMessage, routeMessage } from "../slack/router";

const TEST_DB_PATH = "./test-slack-queue-offline.sqlite";

beforeAll(() => {
  initDb(TEST_DB_PATH);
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

describe("Slack queue-when-offline", () => {
  describe("routeMessage returns empty when all agents are offline", () => {
    test("returns no matches when only offline agents exist", async () => {
      await createAgent({
        name: "offline-worker",
        isLead: false,
        status: "offline",
        capabilities: [],
      });

      const matches = await routeMessage("Hello <@BOT123>", "BOT123", true);
      expect(matches).toHaveLength(0);
    });

    test("returns no matches when offline lead exists", async () => {
      await createAgent({
        name: "offline-lead",
        isLead: true,
        status: "offline",
        capabilities: [],
      });

      const matches = await routeMessage("<@BOT123> do something", "BOT123", true);
      expect(matches).toHaveLength(0);
    });
  });

  describe("getLeadAgent finds lead regardless of status", () => {
    test("returns offline lead agent", async () => {
      const lead = await getLeadAgent();
      expect(lead).not.toBeNull();
      expect(lead!.isLead).toBe(true);
      // The lead we created above is offline — getLeadAgent should still find it
      expect(lead!.status).toBe("offline");
    });
  });

  describe("extractTaskFromMessage", () => {
    test("strips bot mention and returns task text", () => {
      const result = extractTaskFromMessage("<@BOT123> deploy the app", "BOT123");
      expect(result).toBe("deploy the app");
    });

    test("keeps a bot mention inside a pasted table row", () => {
      const result = extractTaskFromMessage(
        "<@BOT123> owners:\n| Owner | Page |\n| --- | --- |\n| <@BOT123> | /acme |",
        "BOT123",
      );
      expect(result).toBe("owners:\n| Owner | Page |\n| --- | --- |\n| <@BOT123> | /acme |");
    });

    test("strips swarm# references too", () => {
      const result = extractTaskFromMessage(
        "<@BOT123> swarm#all do something swarm#00000000-0000-0000-0000-000000000000",
        "BOT123",
      );
      expect(result).toBe("do something");
    });
  });
});
