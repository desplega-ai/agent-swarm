import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import {
  closeDb,
  completeTask,
  createAgent,
  createScheduledTask,
  createTaskExtended,
  failTask,
  getAllTasks,
  getDbClient,
  getLogsByTaskIdAndEventType,
  getSlackOutcomeMessage,
  getTaskById,
  initDb,
  recordSlackMessage,
  startTask,
  updateSlackMessageRecord,
} from "../be/db";
import {
  getLatestSlackOutcomeGroupHost,
  recordMergedSlackOutcome,
} from "../be/db/slack-card-groups";
import { reopenTask } from "../be/db/tasks/reopen";
import { getStorage } from "../be/storage";
import { dispatchRunnerTaskPrep } from "../commands/runner";
import { createKeyedQueue } from "../commands/runner-prep";
import { DEFERRED_WAIT_WOKE_EVENT } from "../scheduler/deferred-task-waits";
import * as slackApp from "../slack/app";
import { processSlackRenderV2 } from "../slack/render-v2";
import { createWorkerTaskFollowUp } from "../tasks/worker-follow-up";

const slackCalls: Array<{ method: string; payload: Record<string, unknown> }> = [];
let apiCallInterceptor:
  | ((method: string, payload: Record<string, unknown>) => Promise<void> | void)
  | null = null;

const mockApiCall = mock(async (method: string, payload: Record<string, unknown>) => {
  slackCalls.push({ method, payload });
  if (apiCallInterceptor) {
    await apiCallInterceptor(method, payload);
  }
  if (method === "chat.getPermalink") {
    return { ok: true, permalink: `https://workspace.slack.com/archives/${payload.channel}/p1` };
  }
  if (method === "auth.test") {
    return { ok: true, team_id: "T_TEST" };
  }
  return { ok: true, ts: String(payload.ts ?? "1700000001.000100") };
});

let getSlackAppSpy: ReturnType<typeof spyOn> | null = null;

