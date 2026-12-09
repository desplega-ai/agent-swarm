import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { unlinkSync } from "node:fs";
import {
  closeDb,
  createAgent,
  createTaskExtended,
  getMostRecentTaskInThread,
  initDb,
} from "../be/db";
import { routeMessage } from "../slack/router";

const TEST_DB_PATH = "./test-slack-thread-followups.sqlite";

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

describe("getMostRecentTaskInThread", () => {
  test("returns task with source=null (worker tasks via send-task)", async () => {
    const agent = await createAgent({
      name: "null-source-agent",
      isLead: false,
      status: "idle",
      capabilities: [],
    });

    // Worker tasks created via send-task default to source=null — simulate with no source
    const workerTask = await createTaskExtended("worker task", {
      agentId: agent.id,
      slackChannelId: "C_WORKER",
      slackThreadTs: "3000.0001",
    });

    const result = await getMostRecentTaskInThread("C_WORKER", "3000.0001");
    expect(result).not.toBeNull();
    expect(result!.id).toBe(workerTask.id);
  });
});

describe("routeMessage — thread follow-up with offline agent", () => {
  let leadAgent: Awaited<ReturnType<typeof createAgent>>;
  let workerAgent: Awaited<ReturnType<typeof createAgent>>;

  beforeAll(async () => {
    leadAgent = await createAgent({
      name: "route-lead",
      isLead: true,
      status: "idle",
      capabilities: [],
    });
    workerAgent = await createAgent({
      name: "route-worker",
      isLead: false,
      status: "offline",
      capabilities: [],
    });

    // Create a task in the thread so getAgentWorkingOnThread finds the offline worker
    await createTaskExtended("original task", {
      agentId: workerAgent.id,
      source: "slack",
      slackChannelId: "C_ROUTE",
      slackThreadTs: "4000.0001",
    });
  });

  test("routes to lead when thread agent is offline and bot NOT mentioned", async () => {
    const matches = await routeMessage("follow up question", "B_BOT", false, {
      channelId: "C_ROUTE",
      threadTs: "4000.0001",
    });

    expect(matches.length).toBe(1);
    expect(matches[0].agent.id).toBe(leadAgent.id);
    expect(matches[0].matchedText).toBe("thread follow-up (lead fallback)");
  });

  test("still routes to working agent when agent is online (no regression)", async () => {
    const onlineWorker = await createAgent({
      name: "route-online-worker",
      isLead: false,
      status: "busy",
      capabilities: [],
    });

    await createTaskExtended("online task", {
      agentId: onlineWorker.id,
      source: "slack",
      slackChannelId: "C_ROUTE_ONLINE",
      slackThreadTs: "5000.0001",
    });

    const matches = await routeMessage("follow up", "B_BOT", false, {
      channelId: "C_ROUTE_ONLINE",
      threadTs: "5000.0001",
    });

    expect(matches.length).toBe(1);
    expect(matches[0].agent.id).toBe(onlineWorker.id);
    expect(matches[0].matchedText).toBe("thread follow-up");
  });
});
