import { sql } from "../db";
import { asRecord, expect, expectStatus, pollUntil } from "../http";
import type { McpConnection } from "../mcp";
import type { Scenario, ScenarioContext } from "../run";
import {
  callTool,
  cancelQuietly,
  claimTask,
  createAssignedTask,
  expectToolError,
  expectToolOk,
  readTask,
  registerWorker,
  retireAgent,
  type ToolOutcome,
} from "./core-helpers";

// await-tasks: a Lead waiting on delegated children. One call holds up to 25 s and returns the
// results, or defers the caller with a settled wake-up so one wake-up task resumes it. While a call
// holds, a settlement it returns creates no Lead follow-up; a child it did not return keeps its own.
// get-task-details answers the third read of a running task that is not the caller's own with a
// redirect to await-tasks, before the loop guard stops the session.

type Row = { id: string; agentId: string | null; task: string };

function followUps(ctx: ScenarioContext, childId: string): Row[] {
  return ctx.db.query<Row>(
    sql`SELECT id, "agentId", task FROM agent_tasks WHERE "parentTaskId" = ${childId} AND "taskType" = 'follow-up'`,
  );
}

function wakeUps(ctx: ScenarioContext, callerId: string): Row[] {
  return ctx.db.query<Row>(
    sql`SELECT id, "agentId", task FROM agent_tasks WHERE "parentTaskId" = ${callerId} AND "taskType" = 'deferred'`,
  );
}

function suppressions(ctx: ScenarioContext, childId: string): string[] {
  return ctx.db
    .query<{ metadata: string | null }>(
      sql`SELECT metadata FROM agent_log WHERE "taskId" = ${childId} AND "eventType" = 'task_follow_up_suppressed'`,
    )
    .map((row) => String((JSON.parse(row.metadata ?? "{}") as { reason?: string }).reason));
}

function tasks(outcome: ToolOutcome): Record<string, unknown>[] {
  const list = outcome.data.tasks;
  expect(Array.isArray(list), `await-tasks returned no tasks[]: ${outcome.text.slice(0, 300)}`);
  return list as Record<string, unknown>[];
}

class Fixture {
  readonly opened: string[] = [];
  constructor(
    readonly ctx: ScenarioContext,
    readonly leadId: string,
    readonly workerId: string,
  ) {}

  /** A Lead task in progress, and an MCP session bound to it like a harness session. */
  async caller(label: string): Promise<{ id: string; lead: McpConnection }> {
    const id = await createAssignedTask(this.ctx, this.leadId, `Answer ${label} ${this.ctx.nonce}`);
    this.opened.push(id);
    await claimTask(this.ctx, this.leadId, id);
    const lead = await this.ctx.connectMcp(this.leadId, { headers: { "X-Source-Task-Id": id } });
    return { id, lead };
  }

  /** A delegated child in progress. A person waits on its thread, so a clean completion gets a Lead follow-up. */
  async child(callerId: string, label: string): Promise<string> {
    const id = await createAssignedTask(
      this.ctx,
      this.workerId,
      `Child ${label} ${this.ctx.nonce}`,
      { parentTaskId: callerId, contextKey: `task:agentmail:await-${label}-${this.ctx.nonce}` },
    );
    this.opened.push(id);
    await claimTask(this.ctx, this.workerId, id);
    return id;
  }

  /** The worker finishes its child through store-progress, as its harness would. */
  async settle(childId: string, status: "completed" | "failed", text: string): Promise<void> {
    const worker = await this.ctx.connectMcp(this.workerId, {
      headers: { "X-Source-Task-Id": childId },
    });
    try {
      await expectToolOk(worker, "store-progress", {
        taskId: childId,
        status,
        ...(status === "completed" ? { output: text } : { failureReason: text }),
      });
    } finally {
      await worker.close();
    }
  }

  /** Close the session and end the caller and its wake-ups, so the Lead's capacity frees for the next case. */
  async release(callerId: string, lead: McpConnection): Promise<void> {
    await lead.close();
    await cancelQuietly(this.ctx, callerId);
    for (const row of wakeUps(this.ctx, callerId)) await cancelQuietly(this.ctx, row.id);
  }

