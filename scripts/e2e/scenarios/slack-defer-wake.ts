import { asRecord, expect, expectStatus, pollUntil } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import { callTool, expectToolOk } from "./platformb-helpers";
import {
  announceLiveView,
  ask,
  createChildTask,
  enableSlackRenderV2Only,
  expectNoChannelWakeTime,
  findSlackTask,
  finish,
  overlappingChecks,
  registerLead,
  registerWorker,
  settleWorkerFollowUp,
  slackAbsenceWindowMs,
  slackPace,
  waitForEyes,
  waitForOutcome,
  waitForOutcomeAbsence,
  waitForReaction,
} from "./slack-helpers";

/**
 * `/api/poll` hands out one task per call, in the pool's own order, so poll
 * until the one we want is ours.
 */
async function claimTask(ctx: ScenarioContext, agentId: string, taskId: string): Promise<void> {
  let last: Record<string, unknown> = {};
  const claimed = await pollUntil(async () => {
    const response = await ctx.api("GET", `/api/tasks/${taskId}`);
    expectStatus(response, [200], `read task ${taskId} while claiming it`);
    last = asRecord(response.json);
    if (last.status === "in_progress") return true;
    expectStatus(
      await ctx.api("GET", "/api/poll", { agentId }),
      [200],
      `agent ${agentId} polls for ${taskId}`,
    );
    return false;
  }, 15_000);
  expect(
    claimed,
    `Task ${taskId} did not reach in_progress for ${agentId} within 15 seconds ` +
      `(status ${String(last.status)}, agentId ${String(last.agentId)})`,
  );
}

async function findTask(
  ctx: ScenarioContext,
  agentId: string,
  match: (row: Record<string, unknown>) => boolean,
  what: string,
): Promise<Record<string, unknown>> {
  let task: Record<string, unknown> | undefined;
  const found = await pollUntil(async () => {
    const response = await ctx.api("GET", `/api/tasks?agentId=${agentId}&fields=full&limit=50`);
    expectStatus(response, [200], `list tasks for ${agentId} while finding ${what}`);
    const tasks = asRecord(response.json).tasks;
    expect(Array.isArray(tasks), `Task list for ${agentId} has no tasks array`);
    task = tasks.map(asRecord).find(match);
    return task !== undefined;
  }, 15_000);
  expect(found && task, `No ${what} within 15 seconds`);
  return task;
}

function threadMessagesOf(ctx: ScenarioContext, threadTs: string) {
  return ctx.slack.messages("general").filter((entry) => entry.thread_ts === threadTs);
}

/** The thread-tree status message: the bot message whose text opens with 🧵. */
async function waitForTreeHeader(
  ctx: ScenarioContext,
  threadTs: string,
  header: string,
): Promise<string> {
  let text = "";
  const found = await pollUntil(() => {
    const tree = threadMessagesOf(ctx, threadTs).find((entry) =>
      String(entry.text ?? "").startsWith("🧵"),
    );
    text = String(tree?.text ?? "");
    return text.startsWith(header);
  }, 15_000);
  expect(found, `Thread tree never read "${header}" within 15 seconds; last: ${text}`);
  return text;
}

function reactionNames(ctx: ScenarioContext, ts: string): string[] {
  const message = ctx.slack.messages("general").find((entry) => entry.ts === ts);
  return (message?.reactions ?? []).map((reaction) => reaction.name);
}

/**
 * The event-based deferral, end to end on v2: a lead defers on a delegated
 * child (`wakeOn`) and the thread gets no card and no wake-up time; the child
 * settles, the wake-up task answers, and its card is the first and only
 * message carrying the answer.
 *
 * While parked, the ask keeps 👀 rather than ✅; once resolved it reads done.
 */
