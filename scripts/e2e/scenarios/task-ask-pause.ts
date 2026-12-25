// request-human-input pauses the asking task (issue 4552): dependents wait, the answer, a
// timeout or a cancellation starts one continuation, the paused task takes no more writes,
// and blocking:false, ASK_STOP_RESUME and workflow or outputSchema tasks keep it running.
import { sql } from "../db";
import { asRecord, asString, expect, expectStatus, pollUntil } from "../http";
import type { McpConnection } from "../mcp";
import type { Scenario, ScenarioContext } from "../run";
import {
  cancelQuietly,
  claimTask,
  createAssignedTask,
  expectToolError,
  expectToolOk,
  readTask,
  registerWorker,
  retireAgent,
} from "./core-helpers";
import { createWorkflow, triggerWorkflow } from "./workflow-helpers";

const PAUSED = "Your task is now paused, waiting on a person.";
const QUESTIONS = [{ id: "color", type: "text", label: "Which color?" }];

type Asker = { taskId: string; conn: McpConnection };

const children = (ctx: ScenarioContext, taskId: string) =>
  ctx.db.query<{ id: string; taskType: string }>(
    sql`SELECT id, "taskType" FROM agent_tasks WHERE "parentTaskId" = ${taskId}`,
  );

export const taskAskPause: Scenario = {
  name: "task-ask-pause",
  order: 234,
  async run(ctx) {
    const agentId = await registerWorker(ctx, "ask", { maxTasks: 20 });
    const otherId = await registerWorker(ctx, "ask-dependent", { maxTasks: 4 });
    const open: McpConnection[] = [];
    const leftovers: string[] = [];
    const configs: string[] = [];

    const connect = async (taskId: string): Promise<Asker> => {
      const conn = await ctx.connectMcp(agentId, { headers: { "X-Source-Task-ID": taskId } });
      open.push(conn);
      return { taskId, conn };
    };
    const running = async (extra: Record<string, unknown> = {}) => {
      const taskId = await createAssignedTask(ctx, agentId, `ask ${crypto.randomUUID()}`, extra);
      leftovers.push(taskId);
      await claimTask(ctx, agentId, taskId);
      return await connect(taskId);
    };
    const ask = async (asker: Asker, extra: Record<string, unknown> = {}) => {
      const outcome = await expectToolOk(asker.conn, "request-human-input", {
        title: "Color",
        questions: QUESTIONS,
        ...extra,
      });
      return {
        requestId: asString(outcome.data.requestId, "request id"),
        taskPaused: outcome.data.taskPaused,
        text: outcome.text,
      };
    };
    const answer = (requestId: string) =>
      ctx.api("POST", `/api/approval-requests/${requestId}/respond`, {
        body: { responses: { color: "blue" } },
      });
    const continuation = (taskId: string) => {
      const rows = children(ctx, taskId);
      expect(
        rows.length === 1 && rows[0]?.taskType === "resume",
        `one continuation: ${JSON.stringify(rows)}`,
      );
      leftovers.push(rows[0]!.id);
      return rows[0]!.id;
    };
    const keepsRunning = async (asker: Asker, extra: Record<string, unknown>, why: string) => {
      const asked = await ask(asker, extra);
      expect((await readTask(ctx, asker.taskId)).status === "in_progress", `${why}: still running`);
      expect(!asked.text.includes(PAUSED), `${why}: no pause marker in ${asked.text}`);
      return asked;
    };
    const stoppedSessions = async (taskId: string) =>
      asRecord((await ctx.api("GET", `/cancelled-tasks?taskId=${taskId}`, { agentId })).json)
        .cancelled;
    const setSwitch = async (value: string, scopeId?: string) => {
      const saved = await ctx.api("PUT", "/api/config", {
        body: {
          scope: scopeId ? "agent" : "global",
          scopeId,
          key: "ASK_STOP_RESUME",
          value,
        },
      });
      expectStatus(saved, [200], `set ASK_STOP_RESUME=${value}`);
      configs.push(asString(asRecord(saved.json).id, "config id"));
    };

    try {
      // Default: the task pauses, and its dependents wait for the continuation.
      const asker = await running();
      const dependent = async () => {
        const id = await createAssignedTask(ctx, otherId, `dependent ${crypto.randomUUID()}`, {
          dependsOn: [asker.taskId],
        });
        leftovers.push(id);
        return id;
      };
      const before = await dependent();
      const asked = await ask(asker);
      const during = await dependent();
      const paused = await readTask(ctx, asker.taskId);
      expect(
        asked.taskPaused === true &&
          asked.text.includes(PAUSED) &&
          paused.status === "superseded" &&
          paused.statusKind === "awaiting_human" &&
          String(paused.output).includes(`/approval-requests/${asked.requestId}`),
        `asking pauses the task: ${JSON.stringify([paused.status, paused.statusKind, asked.text])}`,
      );
      expect(
        JSON.stringify(await stoppedSessions(asker.taskId)) !== "[]",
        "its session is stopped",
      );
      await expectToolError(
        asker.conn,
        "request-human-input",
        { title: "Again", questions: QUESTIONS },
        "can no longer call",
      );
      const overwrite = { taskId: asker.taskId, status: "completed", output: "over", force: true };
      await expectToolError(asker.conn, "store-progress", overwrite, "paused waiting on a person");
      const poll = await ctx.api("GET", "/api/poll", { agentId: otherId });
      expect(!asRecord(poll.json).trigger, `no dependent starts while open: ${poll.text}`);

      expectStatus(await answer(asked.requestId), [200], "answer");
      const next = continuation(asker.taskId);
      for (const id of [before, during]) {
        const dependsOn = JSON.stringify((await readTask(ctx, id)).dependsOn);
        expect(dependsOn === JSON.stringify([next]), `dependent moved to ${next}: ${dependsOn}`);
      }
      await expectToolError(asker.conn, "store-progress", overwrite, next);
      const resumed = await claimTask(ctx, agentId, next);
      expect(String(resumed.task).includes("blue"), `the answer is in ${String(resumed.task)}`);
      expectStatus(
        await ctx.api("POST", `/api/tasks/${next}/finish`, {
          agentId,
          body: { status: "completed", output: "done" },
        }),
        [200],
        "finish the continuation",
      );
      await claimTask(ctx, otherId, before);

      // A timeout and a cancellation each start one too.
      const timed = await running();
      await ask(timed, { timeoutSeconds: 1 });
      const timedOut = await pollUntil(async () => {
        expectStatus(await ctx.api("POST", "/api/heartbeat/sweep"), [200], "sweep");
        return children(ctx, timed.taskId).length > 0;
      }, 15_000);
      expect(timedOut, "the timeout never started a continuation");
      continuation(timed.taskId);

      const cancel = (requestId: string) =>
        ctx.api("POST", `/api/approval-requests/${requestId}/cancel`, { body: { reason: "moot" } });
      const dropped = await running();
      expectStatus(await cancel((await ask(dropped)).requestId), [200], "cancel");
      continuation(dropped.taskId);

      // Racing answer and cancel: still one.
      for (let round = 0; round < 3; round++) {
        const raced = await running();
        const { requestId } = await ask(raced);
        await Promise.all([answer(requestId), cancel(requestId)]);
        continuation(raced.taskId);
      }

      // What keeps the task running.
      await keepsRunning(await running(), { blocking: false }, "blocking:false");
      const typed = await running({ outputSchema: { type: "object" } });
      const typedAsk = await keepsRunning(typed, {}, "outputSchema");
      expect(typedAsk.text.includes("still running"), typedAsk.text);

      const workflowId = await createWorkflow(ctx, "ask-step", {
        nodes: [{ id: "work", type: "agent-task", config: { template: "Ask", agentId } }],
      });
      const { runId } = await triggerWorkflow(ctx, workflowId, {}, { wait: false });
      const stepTask = () =>
        ctx.db.get<{ id: string }>(
          sql`SELECT id FROM agent_tasks WHERE "workflowRunId" = ${runId}`,
        );
      expect(await pollUntil(() => !!stepTask(), 15_000), "the workflow step has a task");
      const stepId = stepTask()!.id;
      leftovers.push(stepId);
      await claimTask(ctx, agentId, stepId);
      const stepAsk = await keepsRunning(await connect(stepId), {}, "workflow step");
      expect(stepAsk.text.includes("still running"), stepAsk.text);

      // Off globally, on again for one agent; off for one agent.
      await setSwitch("false");
      const off = await running();
      const offAsk = await keepsRunning(off, {}, "switched off");
      expect(!offAsk.text.includes("still running"), `off reads as before: ${offAsk.text}`);
      expectStatus(await answer(offAsk.requestId), [200], "answer with the switch off");
      expect(
        children(ctx, off.taskId)
          .map((row) => row.taskType)
          .join() === "hitl-follow-up",
        "off: the answer creates a follow-up beside the running task",
      );
      leftovers.push(...children(ctx, off.taskId).map((row) => row.id));
      await setSwitch("true", agentId);
      expect((await ask(await running())).taskPaused === true, "the agent row wins over global");
      await setSwitch("false", agentId);
      await setSwitch("true");
      await keepsRunning(await running(), {}, "off for this agent");
    } finally {
      for (const id of new Set(configs)) await ctx.api("DELETE", `/api/config/${id}`);
      for (const conn of open) await conn.close();
      for (const id of leftovers) await cancelQuietly(ctx, id);
      await retireAgent(ctx, agentId);
      await retireAgent(ctx, otherId);
    }
  },
};