  async cleanup(): Promise<void> {
    for (const id of this.opened) await cancelQuietly(this.ctx, id);
    for (const id of this.opened) {
      for (const row of [...followUps(this.ctx, id), ...wakeUps(this.ctx, id)]) {
        await cancelQuietly(this.ctx, row.id);
      }
    }
  }
}

/** The child settles during the hold: one call returns it, the caller keeps working, no follow-up. */
async function shortCompletion(f: Fixture): Promise<void> {
  const { id: callerId, lead } = await f.caller("short");
  try {
    const childId = await f.child(callerId, "short");
    const held = callTool(lead, "await-tasks", { taskIds: [childId], waitSeconds: 20 });
    await Bun.sleep(1_000);
    await f.settle(childId, "completed", `result short ${f.ctx.nonce}`);
    const outcome = await held;
    expect(!outcome.isError, `await-tasks failed: ${outcome.text.slice(0, 300)}`);
    expect(
      outcome.data.done === true && outcome.data.deferred === false,
      `await-tasks did not return the result inline: ${outcome.text.slice(0, 300)}`,
    );
    const [member] = tasks(outcome);
    expect(
      member?.taskId === childId &&
        member.status === "completed" &&
        String(member.output).includes(`result short ${f.ctx.nonce}`),
      `await-tasks returned the wrong member: ${JSON.stringify(member)}`,
    );
    expect(Number(outcome.data.waitedSeconds) < 20, "await-tasks held past the settlement");
    expect(
      (await readTask(f.ctx, callerId)).status === "in_progress",
      "An inline result ended the caller's task",
    );
    expect(wakeUps(f.ctx, callerId).length === 0, "An inline result booked a wake-up");
    expect(
      suppressions(f.ctx, childId).includes("inline_waiter"),
      `The child's follow-up was not handed to the waiter: ${JSON.stringify(suppressions(f.ctx, childId))}`,
    );
    expect(followUps(f.ctx, childId).length === 0, "The Lead got a follow-up for a result it read");
  } finally {
    await f.release(callerId, lead);
  }
}

/**
 * Still running at the end of the hold: the caller is deferred on its children and exactly one
 * wake-up resumes it when they settle, a failure included. A second call cannot wait again.
 */
async function timeoutThenOneResume(f: Fixture, outcomeStatus: "completed" | "failed") {
  const { id: callerId, lead } = await f.caller(`timeout-${outcomeStatus}`);
  try {
    const childId = await f.child(callerId, `timeout-${outcomeStatus}`);
    const note = `Publish the notes ${outcomeStatus} ${f.ctx.nonce}`;
    const outcome = await expectToolOk(lead, "await-tasks", {
      taskIds: [childId],
      waitSeconds: 1,
      note,
    });
    expect(
      outcome.data.done === false &&
        outcome.data.deferred === true &&
        typeof outcome.data.scheduleId === "string",
      `await-tasks did not defer on timeout: ${outcome.text.slice(0, 300)}`,
    );
    expect(outcome.text.includes("Stop working on this task now"), "No stop instruction");
    const caller = await readTask(f.ctx, callerId);
    expect(
      caller.status === "completed" && caller.statusKind === "deferred",
      `Caller is ${String(caller.status)}/${String(caller.statusKind)} after the timeout`,
    );
    const members = f.ctx.db.query<{ taskId: string }>(
      sql`SELECT "taskId" FROM deferred_task_wait_members WHERE "scheduleId" = ${String(outcome.data.scheduleId)}`,
    );
    expect(
      members.length === 1 && members[0]?.taskId === childId,
      `The deferral watches ${JSON.stringify(members)}`,
    );
    // The model retries: nothing is dispatched or booked twice.
    await expectToolError(lead, "await-tasks", { taskIds: [childId] }, "is completed");
    expect(
      f.ctx.db.query(sql`SELECT id FROM scheduled_tasks WHERE "parentTaskId" = ${callerId}`)
        .length === 1,
      "A second await-tasks call booked a second wake-up",
    );

    await f.settle(childId, outcomeStatus, `outcome ${outcomeStatus} ${f.ctx.nonce}`);
    const woke = await pollUntil(() => wakeUps(f.ctx, callerId).length > 0, 15_000);
    expect(woke, "The settled child never woke the caller");
    await Bun.sleep(1_500);
    const wakes = wakeUps(f.ctx, callerId);
    expect(wakes.length === 1, `Expected one wake-up, got ${wakes.length}`);
    expect(
      wakes[0]?.agentId === f.leadId &&
        wakes[0].task.includes(note) &&
        wakes[0].task.includes(childId),
      `The wake-up brief lacks the note or the child: ${wakes[0]?.task.slice(0, 300)}`,
    );
    expect(
      suppressions(f.ctx, childId).includes("deferred_wait_woke"),
      "The child's follow-up was not suppressed by the wake-up",
    );
    expect(followUps(f.ctx, childId).length === 0, "The Lead got a follow-up and a wake-up");
  } finally {
    await f.release(callerId, lead);
  }
}