async function deferOnChildAndWake(ctx: ScenarioContext): Promise<void> {
  await registerLead(ctx, "e2e-lead-defer-wake");
  const workerName = "Researcher";
  const workerId = await registerWorker(ctx, workerName);

  await announceLiveView(ctx, "/c/general");
  const message = await ask(ctx, "ship the release notes once the staging deploy is verified");
  ctx.markThread("defer-wake-v2", "C0GENERAL0", message.ts);
  await announceLiveView(ctx, `/c/C0GENERAL0/t/${message.ts}`);
  await waitForEyes(ctx, message.ts);
  const task = await findSlackTask(ctx, message.ts);
  const taskId = String(task.id);
  const leadId = String(task.agentId);
  await claimTask(ctx, leadId, taskId);
  await slackPace("eyes");

  const childId = await createChildTask(
    ctx,
    taskId,
    workerId,
    "Verify the staging deploy is healthy",
  );
  await claimTask(ctx, workerId, childId);

  const pendingWork = `Publish the release notes ${ctx.nonce}`;
  const mcp = await ctx.connectMcp(leadId);
  try {
    const result = await mcp.callTool("defer-task", {
      taskId,
      delayMs: 86_400_000,
      wakeOn: { event: "settled", taskId: childId },
      summary: "Asked Researcher to verify staging before publishing.",
      note: `Pending: ${pendingWork}`,
    });
    expect(!result.isError, `defer-task failed: ${JSON.stringify(result)}`);
  } finally {
    await mcp.close();
  }

  // Positive control: the stored card keeps its ceiling time for the API and the UI.
  const stored = await ctx.api("GET", `/api/tasks/${taskId}`);
  expectStatus(stored, [200], "read deferred task");
  const storedOutput = String(asRecord(stored.json).output);
  const deferredUntil = String(asRecord(stored.json).deferredUntil);
  expect(
    storedOutput.startsWith(`Waiting on ${workerName} — or `) &&
      storedOutput.endsWith(" at the latest"),
    `Stored output must keep the event card with its ceiling, got: ${JSON.stringify(storedOutput)}`,
  );

  // Slack posts no deferral card and no wake-up time.
  await waitForOutcomeAbsence(ctx, message.ts, `Waiting on ${workerName}`);
  expectNoChannelWakeTime(ctx, message.ts, "v2 event-based", deferredUntil);
  // Parked is not answered: no ✅ on the ask. (The tree reads "🔄 working"
  // here, since Researcher is still running; slack-defer-eta-v2 covers the
  // "⏳ waiting" header of a thread with nothing else running.)
  const parkedReactions = reactionNames(ctx, message.ts);
  expect(
    parkedReactions.includes("eyes") && !parkedReactions.includes("white_check_mark"),
    `A parked ask must keep 👀 and not read ✅; reactions: ${parkedReactions.join(", ")}`,
  );
  await slackPace("waiting-on");
  await slackPace();

  // The child settles: the wait fires and books the wake-up for the lead.
  await finish(ctx, workerId, childId, {
    status: "completed",
    output: "Staging is healthy: 0 errors in the last 15 minutes.",
  });
  const wake = await findTask(
    ctx,
    leadId,
    (row) => row.parentTaskId === taskId && row.taskType === "deferred",
    `wake-up task for ${taskId}`,
  );
  const wakeId = String(wake.id);
  // The child's settlement woke the lead's wait, so the engine books no
  // separate review follow-up: the wake-up task is where the lead reviews it.
  const listed = await ctx.api("GET", `/api/tasks?agentId=${leadId}&fields=full&limit=50`);
  expectStatus(listed, [200], `list tasks for ${leadId} while checking for a follow-up`);
  const duplicate = (asRecord(listed.json).tasks as unknown[])
    .map(asRecord)
    .find((row) => row.parentTaskId === childId && row.taskType === "follow-up");
  expect(
    duplicate === undefined,
    `A settlement that wakes the waiter must not also book a follow-up; got ${String(duplicate?.id)}`,
  );
  await claimTask(ctx, leadId, wakeId);
  await slackPace("wake-running");

  const answer = `Release notes published after staging checked out ${ctx.nonce}`;
  await finish(ctx, leadId, wakeId, { status: "completed", output: answer });
  const card = await waitForOutcome(ctx, message.ts, answer);
  expect(card.bot_id === ctx.slack.bot.botId, "The wake-up's card must come from the bot");
  expect(JSON.stringify(card).includes("✅"), "The wake-up's card does not read as done");

  const threadMessages = () => threadMessagesOf(ctx, message.ts);
  const answerCardsNow = () =>
    threadMessages().filter((entry) => JSON.stringify(entry).includes(answer));
  const { during, settled } = overlappingChecks();
  // The answer lands once. Give a duplicate card the window a render tick needs.
  const answeredOnce = async () => {
    await pollUntil(() => answerCardsNow().length > 1, 10_000);
    const answerCards = answerCardsNow();
    expect(
      answerCards.length === 1,
      `The wake-up answer landed ${answerCards.length} times in the thread`,
    );
  };
  during(answeredOnce());
  // Resolved: the ask is answered, so it and the tree now read done.
  await waitForReaction(ctx, message.ts, "white_check_mark");
  const tree = await waitForTreeHeader(ctx, message.ts, "🧵 ✅ done");
  expect(!tree.includes("⏳"), `Resolved thread tree still shows a waiting line: ${tree}`);
  const thread = JSON.stringify(threadMessages());
  expect(!thread.includes(pendingWork), "v2 Slack thread leaked the agent's internal handoff note");
  expect(!thread.includes("/schedules/"), "v2 Slack thread leaked the defer schedule link");
  // A worker's CI self-check wake stays internal, but still reaches the lead.
  for (const status of ["completed", "failed"] as const) {
    const created = await ctx.api("POST", "/api/tasks", {
      body: {
        task: "Check CI at the expected head",
        agentId: workerId,
        routingReason: "human_pinned",
        parentTaskId: childId,
        source: "schedule",
        taskType: "deferred",
      },
    });
    expectStatus(created, [201], `create worker deferred ${status} wake`);
    const workerWakeId = String(asRecord(created.json).id);
    await claimTask(ctx, workerId, workerWakeId);
    const result = `CI self-check ${status} ${ctx.nonce}`;
    await finish(ctx, workerId, workerWakeId, {
      status,
      ...(status === "failed" ? { failureReason: result } : { output: result }),
    });
    await settleWorkerFollowUp(ctx, leadId, workerWakeId);
    const staysInternal = async () => {
      const leaked = await pollUntil(
        () =>
          threadMessagesOf(ctx, message.ts).some(
            (entry) =>
              !String(entry.text ?? "").startsWith("🧵") && JSON.stringify(entry).includes(result),
          ),
        10_000,
      );
      expect(!leaked, `Worker deferred ${status} wake posted an outcome card`);
    };
    during(staysInternal());
  }
  await settled();
  await slackPace("resolved");
}

