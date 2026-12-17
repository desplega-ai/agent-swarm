import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { unlinkSync } from "node:fs";
import {
  closeDb,
  completeTask,
  createAgent,
  createTaskExtended,
  createUser,
  getChildTasks,
  getLogsByTaskId,
  getSteeringMessagesForTask,
  getUserById,
  initDb,
  startTask,
} from "../be/db";

process.env.SLACK_RENDER_V2 = "false";

import { listSessionShareHistory } from "../be/session-shares";
import { linkIdentity } from "../be/users";
import * as slackApp from "../slack/app";
import { routeMessage } from "../slack/router";
import { requestSlackThreadSteering } from "../slack/steering";
import { bufferThreadMessage, instantFlush } from "../slack/thread-buffer";

const TEST_DB_PATH = `/tmp/agent-swarm-slack-steering-${process.pid}.sqlite`;
const previousSteering = process.env.SLACK_THREAD_STEERING;
const previousSteeringMode = process.env.SLACK_THREAD_STEERING_MODE;
const previousRequireMention = process.env.SLACK_THREAD_FOLLOWUP_REQUIRE_MENTION;

let leadId: string;

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

async function createRunningSlackTask(
  agentId: string,
  channelId: string,
  threadTs: string,
  task = "existing Slack task",
  requestedByUserId?: string,
) {
  const created = await createTaskExtended(task, {
    agentId,
    source: "slack",
    slackChannelId: channelId,
    slackThreadTs: threadTs,
    slackUserId: "U_REQUESTER",
    requestedByUserId,
  });
  const started = await startTask(created.id);
  expect(started?.status).toBe("in_progress");
  return started!;
}

const previousSteeringEnabled = process.env.STEERING_ENABLED;

beforeAll(async () => {
  process.env.STEERING_ENABLED = "true";
  initDb(TEST_DB_PATH);
  leadId = (
    await createAgent({
      name: "slack-steering-lead",
      isLead: true,
      status: "busy",
      capabilities: [],
      harnessProvider: "pi",
    })
  ).id;
});

afterAll(() => {
  restoreEnv("STEERING_ENABLED", previousSteeringEnabled);
  restoreEnv("SLACK_THREAD_STEERING", previousSteering);
  restoreEnv("SLACK_THREAD_STEERING_MODE", previousSteeringMode);
  restoreEnv("SLACK_THREAD_FOLLOWUP_REQUIRE_MENTION", previousRequireMention);
  closeDb();
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      unlinkSync(`${TEST_DB_PATH}${suffix}`);
    } catch {
      // Test database may not have created every SQLite sidecar.
    }
  }
});

