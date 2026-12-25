// request-human-input pauses the asking task (issue 4552): dependents wait, the answer, a timeout or
// a cancellation starts one continuation. A Slack thread gets the question, a paused task cancels, and
// blocking:false, ASK_STOP_RESUME, workflow, script-run, outputSchema and unposted chats keep it on.
import { sql } from "../db";
import { asRecord, asRecords, asString, expect, expectStatus, pollUntil } from "../http";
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
import { claim, findSlackTask, finish, registerLead, ask as slackAsk } from "./slack-helpers";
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
    const leadId = await registerLead(ctx, "ask-lead");
    const configs: string[] = [];

    const connect = async (taskId: string, as = agentId): Promise<Asker> => {
      const conn = await ctx.connectMcp(as, { headers: { "X-Source-Task-ID": taskId } });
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
    const answer = (requestId: string, color = "blue") =>
      ctx.api("POST", `/api/approval-requests/${requestId}/respond`, {
        body: { responses: { color } },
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
      asRecords(
        (await ctx.api("GET", `/cancelled-tasks?taskId=${taskId}`, { agentId })).json,
        "cancelled",
      );
    const setSwitch = async (value: string, scopeId?: string, key = "ASK_STOP_RESUME") => {
      const saved = await ctx.api("PUT", "/api/config", {
        body: { scope: scopeId ? "agent" : "global", scopeId, key, value },
      });
      expectStatus(saved, [200], `set ${key}=${value}`);
      configs.push(asString(asRecord(saved.json).id, "config id"));
    };
    const stop = (taskId: string) => ctx.api("POST", `/api/tasks/${taskId}/cancel`);
    const status = async (taskId: string) => (await readTask(ctx, taskId)).status;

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
      expect((await stoppedSessions(asker.taskId)).length === 1, "its session is stopped");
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

      // A paused task cancels: the question closes, dependents fail, no late continuation.
      const stopped = await running();
      const waiting = await createAssignedTask(ctx, otherId, "after stopped", {
        dependsOn: [stopped.taskId],
      });
      const open1 = (await ask(stopped)).requestId;
      expectStatus(await stop(stopped.taskId), [200], "cancel a paused task");
      expect((await status(waiting)) === "failed", "its dependent settles");
      expect((await answer(open1)).status >= 400, "its question is closed");
      expect(children(ctx, stopped.taskId).length === 0, "no continuation");
      const byTool = await running();
      await ask(byTool);
      open.push(await ctx.connectMcp(leadId));
      await expectToolOk(open.at(-1)!, "cancel-task", { taskId: byTool.taskId });
      expect((await status(byTool.taskId)) === "cancelled", "cancel-task cancels a paused task");
      for (let round = 0; round < 3; round++) {
        const raced = await running();
        const { requestId } = await ask(raced);
        await Promise.all([answer(requestId), stop(raced.taskId)]);
        const cancelled = (await status(raced.taskId)) === "cancelled";
        const rows = children(ctx, raced.taskId);
        expect(rows.length === (cancelled ? 0 : 1), `one outcome: ${JSON.stringify(rows)}`);
        leftovers.push(...rows.map((row) => row.id));
      }

      // Tags are caller input: cancelling closes only the task's own question, not a seeded one.
      const victim = await running();
      const theirs = (await ask(victim)).requestId;
      const forger = await running({ tags: [`ask:${theirs}`] });
      const own = (await ask(forger)).requestId;
      expectStatus(await stop(forger.taskId), [200], "cancel a task with a seeded ask tag");
      expectStatus(await answer(theirs), [200], "the other task's question stays open");
      continuation(victim.taskId);
      expect((await answer(own)).status >= 400, "its own question is closed");

      // A subtask is not a continuation: new dependents are still accepted.
      const boss = await running();
      await createAssignedTask(ctx, otherId, "subtask", { parentTaskId: boss.taskId });
      await ask(boss);
      leftovers.push(await createAssignedTask(ctx, otherId, "after", { dependsOn: [boss.taskId] }));

      // Two questions in a row: the second continuation has both answers, a crash too.
      const brief = `${"Read this carefully. ".repeat(900)}LAST RULE: end with -OVER.`;
      const twice = await running({ task: brief });
      const reply = async (taskId: string, text: string) => {
        const { requestId } = await ask(await connect(taskId));
        await answer(requestId, `${text.repeat(2000)}END-${text}`);
        const next = continuation(taskId);
        await claimTask(ctx, agentId, next);
        return next;
      };
      const second = await reply(await reply(twice.taskId, "uno "), "dos ");
      const crashed = await ctx.api("POST", `/api/tasks/${second}/supersede`, {
        agentId,
        body: { reason: "graceful_shutdown" },
      });
      // Loaded by path: a static import would pull the server sources into e2e:tsc.
      const preambleModule: string = "../../../src/commands/context-preamble";
      const { buildResumeContextPreamble } = await import(preambleModule);
      for (const parent of [second, String(asRecord(crashed.json).resumeTaskId)]) {
        const preamble = await buildResumeContextPreamble(ctx.baseUrl, ctx.apiKey, parent);
        const prompt = `${preamble}${(await readTask(ctx, parent)).task}`;
        for (const part of ["END-uno", "END-dos", brief]) {
          expect(prompt.includes(part), `${part.slice(-20)} is missing after ${parent}`);
        }
      }

      // A script-run step keeps running, so its run does not fail.
      const run = await ctx.api("POST", "/api/script-runs", {
        agentId,
        body: {
          source: `export default async function (a: any, ctx: any) {
  return await ctx.step.agentTask("work", { task: "Ask", agentId: a.agentId });
}`,
          args: { agentId },
        },
      });
      expectStatus(run, [201], "launch the script run");
      const stepOfRun = () =>
        ctx.db.get<{ id: string }>(
          sql`SELECT id FROM agent_tasks WHERE "taskType" = 'script-run-step' AND status = 'pending'`,
        );
      expect(await pollUntil(() => !!stepOfRun(), 15_000), "the script run has a step task");
      const scripted = stepOfRun()!.id;
      leftovers.push(scripted);
      await claimTask(ctx, agentId, scripted);
      await keepsRunning(await connect(scripted), {}, "script-run step");
      // Settle the run: the coverage gate reads script_runs after the suite.
      await finish(ctx, agentId, scripted, { status: "completed", output: "done" });
      const scriptRunId = asString(asRecord(run.json).id, "script run id");
      const runStatus = () =>
        ctx.db.get<{ status: string }>(
          sql`SELECT status FROM script_runs WHERE id = ${scriptRunId}`,
        );
      expect(
        await pollUntil(() => runStatus()?.status === "completed", 30_000),
        `the script run completes: ${runStatus()?.status}`,
      );

      // A chat the server cannot post to keeps the task running and says why.
      const chat = await running({ contextKey: "task:chat-sdk:discord:discord%3Ag%3Ac" });
      const chatAsk = await keepsRunning(chat, {}, "discord");
      expect(chatAsk.text.includes("discord chat"), chatAsk.text);

      // A Slack thread gets the question and reads as waiting, then as done.
      await setSwitch("true", undefined, "SLACK_RENDER_V2");
      const v2On = () =>
        !!ctx.db.get(sql`SELECT 1 FROM slack_render_v2_state WHERE activated_at IS NOT NULL`);
      expect(await pollUntil(v2On, 15_000), "render v2 never activated");
      const message = await slackAsk(ctx, "pick a color");
      const slackTask = String((await findSlackTask(ctx, message.ts)).id);
      await claim(ctx, leadId, slackTask);
      const { requestId } = await ask(await connect(slackTask, leadId));
      const thread = () =>
        ctx.slack
          .messages("general")
          .filter((entry) => entry.thread_ts === message.ts)
          .map((entry) => String(entry.text))
          .join("\n");
      const reads = async (...needles: string[]) =>
        expect(
          await pollUntil(() => needles.every((needle) => thread().includes(needle)), 30_000),
          `thread never read ${needles.join(" + ")}: ${thread()}`,
        );
      await reads(`/approval-requests/${requestId}|`, "🧵 ⏸️ waiting on a person");
      const root = ctx.slack.messages("general").find((entry) => entry.ts === message.ts);
      const names = JSON.stringify(root?.reactions?.map((reaction) => reaction.name));
      expect(names === '["eyes"]', `still unanswered: ${names}`);
      expectStatus(await answer(requestId), [200], "answer from Slack");
      const resumedAsk = continuation(slackTask);
      await claim(ctx, leadId, resumedAsk);
      await finish(ctx, leadId, resumedAsk, { status: "completed", output: "Painted it blue." });
      await reads("Painted it blue.", "done —");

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
      await retireAgent(ctx, leadId);
    }
  },
};