/** A failure during the hold is a result: returned inline with its reason, no follow-up. */
async function failureInline(f: Fixture): Promise<void> {
  const { id: callerId, lead } = await f.caller("failure");
  try {
    const childId = await f.child(callerId, "failure");
    const held = callTool(lead, "await-tasks", { taskIds: [childId], waitSeconds: 20 });
    await Bun.sleep(800);
    await f.settle(childId, "failed", `boom ${f.ctx.nonce}`);
    const outcome = await held;
    expect(!outcome.isError && outcome.data.done === true, "A failed child did not return");
    const [member] = tasks(outcome);
    expect(
      member?.status === "failed" && String(member.failureReason).includes(`boom ${f.ctx.nonce}`),
      `Failure not returned: ${JSON.stringify(member)}`,
    );
    expect(followUps(f.ctx, childId).length === 0, "A failure the waiter read also woke the Lead");
  } finally {
    await f.release(callerId, lead);
  }
}

/**
 * Settle race: the child settles around the end of the hold, where the call switches from
 * reading to deferring. Every timing ends with one delivery: an inline result and no wake-up,
 * or a deferral and exactly one wake-up. Never both, never neither.
 */
async function settleRace(f: Fixture): Promise<void> {
  for (const delayMs of [850, 950, 1_000, 1_050, 1_150]) {
    const { id: callerId, lead } = await f.caller(`race-${delayMs}`);
    try {
      const childId = await f.child(callerId, `race-${delayMs}`);
      const held = callTool(lead, "await-tasks", { taskIds: [childId], waitSeconds: 1 });
      await Bun.sleep(delayMs);
      await f.settle(childId, "completed", `race ${delayMs} ${f.ctx.nonce}`);
      const outcome = await held;
      expect(!outcome.isError, `race ${delayMs}: await-tasks failed: ${outcome.text}`);
      if (outcome.data.deferred === true) {
        expect(
          await pollUntil(() => wakeUps(f.ctx, callerId).length > 0, 15_000),
          `race ${delayMs}: deferred but never woke`,
        );
        await Bun.sleep(1_000);
        expect(wakeUps(f.ctx, callerId).length === 1, `race ${delayMs}: woke more than once`);
      } else {
        expect(outcome.data.done === true, `race ${delayMs}: neither done nor deferred`);
        expect(
          (await readTask(f.ctx, callerId)).status === "in_progress",
          `race ${delayMs}: inline result but the caller ended`,
        );
        await Bun.sleep(1_000);
        expect(wakeUps(f.ctx, callerId).length === 0, `race ${delayMs}: inline and woken`);
      }
      expect(
        followUps(f.ctx, childId).length === 0,
        `race ${delayMs}: the Lead got a follow-up for a result it was handed`,
      );
    } finally {
      await f.release(callerId, lead);
    }
  }
}

