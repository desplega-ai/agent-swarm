import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { setTaskTransitionListener } from "@desplega/storage";
import {
  acceptTask,
  claimTask,
  closeDb,
  completeTask,
  createAgent,
  createTaskExtended,
  createUser,
  createWorkflow,
  failTask,
  initDb,
  listWorkflowRuns,
  promoteAbandonedDraftTasks,
  rejectTask,
  releaseTask,
  startTask,
} from "../be/db";
import { reopenTask } from "../be/db/tasks/reopen";
import { installTaskTransitionEvents } from "../be/db/tasks/transition-events";
import { supersedeTask } from "../be/db/tasks/write";
import { getStorage } from "../be/storage";

type Transition = { taskId: string; from: string | null; to: string };
const transitions: Transition[] = [];

let agentId: string;

beforeAll(async () => {
  initDb(":memory:");
  agentId = (await createAgent({ name: "worker", isLead: false, status: "idle" })).id;
});

afterAll(() => {
  setTaskTransitionListener(null);
  closeDb();
});

beforeEach(() => {
  transitions.length = 0;
  setTaskTransitionListener((from, row) =>
    transitions.push({ taskId: row.id, from, to: row.status }),
  );
});

const of = (taskId: string) =>
  transitions.filter((t) => t.taskId === taskId).map((t) => `${t.from}->${t.to}`);

