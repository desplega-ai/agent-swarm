import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import {
  closeDb,
  completeTask,
  createAgent,
  createTaskExtended,
  failTask,
  getChildTasks,
  getDbClient,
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

// await-tasks reads its members and returns or defers; it never suppresses a
// member's Lead follow-up. Races are driven through the hasPendingDeferral read.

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

async function waitMembers(scheduleId: string) {
  return (
    await getDbClient().query<{ taskId: string }>(
      "SELECT taskId FROM deferred_task_wait_members WHERE scheduleId = ?",
      [scheduleId],
    )
  ).map((row) => row.taskId);
}

describe("await-tasks suppresses no Lead follow-up (B1, B2)", () => {
  test("a cancelled call stops without deferring, and the child's follow-up fires", async () => {
    const caller = await activeTask(leadId);
    const child = await activeTask(workerId);
    const abort = new AbortController();
    const held = awaitTasks(
      { taskIds: [child.id], waitSeconds: 2 },
      info(leadId, caller.id),
      abort.signal,
    );
    await Bun.sleep(100);
    abort.abort();
    const outcome = await held;
    expect(outcome.ok).toBe(false);
    expect((await getTaskById(caller.id))?.status).toBe("in_progress");
    expect(await followUpFor(await settle(child, "completed"), "completed")).not.toBeNull();
    expect(await leadFollowUps(child.id)).toHaveLength(1);
  });

  test("members settled before and during the call each keep their follow-up", async () => {
    const caller = await activeTask(leadId);
    const early = await activeTask(workerId);
    const failedEarly = await settle(early, "failed", "early");
    const late = await activeTask(workerId);
    const held = awaitTasks(
      { taskIds: [early.id, late.id], waitSeconds: 10 },
      info(leadId, caller.id),
    );
    await Bun.sleep(100);
    expect(await followUpFor(failedEarly, "failed")).not.toBeNull();
    const failedLate = await settle(late, "failed", "boom");
    const outcome = await held;
    expect(outcome.data?.done).toBe(true);
    expect(await followUpFor(failedLate, "failed")).not.toBeNull();
    expect(await leadFollowUps(early.id)).toHaveLength(1);
    expect(await leadFollowUps(late.id)).toHaveLength(1);
  });
});

describe("await-tasks all mode never returns done with an open member (B7)", () => {
  test("a member reopened while the next one is read keeps the call waiting", async () => {
    const caller = await activeTask(leadId);
    const first = await activeTask(workerId);
    const second = await activeTask(workerId);
    await settle(first, "failed", "first attempt");
    await settle(second, "completed");
    const repo = getStorage().repos.tasks;
    const real = repo.hasPendingDeferral.bind(repo);
    let reopened = false;
    repo.hasPendingDeferral = async (taskId: string) => {
      if (!reopened && taskId === second.id) {
        reopened = true;
        expect((await reopenTask(first.id)).ok).toBe(true);
      }
      return real(taskId);
    };
    try {
      const outcome = await awaitTasks(
        { taskIds: [first.id, second.id], waitSeconds: 0 },
        info(leadId, caller.id),
      );
      expect(reopened).toBe(true);
      expect(outcome.ok).toBe(true);
      expect(outcome.data?.done).toBe(false);
      expect(outcome.data?.deferred).toBe(true);
      expect(await waitMembers(String(outcome.data?.scheduleId))).toEqual([first.id]);
    } finally {
      repo.hasPendingDeferral = real;
    }
  });
});

describe("await-tasks deferral rechecks every member before it commits (B8)", () => {
  /** Run `during` once, inside the deferral transaction, at its duplicate-wait read. */
  async function duringAdmission<T>(during: () => Promise<void>, run: () => Promise<T>) {
    const repo = getStorage().repos.tasks;
    const real = repo.findPendingTaskWaitWatching.bind(repo);
    let ran = false;
    repo.findPendingTaskWaitWatching = async (...args) => {
      if (!ran) {
        ran = true;
        await during();
      }
      return real(...args);
    };
    try {
      const result = await run();
      expect(ran).toBe(true);
      return result;
    } finally {
      repo.findPendingTaskWaitWatching = real;
    }
  }

  test("a failed member reopened during the deferral is watched with the running one", async () => {
    const caller = await activeTask(leadId);
    const first = await activeTask(workerId);
    const second = await activeTask(workerId);
    await settle(first, "failed", "first attempt");
    // Reopen after await-tasks' last read, when the deferral first reads the caller.
    // Outside the transaction: a reopen inside it would roll back with the deferral.
    const repo = getStorage().repos.tasks;
    const real = repo.findTaskById.bind(repo);
    let callerReads = 0;
    let reopened = false;
    repo.findTaskById = async (id: string) => {
      if (id === caller.id && ++callerReads === 2) {
        reopened = (await reopenTask(first.id)).ok;
      }
      return real(id);
    };
    let outcome: Awaited<ReturnType<typeof awaitTasks>>;
    try {
      outcome = await awaitTasks(
        { taskIds: [first.id, second.id], waitSeconds: 0 },
        info(leadId, caller.id),
      );
    } finally {
      repo.findTaskById = real;
    }
    expect(reopened).toBe(true);
    expect(outcome.data?.deferred).toBe(true);
    const members = await waitMembers(String(outcome.data?.scheduleId));
    expect(members.sort()).toEqual([first.id, second.id].sort());
    // Finishing the running member alone must not wake the caller.
    await completeTask(second.id, "second result");
    await reconcileDeferredTaskWaits(second.id);
    expect((await getChildTasks(caller.id)).some((t) => t.taskType === "deferred")).toBe(false);
  });

  test("a call cancelled during the deferral leaves the caller running", async () => {
    const caller = await activeTask(leadId);
    const child = await activeTask(workerId);
    const abort = new AbortController();
    const outcome = await duringAdmission(
      async () => abort.abort(),
      () =>
        awaitTasks({ taskIds: [child.id], waitSeconds: 0 }, info(leadId, caller.id), abort.signal),
    );
    expect(outcome.ok).toBe(false);
    expect(outcome.message).toContain("cancelled");
    expect((await getTaskById(caller.id))?.status).toBe("in_progress");
    const waits = await getDbClient().query<{ id: string }>(
      "SELECT id FROM scheduled_tasks WHERE parentTaskId = ?",
      [caller.id],
    );
    expect(waits).toHaveLength(0);
  });

  test("defer-task cancelled during admission rolls back", async () => {
    const caller = await activeTask(leadId);
    const child = await activeTask(workerId);
    const abort = new AbortController();
    const outcome = await duringAdmission(
      async () => abort.abort(),
      () =>
        runDeferTask(
          {
            taskId: caller.id,
            delayMs: 3_600_000,
            wakeOn: { event: "settled", taskIds: [child.id] },
            summary: "Delegated",
            note: "Review",
          },
          info(leadId, caller.id),
          { signal: abort.signal },
        ),
    );
    expect(outcome.ok).toBe(false);
    expect((await getTaskById(caller.id))?.status).toBe("in_progress");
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
