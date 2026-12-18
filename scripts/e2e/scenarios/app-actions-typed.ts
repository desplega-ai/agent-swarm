import { sql } from "../db";
import {
  type ApiResponse,
  asRecord,
  asRecords,
  asString,
  expect,
  expectStatus,
  pollUntil,
} from "../http";
import type { Scenario, ScenarioContext } from "../run";
import { claimTask, createAssignedTask, readTask } from "./core-helpers";
import {
  callToolErr,
  callToolOk,
  expectRunOk,
  registerAgent,
  runScript,
  structured,
  toolText,
  upsertScript,
  withMcp,
} from "./script-helpers";

// The `close_issue` action script: closes the issue row it is handed.
const CLOSE_ISSUE = `export default async function (args: any, ctx: any) {
  await ctx.swarm.app_row_patch({ appId: args.app.id, model: "issue", rowId: args.issue, values: { status: "closed" } });
  return { closed: args.issue };
}`;

// The `loop` action script: calls its own action, which the origin guard refuses.
const LOOP = `export default async function (args: any, ctx: any) {
  try {
    const res = await ctx.swarm.app_actionRun({ appId: args.app.id, action: "loop", input: {} });
    return { refused: JSON.stringify(res) };
  } catch (err: any) {
    return { refused: String(err?.message ?? err) };
  }
}`;

// A script that runs an app action through the flat SDK key, as its owner.
const CALL_CLOSE = `export default async function (args: any, ctx: any) {
  const res = await ctx.swarm.app_actionRun({ appId: args.appId, action: "close_issue", input: { issue: args.rowId, reason: "stale for a month" } });
  return { data: res?.data ?? res, app: typeof ctx.swarm.app, actionRun: typeof ctx.swarm.app.actionRun };
}`;

// A script that runs a built-in task action. A refusal comes back as \`success: false\`.
const TASK_ACTION = `export default async function (args: any, ctx: any) {
  const res = await ctx.swarm.task_actionRun({ action: args.action, input: args.input });
  const data = res?.data ?? res;
  return { ok: data?.success !== false, data };
}`;

function issuesOf(response: ApiResponse): string {
  return asRecords(response.json, "issues")
    .map((issue) => `${String(issue.path)}: ${String(issue.message)}`)
    .join("; ");
}

async function workflowRuns(ctx: ScenarioContext, workflowId: string) {
  const listed = await ctx.api("GET", `/api/workflows/${workflowId}/runs`);
  expectStatus(listed, [200], "list workflow runs");
  return asRecords(listed.json, "runs");
}

/** Wait for `count` settled runs, then a grace in which no further run may start. */
async function settledRuns(ctx: ScenarioContext, workflowId: string, count: number) {
  let runs: Record<string, unknown>[] = [];
  const settled = await pollUntil(async () => {
    runs = await workflowRuns(ctx, workflowId);
    return runs.length >= count && runs.every((run) => run.status !== "running");
  }, 30_000);
  expect(settled, `workflow ${workflowId} never reached ${count} settled run(s)`);
  await Bun.sleep(1500); // absence window: a looping second hop would start within it
  return workflowRuns(ctx, workflowId);
}

/**
 * Typed app actions and the built-in task actions. `params` and `validate` refuse bad input
 * before anything runs; scripts run actions through `ctx.swarm.app_actionRun` and
 * `ctx.swarm.task_actionRun` as their owner; the origin chain stops an action that calls
 * itself and a workflow whose action (or reopen) would start it again.
 */
