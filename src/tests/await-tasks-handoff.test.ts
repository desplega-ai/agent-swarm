import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import {
  closeDb,
  completeTask,
  createAgent,
  createTaskExtended,
  failTask,
  getChildTasks,
  getDbClient,
  getLogsByTaskIdAndEventType,
  getScheduledTaskById,
  getTaskById,
  initDb,
  startTask,
  supersedeTask,
} from "../be/db";
import { reopenTask } from "../be/db/tasks/reopen";
import { getStorage } from "../be/storage";
import {
  reconcileDeferredTaskWaits,
  stopDeferredTaskWaits,
} from "../scheduler/deferred-task-waits";
import { executeSchedule } from "../scheduler/scheduler";
import { createResumeFollowUp, createWorkerTaskFollowUp } from "../tasks/worker-follow-up";
import { awaitTasks } from "../tools/await-tasks";
import { runDeferTask } from "../tools/defer-task";
import type { RequestInfo } from "../tools/utils";
import type { AgentTask } from "../types";

// Deterministic handoffs between an await-tasks call and the Lead follow-ups
// of the tasks it holds: every step below is awaited in order, no sleeps race
// the 500 ms read loop.

let leadId: string;
let workerId: string;

beforeAll(async () => {
  initDb(":memory:");
  leadId = (
    await createAgent({
      name: "Lead",
      isLead: true,
      status: "busy",
      capabilities: [],
      maxTasks: 50,
    })
  ).id;
  workerId = (await createAgent({ name: "Worker", status: "busy", capabilities: [], maxTasks: 50 }))
    .id;
});
afterEach(() => stopDeferredTaskWaits());
afterAll(() => closeDb());

// A person waits on an email thread, so a clean completion still gets a Lead follow-up.
const CONVERSATION_KEY = "task:agentmail:await-handoff";

async function activeTask(agentId: string, options: Parameters<typeof createTaskExtended>[1] = {}) {
  const task = await createTaskExtended("work in progress", {
    agentId,
    contextKey: CONVERSATION_KEY,
    ...options,
  });
  await startTask(task.id);
  return task;
}

function info(agentId: string, sourceTaskId: string): RequestInfo {
  return {
    sessionId: crypto.randomUUID(),
    agentId,
    runtimeInstanceId: undefined,
    sourceTaskId,
    auditSourceTaskId: sourceTaskId,
    contextKey: undefined,
    callOrigin: "mcp",
  };
}

async function settle(task: AgentTask, status: "completed" | "failed", text = "the result") {
  const settled =
    status === "completed" ? await completeTask(task.id, text) : await failTask(task.id, text);
  return settled!;
}

function followUpFor(task: AgentTask, status: "completed" | "failed") {
  return createWorkerTaskFollowUp({
    task,
    status,
    output: status === "completed" ? (task.output ?? undefined) : undefined,
    failureReason: status === "failed" ? (task.failureReason ?? undefined) : undefined,
  });
}

async function leadFollowUps(taskId: string) {
  return (await getChildTasks(taskId)).filter((t) => t.taskType === "follow-up");
}

async function suppressions(taskId: string) {
  return (await getLogsByTaskIdAndEventType(taskId, "task_follow_up_suppressed")).map(
    (log) => (JSON.parse(log.metadata ?? "{}") as { reason?: string }).reason,
  );
}

async function holdStarted(taskId: string) {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    if ((await getLogsByTaskIdAndEventType(taskId, "task_inline_wait_started")).length) return;
    await Bun.sleep(2);
  }
  throw new Error("await-tasks never started its hold");
}

async function waitMembers(scheduleId: string) {
  return (
    await getDbClient().query<{ taskId: string }>(
      "SELECT taskId FROM deferred_task_wait_members WHERE scheduleId = ?",
      [scheduleId],
    )
  ).map((row) => row.taskId);
}