describe("Slack thread steering", () => {
  test("off preserves the buffered follow-up task path", async () => {
    process.env.SLACK_THREAD_STEERING = "off";
    const channelId = "C_STEER_OFF";
    const threadTs = "1000.0001";
    const leadTask = await createRunningSlackTask(leadId, channelId, threadTs);

    await bufferThreadMessage(
      channelId,
      threadTs,
      "follow up after the current task",
      "U1",
      "1000.0002",
    );
    await instantFlush(`${channelId}:${threadTs}`);

    expect(await getSteeringMessagesForTask(leadTask.id)).toEqual([]);
    expect(await getChildTasks(leadTask.id)).toHaveLength(1);
  });

  test("unset configuration steers the lead with queued delivery", async () => {
    delete process.env.SLACK_THREAD_STEERING;
    delete process.env.SLACK_THREAD_STEERING_MODE;
    const channelId = "C_DEFAULT_STEER";
    const threadTs = "1500.0001";
    const task = await createRunningSlackTask(leadId, channelId, threadTs);
    const result = await requestSlackThreadSteering({
      channelId,
      threadTs,
      message: "new context",
    });
    expect(result).toMatchObject({
      task: { id: task.id },
      result: { outcome: "queued", effectiveMode: "queue" },
    });
    expect(await getSteeringMessagesForTask(task.id)).toHaveLength(1);
    expect(await getChildTasks(task.id)).toEqual([]);
  });

  test("lead mode sends one steering message to an in-progress lead and creates no task", async () => {
    process.env.SLACK_THREAD_STEERING = "lead";
    process.env.SLACK_THREAD_STEERING_MODE = "steer";
    const channelId = "C_STEER_LEAD";
    const threadTs = "2000.0001";
    const leadTask = await createRunningSlackTask(leadId, channelId, threadTs);

    const result = await requestSlackThreadSteering({
      channelId,
      threadTs,
      message: "use the safer approach",
      messageTimestamps: ["2000.0002"],
    });

    expect(result).toMatchObject({
      task: { id: leadTask.id },
      result: { outcome: "steered", effectiveMode: "steer" },
    });
    expect(await getSteeringMessagesForTask(leadTask.id)).toHaveLength(1);
    // Several logs land in the same millisecond, so `ORDER BY createdAt DESC`
    // leaves their relative order up to SQLite — index 0 is not stable across
    // test-file orderings. Assert the log exists rather than where it sits.
    const steerLogs = (await getLogsByTaskId(leadTask.id)).map((log) =>
      log.metadata ? JSON.parse(log.metadata) : {},
    );
    expect(steerLogs).toContainEqual(
      expect.objectContaining({ slackChannelId: channelId, slackMessageTs: "2000.0002" }),
    );
    expect(await getChildTasks(leadTask.id)).toEqual([]);
  });

  test("lead mode excludes an in-progress worker task", async () => {
    process.env.SLACK_THREAD_STEERING = "lead";
    process.env.SLACK_THREAD_STEERING_MODE = "queue";
    const channelId = "C_STEER_WORKER";
    const threadTs = "3000.0001";
    const workerId = (
      await createAgent({
        name: "slack-steering-worker",
        isLead: false,
        status: "busy",
        capabilities: [],
        harnessProvider: "pi",
      })
    ).id;
    const workerTask = await createRunningSlackTask(workerId, channelId, threadTs);

    expect(
      await requestSlackThreadSteering({ channelId, threadTs, message: "do not steer the worker" }),
    ).toBeNull();

    await bufferThreadMessage(channelId, threadTs, "create a normal follow-up", "U1", "3000.0002");
    await instantFlush(`${channelId}:${threadTs}`);

    expect(await getSteeringMessagesForTask(workerTask.id)).toEqual([]);
    expect(await getChildTasks(workerTask.id)).toHaveLength(1);
  });

  test("terminal lead task falls back to task creation", async () => {
    process.env.SLACK_THREAD_STEERING = "lead";
    const channelId = "C_STEER_TERMINAL";
    const threadTs = "4000.0001";
    const leadTask = await createRunningSlackTask(leadId, channelId, threadTs);
    expect((await completeTask(leadTask.id))?.status).toBe("completed");

    expect(
      await requestSlackThreadSteering({ channelId, threadTs, message: "follow up" }),
    ).toBeNull();

    await bufferThreadMessage(channelId, threadTs, "normal follow-up", "U1", "4000.0002");
    await instantFlush(`${channelId}:${threadTs}`);

    expect(await getSteeringMessagesForTask(leadTask.id)).toEqual([]);
    expect(await getChildTasks(leadTask.id)).toHaveLength(1);
  });

  test("a buffered multi-message flush produces exactly one steering message", async () => {
    process.env.SLACK_THREAD_STEERING = "lead";
    process.env.SLACK_THREAD_STEERING_MODE = "queue";
    const channelId = "C_STEER_BUFFER";
    const threadTs = "5000.0001";
    const leadTask = await createRunningSlackTask(leadId, channelId, threadTs);

    await bufferThreadMessage(channelId, threadTs, "first correction", "U1", "5000.0002");
    await bufferThreadMessage(channelId, threadTs, "second correction", "U1", "5000.0003");
    await instantFlush(`${channelId}:${threadTs}`);

    const messages = await getSteeringMessagesForTask(leadTask.id);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.body).toContain("first correction\n---\nsecond correction");
    expect(
      (await getLogsByTaskId(leadTask.id)).filter((log) => log.newValue === "slack_reaction"),
    ).toHaveLength(2);
    expect(await getChildTasks(leadTask.id)).toEqual([]);
  });

  test("buffered replies resolve registered senders and keep mixed authors separate", async () => {
    process.env.SLACK_THREAD_STEERING = "lead";
    process.env.SLACK_THREAD_STEERING_MODE = "queue";
    const channelId = "C_STEER_SENDERS";
    const threadTs = "5100.0001";
    const taras = await createUser({ name: "Taras", email: "taras-steering@example.com" });
    const other = await createUser({ name: "Other", email: "other-steering@example.com" });
    const task = await createRunningSlackTask(leadId, channelId, threadTs, undefined, other.id);
    await linkIdentity(other.id, "slack", "U_OTHER_STEER", { kind: "system", id: "test" });
    // Taras has no Slack alias yet: exercise the same email cascade as task creation.
    const infoUsers: string[] = [];
    const appSpy = spyOn(slackApp, "getSlackApp").mockReturnValue({
      client: {
        users: {
          info: async ({ user }: { user: string }) => {
            infoUsers.push(user);
            return {
              user: {
                tz: user === "U_OTHER_STEER" ? "Asia/Tokyo" : undefined,
                profile: user === "U_TARAS_STEER" ? { email: taras.email } : {},
              },
            };
          },
        },
        chat: { postMessage: async () => ({ ok: true }) },
      },
    } as unknown as NonNullable<ReturnType<typeof slackApp.getSlackApp>>);
    try {
      await bufferThreadMessage(channelId, threadTs, "first", "U_TARAS_STEER", "5100.0002");
      await bufferThreadMessage(channelId, threadTs, "second", "U_TARAS_STEER", "5100.0003");
      await bufferThreadMessage(
        channelId,
        threadTs,
        "other correction",
        "U_OTHER_STEER",
        "5100.0004",
      );
      await bufferThreadMessage(
        channelId,
        threadTs,
        "unmapped correction",
        "U_UNKNOWN_STEER",
        "5100.0005",
      );
      await bufferThreadMessage(channelId, threadTs, "last", "U_TARAS_STEER", "5100.0006");
      await instantFlush(`${channelId}:${threadTs}`);

      const messages = await getSteeringMessagesForTask(task.id);
      expect(messages).toHaveLength(4);
      for (const [body, userId, label] of [
        ["first\n---\nsecond", taras.id, "Taras (user)"],
        ["other correction", other.id, "Other (user)"],
        ["unmapped correction", undefined, "Unknown (user)"],
        ["last", taras.id, "Taras (user)"],
      ]) {
        expect(messages.find((message) => message.body === body)).toMatchObject({
          source: "slack",
          createdByKind: "user",
          createdByUserId: userId,
          senderLabel: label,
        });
      }
      // The already-linked sender has no saved timezone and Slack withholds their email.
      expect(infoUsers).toEqual(["U_TARAS_STEER", "U_OTHER_STEER", "U_UNKNOWN_STEER"]);
      expect((await getUserById(other.id))?.timezone).toBe("Asia/Tokyo");
      expect(
        (await getLogsByTaskId(task.id)).filter((log) => log.newValue === "slack_reaction"),
      ).toHaveLength(5);
      expect(await getChildTasks(task.id)).toEqual([]);
    } finally {
      appSpy.mockRestore();
    }
  });

  test("a steered buffered reply shares the session with an internal sender, never an external one", async () => {
    process.env.SLACK_THREAD_STEERING = "lead";
    process.env.SLACK_THREAD_STEERING_MODE = "queue";
    const channelId = "C_STEER_SHARE";
    const threadTs = "5200.0001";
    const tz = "Europe/Madrid";
    const owner = await createUser({
      name: "Owner",
      email: "owner-share@example.com",
      timezone: tz,
    });
    const mate = await createUser({ name: "Mate", email: "mate-share@example.com", timezone: tz });
    const partner = await createUser({
      name: "Partner",
      email: "partner-share@example.com",
      timezone: tz,
      metadata: { audience: "external" },
    });
    await linkIdentity(mate.id, "slack", "U_MATE_SHARE", { kind: "system", id: "test" });
    await linkIdentity(partner.id, "slack", "U_PARTNER_SHARE", { kind: "system", id: "test" });
    const task = await createRunningSlackTask(leadId, channelId, threadTs, undefined, owner.id);
    const appSpy = spyOn(slackApp, "getSlackApp").mockReturnValue({
      client: {
        users: { info: async () => ({ user: { profile: {} } }) },
        chat: { postMessage: async () => ({ ok: true }) },
      },
    } as unknown as NonNullable<ReturnType<typeof slackApp.getSlackApp>>);
    try {
      // Two senders in one flush: the second steers through the remaining-sender flush.
      await bufferThreadMessage(
        channelId,
        threadTs,
        "partner note",
        "U_PARTNER_SHARE",
        "5200.0002",
      );
      await bufferThreadMessage(channelId, threadTs, "mate note", "U_MATE_SHARE", "5200.0003");
      await instantFlush(`${channelId}:${threadTs}`);

      expect(await getSteeringMessagesForTask(task.id)).toHaveLength(2);
      expect(await getChildTasks(task.id)).toEqual([]);
      const shares = await listSessionShareHistory(task.id);
      expect(shares.map(({ userId, access }) => ({ userId, access }))).toEqual([
        { userId: mate.id, access: "write" },
      ]);
    } finally {
      appSpy.mockRestore();
    }
  });

  test("all mode targets the latest active task", async () => {
    process.env.SLACK_THREAD_STEERING = "all";
    const channelId = "C_STEER_ALL";
    const threadTs = "6000.0001";
    const workerId = (
      await createAgent({
        name: "slack-steering-all-worker",
        isLead: false,
        status: "busy",
        capabilities: [],
        harnessProvider: "pi",
      })
    ).id;
    const workerTask = await createRunningSlackTask(workerId, channelId, threadTs);

    expect(
      await requestSlackThreadSteering({ channelId, threadTs, message: "all-mode correction" }),
    ).toMatchObject({
      task: { id: workerTask.id },
      result: { outcome: "queued" },
    });
  });

  test("the mention gate is unchanged with steering off and lead modes", async () => {
    const channelId = "C_STEER_MENTION";
    const threadTs = "7000.0001";
    await createRunningSlackTask(leadId, channelId, threadTs);
    process.env.SLACK_THREAD_FOLLOWUP_REQUIRE_MENTION = "true";

    for (const mode of ["off", "lead"]) {
      process.env.SLACK_THREAD_STEERING = mode;
      expect(
        await routeMessage("plain thread reply", "BOT123", false, { channelId, threadTs }),
      ).toEqual([]);
      expect(
        await routeMessage("<@BOT123> explicit reply", "BOT123", true, { channelId, threadTs }),
      ).toHaveLength(1);
    }
  });
});
