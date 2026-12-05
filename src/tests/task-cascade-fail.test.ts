import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { unlinkSync } from "node:fs";
import {
  backfillSupersedeTaskResumeTaskId,
  cancelTask,
  cascadeFailDependents,
  closeDb,
  completeTask,
  createAgent,
  createTaskExtended,
  failTask,
  getDbClient,
  getDependentTasks,
  getTaskById,
  initDb,
  startTask,
  supersedeTask,
} from "../be/db";
import { validateTaskDependencies } from "../be/db/tasks/dependencies";

const TEST_DB_PATH = "./test-task-cascade-fail.sqlite";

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
    // ignore
  }
});

describe("getDependentTasks", () => {
  test("finds tasks that depend on a given parent", async () => {
    const agent = await createAgent({
      name: "dep-lookup-worker-1",
      isLead: false,
      status: "idle",
      capabilities: [],
    });

    const parent = await createTaskExtended("Parent task", { agentId: agent.id });
    const child = await createTaskExtended("Child task", {
      agentId: agent.id,
      dependsOn: [parent.id],
    });

    const deps = await getDependentTasks(parent.id, { includeTerminal: true });
    expect(deps.length).toBeGreaterThanOrEqual(1);
    expect(deps.some((d) => d.id === child.id)).toBe(true);
  });

  test("filters out terminal tasks by default", async () => {
    const agent = await createAgent({
      name: "dep-lookup-worker-2",
      isLead: false,
      status: "idle",
      capabilities: [],
    });

    const parent = await createTaskExtended("Parent task 2", { agentId: agent.id });
    const child1 = await createTaskExtended("Child completed", {
      agentId: agent.id,
      dependsOn: [parent.id],
    });
    const child2 = await createTaskExtended("Child pending", {
      agentId: agent.id,
      dependsOn: [parent.id],
    });

    await startTask(child1.id);
    await completeTask(child1.id, "done");

    const nonTerminalDeps = await getDependentTasks(parent.id);
    expect(nonTerminalDeps.some((d) => d.id === child1.id)).toBe(false);
    expect(nonTerminalDeps.some((d) => d.id === child2.id)).toBe(true);

    const allDeps = await getDependentTasks(parent.id, { includeTerminal: true });
    expect(allDeps.some((d) => d.id === child1.id)).toBe(true);
    expect(allDeps.some((d) => d.id === child2.id)).toBe(true);
  });

  test("returns empty array when no dependents exist", async () => {
    const agent = await createAgent({
      name: "dep-lookup-worker-3",
      isLead: false,
      status: "idle",
      capabilities: [],
    });

    const task = await createTaskExtended("Lonely task", { agentId: agent.id });
    const deps = await getDependentTasks(task.id);
    expect(deps).toEqual([]);
  });
});