describe("await-tasks: an aborted call recovers what it held (B1)", () => {
  test("disconnect mid-hold, then the child finishes: one Lead follow-up", async () => {
    const caller = await activeTask(leadId);
    const child = await activeTask(workerId);
    const abort = new AbortController();
    const held = awaitTasks(
      { taskIds: [child.id], waitSeconds: 2 },
      info(leadId, caller.id),
      abort.signal,
    );
    await holdStarted(child.id);
    abort.abort();
    // Settled inside the two seconds the old hold would still cover.
    await followUpFor(await settle(child, "completed"), "completed");
    const outcome = await held;
    expect(await leadFollowUps(child.id)).toHaveLength(1);
    expect(outcome.ok).toBe(false);
    expect((await getTaskById(caller.id))?.status).toBe("in_progress");
  });

  test("an all-mode wait aborted after one failure hands that failure to the Lead", async () => {
    const caller = await activeTask(leadId);
    const first = await activeTask(workerId);
    const second = await activeTask(workerId);
    const abort = new AbortController();
    const held = awaitTasks(
      { taskIds: [first.id, second.id], waitSeconds: 2 },
      info(leadId, caller.id),
      abort.signal,
    );
    await holdStarted(second.id);
    // The hold owns this failure while the call can still return it.
    expect(await followUpFor(await settle(first, "failed", "boom"), "failed")).toBeNull();
    expect(await suppressions(first.id)).toEqual(["inline_waiter"]);
    abort.abort();
    const outcome = await held;
    const recovered = await leadFollowUps(first.id);
    expect(recovered).toHaveLength(1);
    expect(outcome.ok).toBe(false);
    expect(recovered[0]?.agentId).toBe(leadId);
    expect(recovered[0]?.task).toContain("boom");
    // The other member was never returned: its own follow-up is untouched.
    await followUpFor(await settle(second, "completed"), "completed");
    expect(await leadFollowUps(second.id)).toHaveLength(1);
    expect(await leadFollowUps(first.id)).toHaveLength(1);
  });
});

describe("await-tasks: a delivered settlement gets no second follow-up (B2)", () => {
  test("failTask during the hold, the reply, then the follow-up: one delivery", async () => {
    const caller = await activeTask(leadId);
    const child = await activeTask(workerId);
    const held = awaitTasks({ taskIds: [child.id], waitSeconds: 10 }, info(leadId, caller.id));
    await holdStarted(child.id);
    const failed = await settle(child, "failed", "boom");
    const outcome = await held;
    expect(outcome.ok).toBe(true);
    expect(outcome.data?.done).toBe(true);
    // The follow-up runs only after the call returned the failure.
    expect(await followUpFor(failed, "failed")).toBeNull();
    expect(await suppressions(child.id)).toEqual(["inline_delivered"]);
    expect(await leadFollowUps(child.id)).toHaveLength(0);
  });

  test("an already settled member returned at once is delivered too", async () => {
    const caller = await activeTask(leadId);
    const child = await activeTask(workerId);
    const failed = await settle(child, "failed", "early");
    const outcome = await awaitTasks({ taskIds: [child.id] }, info(leadId, caller.id));
    expect(outcome.data?.done).toBe(true);
    expect(await followUpFor(failed, "failed")).toBeNull();
    expect(await leadFollowUps(child.id)).toHaveLength(0);
  });

  test("explicit instructions, independent members and reopened attempts keep their follow-ups", async () => {
    const caller2 = await activeTask(leadId);
    const retried = await activeTask(workerId);
    const failedOnce = await settle(retried, "failed", "first attempt");
    const second = await activeTask(workerId);
    const read = await awaitTasks(
      { taskIds: [retried.id, second.id], mode: "any" },
      info(leadId, caller2.id),
    );
    expect(read.data?.done).toBe(true);
    expect(await followUpFor(failedOnce, "failed")).toBeNull();
    // A member the call never returned keeps its follow-up.
    await followUpFor(await settle(second, "completed"), "completed");
    expect(await leadFollowUps(second.id)).toHaveLength(1);
    // A reopened retry is a new settlement.
    const reopened = await reopenTask(retried.id);
    expect(reopened.ok).toBe(true);
    await startTask(retried.id);
    const failedTwice = await settle((await getTaskById(retried.id))!, "failed", "second attempt");
    expect(await followUpFor(failedTwice, "failed")).not.toBeNull();
    expect(await leadFollowUps(retried.id)).toHaveLength(1);

    const caller3 = await activeTask(leadId);
    const instructedNow = await activeTask(workerId, {
      followUpConfig: { onFailed: "Escalate to the requester." },
    });
    const failedInstructed = await settle(instructedNow, "failed", "needs a person");
    expect(
      (await awaitTasks({ taskIds: [instructedNow.id] }, info(leadId, caller3.id))).data?.done,
    ).toBe(true);
    // Explicit instructions always reach the Lead.
    expect(await followUpFor(failedInstructed, "failed")).not.toBeNull();
  });
});

