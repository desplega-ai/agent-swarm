import { insertionOrder, seedOfflineDb, sql } from "../db";
// A crash between an agent-task step's task insert and the step parking leaves
// the step `running` with a live task. Recovery on the next boot must reconnect
// the step to that task, not insert a second one under a new step row.
import { asRecord, expect, pollUntil } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import {
  approvalsForRun,
  createWorkflow,
  outputOf,
  pointLayaAtMock,
  registerWorker,
  respondApproval,
  stepOf,
  triggerWorkflow,
  waitForRun,
  waitForStep,
} from "./workflow-helpers";

type StepRow = { id: string; status: string };

// Reuse the agent-task crash below to interrupt a second run. Let the API
// create the real decision, approval requests and wait before going offline.
async function parkReviewsAndWait(ctx: ScenarioContext) {
  const approvers = { policy: "any" };
  const workflowId = await createWorkflow(ctx, "wf-recover-reviews", {
    nodes: [
      {
        id: "start",
        type: "notify",
        config: { channel: "swarm", template: "start" },
        next: ["manual", "decision", "signal"],
      },
      {
        id: "manual",
        type: "human-in-the-loop",
        config: {
          title: "Continue?",
          questions: [{ id: "go", type: "approval", label: "Continue?" }],
          approvers,
        },
      },
      {
        id: "decision",
        type: "system-one-decision",
        config: {
          provider: "laya",
          state: ctx.nonce,
          questions: { fit: { type: "noul", instructions: "Is this a fit?" } },
          returns: { fit: { type: "noul" } },
          humanReview: { band: { min: 0.5, max: 0.95 }, approvers },
        },
      },
      {
        id: "signal",
        type: "wait",
        config: { mode: "event", eventName: `saved.${ctx.nonce}` },
        next: { event: "after" },
      },
      { id: "after", type: "notify", config: { channel: "swarm", template: "once" } },
    ],
  });
  const { runId } = await triggerWorkflow(ctx, workflowId);
  const manual = await waitForStep(ctx, runId, "manual", "waiting");
  const decision = await waitForStep(ctx, runId, "decision", "waiting");
  const signal = await waitForStep(ctx, runId, "signal", "waiting");
  const cards = await approvalsForRun(ctx, runId);
  const cardFor = (step: Record<string, unknown>) => {
    const card = cards.find((request) => request.workflowRunStepId === step.id);
    expect(card, `missing approval for ${step.nodeId}`);
    return String(card.id);
  };
  return { runId, manual: cardFor(manual), decision: cardFor(decision), signal: signal.id };
}

export const workflowAgentTaskCrashWindow: Scenario = {
  name: "workflow-agent-task-crash-window",
  order: 326,
  async run(ctx) {
    const marker = `crash-window-${ctx.nonce}`;
    const workerId = await registerWorker(ctx, "wf-crash-window");
    const workflowId = await createWorkflow(ctx, "wf-crash-window", {
      nodes: [
        {
          id: "work",
          type: "agent-task",
          config: { template: `Handle ${marker}`, agentId: workerId },
        },
      ],
    });
    const tasksOf = (runId: string) =>
      ctx.db.query<{ id: string }>(
        sql`SELECT id FROM agent_tasks WHERE "workflowRunId" = ${runId}`,
      );
    const stepsOf = (runId: string) =>
      ctx.db.query<StepRow>(
        sql`SELECT id, status FROM workflow_run_steps WHERE "runId" = ${runId} AND "nodeId" = 'work' ORDER BY ${insertionOrder}`,
      );

    // This process dies right after the step inserts its task.
    await ctx.restartSut({ env: { E2E_CRASH_AFTER_WORKFLOW_TASK_INSERT: marker } });
    const restoreProvider = await pointLayaAtMock(ctx);
    const calls = () => ctx.llm.requestsTo("/systemone").length;
    const beforeCalls = calls();
    const saved = await parkReviewsAndWait(ctx);
    expect(calls() === beforeCalls + 1, "one decision before restart");
    const { runId } = await triggerWorkflow(ctx, workflowId, {}, { wait: false });
    const down = await pollUntil(
      async () => {
        try {
          await ctx.api("GET", "/health");
          return false;
        } catch {
          return true;
        }
      },
      30_000,
      100,
    );
    expect(down, "the API did not hit the crash point after the task insert");

    // Control: the crash landed in the window (task inserted, step not parked).
    const before = tasksOf(runId);
    const orphan = stepsOf(runId);
    expect(before.length === 1, `expected 1 task before recovery, got ${before.length}`);
    expect(
      orphan.length === 1 && orphan[0]?.status === "running",
      `expected one running step before recovery, got ${JSON.stringify(orphan)}`,
    );

    ctx.captureStateSurface("workflow-step-statuses");

    // With the API down, rewind only the parking checkpoints. The signal
    // landed after the wait insert and must survive without a second emit.
    await seedOfflineDb(
      ctx.db.engine === "postgres"
        ? { engine: "postgres", url: ctx.sutEnv.DATABASE_URL! }
        : { engine: "sqlite", path: ctx.sutEnv.DATABASE_PATH! },
      [
        sql`UPDATE workflow_runs SET status = 'running' WHERE id = ${saved.runId}`,
        sql`UPDATE workflow_run_steps SET status = 'running' WHERE "runId" = ${saved.runId} AND status = 'waiting'`,
        sql`UPDATE wait_states SET status = 'fired', "firedPayload" = '{"saved":true}', "resolvedAt" = ${new Date().toISOString()} WHERE "workflowRunId" = ${saved.runId}`,
      ],
    );
    await ctx.restartSut();
    try {
      await waitForRun(ctx, saved.runId, "waiting");
      expect(calls() === beforeCalls + 1, "recovery must not buy a second decision");
      expect((await approvalsForRun(ctx, saved.runId)).length === 2, "no duplicate reviews");
      // Both original requests must still be actionable.
      await respondApproval(ctx, saved.manual, { go: { approved: true } });
      await respondApproval(ctx, saved.decision, { $confirm: { approved: true } });
      const finished = await waitForRun(ctx, saved.runId, "completed", 10_000);
      expect(finished.steps.length === 5, "one step per node, including the event successor");
      expect(stepOf(finished, "signal").nextPort === "event", "saved event port");
      expect(asRecord(outputOf(finished, "signal").payload).saved === true, "saved event payload");
      expect(stepOf(finished, "signal").id === saved.signal, "original wait completed");
      expect(stepOf(finished, "after").status === "completed", "event successor ran");
    } finally {
      await restoreProvider();
    }

    const parked = await pollUntil(
      () => stepsOf(runId).some((step) => step.status === "waiting"),
      30_000,
      250,
    );
    expect(parked, `recovery never parked the step: ${JSON.stringify(stepsOf(runId))}`);

    const after = tasksOf(runId);
    expect(
      after.length === 1 && after[0]?.id === before[0]?.id,
      `recovery created a second task: ${JSON.stringify(after.map((t) => t.id))}`,
    );
    const steps = stepsOf(runId);
    expect(
      steps.length === 1 && steps[0]?.id === orphan[0]?.id,
      `recovery started a new step row instead of re-entering the orphan: ${JSON.stringify(steps)}`,
    );

    // The original task settles the run.
    await ctx.startAgent({ agentId: workerId });
    const detail = await waitForRun(ctx, runId, "completed");
    const output = outputOf(detail, "work");
    expect(
      output.taskId === before[0]?.id,
      `step completed on task ${String(output.taskId)}, not the original ${before[0]?.id}`,
    );
  },
};
