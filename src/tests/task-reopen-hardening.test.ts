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
import {
  checkCompletedProcesses,
  dispatchRunnerTaskPrep,
  type RunningTask,
  registerActiveTask,
  spawnAndRegisterTaskAttempt,
} from "../commands/runner";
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

  test("fast-reopen overlap aborts stale active task, scopes session delete by runnerSessionId, and preserves attempt 2 in activeTasks", async () => {
    const deleteUrls: string[] = [];
    let releaseFinish!: () => void;
    const finishGate = new Promise<void>((resolve) => {
      releaseFinish = resolve;
    });
    let finishStarted!: () => void;
    const finishReached = new Promise<void>((resolve) => {
      finishStarted = resolve;
    });

    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (req.method === "POST" && url.pathname.endsWith("/finish")) {
          finishStarted();
          await finishGate;
          return Response.json({ error: "Stale claim epoch" }, { status: 409 });
        }
        if (req.method === "DELETE" && url.pathname.includes("/api/active-sessions/by-task/")) {
          deleteUrls.push(`${url.pathname}${url.search}`);
          return Response.json({ deleted: false }, { status: 200 });
        }
        return Response.json({ ok: true });
      },
    });

    try {
      const taskId = crypto.randomUUID();
      const abortReasons: string[] = [];
      const makeTask = (runnerSessionId: string, claimEpoch: number): RunningTask => ({
        taskId,
        claimEpoch,
        runnerSessionId,
        session: {
          sessionId: undefined,
          onEvent: () => {},
          waitForCompletion: async () => ({ exitCode: 0, isError: false }),
          abort: async (reason?: string) => {
            abortReasons.push(reason ?? "abort");
          },
        },
        logFile: "/tmp/test.jsonl",
        startTime: new Date(),
        promise: Promise.resolve({ exitCode: 0, isError: false }),
        result: null,
        triggerType: "task_assigned",
        harnessProvider: "claude",
        hasLocalEnvironment: false,
      });

      const attempt1 = makeTask("runner-session-1", 1);
      const attempt2 = makeTask("runner-session-2", 3);
      const state = {
        activeTasks: new Map<string, RunningTask>(),
        maxConcurrent: 2,
        tasksProcessed: 0,
        harnessProvider: "claude" as const,
      };

      // 1. Register attempt 1, then replace it via registerActiveTask before attempt 1 exits:
      //    must abort attempt 1 and keep attempt 2 in state.activeTasks.
      registerActiveTask(state, attempt1, "worker");
      registerActiveTask(state, attempt2, "worker");
      expect(abortReasons).toEqual(["task_reopened"]);
      expect(state.activeTasks.get(taskId)).toBe(attempt2);

      // 2. Race where attempt 1 already entered checkCompletedProcesses before attempt 2 registered:
      //    attempt 1's finally must send ?runnerSessionId=runner-session-1 and NOT evict attempt 2.
      const attempt1Settling = makeTask("runner-session-1", 1);
      attempt1Settling.result = { exitCode: 1, isError: true, failureReason: "attempt 1 failed" };
      const raceState = {
        activeTasks: new Map<string, RunningTask>([[taskId, attempt1Settling]]),
        maxConcurrent: 2,
        tasksProcessed: 0,
        harnessProvider: "claude" as const,
      };
      const completionPromise = checkCompletedProcesses(raceState, "worker", {
        apiUrl: `http://127.0.0.1:${server.port}`,
        apiKey: "test-key",
        agentId: crypto.randomUUID(),
      });

      await finishReached;
      // While attempt 1 is awaiting /finish, attempt 2 registers for the same taskId.
      registerActiveTask(raceState, attempt2, "worker");
      expect(raceState.activeTasks.get(taskId)).toBe(attempt2);

      releaseFinish();
      await completionPromise;

      expect(deleteUrls).toEqual([
        `/api/active-sessions/by-task/${taskId}?runnerSessionId=runner-session-1`,
      ]);
      expect(raceState.activeTasks.get(taskId)).toBe(attempt2);
    } finally {
      server.stop(true);
    }
  });

  test("B1: parallel prep rejects older epoch 1 when retry epoch 3 already started without aborting epoch 3", async () => {
    const server = Bun.serve({
      port: 0,
      fetch() {
        return Response.json({ session: { id: crypto.randomUUID() } }, { status: 201 });
      },
    });

    try {
      const taskId = crypto.randomUUID();
      const apiConfig = {
        apiUrl: `http://127.0.0.1:${server.port}`,
        apiKey: "test-key",
        agentId: crypto.randomUUID(),
      };
      const epoch1Aborts: string[] = [];
      const epoch3Aborts: string[] = [];
      const makeAttempt = (
        runnerSessionId: string,
        claimEpoch: number,
        abortSink: string[],
      ): RunningTask => ({
        taskId,
        claimEpoch,
        runnerSessionId,
        session: {
          sessionId: undefined,
          onEvent: () => {},
          waitForCompletion: async () => ({ exitCode: 0, isError: false }),
          abort: async (reason?: string) => {
            abortSink.push(reason ?? "abort");
          },
        },
        logFile: "/tmp/test.jsonl",
        startTime: new Date(),
        promise: Promise.resolve({ exitCode: 0, isError: false }),
        result: null,
        triggerType: "task_assigned",
        harnessProvider: "claude",
        hasLocalEnvironment: false,
      });

      const state = {
        activeTasks: new Map<string, RunningTask>(),
        displacedTasks: new Set<RunningTask>(),
        prepConcurrency: 2,
        preparingTasks: new Map<string, Promise<void>>(),
        preparingTaskEpochs: new Map<string, number>(),
      };

      const locks = createKeyedQueue();
      const unconfirmed = new Map<string, { taskId: string; since: number }>();

      let epoch1Paused!: () => void;
      const epoch1ReachedPause = new Promise<void>((resolve) => {
        epoch1Paused = resolve;
      });
      let releaseEpoch1!: () => void;
      const epoch1Gate = new Promise<void>((resolve) => {
        releaseEpoch1 = resolve;
      });

      let epoch1Spawned = false;
      let epoch1Outcome: Awaited<ReturnType<typeof spawnAndRegisterTaskAttempt>> | undefined;
      let epoch1RegisterAccepted: boolean | undefined;
      let epoch1Done!: () => void;
      const epoch1Settled = new Promise<void>((resolve) => {
        epoch1Done = resolve;
      });

      // Start epoch 1 in parallel prep and pause it before spawn.
      await dispatchRunnerTaskPrep({
        state,
        locks,
        apiConfig,
        role: "worker",
        trigger: { type: "task_assigned", taskId, task: { claimEpoch: 1 } },
        taskDesc: "attempt 1",
        unconfirmedSessions: unconfirmed,
        createClaimed: () => ({ taskRunnerSessionId: "runner-session-1" }),
        run: async (claimed, start) => {
          epoch1Paused();
          await epoch1Gate;
          epoch1Outcome = await spawnAndRegisterTaskAttempt({
            state,
            serializeStart: start,
            taskId,
            claimEpoch: 1,
            role: "worker",
            spawn: async () => {
              epoch1Spawned = true;
              return makeAttempt(claimed.taskRunnerSessionId, 1, epoch1Aborts);
            },
          });
          // Direct registerActiveTask check too in case spawn already raced.
          const lateEpoch1 = makeAttempt(claimed.taskRunnerSessionId, 1, epoch1Aborts);
          epoch1RegisterAccepted = registerActiveTask(state, lateEpoch1, "worker");
        },
        fail: async () => {},
        settled: () => {
          epoch1Done();
        },
      });
      await epoch1ReachedPause;

      // Reopen happened: epoch 3 enters parallel prep, spawns, and installs in activeTasks.
      let epoch3Done!: () => void;
      const epoch3Settled = new Promise<void>((resolve) => {
        epoch3Done = resolve;
      });
      const liveEpoch3 = makeAttempt("runner-session-3", 3, epoch3Aborts);
      let epoch3Outcome: Awaited<ReturnType<typeof spawnAndRegisterTaskAttempt>> | undefined;
      await dispatchRunnerTaskPrep({
        state,
        locks,
        apiConfig,
        role: "worker",
        trigger: { type: "task_assigned", taskId, task: { claimEpoch: 3 } },
        taskDesc: "attempt 3",
        unconfirmedSessions: unconfirmed,
        createClaimed: () => ({ taskRunnerSessionId: "runner-session-3" }),
        run: async (_claimed, start) => {
          epoch3Outcome = await spawnAndRegisterTaskAttempt({
            state,
            serializeStart: start,
            taskId,
            claimEpoch: 3,
            role: "worker",
            spawn: async () => liveEpoch3,
          });
        },
        fail: async () => {},
        settled: () => {
          epoch3Done();
        },
      });
      await epoch3Settled;
      expect(epoch3Outcome?.kind).toBe("started");
      expect(state.activeTasks.get(taskId)).toBe(liveEpoch3);

      // Now release epoch 1: production startup path must skip spawn without aborting epoch 3.
      releaseEpoch1();
      await epoch1Settled;

      expect(epoch1Spawned).toBe(false);
      expect(epoch1Outcome?.kind).toBe("stale");
      expect(epoch1RegisterAccepted).toBe(false);
      expect(epoch1Aborts).toEqual(["task_reopened"]);
      expect(epoch3Aborts).toEqual([]);
      expect(state.activeTasks.get(taskId)).toBe(liveEpoch3);

      // Second B1 ordering: pause epoch 1, let epoch 3 finish and clear activeTasks, run >2,000
      // unrelated claims, THEN release epoch 1. Epoch 1 must still be rejected (no eviction) and
      // latestTaskEpochs must prune cleanly once epoch 1 exits.
      const taskId2 = crypto.randomUUID();
      const lateEpoch1Aborts: string[] = [];
      const state2 = {
        activeTasks: new Map<string, RunningTask>(),
        displacedTasks: new Set<RunningTask>(),
        prepConcurrency: 2,
        preparingTasks: new Map<string, Promise<void>>(),
        preparingTaskEpochs: new Map<string, number>(),
        preparingTaskCounts: new Map<string, number>(),
        latestTaskEpochs: new Map<string, number>(),
        maxConcurrent: 2,
        startedAt: Date.now(),
        tasksProcessed: 0,
        harnessProvider: "claude" as const,
        codexCreditsExhaustedCooldownMs: 0,
        modelWindowBlocks: new Map<string, number>(),
      };

      let paused2!: () => void;
      const reachedPause2 = new Promise<void>((resolve) => {
        paused2 = resolve;
      });
      let release2!: () => void;
      const gate2 = new Promise<void>((resolve) => {
        release2 = resolve;
      });
      let done2!: () => void;
      const settled2 = new Promise<void>((resolve) => {
        done2 = resolve;
      });
      let lateEpoch1Spawned = false;
      let lateEpoch1Outcome: Awaited<ReturnType<typeof spawnAndRegisterTaskAttempt>> | undefined;
      let lateRegisterAccepted: boolean | undefined;

      await dispatchRunnerTaskPrep({
        state: state2,
        locks: createKeyedQueue(),
        apiConfig,
        role: "worker",
        trigger: { type: "task_assigned", taskId: taskId2, task: { claimEpoch: 1 } },
        taskDesc: "attempt 1 paused past completion",
        unconfirmedSessions: new Map(),
        createClaimed: () => ({ taskRunnerSessionId: "runner-session-2-1" }),
        run: async (claimed, start) => {
          paused2();
          await gate2;
          lateEpoch1Outcome = await spawnAndRegisterTaskAttempt({
            state: state2,
            serializeStart: start,
            taskId: taskId2,
            claimEpoch: 1,
            role: "worker",
            spawn: async () => {
              lateEpoch1Spawned = true;
              return {
                ...makeAttempt(claimed.taskRunnerSessionId, 1, lateEpoch1Aborts),
                taskId: taskId2,
              };
            },
          });
          const lateEpoch1: RunningTask = {
            ...makeAttempt(claimed.taskRunnerSessionId, 1, lateEpoch1Aborts),
            taskId: taskId2,
          };
          lateRegisterAccepted = registerActiveTask(state2, lateEpoch1, "worker");
        },
        fail: async () => {},
        settled: () => {
          done2();
        },
      });
      await reachedPause2;

      let done3!: () => void;
      const settled3 = new Promise<void>((resolve) => {
        done3 = resolve;
      });
      const completedEpoch3: RunningTask = {
        ...makeAttempt("runner-session-2-3", 3, []),
        taskId: taskId2,
      };
      await dispatchRunnerTaskPrep({
        state: state2,
        locks: createKeyedQueue(),
        apiConfig,
        role: "worker",
        trigger: { type: "task_assigned", taskId: taskId2, task: { claimEpoch: 3 } },
        taskDesc: "attempt 3 completes before epoch 1 releases",
        unconfirmedSessions: new Map(),
        createClaimed: () => ({ taskRunnerSessionId: "runner-session-2-3" }),
        run: async (_claimed, start) => {
          const outcome = await spawnAndRegisterTaskAttempt({
            state: state2,
            serializeStart: start,
            taskId: taskId2,
            claimEpoch: 3,
            role: "worker",
            spawn: async () => completedEpoch3,
          });
          expect(outcome.kind).toBe("started");
        },
        fail: async () => {},
        settled: () => {
          done3();
        },
      });
      await settled3;

      // Epoch 3 finishes and leaves activeTasks via checkCompletedProcesses before epoch 1 unpauses.
      completedEpoch3.result = { exitCode: 0, isError: false, output: "done" };
      await checkCompletedProcesses(state2, "worker", apiConfig);
      expect(state2.activeTasks.has(taskId2)).toBe(false);
      expect(state2.preparingTaskEpochs.has(taskId2)).toBe(false);

      // Run 2,100 other distinct claims while epoch 1 is still paused: taskId2's epoch must stay pinned.
      const churnLocks = createKeyedQueue();
      for (let i = 0; i < 2_100; i++) {
        const otherId = `other-task-${i}`;
        await dispatchRunnerTaskPrep({
          state: { ...state2, prepConcurrency: 1 },
          locks: churnLocks,
          apiConfig,
          role: "worker",
          trigger: { type: "task_assigned", taskId: otherId, task: { claimEpoch: 1 } },
          taskDesc: otherId,
          unconfirmedSessions: new Map(),
          createClaimed: () => ({ taskRunnerSessionId: `other-sess-${i}` }),
          run: async () => {},
          fail: async () => {},
          settled: () => {},
        });
      }
      expect(state2.latestTaskEpochs.get(taskId2)).toBe(3);
      expect(state2.latestTaskEpochs.size).toBe(1);

      // Now release epoch 1: production startup path and registerActiveTask must reject it.
      release2();
      await settled2;
      expect(lateEpoch1Spawned).toBe(false);
      expect(lateEpoch1Outcome?.kind).toBe("stale");
      expect(lateRegisterAccepted).toBe(false);
      expect(lateEpoch1Aborts).toEqual(["task_reopened"]);
      expect(state2.activeTasks.has(taskId2)).toBe(false);
      expect(state2.latestTaskEpochs.size).toBe(0);

      // Third B1 ordering: epoch 1 is active, epoch 3 queues behind the real startup lock inside
      // `spawnAndRegisterTaskAttempt`, epoch 5 is claimed, then startup lock unlocks. Epoch 3 must
      // never invoke `spawn()` (exercises the real in-lock guard directly).
      const taskId3 = crypto.randomUUID();
      const epoch1LiveAborts: string[] = [];
      const epoch3QueuedAborts: string[] = [];
      const state3 = {
        activeTasks: new Map<string, RunningTask>(),
        displacedTasks: new Set<RunningTask>(),
        prepConcurrency: 2,
        preparingTasks: new Map<string, Promise<void>>(),
        preparingTaskEpochs: new Map<string, number>(),
        preparingTaskCounts: new Map<string, number>(),
        latestTaskEpochs: new Map<string, number>(),
      };
      const epoch1Live: RunningTask = {
        ...makeAttempt("runner-3-1", 1, epoch1LiveAborts),
        taskId: taskId3,
      };
      expect(registerActiveTask(state3, epoch1Live, "worker")).toBe(true);

      const lock3 = createKeyedQueue();
      let lockHeld!: () => void;
      const lockAcquired = new Promise<void>((resolve) => {
        lockHeld = resolve;
      });
      let unlockStart!: () => void;
      const startGate = new Promise<void>((resolve) => {
        unlockStart = resolve;
      });
      const holdStartLock = lock3("provider-start", async () => {
        lockHeld();
        await startGate;
      });
      await lockAcquired;

      let queuedEpoch3Done!: () => void;
      const queuedEpoch3Settled = new Promise<void>((resolve) => {
        queuedEpoch3Done = resolve;
      });
      let epoch3QueuedOnLock!: () => void;
      const epoch3ReachedStartLock = new Promise<void>((resolve) => {
        epoch3QueuedOnLock = resolve;
      });
      let queuedEpoch3Spawned = false;
      let queuedEpoch3Outcome: Awaited<ReturnType<typeof spawnAndRegisterTaskAttempt>> | undefined;
      await dispatchRunnerTaskPrep({
        state: state3,
        locks: lock3,
        apiConfig,
        role: "worker",
        trigger: { type: "task_assigned", taskId: taskId3, task: { claimEpoch: 3 } },
        taskDesc: "epoch 3 queued behind startup lock",
        unconfirmedSessions: new Map(),
        createClaimed: () => ({ taskRunnerSessionId: "runner-3-3" }),
        run: async (_claimed, start) => {
          queuedEpoch3Outcome = await spawnAndRegisterTaskAttempt({
            state: state3,
            serializeStart: (fn) => {
              epoch3QueuedOnLock();
              return start(fn);
            },
            taskId: taskId3,
            claimEpoch: 3,
            role: "worker",
            spawn: async () => {
              queuedEpoch3Spawned = true;
              return {
                ...makeAttempt("runner-3-3", 3, epoch3QueuedAborts),
                taskId: taskId3,
              };
            },
          });
        },
        fail: async () => {},
        settled: () => {
          queuedEpoch3Done();
        },
      });
      // Wait until epoch 3 has passed the pre-lock check and queued behind `serializeStart`.
      await epoch3ReachedStartLock;

      // Claim epoch 5 while epoch 3 is waiting behind the startup lock.
      let epoch5Done!: () => void;
      const epoch5Settled = new Promise<void>((resolve) => {
        epoch5Done = resolve;
      });
      const epoch5Live: RunningTask = {
        ...makeAttempt("runner-3-5", 5, []),
        taskId: taskId3,
      };
      let epoch5Outcome: Awaited<ReturnType<typeof spawnAndRegisterTaskAttempt>> | undefined;
      await dispatchRunnerTaskPrep({
        state: state3,
        locks: lock3,
        apiConfig,
        role: "worker",
        trigger: { type: "task_assigned", taskId: taskId3, task: { claimEpoch: 5 } },
        taskDesc: "epoch 5 supersedes queued epoch 3",
        unconfirmedSessions: new Map(),
        createClaimed: () => ({ taskRunnerSessionId: "runner-3-5" }),
        run: async (_claimed, start) => {
          epoch5Outcome = await spawnAndRegisterTaskAttempt({
            state: state3,
            serializeStart: start,
            taskId: taskId3,
            claimEpoch: 5,
            role: "worker",
            spawn: async () => epoch5Live,
          });
        },
        fail: async () => {},
        settled: () => {
          epoch5Done();
        },
      });

      // Release the startup lock so epoch 3's queued `spawnAndRegisterTaskAttempt` runs first.
      unlockStart();
      await holdStartLock;
      await queuedEpoch3Settled;
      await epoch5Settled;

      expect(queuedEpoch3Spawned).toBe(false);
      expect(queuedEpoch3Outcome?.kind).toBe("stale");
      expect(epoch5Outcome?.kind).toBe("started");
      expect(state3.activeTasks.get(taskId3)).toBe(epoch5Live);
      expect(epoch1LiveAborts).toEqual(["task_reopened"]);
    } finally {
      server.stop(true);
    }
  });

  test("B2: displaced attempt settles through checkCompletedProcesses and saves its cost exactly once", async () => {
    const costPosts: Array<Record<string, unknown>> = [];
    const finishPosts: string[] = [];
    const deleteUrls: string[] = [];

    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (req.method === "POST" && url.pathname === "/api/session-costs") {
          costPosts.push((await req.json()) as Record<string, unknown>);
          return Response.json({ ok: true }, { status: 201 });
        }
        if (req.method === "POST" && url.pathname.endsWith("/finish")) {
          finishPosts.push(url.pathname);
          return Response.json({ ok: true }, { status: 200 });
        }
        if (req.method === "DELETE" && url.pathname.includes("/api/active-sessions/by-task/")) {
          deleteUrls.push(`${url.pathname}${url.search}`);
          return Response.json({ deleted: false }, { status: 200 });
        }
        return Response.json({ ok: true });
      },
    });

    try {
      const taskId = crypto.randomUUID();
      const agentId = crypto.randomUUID();
      const makeTask = (runnerSessionId: string, claimEpoch: number): RunningTask => ({
        taskId,
        claimEpoch,
        runnerSessionId,
        session: {
          sessionId: undefined,
          onEvent: () => {},
          waitForCompletion: async () => ({ exitCode: 0, isError: false }),
          abort: async () => {},
        },
        logFile: "/tmp/test.jsonl",
        startTime: new Date(),
        promise: Promise.resolve({ exitCode: 0, isError: false }),
        result: null,
        triggerType: "task_assigned",
        harnessProvider: "claude",
        hasLocalEnvironment: false,
      });

      const attempt1 = makeTask("runner-session-1", 1);
      const attempt2 = makeTask("runner-session-2", 3);
      const state = {
        activeTasks: new Map<string, RunningTask>(),
        displacedTasks: new Set<RunningTask>(),
        maxConcurrent: 2,
        startedAt: Date.now(),
        tasksProcessed: 0,
        harnessProvider: "claude" as const,
        codexCreditsExhaustedCooldownMs: 0,
        modelWindowBlocks: new Map<string, number>(),
      };

      expect(registerActiveTask(state, attempt1, "worker")).toBe(true);
      expect(registerActiveTask(state, attempt2, "worker")).toBe(true);
      expect(state.activeTasks.get(taskId)).toBe(attempt2);
      expect(state.displacedTasks.has(attempt1)).toBe(true);

      // Displaced attempt 1 settles with cost while retry attempt 2 is still running.
      attempt1.result = {
        exitCode: 1,
        isError: true,
        failureReason: "aborted on reopen",
        cost: {
          sessionId: "sess-attempt-1",
          taskId,
          agentId,
          totalCostUsd: 0.0123,
          inputTokens: 100,
          outputTokens: 50,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          durationMs: 1200,
          numTurns: 1,
          model: "claude-haiku-4-5",
          isError: true,
        },
      };

      const apiConfig = {
        apiUrl: `http://127.0.0.1:${server.port}`,
        apiKey: "test-key",
        agentId,
      };

      // Run checkCompletedProcesses twice: attempt 1's cost must be written exactly once.
      await checkCompletedProcesses(state, "worker", apiConfig);
      await checkCompletedProcesses(state, "worker", apiConfig);

      expect(costPosts).toHaveLength(1);
      expect(costPosts[0]?.sessionId).toBe("sess-attempt-1");
      expect(costPosts[0]?.totalCostUsd).toBe(0.0123);
      expect(finishPosts).toEqual([]);
      expect(deleteUrls).toEqual([
        `/api/active-sessions/by-task/${taskId}?runnerSessionId=runner-session-1`,
      ]);
      expect(state.activeTasks.get(taskId)).toBe(attempt2);
      expect(state.displacedTasks.size).toBe(0);
      expect(state.tasksProcessed).toBe(0);
    } finally {
      server.stop(true);
    }
  });
});