describe("await-tasks: a child timer firing during the read (B3)", () => {
  test.each([
    "before",
    "after",
  ] as const)("the timer fires %s the deferral read: waitSeconds 0 follows the wake-up", async (when) => {
    const caller = await activeTask(leadId);
    const child = await activeTask(workerId);
    const deferred = await runDeferTask(
      {
        taskId: child.id,
        delayMs: 3_600_000,
        summary: "Waiting on CI",
        note: "Read CI and finish",
      },
      info(workerId, child.id),
    );
    expect(deferred.ok).toBe(true);
    const scheduleId = String(deferred.data?.scheduleId);
    const repo = getStorage().repos.tasks;
    const real = repo.hasPendingDeferral.bind(repo);
    let fired = false;
    const fire = async () => {
      fired = true;
      await executeSchedule((await getScheduledTaskById(scheduleId))!);
    };
    repo.hasPendingDeferral = async (taskId: string) => {
      if (fired || taskId !== child.id) return real(taskId);
      if (when === "before") {
        await fire();
        return real(taskId);
      }
      const value = await real(taskId);
      await fire();
      return value;
    };
    try {
      const outcome = await awaitTasks(
        { taskIds: [child.id], waitSeconds: 0 },
        info(leadId, caller.id),
      );
      expect(fired).toBe(true);
      const wake = (await getChildTasks(child.id)).find((t) => t.taskType === "deferred");
      expect(wake).toBeDefined();
      expect(outcome.ok).toBe(true);
      expect(outcome.data?.done).toBe(false);
      expect(outcome.data?.deferred).toBe(true);
      expect(await waitMembers(String(outcome.data?.scheduleId))).toEqual([wake!.id]);
    } finally {
      repo.hasPendingDeferral = real;
    }
  });
});

describe("defer-task on superseded and alias members (B4)", () => {
  async function supersededWithResume() {
    const producer = await activeTask(workerId);
    await supersedeTask(producer.id, { reason: "manual_supersede", resumeTaskId: null });
    const result = await createResumeFollowUp({
      parentId: producer.id,
      reason: "manual_supersede",
    });
    if (result.kind !== "created") throw new Error(`resume not created: ${result.kind}`);
    await startTask(result.task.id);
    return { producer, resume: result.task };
  }

  test.each([
    "settled",
    "task.failed",
  ])("%s on a superseded task whose resume already finished is rejected", async (event) => {
    const { producer, resume } = await supersededWithResume();
    await completeTask(resume.id, "resume result");
    const waiter = await activeTask(leadId);
    const result = await runDeferTask(
      {
        taskId: waiter.id,
        delayMs: 3_600_000,
        wakeOn: { event, taskIds: [producer.id] },
        summary: "Delegated",
        note: "Review",
      },
      info(leadId, waiter.id),
    );
    expect(result.ok).toBe(false);
    expect(result.message).toContain("read its result");
    expect((await getTaskById(waiter.id))?.status).toBe("in_progress");
  });

  test("a running resume is watched directly, and its alias is a duplicate wait", async () => {
    const { producer, resume } = await supersededWithResume();
    const first = await activeTask(leadId);
    const watched = await runDeferTask(
      {
        taskId: first.id,
        delayMs: 3_600_000,
        wakeOn: { event: "settled", taskIds: [producer.id] },
        summary: "Delegated",
        note: "Review",
      },
      info(leadId, first.id),
    );
    expect(watched.ok).toBe(true);
    expect(await waitMembers(String(watched.data?.scheduleId))).toEqual([resume.id]);
    for (const alias of [producer.id, resume.id]) {
      const second = await activeTask(leadId);
      const duplicate = await runDeferTask(
        {
          taskId: second.id,
          delayMs: 3_600_000,
          wakeOn: { event: "settled", taskIds: [alias] },
          summary: "Delegated",
          note: "Review",
        },
        info(leadId, second.id),
      );
      expect(duplicate.ok).toBe(false);
      expect(duplicate.message).toContain("already watches");
    }
  });
});

describe("await-tasks wake brief carries the mode (B5)", () => {
  test("an any-mode wake on the first settlement does not ask to wait for the rest", async () => {
    const caller = await activeTask(leadId);
    const first = await activeTask(workerId);
    const second = await activeTask(workerId);
    const outcome = await awaitTasks(
      { taskIds: [first.id, second.id], mode: "any", waitSeconds: 0 },
      info(leadId, caller.id),
    );
    expect(outcome.data?.deferred).toBe(true);
    await completeTask(first.id, "first result");
    await reconcileDeferredTaskWaits(first.id);
    const wake = (await getChildTasks(caller.id)).find((t) => t.taskType === "deferred");
    expect(wake).toBeDefined();
    expect(wake!.task).toContain("mode any");
    expect(wake!.task).toContain("call await-tasks again only if none of them has settled");
    expect(wake!.task).not.toContain("If one is still running, call await-tasks again");
  });
});