// After slack-defer-eta-v2 (135): v2 on, delegation still off, which is prod.
export const slackDeferWakeV2: Scenario = {
  name: "slack-defer-wake-v2",
  order: 137,
  groups: ["visuals-v2"],
  async run(ctx) {
    await enableSlackRenderV2Only(ctx);
    await deferOnChildAndWake(ctx);
  },
};

/**
 * The wake-up answers with `slack-reply` instead of in its output: the
 * deferral posted no card and the wake-up posts none above the reply, so the
 * thread keeps the person's ask, the tree and the one reply.
 */
async function deferThenReplyFromWake(ctx: ScenarioContext): Promise<void> {
  await registerLead(ctx, `e2e-lead-defer-reply-${ctx.nonce}`);
  const workerName = "Reviewer";
  const workerId = await registerWorker(ctx, workerName);
  // Bob, not Alice: Alice's per-minute allowance is shared with the other visuals scenarios.
  const message = await ctx.slack.postMessage({
    channel: "general",
    user: "bob",
    text: `<@${ctx.slack.bot.userId}> merge the docs fix once the review is in`,
  });
  ctx.markThread("defer-wake-reply-v2", "C0GENERAL0", message.ts);
  await waitForEyes(ctx, message.ts);
  const task = await findSlackTask(ctx, message.ts);
  const taskId = String(task.id);
  const leadId = String(task.agentId);
  await claimTask(ctx, leadId, taskId);

  const childId = await createChildTask(ctx, taskId, workerId, "Review the docs fix");
  await claimTask(ctx, workerId, childId);
  const mcp = await ctx.connectMcp(leadId);
  try {
    const result = await mcp.callTool("defer-task", {
      taskId,
      delayMs: 86_400_000,
      wakeOn: { event: "settled", taskId: childId },
      summary: "Asked Reviewer to review the docs fix.",
      note: "Merge once the review is approved.",
    });
    expect(!result.isError, `defer-task failed: ${JSON.stringify(result)}`);
    await waitForOutcomeAbsence(ctx, message.ts, `Waiting on ${workerName}`);
    await slackPace("waiting-on");

    await finish(ctx, workerId, childId, { status: "completed", output: "Approved." });
    const wake = await findTask(
      ctx,
      leadId,
      (row) => row.parentTaskId === taskId && row.taskType === "deferred",
      `wake-up task for ${taskId}`,
    );
    const wakeId = String(wake.id);
    await claimTask(ctx, leadId, wakeId);
    const answer = `Reviewer approved, so the docs fix is merged ${ctx.nonce}`;
    expectToolOk(
      await callTool(mcp, "slack-reply", { taskId: wakeId, message: answer }),
      "slack-reply from the wake-up",
    );
    await finish(ctx, leadId, wakeId, { status: "completed", output: "Replied in the thread." });

    await waitForReaction(ctx, message.ts, "white_check_mark");
    await waitForTreeHeader(ctx, message.ts, "🧵 ✅ done");
    // The tree is the one bot message that may say "completed".
    const texts = () =>
      threadMessagesOf(ctx, message.ts)
        .map((entry) => String(entry.text ?? ""))
        .filter((text) => !text.startsWith("🧵"));
    // A late card would land within a few render ticks.
    await pollUntil(
      () => texts().some((text) => text.includes("completed")),
      slackAbsenceWindowMs(ctx),
    );
    const final = texts();
    expect(!final.some((text) => text.startsWith("⏳")), `A waiting card is left: ${final}`);
    expect(
      !final.some((text) => text.includes("completed") || text.includes("Replied in the thread.")),
      `A completed card posted after the reply: ${JSON.stringify(final)}`,
    );
    expect(
      final.filter((text) => text.includes(answer)).length === 1,
      `The reply should be in the thread once: ${JSON.stringify(final)}`,
    );
  } finally {
    await mcp.close();
  }
  await slackPace("resolved");
}

export const slackDeferWakeReplyV2: Scenario = {
  name: "slack-defer-wake-reply-v2",
  order: 137.5,
  groups: ["visuals-v2"],
  async run(ctx) {
    await enableSlackRenderV2Only(ctx);
    await deferThenReplyFromWake(ctx);
  },
};