describe("task status writes report every transition", () => {
  test("assigned: start, fail, reopen, start, complete", async () => {
    const task = await createTaskExtended("t1", { agentId });
    await startTask(task.id);
    await failTask(task.id, "boom");
    const reopened = await reopenTask(task.id);
    expect(reopened.ok).toBe(true);
    await startTask(task.id);
    await completeTask(task.id, "done");
    expect(of(task.id)).toEqual([
      "pending->in_progress",
      "in_progress->failed",
      "failed->pending",
      "pending->in_progress",
      "in_progress->completed",
    ]);
  });

  test("pool: claim and release", async () => {
    const task = await createTaskExtended("t2", {});
    expect(task.status).toBe("unassigned");
    await claimTask(task.id, agentId);
    await releaseTask(task.id);
    const changes = of(task.id);
    expect(changes[0]).toStartWith("unassigned->");
    expect(changes.at(-1)).toEndWith("->unassigned");
    expect(changes).toHaveLength(2);
  });

  test("offers: accept and reject", async () => {
    const accepted = await createTaskExtended("t3", { offeredTo: agentId });
    const rejected = await createTaskExtended("t4", { offeredTo: agentId });
    await acceptTask(accepted.id, agentId);
    await rejectTask(rejected.id, agentId, "busy");
    expect(of(accepted.id)).toEqual(["offered->pending"]);
    expect(of(rejected.id)).toEqual(["offered->unassigned"]);
  });

  test("supersede and the draft sweep", async () => {
    const task = await createTaskExtended("t5", { agentId });
    await startTask(task.id);
    await supersedeTask(task.id, { reason: "replaced", resumeTaskId: null });
    expect(of(task.id)).toEqual(["pending->in_progress", "in_progress->superseded"]);

    const draft = await createTaskExtended("t6", { status: "draft" });
    await Bun.sleep(5);
    expect(await promoteAbandonedDraftTasks(0)).toBeGreaterThanOrEqual(1);
    expect(of(draft.id)).toEqual(["draft->unassigned"]);
  });

  test("a write that changes no status reports nothing", async () => {
    const task = await createTaskExtended("t7", { agentId });
    await startTask(task.id);
    transitions.length = 0;
    await startTask(task.id);
    await failTask(task.id, "x");
    await failTask(task.id, "again");
    expect(of(task.id)).toEqual(["in_progress->failed"]);
  });

  test("a status write whose log write throws still reports", async () => {
    const task = await createTaskExtended("t8", { agentId });
    const insertLog = spyOn(getStorage().repos.agents, "insertLog").mockImplementation(() => {
      throw new Error("log down");
    });
    try {
      await startTask(task.id);
    } finally {
      insertLog.mockRestore();
    }
    expect(of(task.id)).toEqual(["pending->in_progress"]);
  });

  test("a rolled-back status write is never dispatched", async () => {
    installTaskTransitionEvents();
    const wf = await createWorkflow({
      name: `on-task-${crypto.randomUUID().slice(0, 8)}`,
      definition: {
        nodes: [
          {
            id: "m",
            type: "property-match",
            config: { conditions: [{ field: "trigger.rowId", op: "exists" }] },
          },
        ],
      },
      triggers: [{ type: "event", eventName: "swarm:task.updated" }],
    });
    const task = await createTaskExtended("t9", { agentId });
    await expect(
      getStorage().transaction(async () => {
        await startTask(task.id);
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    await Bun.sleep(200);
    expect(await listWorkflowRuns(wf.id)).toHaveLength(0);
  });
});

describe("swarm:task.updated dispatch", () => {
  test("failed then reopened delivers failed, then pending, to a workflow", async () => {
    installTaskTransitionEvents();
    const wf = await createWorkflow({
      name: `on-task-${crypto.randomUUID().slice(0, 8)}`,
      definition: {
        nodes: [
          {
            id: "m",
            type: "property-match",
            config: { conditions: [{ field: "trigger.rowId", op: "exists" }] },
          },
        ],
      },
      triggers: [
        { type: "event", eventName: "swarm:task.updated", match: { changed: ["status"] } },
      ],
    });
    const task = await createTaskExtended("t10", { agentId });
    await failTask(task.id, "boom");
    expect((await reopenTask(task.id)).ok).toBe(true);
    const deadline = Date.now() + 2000;
    while ((await listWorkflowRuns(wf.id)).length < 2 && Date.now() < deadline) await Bun.sleep(20);
    const runs = (await listWorkflowRuns(wf.id)).filter(
      (run) => (run.triggerData as { rowId: string }).rowId === task.id,
    );
    const seen = runs
      .map((run) => run.triggerData as { before: { status: string }; after: { status: string } })
      .map((p) => `${p.before.status}->${p.after.status}`)
      .sort();
    expect(seen).toEqual(["failed->pending", "pending->failed"]);
    const first = runs[0]!.triggerData as Record<string, unknown>;
    expect(first).toMatchObject({ model: "swarm:task", op: "updated", changed: ["status"] });
    expect((first.after as Record<string, unknown>).agentId).toBe(agentId);
  });

  const statusWorkflow = (createdBy?: string) =>
    createWorkflow({
      name: `on-task-${crypto.randomUUID().slice(0, 8)}`,
      definition: {
        nodes: [
          {
            id: "m",
            type: "property-match",
            config: { conditions: [{ field: "trigger.rowId", op: "exists" }] },
          },
        ],
      },
      triggers: [
        { type: "event", eventName: "swarm:task.updated", match: { changed: ["status"] } },
      ],
      ...(createdBy ? { createdBy } : {}),
    });

  async function runsFor(workflowId: string, taskId: string, expected: number) {
    const deadline = Date.now() + 2000;
    const mine = async () =>
      (await listWorkflowRuns(workflowId)).filter(
        (run) => (run.triggerData as { rowId: string }).rowId === taskId,
      );
    while ((await mine()).length < expected && Date.now() < deadline) await Bun.sleep(20);
    await Bun.sleep(150);
    return mine();
  }

  test("a person's unpinned workflow saved without the save check sees only their own tasks", async () => {
    installTaskTransitionEvents();
    // The first user is bootstrapped as admin, who reads every task: take that slot first.
    await createUser({ name: "admin" });
    const a = await createUser({ name: "person-a" });
    const b = await createUser({ name: "person-b" });
    // Inserted directly, as a seeder, an extension asset or a version restore does: no save check.
    const wf = await statusWorkflow(a.id);
    const theirs = await createTaskExtended("b's task", { agentId, requestedByUserId: b.id });
    const own = await createTaskExtended("a's task", { agentId, requestedByUserId: a.id });
    await startTask(theirs.id);
    await startTask(own.id);
    expect(await runsFor(wf.id, own.id, 1)).toHaveLength(1);
    expect(await runsFor(wf.id, theirs.id, 1)).toHaveLength(0);
  });

  test("a status write with no caller context on a task whose chain holds W skips W", async () => {
    installTaskTransitionEvents();
    const wf = await statusWorkflow();
    const task = await createTaskExtended("t11", { agentId });
    await failTask(task.id, "boom");
    expect(await runsFor(wf.id, task.id, 1)).toHaveLength(1);
    // W's own run reopened the task: the task now carries W in its chain.
    expect((await reopenTask(task.id, { originChain: [`workflow:${wf.id}`] })).ok).toBe(true);
    // Later writes with no request, script token or source task (a sweep): only the row's chain.
    await startTask(task.id);
    await failTask(task.id, "again");
    expect(await runsFor(wf.id, task.id, 2)).toHaveLength(1);
  });
});