export const appActionsTyped: Scenario = {
  name: "app-actions-typed",
  order: 558.45,
  async run(ctx) {
    const owner = await registerAgent(ctx, "actions-owner");
    const other = await registerAgent(ctx, "actions-other");
    // Polls for the tasks it fails; holds no other work so each poll dispatches the one meant.
    const runner = await registerAgent(ctx, "actions-runner");

    const close = await upsertScript(ctx, owner, {
      name: `e2e_close_issue_${ctx.nonce}`,
      source: CLOSE_ISSUE,
    });
    const loop = await upsertScript(ctx, owner, { name: `e2e_loop_${ctx.nonce}`, source: LOOP });
    const callCloseName = `e2e_call_close_${ctx.nonce}`;
    await upsertScript(ctx, owner, { name: callCloseName, source: CALL_CLOSE });
    const taskActionName = `e2e_task_action_${ctx.nonce}`;
    await upsertScript(ctx, owner, { name: taskActionName, source: TASK_ACTION });
    await upsertScript(ctx, other, { name: taskActionName, source: TASK_ACTION });

    const created = await ctx.api("POST", "/api/apps", {
      body: {
        name: `Triage ${ctx.nonce}`,
        definition: {
          models: { issue: { columns: { title: { kind: "string" }, status: { kind: "string" } } } },
          actions: {
            close_issue: {
              kind: "script",
              scriptId: close.id,
              params: {
                issue: { kind: "ref", to: "issue", required: true },
                reason: { kind: "string", required: true },
              },
              validate: "(payload) => payload.input.reason.length >= 5",
            },
            note: {
              kind: "task",
              prompt: "Note it.",
              params: {
                priority: { kind: "enum", enum: ["low", "high"], required: true },
                about: { kind: "ref", to: "swarm:task" },
              },
              validate: { "caller.kind": "operator" },
            },
            loop: { kind: "script", scriptId: loop.id },
          },
          pages: { main: { root: "root", elements: { root: { type: "Container", props: {} } } } },
          defaultPage: "main",
        },
      },
    });
    expectStatus(created, [200, 201], "create the triage app");
    const appId = asString(asRecord(asRecord(created.json).app).id, "app id");

    // A param ref to a model the app does not have, and a validate that does not compile, are refused at save.
    const saveBad = (actions: Record<string, unknown>) =>
      ctx.api("POST", "/api/apps", {
        body: {
          name: `Bad action ${ctx.nonce}`,
          definition: {
            models: { issue: { columns: { title: { kind: "string" } } } },
            actions,
            pages: { main: { root: "root", elements: { root: { type: "Container", props: {} } } } },
            defaultPage: "main",
          },
        },
      });
    const badRef = await saveBad({
      a: { kind: "task", prompt: "x", params: { p: { kind: "ref", to: "missing" } } },
    });
    expectStatus(badRef, [400], "save an action param ref to an unknown model");
    expect(badRef.text.includes("unknown model"), `bad ref refusal: ${badRef.text.slice(0, 300)}`);
    const badValidate = await saveBad({
      b: { kind: "task", prompt: "x", validate: "(payload) => {" },
    });
    expectStatus(badValidate, [400], "save a validate source that does not compile");
    expect(
      badValidate.text.includes("actions.b.validate"),
      `bad validate refusal: ${badValidate.text.slice(0, 300)}`,
    );

    const row = await ctx.api("POST", `/api/apps/${appId}/models/issue/rows`, {
      body: { values: { title: `issue ${ctx.nonce}`, status: "open" } },
    });
    expectStatus(row, [201], "create an issue");
    const rowId = asString(asRecord(asRecord(row.json).row).id, "row id");
    const readRow = async () => {
      const got = await ctx.api("GET", `/api/apps/${appId}/models/issue/rows/${rowId}`);
      expectStatus(got, [200], "read the issue");
      return asRecord(asRecord(got.json).row);
    };

    // ── params and validate refuse bad input with 400 and run nothing ───────────────────
    const runAction = (name: string, input: Record<string, unknown>) =>
      ctx.api("POST", `/api/apps/${appId}/actions/${name}`, { body: { input } });
    const refusals: Array<[string, Record<string, unknown>, string]> = [
      ["missing required", {}, "input.issue: required"],
      ["wrong kind", { issue: 5, reason: "stale for a month" }, "input.issue: must be a ref"],
      ["dangling ref", { issue: "no-such-row", reason: "stale for a month" }, 'no "issue" row'],
      [
        "unknown key",
        { issue: rowId, reason: "stale for a month", x: 1 },
        "input.x: unknown param",
      ],
      ["failing validate", { issue: rowId, reason: "no" }, "validate:"],
    ];
    for (const [label, input, needle] of refusals) {
      const refused = await runAction("close_issue", input);
      expectStatus(refused, [400], `close_issue with ${label}`);
      expect(asRecord(refused.json).error === "invalid action input", `${label}: ${refused.text}`);
      expect(
        issuesOf(refused).includes(needle),
        `${label}: expected "${needle}" in ${issuesOf(refused)}`,
      );
    }
    const closeRuns = () =>
      ctx.db.query<{ id: string }>(
        sql`SELECT id FROM script_runs WHERE "scriptName" = ${`e2e_close_issue_${ctx.nonce}`}`,
      ).length;
    expect(closeRuns() === 0, "a refused action recorded a script run");
    expect((await readRow()).status === "open", "a refused action changed the row");

    const otherTask = await createAssignedTask(ctx, other, `note target ${ctx.nonce}`);
    const enumRefused = await runAction("note", { priority: "urgent" });
    expectStatus(enumRefused, [400], "note with a value outside the enum");
    expect(issuesOf(enumRefused).includes("must be one of low, high"), issuesOf(enumRefused));
    const taskRefRefused = await runAction("note", { priority: "low", about: crypto.randomUUID() });
    expect(issuesOf(taskRefRefused).includes("no task with id"), issuesOf(taskRefRefused));
    const noted = await runAction("note", { priority: "low", about: otherTask });
    expectStatus(noted, [200], "note with valid input as the operator");
    const notedTask = asString(asRecord(noted.json).taskId, "note task id");

    await withMcp(ctx, owner, async (connection) => {
      // validate sees the caller: an agent is not the operator.
      const agentNote = await callToolErr(connection, "app-action-run", {
        appId,
        action: "note",
        input: { priority: "low" },
      });
      expect(toolText(agentNote).includes("invalid action input"), toolText(agentNote));
      // Built-in names are not app action names.
      await callToolErr(connection, "app-action-run", {
        appId,
        action: "swarm:task.cancel",
        input: { task: notedTask },
      });
    });

    for (const id of [otherTask, notedTask]) {
      expectStatus(
        await ctx.api("POST", `/api/tasks/${id}/cancel`),
        [200],
        "cancel a leftover task",
      );
    }

    // ── scripts run app actions as their owner through the flat SDK key ──────────────────
    const viaScript = await runScript(ctx, owner, {
      name: callCloseName,
      args: { appId, rowId },
    });
    expectRunOk(viaScript, "script calling app_actionRun");
    const scriptResult = asRecord(viaScript.result);
    expect(scriptResult.app === "function", `typeof ctx.swarm.app: ${String(scriptResult.app)}`);
    expect(
      scriptResult.actionRun === "undefined",
      `typeof ctx.swarm.app.actionRun: ${String(scriptResult.actionRun)}`,
    );
    expect(asRecord(scriptResult.data).ok === true, JSON.stringify(scriptResult.data));
    const closed = await readRow();
    expect(
      closed.status === "closed",
      `the action did not close the row: ${String(closed.status)}`,
    );
    expect(closed.updatedBy === `agent:${owner}`, `row written as ${String(closed.updatedBy)}`);
    expect(closeRuns() === 1, `expected one close_issue run, got ${closeRuns()}`);

    // An action that calls itself is refused by the origin guard.
    const looped = await runAction("loop", {});
    expectStatus(looped, [200], "run the self-calling action");
    const refusedText = String(asRecord(asRecord(looped.json).result).refused);
    expect(refusedText.includes("already in chain"), `self call: ${refusedText}`);

    // ── a workflow whose action writes its trigger row runs once ─────────────────────────
    const wfClose = await ctx.api("POST", "/api/workflows", {
      agentId: owner,
      body: {
        name: `actions-row-loop-${ctx.nonce}`,
        definition: {
          nodes: [
            {
              id: "close",
              type: "swarm-script",
              config: { scriptName: callCloseName, args: { appId, rowId: "{{trigger.rowId}}" } },
            },
          ],
        },
        triggers: [
          {
            type: "event",
            eventName: "app.row.updated",
            match: { appId, model: "issue", changed: ["status"] },
          },
        ],
      },
    });
    expectStatus(wfClose, [201], "save the row workflow");
    const wfCloseId = asString(asRecord(wfClose.json).id, "row workflow id");
    expectStatus(
      await ctx.api("PATCH", `/api/apps/${appId}/models/issue/rows/${rowId}`, {
        body: { values: { status: "stale" } },
      }),
      [200],
      "mark the issue stale",
    );
    const rowRuns = await settledRuns(ctx, wfCloseId, 1);
    expect(rowRuns.length === 1, `expected one row workflow run, got ${rowRuns.length}`);
    expect(rowRuns[0]?.status === "completed", `row workflow run ${String(rowRuns[0]?.status)}`);
    expect((await readRow()).status === "closed", "the workflow's action did not close the row");
    expect(closeRuns() === 2, `expected a second close_issue run, got ${closeRuns()}`);
    // Disable it so later writes in this run start nothing.
    await ctx.api("PUT", `/api/workflows/${wfCloseId}`, { body: { enabled: false } });

    // ── built-in task actions: task verbs, not app permissions ──────────────────────────
    const ownTask = () =>
      ctx
        .api("POST", "/api/tasks", {
          agentId: owner,
          body: {
            task: `owned ${ctx.nonce}`,
            agentId: runner,
            routingReason: "human_pinned",
            source: "api",
          },
        })
        .then((res) => {
          expectStatus(res, [201], "create a task as the owner");
          return asString(asRecord(res.json).id, "task id");
        });
    const cancelMe = await ownTask();
    await withMcp(ctx, other, async (connection) => {
      const denied = await callToolErr(connection, "task-action-run", {
        action: "swarm:task.cancel",
        input: { task: cancelMe },
      });
      expect(toolText(denied).includes("lead or task creator"), toolText(denied));
    });
    await withMcp(ctx, owner, async (connection) => {
      const unknown = await callToolErr(connection, "task-action-run", {
        action: "swarm:task.cancel",
        input: { task: cancelMe, force: true },
      });
      expect(
        JSON.stringify(structured(unknown)).includes("input.force"),
        JSON.stringify(structured(unknown)),
      );
      await callToolOk(connection, "task-action-run", {
        action: "swarm:task.cancel",
        input: { task: cancelMe, reason: "not needed" },
      });
    });
    expect(
      (await readTask(ctx, cancelMe)).status === "cancelled",
      "the owner's cancel did not land",
    );

    // From a script: the owner cancels its own task; another agent's script is refused.
    const scriptCancel = await ownTask();
    const refusedRun = await runScript(ctx, other, {
      name: taskActionName,
      args: { action: "swarm:task.cancel", input: { task: scriptCancel } },
    });
    expect(asRecord(refusedRun.result).ok === false, JSON.stringify(refusedRun.result));
    const cancelRun = await runScript(ctx, owner, {
      name: taskActionName,
      args: { action: "swarm:task.cancel", input: { task: scriptCancel } },
    });
    expect(asRecord(cancelRun.result).ok === true, JSON.stringify(cancelRun.result));
    expect(
      (await readTask(ctx, scriptCancel)).status === "cancelled",
      "script cancel did not land",
    );

    // Reopen needs task.reopen.any (lead or creator) and records the caller's chain.
    const reopenMe = await ownTask();
    await claimTask(ctx, runner, reopenMe);
    expectStatus(
      await ctx.api("POST", `/api/tasks/${reopenMe}/finish`, {
        agentId: runner,
        body: { status: "failed", failureReason: `boom ${ctx.nonce}` },
      }),
      [200],
      "fail the task",
    );
    await withMcp(ctx, other, async (connection) => {
      await callToolErr(connection, "task-action-run", {
        action: "swarm:task.reopen",
        input: { task: reopenMe },
      });
    });
    await withMcp(ctx, owner, async (connection) => {
      await callToolOk(connection, "task-action-run", {
        action: "swarm:task.reopen",
        input: { task: reopenMe, agentId: runner },
      });
    });
    expect((await readTask(ctx, reopenMe)).status === "pending", "the reopen did not land");
    const chainOf = (id: string) =>
      ctx.db.get<{ originChain: string | null }>(
        sql`SELECT "originChain" FROM agent_tasks WHERE id = ${id}`,
      )?.originChain;
    expect(
      chainOf(reopenMe) === JSON.stringify(["action:swarm:task.reopen"]),
      `reopened chain: ${String(chainOf(reopenMe))}`,
    );

    // Frees the runner: a pending task would take the poll meant for the next one.
    expectStatus(
      await ctx.api("POST", `/api/tasks/${reopenMe}/cancel`),
      [200],
      "cancel the reopened task",
    );

    // ── a workflow that reopens a failed task starts once when it fails again ────────────
    const flaky = await ownTask();
    const wfReopen = await ctx.api("POST", "/api/workflows", {
      agentId: owner,
      body: {
        name: `actions-reopen-loop-${ctx.nonce}`,
        definition: {
          nodes: [
            {
              id: "reopen",
              type: "swarm-script",
              config: {
                scriptName: taskActionName,
                args: {
                  action: "swarm:task.reopen",
                  input: { task: "{{trigger.rowId}}", agentId: runner },
                },
              },
            },
          ],
        },
        triggers: [
          {
            type: "event",
            eventName: "swarm:task.updated",
            match: { where: { rowId: flaky, "after.status": "failed" } },
          },
        ],
      },
    });
    expectStatus(wfReopen, [201], "save the reopen workflow");
    const wfReopenId = asString(asRecord(wfReopen.json).id, "reopen workflow id");
    const failFlaky = async (label: string) => {
      const { claimEpoch } = await claimTask(ctx, runner, flaky);
      expectStatus(
        await ctx.api("POST", `/api/tasks/${flaky}/finish`, {
          agentId: runner,
          body: { status: "failed", failureReason: `${label} ${ctx.nonce}`, claimEpoch },
        }),
        [200],
        label,
      );
    };
    await failFlaky("first failure");
    const reopenRuns = await settledRuns(ctx, wfReopenId, 1);
    expect(reopenRuns[0]?.status === "completed", `reopen run ${String(reopenRuns[0]?.status)}`);
    expect(
      chainOf(flaky) === JSON.stringify([`workflow:${wfReopenId}`, "action:swarm:task.reopen"]),
      `flaky chain: ${String(chainOf(flaky))}`,
    );
    await failFlaky("second failure");
    expect(
      (await settledRuns(ctx, wfReopenId, 1)).length === 1,
      "the second failure reopened again",
    );
    expect((await readTask(ctx, flaky)).status === "failed", "the task should stay failed");
    await ctx.api("PUT", `/api/workflows/${wfReopenId}`, { body: { enabled: false } });
  },
};