describe("cascadeFailDependents", () => {
  test("single-level cascade: failing parent fails its dependent", async () => {
    const agent = await createAgent({
      name: "cascade-worker-1",
      isLead: false,
      status: "idle",
      capabilities: [],
    });

    const parent = await createTaskExtended("Parent A", { agentId: agent.id });
    const child = await createTaskExtended("Child of A", {
      agentId: agent.id,
      dependsOn: [parent.id],
    });

    await startTask(parent.id);
    await failTask(parent.id, "parent failed");

    const childAfter = await getTaskById(child.id);
    expect(childAfter!.status).toBe("failed");
    expect(childAfter!.statusKind).toBe("cascade");
    expect(childAfter!.failureReason).toContain("Blocked dependency");
    expect(childAfter!.failureReason).toContain("was failed");
  });

  test("multi-level recursive cascade: A→B→C all fail", async () => {
    const agent = await createAgent({
      name: "cascade-worker-2",
      isLead: false,
      status: "idle",
      capabilities: [],
    });

    const taskA = await createTaskExtended("Task A (root)", { agentId: agent.id });
    const taskB = await createTaskExtended("Task B (depends on A)", {
      agentId: agent.id,
      dependsOn: [taskA.id],
    });
    const taskC = await createTaskExtended("Task C (depends on B)", {
      agentId: agent.id,
      dependsOn: [taskB.id],
    });

    await startTask(taskA.id);
    await failTask(taskA.id, "root failure");

    const bAfter = await getTaskById(taskB.id);
    expect(bAfter!.status).toBe("failed");
    expect(bAfter!.failureReason).toContain("Blocked dependency");

    const cAfter = await getTaskById(taskC.id);
    expect(cAfter!.status).toBe("failed");
    expect(cAfter!.failureReason).toContain("Blocked dependency");
  });

  test("cycle-safety: A↔B does not infinite-loop", async () => {
    const agent = await createAgent({
      name: "cascade-worker-3",
      isLead: false,
      status: "idle",
      capabilities: [],
    });

    // Create tasks with a dependency cycle: A depends on B, B depends on A
    const taskA = await createTaskExtended("Cycle A", { agentId: agent.id });
    const taskB = await createTaskExtended("Cycle B", {
      agentId: agent.id,
      dependsOn: [taskA.id],
    });
    // Manually update taskA to depend on taskB (creating a cycle)
    await getDbClient().run("UPDATE agent_tasks SET dependsOn = ? WHERE id = ?", [
      JSON.stringify([taskB.id]),
      taskA.id,
    ]);

    // Creation-time validation rejects both self-dependencies and transitive cycles.
    await expect(validateTaskDependencies(taskA.id, [taskA.id])).rejects.toThrow(
      "cannot depend on itself",
    );
    await expect(
      createTaskExtended("Cycle C", { agentId: agent.id, dependsOn: [taskA.id] }),
    ).rejects.toThrow("Dependency cycle detected");

    // This should not infinite-loop — the visited set protects us
    await startTask(taskA.id);
    const results = await cascadeFailDependents(taskA.id, "failed");

    // taskB should be cascade-failed
    const bAfter = await getTaskById(taskB.id);
    expect(bAfter!.status).toBe("failed");

    // results should include taskB but NOT loop infinitely
    expect(results.length).toBeGreaterThanOrEqual(1);
    expect(results.some((r) => r.taskId === taskB.id)).toBe(true);
  });

  test("already-completed dependent is left untouched", async () => {
    const agent = await createAgent({
      name: "cascade-worker-4",
      isLead: false,
      status: "idle",
      capabilities: [],
    });

    const parent = await createTaskExtended("Parent D", { agentId: agent.id });
    const child = await createTaskExtended("Child D (completed)", {
      agentId: agent.id,
      dependsOn: [parent.id],
    });

    await startTask(child.id);
    await completeTask(child.id, "finished before parent failed");

    await startTask(parent.id);
    await failTask(parent.id, "parent failed late");

    const childAfter = await getTaskById(child.id);
    expect(childAfter!.status).toBe("completed");
    expect(childAfter!.output).toBe("finished before parent failed");
  });

  test("cancelTask cascades to dependents", async () => {
    const agent = await createAgent({
      name: "cascade-worker-5",
      isLead: false,
      status: "idle",
      capabilities: [],
    });

    const parent = await createTaskExtended("Parent cancel", { agentId: agent.id });
    const child = await createTaskExtended("Child of cancelled", {
      agentId: agent.id,
      dependsOn: [parent.id],
    });

    await cancelTask(parent.id, "no longer needed");

    const childAfter = await getTaskById(child.id);
    expect(childAfter!.status).toBe("failed");
    expect(childAfter!.failureReason).toContain("was cancelled");
  });

  test("supersedeTask with a resume id re-points never-started dependents", async () => {
    const agent = await createAgent({
      name: "cascade-worker-6",
      isLead: false,
      status: "idle",
      capabilities: [],
    });

    const parent = await createTaskExtended("Parent supersede", { agentId: agent.id });
    const other = await createTaskExtended("Other dependency", { agentId: agent.id });
    const child = await createTaskExtended("Child of superseded", {
      agentId: agent.id,
      dependsOn: [parent.id, other.id],
    });
    const resume = await createTaskExtended("Resume of parent", { agentId: agent.id });

    await startTask(parent.id);
    await supersedeTask(parent.id, { reason: "context limit", resumeTaskId: resume.id });

    const childAfter = await getTaskById(child.id);
    expect(childAfter!.status).toBe("pending");
    expect(childAfter!.dependsOn).toEqual([resume.id, other.id]);

    const log = await getDbClient().get<{ oldValue: string; newValue: string; metadata: string }>(
      "SELECT oldValue, newValue, metadata FROM agent_log WHERE taskId = ? AND eventType = 'task_dependency_repointed'",
      [child.id],
    );
    expect(log?.oldValue).toBe(parent.id);
    expect(log?.newValue).toBe(resume.id);
    expect(JSON.parse(log!.metadata).reason).toBe("supersede_resume");
  });

  test("supersedeTask without a resume id defers dependents until the backfill", async () => {
    const agent = await createAgent({
      name: "cascade-worker-6b",
      isLead: false,
      status: "idle",
      capabilities: [],
    });

    const parent = await createTaskExtended("Parent supersede late resume", { agentId: agent.id });
    const child = await createTaskExtended("Child of late-resumed", {
      agentId: agent.id,
      dependsOn: [parent.id],
    });

    await startTask(parent.id);
    await supersedeTask(parent.id, { reason: "graceful_shutdown", resumeTaskId: null });

    // The window between supersede and resume creation must not fail it.
    expect((await getTaskById(child.id))!.status).toBe("pending");

    const resume = await createTaskExtended("Late resume", { agentId: agent.id });
    await backfillSupersedeTaskResumeTaskId(parent.id, resume.id);

    const childAfter = await getTaskById(child.id);
    expect(childAfter!.status).toBe("pending");
    expect(childAfter!.dependsOn).toEqual([resume.id]);
  });

  test("supersede settle does not rewrite a dependent that already started", async () => {
    const agent = await createAgent({
      name: "cascade-worker-6c",
      isLead: false,
      status: "idle",
      capabilities: [],
    });

    const parent = await createTaskExtended("Parent supersede started dep", {
      agentId: agent.id,
    });
    const child = await createTaskExtended("Started child", {
      agentId: agent.id,
      dependsOn: [parent.id],
    });
    const resume = await createTaskExtended("Resume for started dep", { agentId: agent.id });

    await startTask(parent.id);
    await startTask(child.id);
    await supersedeTask(parent.id, { reason: "context limit", resumeTaskId: resume.id });

    const childAfter = await getTaskById(child.id);
    expect(childAfter!.dependsOn).toEqual([parent.id]);
    expect(childAfter!.status).toBe("failed");
    expect(childAfter!.failureReason).toContain("was superseded");
  });

  test("concurrent settlements of a shared dependent keep both replacements", async () => {
    const agent = await createAgent({
      name: "cascade-worker-6d",
      isLead: false,
      status: "idle",
      capabilities: [],
    });

    const a = await createTaskExtended("Shared parent A", { agentId: agent.id });
    const b = await createTaskExtended("Shared parent B", { agentId: agent.id });
    const child = await createTaskExtended("Depends on A and B", {
      agentId: agent.id,
      dependsOn: [a.id, b.id],
    });
    const ra = await createTaskExtended("Resume of A", { agentId: agent.id });
    const rb = await createTaskExtended("Resume of B", { agentId: agent.id });

    for (const parent of [a, b]) {
      await startTask(parent.id);
      await supersedeTask(parent.id, { reason: "crash_recovery", resumeTaskId: null });
    }
    await Promise.all([
      backfillSupersedeTaskResumeTaskId(a.id, ra.id),
      backfillSupersedeTaskResumeTaskId(b.id, rb.id),
    ]);

    const childAfter = await getTaskById(child.id);
    expect(childAfter!.status).toBe("pending");
    expect(childAfter!.dependsOn).toEqual([ra.id, rb.id]);
  });

  // A dependent's status changes right after any read the settlement makes.
  // An accept out of `offered` is still never-started and must be re-pointed;
  // the claim-into-in_progress guard is covered by the started-dependent test.
  for (const moveTo of ["reviewing", "pending"] as const) {
    test(`settlement racing offered -> ${moveTo} still re-points the dependent`, async () => {
      const agent = await createAgent({
        name: `cascade-worker-6e-${moveTo}`,
        isLead: false,
        status: "idle",
        capabilities: [],
      });

      const parent = await createTaskExtended("Parent of offered dep", { agentId: agent.id });
      const child = await createTaskExtended("Offered child", {
        agentId: agent.id,
        dependsOn: [parent.id],
      });
      const resume = await createTaskExtended("Resume for offered dep", { agentId: agent.id });
      const client = getDbClient();
      await client.run("UPDATE agent_tasks SET status = 'offered' WHERE id = ?", [child.id]);
      await startTask(parent.id);
      await supersedeTask(parent.id, { reason: "crash_recovery", resumeTaskId: null });

      const query = client.query.bind(client);
      let raced = false;
      client.query = (async (sql: string, params?: unknown[]) => {
        const rows = (await query(sql, params as never)) as { id?: string; status?: string }[];
        if (!raced && rows.some((r) => r.id === child.id && r.status === "offered")) {
          raced = true;
          await client.run("UPDATE agent_tasks SET status = ? WHERE id = ?", [moveTo, child.id]);
        }
        return rows;
      }) as typeof client.query;
      try {
        await backfillSupersedeTaskResumeTaskId(parent.id, resume.id);
      } finally {
        client.query = query;
      }
      // No read to race (single-statement settlement): the accept lands after.
      if (!raced) {
        await client.run("UPDATE agent_tasks SET status = ? WHERE id = ?", [moveTo, child.id]);
      }

      const childAfter = await getTaskById(child.id);
      expect(childAfter!.status).toBe(moveTo);
      expect(childAfter!.dependsOn).toEqual([resume.id]);
    });
  }

  test("wide fan-out: multiple dependents all cascade-failed", async () => {
    const agent = await createAgent({
      name: "cascade-worker-7",
      isLead: false,
      status: "idle",
      capabilities: [],
    });

    const parent = await createTaskExtended("Parent wide", { agentId: agent.id });
    const children = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        createTaskExtended(`Child ${i}`, {
          agentId: agent.id,
          dependsOn: [parent.id],
        }),
      ),
    );

    await startTask(parent.id);
    await failTask(parent.id, "parent gone");

    for (const child of children) {
      const after = await getTaskById(child.id);
      expect(after!.status).toBe("failed");
      expect(after!.failureReason).toContain("Blocked dependency");
    }
  });

  test("diamond dependency: C depends on both A and B, only A fails", async () => {
    const agent = await createAgent({
      name: "cascade-worker-8",
      isLead: false,
      status: "idle",
      capabilities: [],
    });

    const taskA = await createTaskExtended("Diamond A", { agentId: agent.id });
    const taskB = await createTaskExtended("Diamond B", { agentId: agent.id });
    const taskC = await createTaskExtended("Diamond C (depends on A and B)", {
      agentId: agent.id,
      dependsOn: [taskA.id, taskB.id],
    });

    await startTask(taskA.id);
    await failTask(taskA.id, "A failed");

    // C should be cascade-failed because one of its dependencies failed
    const cAfter = await getTaskById(taskC.id);
    expect(cAfter!.status).toBe("failed");
    expect(cAfter!.failureReason).toContain("Blocked dependency");
  });
});