/** mode any returns on the first child; the other keeps its own follow-up. */
async function independentFollowUp(f: Fixture): Promise<void> {
  const { id: callerId, lead } = await f.caller("any");
  try {
    const first = await f.child(callerId, "any-first");
    const second = await f.child(callerId, "any-second");
    const held = callTool(lead, "await-tasks", {
      taskIds: [first, second],
      mode: "any",
      waitSeconds: 20,
    });
    await Bun.sleep(800);
    await f.settle(first, "completed", `first ${f.ctx.nonce}`);
    const outcome = await held;
    expect(!outcome.isError && outcome.data.done === true, "mode any did not return");
    const settled = tasks(outcome).filter((member) => member.settled === true);
    expect(
      settled.length === 1 && settled[0]?.taskId === first,
      `mode any returned ${JSON.stringify(settled)}`,
    );
    await f.settle(second, "completed", `second ${f.ctx.nonce}`);
    const followed = await pollUntil(() => followUps(f.ctx, second).length === 1, 15_000);
    expect(followed, "The child the waiter did not return lost its follow-up");
    expect(
      followUps(f.ctx, second)[0]?.agentId === f.leadId,
      "The follow-up went to another Lead; the suppression checks above read the wrong agent",
    );
    expect(followUps(f.ctx, first).length === 0, "The returned child also got a follow-up");
  } finally {
    await f.release(callerId, lead);
  }
}

function inlineWaitLogs(ctx: ScenarioContext, childId: string, eventType: string): number {
  return ctx.db.query(
    sql`SELECT id FROM agent_log WHERE "taskId" = ${childId} AND "eventType" = ${eventType}`,
  ).length;
}

/**
 * The Lead's session drops mid-hold: the server cancels the call, which ends its hold, so the
 * child's result reaches the Lead as its follow-up instead of a reply nobody reads.
 */
async function disconnectMidHold(f: Fixture): Promise<void> {
  const { id: callerId, lead } = await f.caller("disconnect");
  try {
    const childId = await f.child(callerId, "disconnect");
    const held = callTool(lead, "await-tasks", { taskIds: [childId], waitSeconds: 20 }).catch(
      (err: unknown) => err,
    );
    expect(
      await pollUntil(() => inlineWaitLogs(f.ctx, childId, "task_inline_wait_started") > 0, 5_000),
      "await-tasks never held the child",
    );
    await lead.close();
    await held;
    expect(
      await pollUntil(() => inlineWaitLogs(f.ctx, childId, "task_inline_wait_ended") > 0, 5_000),
      "The dropped call kept holding the child",
    );
    await f.settle(childId, "completed", `after disconnect ${f.ctx.nonce}`);
    expect(
      await pollUntil(() => followUps(f.ctx, childId).length === 1, 15_000),
      "The result of a dropped call never reached the Lead",
    );
    expect(
      followUps(f.ctx, childId)[0]?.agentId === f.leadId,
      "The recovered follow-up went to another agent",
    );
    expect(wakeUps(f.ctx, callerId).length === 0, "A dropped call booked a wake-up");
    expect(
      (await readTask(f.ctx, callerId)).status === "in_progress",
      "A dropped call ended the caller's task",
    );
  } finally {
    await f.release(callerId, lead);
  }
}