describe("task reopen Slack outcome refresh (B4) and deferred wake settlement matching (B5)", () => {
  beforeEach(() => {
    slackCalls.length = 0;
    apiCallInterceptor = null;
    mockApiCall.mockClear();
    getSlackAppSpy = spyOn(slackApp, "getSlackApp").mockReturnValue({
      client: {
        apiCall: mockApiCall,
        chat: {
          postMessage: (payload: Record<string, unknown>) =>
            mockApiCall("chat.postMessage", payload),
        },
        reactions: {
          add: (payload: Record<string, unknown>) => mockApiCall("reactions.add", payload),
          remove: (payload: Record<string, unknown>) => mockApiCall("reactions.remove", payload),
        },
      },
    } as never);
    initDb(":memory:");
  });

  afterEach(() => {
    getSlackAppSpy?.mockRestore();
    getSlackAppSpy = null;
    closeDb();
  });

  test("B4: completing a reopened Slack task refreshes its finalized single outcome card and advances finalizedAt", async () => {
    const leadId = crypto.randomUUID();
    await createAgent({ id: leadId, name: "Slack Lead", isLead: true, status: "idle" });

    // Enable Slack render v2 and activate before task creation.
    const pastIso = new Date(Date.now() - 60_000).toISOString();
    await getDbClient().run(
      `INSERT INTO slack_render_v2_state (id, activated_at, delegation_activated_at, updated_at)
       VALUES (1, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET activated_at = excluded.activated_at, delegation_activated_at = excluded.delegation_activated_at`,
      [pastIso, pastIso, pastIso],
    );

    const task = await createTaskExtended("Fix production bug", {
      agentId: leadId,
      source: "slack",
      slackChannelId: "C_REOPEN",
      slackThreadTs: "1700000000.000100",
      followUpConfig: { disabled: true },
    });
    await startTask(task.id);
    await failTask(task.id, "initial transient failure");

    // Seed a finalized failure outcome card for attempt 1.
    const card = await recordSlackMessage({
      contextKey: task.contextKey ?? `slack:C_REOPEN:1700000000.000100`,
      channelId: "C_REOPEN",
      threadTs: "1700000000.000100",
      ts: "1700000000.000200",
      kind: "outcome",
      taskId: task.id,
    });
    const finalizedBefore = new Date(Date.now() - 5_000).toISOString();
    await getDbClient().run(
      `UPDATE slack_messages SET finalized_at = ?, updated_at = ? WHERE id = ?`,
      [finalizedBefore, finalizedBefore, card.id],
    );

    // Reopen, reclaim, and complete with a new finishedAt strictly after finalized_at.
    const reopened = await reopenTask(task.id, { reason: "retry after transient failure" });
    expect(reopened.ok).toBe(true);
    await startTask(task.id);
    await Bun.sleep(15);
    const completed = await completeTask(task.id, "Recovered and deployed fix");
    expect(completed?.status).toBe("completed");

    await processSlackRenderV2();

    const updates = slackCalls.filter((c) => c.method === "chat.update");
    expect(updates.length).toBeGreaterThanOrEqual(1);
    const updatePayload = updates[0]!.payload;
    expect(updatePayload.channel).toBe("C_REOPEN");
    expect(updatePayload.ts).toBe("1700000000.000200");
    expect(String(updatePayload.text)).toContain("Recovered and deployed fix");

    // Card finalizedAt advanced >= task.finishedAt so a second render tick does not update again.
    const refreshedCard = await getSlackOutcomeMessage(task.id);
    expect(refreshedCard?.finalizedAt).toBeDefined();
    expect(Date.parse(refreshedCard!.finalizedAt!)).toBeGreaterThanOrEqual(
      Date.parse(completed!.finishedAt!),
    );

    slackCalls.length = 0;
    await processSlackRenderV2();
    expect(slackCalls.filter((c) => c.method === "chat.update")).toHaveLength(0);
  });

  test("B4: completing a reopened task merged into a grouped Slack outcome card refreshes the group host card", async () => {
    const leadId = crypto.randomUUID();
    await createAgent({ id: leadId, name: "Slack Lead Group", isLead: true, status: "idle" });

    const pastIso = new Date(Date.now() - 60_000).toISOString();
    await getDbClient().run(
      `INSERT INTO slack_render_v2_state (id, activated_at, delegation_activated_at, updated_at)
       VALUES (1, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET activated_at = excluded.activated_at, delegation_activated_at = excluded.delegation_activated_at`,
      [pastIso, pastIso, pastIso],
    );

    const hostTask = await createTaskExtended("First task in group", {
      agentId: leadId,
      source: "slack",
      slackChannelId: "C_GROUP",
      slackThreadTs: "1700000010.000100",
      followUpConfig: { disabled: true },
    });
    await startTask(hostTask.id);
    await completeTask(hostTask.id, "First task done");

    const hostCard = await recordSlackMessage({
      contextKey: hostTask.contextKey ?? `slack:C_GROUP:1700000010.000100`,
      channelId: "C_GROUP",
      threadTs: "1700000010.000100",
      ts: "1700000010.000200",
      kind: "outcome",
      taskId: hostTask.id,
    });
    await updateSlackMessageRecord(hostCard.id, { finalized: true });

    const memberTask = await createTaskExtended("Second grouped task", {
      agentId: leadId,
      source: "slack",
      parentTaskId: hostTask.id,
      slackChannelId: "C_GROUP",
      slackThreadTs: "1700000010.000100",
      followUpConfig: { disabled: true },
    });
    await startTask(memberTask.id);
    await failTask(memberTask.id, "second task failed initially");

    const groupHost = await getLatestSlackOutcomeGroupHost("C_GROUP", "1700000010.000100");
    expect(groupHost).not.toBeNull();
    const merged = await recordMergedSlackOutcome({
      host: groupHost!,
      channelId: "C_GROUP",
      threadTs: "1700000010.000100",
      taskId: memberTask.id,
    });
    expect(merged).toBe(true);
    const memberCard = await getSlackOutcomeMessage(memberTask.id);
    expect(memberCard).not.toBeNull();
    const finalizedBefore = new Date(Date.now() - 5_000).toISOString();
    await getDbClient().run(
      `UPDATE slack_messages SET finalized_at = ?, updated_at = ? WHERE id IN (?, ?)`,
      [finalizedBefore, finalizedBefore, hostCard.id, memberCard!.id],
    );

    // Reopen and complete the grouped member task.
    const reopened = await reopenTask(memberTask.id, { reason: "retry grouped member" });
    expect(reopened.ok).toBe(true);
    await startTask(memberTask.id);
    await Bun.sleep(15);
    const completed = await completeTask(memberTask.id, "Grouped member recovered");
    expect(completed?.status).toBe("completed");

    await processSlackRenderV2();

    const updates = slackCalls.filter((c) => c.method === "chat.update");
    expect(updates.length).toBeGreaterThanOrEqual(1);
    expect(updates[0]!.payload.ts).toBe("1700000010.000200");
    expect(String(updates[0]!.payload.text)).toContain("Grouped member recovered");
  });

  test("B5: deferred Lead wake on attempt 1 failure retains history and does not suppress attempt 2 success follow-up", async () => {
    const leadId = crypto.randomUUID();
    const workerId = crypto.randomUUID();
    await createAgent({ id: leadId, name: "Lead", isLead: true, status: "idle" });
    await createAgent({ id: workerId, name: "Worker", isLead: false, status: "idle" });

    const leadTask = await createTaskExtended("Lead orchestrating work", {
      agentId: leadId,
      source: "api",
      followUpConfig: { disabled: true },
    });
    const workerTask = await createTaskExtended("Worker subtask", {
      agentId: workerId,
      creatorAgentId: leadId,
      parentTaskId: leadTask.id,
      source: "mcp",
    });

    // Lead defers waiting on workerTask settling.
    const schedule = await createScheduledTask({
      name: `defer-wait-${workerTask.id.slice(0, 8)}`,
      scheduleType: "one_time",
      taskTemplate: "Resume lead after worker settles",
      targetAgentId: leadId,
      parentTaskId: leadTask.id,
      nextRunAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    await getStorage().repos.tasks.insertDeferredTaskWait({
      scheduleId: schedule.id,
      eventName: "settled",
      mode: "all",
      userId: null,
    });
    await getStorage().repos.tasks.insertDeferredTaskWaitMember(schedule.id, workerTask.id, null);

    // Attempt 1 fails -> wakes deferred Lead and suppresses duplicate Lead follow-up.
    await startTask(workerTask.id);
    const failedAttempt1 = await failTask(workerTask.id, "attempt 1 crashed");
    expect(failedAttempt1?.status).toBe("failed");

    const followUp1 = await createWorkerTaskFollowUp({
      task: failedAttempt1!,
      status: "failed",
      failureReason: "attempt 1 crashed",
    });
    expect(followUp1).toBeNull();

    // Prior wake log must be recorded with attempt 1's settlement metadata.
    const wakeLogsAfter1 = await getLogsByTaskIdAndEventType(
      workerTask.id,
      DEFERRED_WAIT_WOKE_EVENT,
    );
    expect(wakeLogsAfter1).toHaveLength(1);

    // Reopen workerTask, reclaim, and succeed on attempt 2.
    const reopened = await reopenTask(workerTask.id, { reason: "retry worker" });
    expect(reopened.ok).toBe(true);
    await startTask(workerTask.id);
    await Bun.sleep(15);
    const completedAttempt2 = await completeTask(workerTask.id, "attempt 2 succeeded cleanly");
    expect(completedAttempt2?.status).toBe("completed");
    expect((await getTaskById(workerTask.id))?.reopenCount).toBe(1);

    // Attempt 2's success MUST create a Lead follow-up (not suppressed by attempt 1's wake!).
    const followUp2 = await createWorkerTaskFollowUp({
      task: completedAttempt2!,
      status: "completed",
      output: "attempt 2 succeeded cleanly",
    });
    expect(followUp2).not.toBeNull();
    expect(followUp2?.agentId).toBe(leadId);

    // Attempt 1's wake history is still retained in agent_log.
    const wakeLogsAfter2 = await getLogsByTaskIdAndEventType(
      workerTask.id,
      DEFERRED_WAIT_WOKE_EVENT,
    );
    expect(wakeLogsAfter2).toHaveLength(1);

    const allTasks = await getAllTasks({ limit: 50 });
    expect(allTasks.some((t) => t.id === followUp2!.id)).toBe(true);
  });

  test("B4: delayed in-flight Slack failure card delivery after retry completion still triggers refresh", async () => {
    const leadId = crypto.randomUUID();
    await createAgent({ id: leadId, name: "Slack Lead InFlight", isLead: true, status: "idle" });

    const pastIso = new Date(Date.now() - 60_000).toISOString();
    await getDbClient().run(
      `INSERT INTO slack_render_v2_state (id, activated_at, delegation_activated_at, updated_at)
       VALUES (1, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET activated_at = excluded.activated_at, delegation_activated_at = excluded.delegation_activated_at`,
      [pastIso, pastIso, pastIso],
    );

    const channelId = "C_INFLIGHT";
    const threadTs = "1700000200.000100";
    const task = await createTaskExtended("Run Slack task with in-flight card race", {
      agentId: leadId,
      source: "slack",
      slackChannelId: channelId,
      slackThreadTs: threadTs,
    });

    // Attempt 1 fails at t1.
    await startTask(task.id);
    const failed1 = await failTask(task.id, "attempt 1 transient failure");
    const t1 = failed1!.finishedAt!;
    expect(t1).toBeTruthy();

    // Hold attempt 1's failure card delivery in flight on chat.stopStream.
    let reachedInFlight!: () => void;
    const inFlightReached = new Promise<void>((resolve) => {
      reachedInFlight = resolve;
    });
    let releaseInFlight!: () => void;
    const inFlightGate = new Promise<void>((resolve) => {
      releaseInFlight = resolve;
    });
    let heldOnce = false;
    apiCallInterceptor = async (method) => {
      if (!heldOnce && (method === "chat.stopStream" || method === "chat.postMessage")) {
        heldOnce = true;
        reachedInFlight();
        await inFlightGate;
      }
    };

    const firstRenderPromise = processSlackRenderV2();
    await inFlightReached;

    // While attempt 1's failure card is still in flight, reopen and complete attempt 2 at t2 > t1.
    await Bun.sleep(15);
    const reopened = await reopenTask(task.id, { reason: "retry while failure card in flight" });
    expect(reopened.ok).toBe(true);
    await startTask(task.id);
    await Bun.sleep(15);
    const completed2 = await completeTask(task.id, "attempt 2 succeeded after in-flight race");
    const t2 = completed2!.finishedAt!;
    expect(Date.parse(t2)).toBeGreaterThan(Date.parse(t1));

    // Wait so attempt 1's finalized_at (t3) is strictly AFTER attempt 2's finishedAt (t2).
    await Bun.sleep(20);
    releaseInFlight();
    await firstRenderPromise;

    const cardAfterInFlight = await getSlackOutcomeMessage(task.id);
    expect(cardAfterInFlight?.finalizedAt).toBeTruthy();
    expect(Date.parse(cardAfterInFlight!.finalizedAt!)).toBeGreaterThan(Date.parse(t2));
    expect(cardAfterInFlight?.renderedFinishedAt).toBe(t1);

    // Next render MUST detect rendered_finished_at (t1) < task.finishedAt (t2) and refresh the card.
    apiCallInterceptor = null;
    slackCalls.length = 0;
    await processSlackRenderV2();

    const updateCall = slackCalls.find(
      (c) =>
        c.method === "chat.update" &&
        c.payload.ts === cardAfterInFlight!.ts &&
        JSON.stringify(c.payload).includes("attempt 2 succeeded after in-flight race"),
    );
    expect(updateCall).toBeDefined();

    const cardAfterRefresh = await getSlackOutcomeMessage(task.id);
    expect(cardAfterRefresh?.renderedFinishedAt).toBe(t2);
  });

  test("N1/B10: runner claim path does not retain preparingTaskEpochs on sequential prep and clears background prep on settle", async () => {
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (req.method === "POST" && url.pathname === "/api/active-sessions") {
          return Response.json({ id: crypto.randomUUID() }, { status: 201 });
        }
        return new Response("not found", { status: 404 });
      },
    });
    try {
      const apiConfig = {
        apiUrl: `http://127.0.0.1:${server.port}`,
        apiKey: "test-key",
        agentId: crypto.randomUUID(),
      };
      const sequentialState = {
        prepConcurrency: 1,
        preparingTasks: new Map<string, Promise<void>>(),
        preparingTaskEpochs: new Map<string, number>(),
      };
      const locks = createKeyedQueue();
      const unconfirmed = new Map<string, { taskId: string; since: number }>();

      for (const [id, epoch] of [
        ["task-seq-1", 1],
        ["task-seq-2", 2],
      ] as const) {
        await dispatchRunnerTaskPrep({
          state: sequentialState,
          locks,
          apiConfig,
          role: "worker",
          trigger: { type: "task_assigned", taskId: id, task: { claimEpoch: epoch } },
          taskDesc: `task ${id}`,
          unconfirmedSessions: unconfirmed,
          createClaimed: () => ({ taskRunnerSessionId: crypto.randomUUID() }),
          run: async () => {},
          fail: async () => {},
          settled: () => {},
        });
      }

      expect(sequentialState.preparingTaskEpochs.size).toBe(0);
      expect(sequentialState.preparingTasks.size).toBe(0);

      // Background prep tracks the epoch while in flight and deletes it once settled.
      const bgState = {
        prepConcurrency: 2,
        preparingTasks: new Map<string, Promise<void>>(),
        preparingTaskEpochs: new Map<string, number>(),
      };
      let releaseBg!: () => void;
      const bgGate = new Promise<void>((resolve) => {
        releaseBg = resolve;
      });
      await dispatchRunnerTaskPrep({
        state: bgState,
        locks: createKeyedQueue(),
        apiConfig,
        role: "worker",
        trigger: { type: "task_assigned", taskId: "task-bg-1", task: { claimEpoch: 7 } },
        taskDesc: "bg task",
        unconfirmedSessions: unconfirmed,
        createClaimed: () => ({ taskRunnerSessionId: crypto.randomUUID() }),
        run: async () => {
          await bgGate;
        },
        fail: async () => {},
        settled: () => {},
      });

      expect(bgState.preparingTaskEpochs.get("task-bg-1")).toBe(7);
      const pendingPrep = bgState.preparingTasks.get("task-bg-1");
      releaseBg();
      await pendingPrep;
      expect(bgState.preparingTaskEpochs.size).toBe(0);
      expect(bgState.preparingTasks.size).toBe(0);
    } finally {
      server.stop(true);
    }
  });
});