/** A child that deferred itself has not settled: the caller waits for its wake-up's result. */
async function deferredChildIsFollowed(f: Fixture): Promise<void> {
  const { id: callerId, lead } = await f.caller("deferred-child");
  try {
    const childId = await f.child(callerId, "deferred-child");
    const worker = await f.ctx.connectMcp(f.workerId, {
      headers: { "X-Source-Task-Id": childId },
    });
    let childSchedule = "";
    try {
      const deferred = await expectToolOk(worker, "defer-task", {
        taskId: childId,
        delayMs: 3_600_000,
        summary: "Waiting on CI",
        note: "Read CI and finish",
      });
      childSchedule = String(deferred.data.scheduleId);
    } finally {
      await worker.close();
    }
    const outcome = await expectToolOk(lead, "await-tasks", { taskIds: [childId], waitSeconds: 1 });
    expect(
      outcome.data.deferred === true,
      `A deferred child read as settled: ${outcome.text.slice(0, 300)}`,
    );
    // The child's wake-up fires; the caller's wait moves to it and wakes only on its result.
    const run = await f.ctx.api("POST", `/api/schedules/${childSchedule}/run`);
    expectStatus(run, [200], "run the child's deferral now");
    const childWake = await pollUntil(() => wakeUps(f.ctx, childId).length === 1, 15_000);
    expect(childWake, "The child's deferral never created its wake-up");
    const continuation = wakeUps(f.ctx, childId)[0]!.id;
    f.opened.push(continuation);
    await Bun.sleep(1_000);
    expect(wakeUps(f.ctx, callerId).length === 0, "The caller woke on the child's deferral");
    await claimTask(f.ctx, f.workerId, continuation);
    await f.settle(continuation, "completed", `final ${f.ctx.nonce}`);
    expect(
      await pollUntil(() => wakeUps(f.ctx, callerId).length === 1, 15_000),
      "The continuation's result never woke the caller",
    );
  } finally {
    await f.release(callerId, lead);
  }
}

/** Reading a running child over and over gets a redirect before the loop guard; other reads do not. */
async function pollingRedirect(f: Fixture): Promise<void> {
  const { id: callerId, lead } = await f.caller("redirect");
  try {
    const childId = await f.child(callerId, "redirect");
    const reads: string[] = [];
    for (let i = 0; i < 3; i++) {
      reads.push((await expectToolOk(lead, "get-task-details", { taskId: childId })).text);
    }
    expect(
      !reads[0]!.includes("STOP POLLING") && !reads[1]!.includes("STOP POLLING"),
      "The first reads of a running child were redirected",
    );
    expect(
      reads[2]!.includes("STOP POLLING") && reads[2]!.includes("await-tasks"),
      `The third read was not redirected: ${reads[2]!.slice(0, 300)}`,
    );
    // The worker reading its own running task is ordinary inspection.
    const worker = await f.ctx.connectMcp(f.workerId, {
      headers: { "X-Source-Task-Id": childId },
    });
    try {
      for (let i = 0; i < 4; i++) {
        const own = await expectToolOk(worker, "get-task-details", { taskId: childId });
        expect(!own.text.includes("STOP POLLING"), "A worker reading its own task was redirected");
      }
    } finally {
      await worker.close();
    }
    await f.settle(childId, "completed", `redirect ${f.ctx.nonce}`);
    const settled = await expectToolOk(lead, "get-task-details", { taskId: childId });
    expect(!settled.text.includes("STOP POLLING"), "A settled task read was redirected");
  } finally {
    await f.release(callerId, lead);
  }
}

export const coreAwaitTasks: Scenario = {
  name: "core-await-tasks",
  order: 232,
  async run(ctx) {
    // registerLead's name prefix, so this Lead is the one follow-ups route to; room for the cases.
    const response = await ctx.api("POST", "/api/agents", {
      body: { name: `00-core-lead-await-tasks-${ctx.nonce}`, isLead: true, maxTasks: 10 },
    });
    expectStatus(response, [201], "register the awaiting Lead");
    const leadId = String(asRecord(response.json).id);
    const workerId = await registerWorker(ctx, "await-child", { maxTasks: 20 });
    const f = new Fixture(ctx, leadId, workerId);
    try {
      await independentFollowUp(f);
      await shortCompletion(f);
      await timeoutThenOneResume(f, "completed");
      await timeoutThenOneResume(f, "failed");
      await failureInline(f);
      await settleRace(f);
      await disconnectMidHold(f);
      await deferredChildIsFollowed(f);
      await pollingRedirect(f);
    } finally {
      await f.cleanup();
      await retireAgent(ctx, leadId);
      await retireAgent(ctx, workerId);
    }
  },
};
