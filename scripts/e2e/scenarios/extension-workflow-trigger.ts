import {
  EXTENSION_ACTIVE_RUNS,
  EXTENSION_RUN_FOREACH_ITEMS,
  EXTENSION_SCRIPT_RUNS_PER_MINUTE,
} from "@desplega/extensions/runtime-operations";
import { editDbFixture, loadDbFixture, sql, sqlList } from "../db";
import { asRecord, asString, expect, expectStatus, pollUntil } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import { adminToken, grantActiveVersion, installInline } from "./extension-helpers";
import { callTool, expectToolError, expectToolOk } from "./knowledge-helpers";
import { createWorkflow, registerWorker, triggerWorkflow, waitForRun } from "./workflow-helpers";

/**
 * `trigger-workflow` and `retry-workflow-run` for an extension that runs as itself, through an
 * API of its own (a fixture, so its admin user stays out of the shared database). A hook of the
 * extension calls them through its `ctx.swarm` and reports the answer in a block reason.
 *
 * - Without a grant both are denied, with the grant API in the reason.
 * - With the grants, a hook starts a workflow of its own package: the run acts as the extension
 *   and records its actor ID as the starter. Another extension's workflow, a person's workflow
 *   and an unknown ID get one refusal.
 * - A workflow with a node outside the node rule (agent-task, an agent-task foreach body, an
 *   event wait) or with secret input is refused before a run exists. A person still runs the
 *   agent-task workflow, as on main. The executor checks the node rule again (last case below).
 * - It retries a failed run that it started, not a person's run, and not a run of an older version.
 * - A script node of its own workflow that starts the workflow again is refused: a run never
 *   starts a run. An agent's trigger records the agent, as on main.
 * - `wait` defaults to false for an extension, and an explicit `wait: true` still waits. A
 *   workflow that needs setup is refused with no run.
 * - At most EXTENSION_ACTIVE_RUNS of its runs are in progress: a start or a retry past it is
 *   refused. A foreach of more than EXTENSION_RUN_FOREACH_ITEMS items fails before it writes its
 *   items, and its swarm-script nodes share the script runs per minute with its script-run calls.
 * - Its starts, retries and sends share one count of 60 per minute.
 * - A person's retry of a run that an extension started (seeded in the fixture before the API
 *   starts) still meets the node rule in the executor. The retry runs the node as a new attempt
 *   row, so the check reads the newest one.
 */

type Json = Record<string, unknown>;

/** The tools that the hooks and scripts call, as the install scan reports them. */
const OPENED = ["retry-workflow-run", "script-run", "send-task", "trigger-workflow"];

function hooks(mark: string): string {
  return `
import { block, type SwarmExtension } from "swarm-extension";

type Answer = { success?: boolean; status?: number; message?: string; data?: Record<string, any> };

function summary(result: unknown) {
  const answer = (result ?? {}) as Answer;
  const data = answer.data ?? {};
  return {
    success: answer.success,
    status: answer.status,
    message: answer.message ?? data.message ?? data.error,
    code: data.code,
    runId: data.runId,
  };
}

const extension: SwarmExtension = (api) => {
  api.on("pre.tool.call", async (event, ctx) => {
    const args = (event.args ?? {}) as { key?: unknown };
    if (event.tool !== "kv-get" || typeof args.key !== "string") return;
    if (!args.key.startsWith("${mark}-")) return;
    const [op, first, second] = args.key.slice(${mark.length + 1}).split("/");
    try {
      if (op === "trigger") {
        return block(JSON.stringify(summary(
          await ctx.swarm.workflow_trigger({ id: first, triggerData: { id: first } }),
        )));
      }
      if (op === "triggerwait") {
        return block(JSON.stringify(summary(await ctx.swarm.workflow_trigger({ id: first, wait: true }))));
      }
      if (op === "items") {
        const items = Array.from({ length: Number(second) }, (_, i) => ({ id: "item" + i }));
        return block(JSON.stringify(summary(
          await ctx.swarm.workflow_trigger({ id: first, triggerData: { items } }),
        )));
      }
      if (op === "run") {
        return block(JSON.stringify(summary(await ctx.swarm.script_run({ name: first, args: {} }))));
      }
      if (op === "retry") {
        return block(JSON.stringify(summary(await ctx.swarm.workflow_retryRun({ id: first }))));
      }
      if (op === "burst") {
        // Start runs and send tasks in turn until the API refuses: one count for both.
        let triggers = 0;
        let sends = 0;
        const taskIds: string[] = [];
        let refusal: unknown;
        for (let i = 0; i < Number(first) && refusal === undefined; i++) {
          // Each run ends before the next call, so the runs in progress stay below their limit.
          const answer = (
            i % 2 === 0
              ? await ctx.swarm.workflow_trigger({ id: second, wait: true })
              : await ctx.swarm.task_send({ task: "e2e trigger ${mark} burst " + i, allowDuplicate: true })
          ) as Answer;
          if (answer.success !== true) refusal = answer.message ?? answer.data?.error ?? answer.status;
          else if (i % 2 === 0) triggers += 1;
          else {
            sends += 1;
            taskIds.push(answer.data?.task?.id);
          }
        }
        return block(JSON.stringify({ triggers, sends, taskIds, refusal }));
      }
    } catch (error) {
      return block(JSON.stringify({ threw: error instanceof Error ? error.message : String(error) }));
    }
  });
};

export default extension;
`;
}

const ECHO_SCRIPT = `import type { ScriptContext } from "swarm-sdk";

export default async function echo(
  args: { label?: string; fail?: string; ms?: number },
  _ctx: ScriptContext,
) {
  if (args.fail) throw new Error("echo failed on purpose");
  if (args.ms) await new Promise((resolve) => setTimeout(resolve, args.ms));
  return { echo: args.label ?? "none" };
}
`;

/** A script node that tries to start its own workflow again. */
const SELF_SCRIPT = `import type { ScriptContext } from "swarm-sdk";

export default async function self(args: { id?: string }, ctx: ScriptContext) {
  const answer = (await ctx.swarm.workflow_trigger({ id: String(args.id), wait: false })) as {
    success?: boolean;
    data?: { message?: string; error?: string };
  };
  return { success: answer.success, message: answer.data?.message ?? answer.data?.error };
}
`;

function oneNode(name: string, node: string, extra = ""): string {
  return `name: ${name}
description: Trigger e2e
${extra}definition:
  nodes:
${node}`;
}

const scriptNode = (script: string, args: Json) => `    - id: step
      type: swarm-script
      config:
        scriptName: ${script}
        scope: global
        args: ${JSON.stringify(args)}
`;

/** How long the flow workflow's script sleeps. */
const FLOW_MS = 2_000;

const ROUTE_NODE = `    - id: route
      type: property-match
      config:
        conditions: [{ field: "trigger.kind", op: "neq", value: "never" }]
`;

function idOf(ctx: ScenarioContext, name: string): string {
  return asString(
    ctx.db.get<{ id: string }>(sql`SELECT id FROM workflows WHERE name = ${name}`)?.id,
    `workflow ${name}`,
  );
}

function runsOf(ctx: ScenarioContext, workflowId: string): number {
  return Number(
    ctx.db.get<{ n: number | string }>(
      sql`SELECT count(*) AS n FROM workflow_runs WHERE "workflowId" = ${workflowId}`,
    )?.n,
  );
}

type Report = {
  success?: unknown;
  status?: unknown;
  message?: unknown;
  code?: unknown;
  runId?: string;
  threw?: unknown;
};

export const extensionWorkflowTrigger: Scenario = {
  name: "extension-workflow-trigger",
  order: 170.72,
  async run(outer) {
    const mark = `trg${outer.nonce}`.toLowerCase().replace(/[^a-z0-9]/g, "");
    const secretKey = `E2E_TRG_SECRET_${mark.toUpperCase()}`;
    const a = `e2e-trg-a-${mark}`;
    const b = `e2e-trg-b-${mark}`;
    // Its own API and database. The grants need an admin user, and the last admin can never be
    // removed: in the shared database it would end the first-user admin rule
    // (`applyDefaultRole`) for every later scenario.
    const seeded = await seededFixture(mark);
    const sut = await outer.startFixtureSut(seeded.fixture, {
      EXTENSION_ALLOW_INLINE_INSTALL: "true",
      // A hook here runs a script: keep it clear of the 5 s handler limit.
      EXTENSION_HANDLER_TIMEOUT_MS: "30000",
    });
    const ctx: ScenarioContext = {
      ...outer,
      api: sut.api,
      db: sut.db,
      connectMcp: sut.connectMcp,
      baseUrl: sut.baseUrl,
    };
    try {
      const admin = await adminToken(ctx.api, `e2e-trg-admin-${mark}`);
      const workerId = await registerWorker(ctx, `trg-${mark}`);

      // ---------------------------------------------------------------- the assets
      const installedB = await installInline(ctx.api, {
        manifest: {
          name: b,
          description: "Another package",
          version: "1.0.0",
          runtime: "api",
          assets: { workflows: [{ file: "workflows/route.yaml" }] },
        },
        files: { "workflows/route.yaml": oneNode(`${b}-route`, ROUTE_NODE) },
      });
      const bId = asString(asRecord(installedB.extension).id, "extension b id");
      expectStatus(await ctx.api("POST", `/api/extensions/${bId}/enable`), [200], "enable b");
      const personWorkflowId = await createWorkflow(ctx, `e2e-trg-person-${mark}`, {
        nodes: [
          {
            id: "route",
            type: "property-match",
            config: { conditions: [{ field: "trigger.kind", op: "neq", value: "never" }] },
          },
        ],
      });

      const manifest = (version: string) => ({
        name: a,
        description: "Workflow trigger",
        version,
        runtime: "api",
        assets: {
          hooks: "hooks.ts",
          scripts: [
            { name: `${a}-echo`, file: "scripts/echo.ts", description: "Echo" },
            { name: `${a}-self`, file: "scripts/self.ts", description: "Start itself" },
          ],
          workflows: [
            "flow",
            "fail",
            "route",
            "ask",
            "each",
            "event",
            "leaky",
            "self",
            "hold",
            "wide",
            "setup",
          ].map((name) => ({ file: `workflows/${name}.yaml` })),
        },
      });
      const files = {
        "hooks.ts": hooks(mark),
        "scripts/echo.ts": ECHO_SCRIPT,
        "scripts/self.ts": SELF_SCRIPT,
        // Long enough to see whether the trigger waited for it.
        "workflows/flow.yaml": oneNode(
          `${a}-flow`,
          scriptNode(`${a}-echo`, { label: "flow", ms: FLOW_MS }),
        ),
        "workflows/fail.yaml": oneNode(`${a}-fail`, scriptNode(`${a}-echo`, { fail: "yes" })),
        "workflows/route.yaml": oneNode(`${a}-route`, ROUTE_NODE),
        "workflows/ask.yaml": oneNode(
          `${a}-ask`,
          `    - id: ask
      type: agent-task
      config:
        template: "e2e trigger ${mark} ask"
`,
        ),
        "workflows/each.yaml": oneNode(
          `${a}-each`,
          `    - id: each
      type: foreach
      config:
        over: [{ "id": "one" }]
        itemKey: id
        body:
          type: agent-task
          config:
            template: "e2e trigger ${mark} each"
`,
        ),
        "workflows/event.yaml": oneNode(
          `${a}-event`,
          `    - id: hold
      type: wait
      config:
        mode: event
        eventName: e2e.trigger.${mark}
`,
        ),
        "workflows/leaky.yaml": oneNode(
          `${a}-leaky`,
          ROUTE_NODE,
          `input:\n  leaked: "secret.${secretKey}"\n`,
        ),
        "workflows/self.yaml": oneNode(
          `${a}-self`,
          scriptNode(`${a}-self`, { id: "{{trigger.id}}" }),
        ),
        "workflows/hold.yaml": oneNode(
          `${a}-hold`,
          `    - id: hold
      type: wait
      config:
        mode: time
        durationMs: 86400000
`,
        ),
        "workflows/wide.yaml": oneNode(
          `${a}-wide`,
          `    - id: each
      type: foreach
      config:
        over: "{{trigger.items}}"
        itemKey: id
        body:
          type: swarm-script
          config:
            scriptName: ${a}-echo
            scope: global
            args: { "label": "wide" }
`,
        ),
        "workflows/setup.yaml": oneNode(`${a}-setup`, ROUTE_NODE, "placeholders: [DESTINATION]\n"),
      };
      const installedA = await installInline(ctx.api, { manifest: manifest("1.0.0"), files });
      const aId = asString(asRecord(installedA.extension).id, "extension a id");
      const actor = `extension:${aId}@1`;
      const scanned = asRecord(installedA.runtimeOperations);
      expect(
        JSON.stringify([...((scanned.used as string[]) ?? [])].sort()) === JSON.stringify(OPENED),
        `install scan: ${JSON.stringify(scanned)}`,
      );
      expectStatus(await ctx.api("POST", `/api/extensions/${aId}/enable`), [200], "enable a");
      const flowId = idOf(ctx, `${a}-flow`);
      const failId = idOf(ctx, `${a}-fail`);
      const routeId = idOf(ctx, `${a}-route`);
      const selfId = idOf(ctx, `${a}-self`);
      const bRouteId = idOf(ctx, `${b}-route`);

      // Creating calls after the grant: each one that passes the grant check takes a place in
      // the count, also one that the tool then refuses. Counted here, never hardcoded.
      let granted = false;
      let creating = 0;
      let firstCreatingAt = 0;
      const counted = () => {
        if (!granted) return;
        creating += 1;
        firstCreatingAt ||= Date.now();
      };
      // Script runs that runs of the extension started: one per swarm-script node that ran.
      let scriptRuns = 0;
      let firstScriptAt = 0;
      const ranScript = () => {
        scriptRuns += 1;
        firstScriptAt ||= Date.now();
      };
      const statusOf = (runId: string) =>
        ctx.db.get<{ status: string }>(sql`SELECT status FROM workflow_runs WHERE id = ${runId}`)
          ?.status;
      const probe = async (key: string): Promise<Json> => {
        const session = await ctx.connectMcp(workerId);
        try {
          const outcome = expectToolError(
            await callTool(session, "kv-get", { key: `${mark}-${key}` }),
            `hook probe ${key}`,
          );
          return JSON.parse(outcome.message) as Json;
        } finally {
          await session.close();
        }
      };
      const ask = async (key: string): Promise<Report> => {
        if (/^(trigger|triggerwait|items|retry)\//.test(key)) counted();
        return (await probe(key)) as Report;
      };
      const expectForbidden = (report: Report, label: string, pattern?: string) =>
        expect(
          report.success === false &&
            report.code === "forbidden" &&
            (!pattern || String(report.message).includes(pattern)),
          `${label} was not refused: ${JSON.stringify(report)}`,
        );

      // ---------------------------------------------------------------- without a grant
      for (const [key, operation] of [
        [`trigger/${flowId}`, "trigger-workflow"],
        [`retry/${crypto.randomUUID()}`, "retry-workflow-run"],
      ] as const) {
        const report = await ask(key);
        expect(
          report.success !== true &&
            String(report.message).includes(`no runtime grant for "${operation}"`) &&
            String(report.message).includes(`PUT /api/extensions/${aId}/runtime-grants`),
          `${operation} without a grant: ${JSON.stringify(report)}`,
        );
      }
      await grantActiveVersion(ctx.api, admin, aId, OPENED);
      granted = true;

      // ---------------------------------------------------------------- its own workflow
      // `wait` defaults to false for an extension: the answer comes while the script sleeps.
      const askedAt = Date.now();
      const started = await ask(`trigger/${flowId}`);
      const answeredIn = Date.now() - askedAt;
      const ownRun = asString(started.runId, `trigger its workflow: ${JSON.stringify(started)}`);
      const statusAtAnswer = statusOf(ownRun);
      ranScript();
      expect(
        answeredIn < FLOW_MS && statusAtAnswer === "running",
        `the trigger waited for the run: ${answeredIn} ms, run ${statusAtAnswer}`,
      );
      await waitForRun(ctx, ownRun, "completed", 30_000, "the extension's run");
      const waited = await ask(`triggerwait/${flowId}`);
      const waitedRun = asString(waited.runId, `wait: true: ${JSON.stringify(waited)}`);
      ranScript();
      expect(
        statusOf(waitedRun) === "completed",
        `wait: true answered before the run ended: ${statusOf(waitedRun)}`,
      );
      const runRow = ctx.db.get<{
        principal: string;
        triggeredByAgentId: string | null;
        context: string | null;
      }>(
        sql`SELECT principal, "triggeredByAgentId", context FROM workflow_runs WHERE id = ${ownRun}`,
      );
      const principal = asRecord(JSON.parse(runRow?.principal ?? "{}"));
      // No person: the run context names no requester (`swarm.requestedByUserId`).
      expect(
        runRow?.triggeredByAgentId === actor &&
          asRecord(JSON.parse(runRow.context ?? "{}")).swarm === undefined &&
          principal.ok === "extension" &&
          principal.extensionId === aId,
        `the run acts as the extension and records it: ${JSON.stringify(runRow)}`,
      );
      const scriptRun = ctx.db.get<{ agentId: string }>(
        sql`SELECT "agentId" FROM script_runs WHERE "workflowRunId" = ${ownRun}`,
      );
      expect(scriptRun?.agentId === actor, `its script node: ${JSON.stringify(scriptRun)}`);

      // Another extension's workflow, a person's workflow and an unknown ID: one refusal.
      const refusals = new Set<string>();
      for (const id of [bRouteId, personWorkflowId, crypto.randomUUID()]) {
        const report = await ask(`trigger/${id}`);
        expectForbidden(report, `trigger ${id}`, "is not one that this extension manages");
        refusals.add(String(report.message).replace(id, "<id>"));
        expect(runsOf(ctx, id) === 0, `a refused trigger started a run of ${id}`);
      }
      expect(refusals.size === 1, `the refusals differ: ${JSON.stringify([...refusals])}`);

      // A node outside the rule, or secret input: refused before a run exists.
      for (const [name, pattern] of [
        ["ask", 'cannot run "agent-task" nodes'],
        ["each", 'cannot run "agent-task" nodes'],
        ["event", 'cannot run "wait" nodes'],
        ["leaky", "cannot hold config.read.secrets"],
      ]) {
        const id = idOf(ctx, `${a}-${name}`);
        expectForbidden(await ask(`trigger/${id}`), `the ${name} workflow`, pattern);
        expect(runsOf(ctx, id) === 0, `the refused ${name} trigger left a run`);
      }
      // A workflow that needs setup: a clear refusal and no run, not the shared setup failure run.
      const setupId = idOf(ctx, `${a}-setup`);
      // A package workflow with an unset placeholder installs disabled: an operator enables it.
      const enabled = await ctx.api("PUT", `/api/workflows/${setupId}`, {
        body: { enabled: true },
      });
      expectStatus(enabled, [200], "an operator enables the workflow that needs setup");
      const setup = await ask(`trigger/${setupId}`);
      expect(
        setup.success === false && setup.code === "needs_setup" && runsOf(ctx, setupId) === 0,
        `a workflow that needs setup: ${JSON.stringify(setup)}, ${runsOf(ctx, setupId)} run(s)`,
      );
      // A person runs the agent-task workflow as on main: the node creates its task as the
      // extension, in the same count.
      const askId = idOf(ctx, `${a}-ask`);
      const personAsk = (await triggerWorkflow(ctx, askId)).runId;
      counted();
      await waitForRun(ctx, personAsk, "waiting", 30_000, "a person's run of the ask workflow");
      const askTask = ctx.db.get<{ id: string; creatorAgentId: string | null }>(
        sql`SELECT id, "creatorAgentId" FROM agent_tasks WHERE "workflowRunId" = ${personAsk}`,
      );
      expect(askTask?.creatorAgentId === actor, `the ask task: ${JSON.stringify(askTask)}`);

      // ---------------------------------------------------------------- retries
      const failed = asString((await ask(`trigger/${failId}`)).runId, "the failing run");
      ranScript();
      await waitForRun(ctx, failed, "failed", 30_000, "the extension's failing run");
      const retried = await ask(`retry/${failed}`);
      ranScript();
      expect(retried.success === true, `retry its failed run: ${JSON.stringify(retried)}`);
      const attempts = () =>
        Number(
          ctx.db.get<{ n: number | string }>(
            sql`SELECT count(*) AS n FROM script_runs WHERE "workflowRunId" = ${failed}`,
          )?.n,
        );
      expect(
        await pollUntil(() => attempts() === 2, 30_000, 250),
        `the retry did not run its script again: ${attempts()} script run(s)`,
      );
      await waitForRun(ctx, failed, "failed", 30_000, "the retried run");
      const personFailed = (await triggerWorkflow(ctx, failId)).runId;
      await waitForRun(ctx, personFailed, "failed", 30_000, "a person's failing run");
      expectForbidden(await ask(`retry/${personFailed}`), "retry a person's run");
      expectForbidden(await ask(`retry/${crypto.randomUUID()}`), "retry an unknown run");

      // ---------------------------------------------------------------- the loop
      // The script node of its own workflow starts the same workflow again: refused.
      const looped = asString((await ask(`trigger/${selfId}`)).runId, "the self run");
      ranScript();
      counted(); // The script node's call passed the grant check before the tool refused it.
      const loopDetail = await waitForRun(ctx, looped, "completed", 30_000, "the self run");
      expect(
        JSON.stringify(loopDetail.steps).includes("only from a hook") && runsOf(ctx, selfId) === 1,
        `a run started its own workflow: ${runsOf(ctx, selfId)} run(s), ${JSON.stringify(loopDetail.steps).slice(0, 600)}`,
      );

      // ---------------------------------------------------------------- runs in progress
      // A run that waits a day stays in progress: at most EXTENSION_ACTIVE_RUNS of them.
      const holdId = idOf(ctx, `${a}-hold`);
      const activeNow = Number(
        ctx.db.get<{ n: number | string }>(
          sql`SELECT count(*) AS n FROM workflow_runs WHERE "triggeredByAgentId" LIKE ${`extension:${aId}@%`} AND status IN ('running', 'waiting')`,
        )?.n,
      );
      const held: string[] = [];
      try {
        for (let i = activeNow; i < EXTENSION_ACTIVE_RUNS; i++) {
          held.push(asString((await ask(`trigger/${holdId}`)).runId, `held run ${i}`));
        }
        const full = await ask(`trigger/${holdId}`);
        const fullRetry = await ask(`retry/${failed}`);
        for (const [report, label] of [
          [full, "a start"],
          [fullRetry, "a retry"],
        ] as const) {
          expect(
            report.success === false &&
              report.code === "too_many_runs" &&
              String(report.message).includes(`at most ${EXTENSION_ACTIVE_RUNS}`),
            `${label} past the runs in progress: ${JSON.stringify(report)}`,
          );
        }
      } finally {
        for (const runId of held) await ctx.api("POST", `/api/workflow-runs/${runId}/cancel`);
      }

      // ---------------------------------------------------------------- fan-out and script runs
      // Trigger data cannot fan a run out: the foreach fails before it writes its items.
      const wideId = idOf(ctx, `${a}-wide`);
      const tooWide = asString(
        (await ask(`items/${wideId}/${EXTENSION_RUN_FOREACH_ITEMS + 1}`)).runId,
        "the too wide run",
      );
      const tooWideDetail = await waitForRun(ctx, tooWide, "failed", 30_000, "the too wide run");
      expect(
        tooWideDetail.steps.length === 1 &&
          JSON.stringify(tooWideDetail.steps).includes(
            `at most ${EXTENSION_RUN_FOREACH_ITEMS} items`,
          ),
        `the too wide foreach: ${JSON.stringify(tooWideDetail.steps).slice(0, 600)}`,
      );
      // Each script item takes one of the script runs per minute that its other runs used too.
      const fanOuts = Math.ceil(
        (EXTENSION_SCRIPT_RUNS_PER_MINUTE - scriptRuns + 1) / EXTENSION_RUN_FOREACH_ITEMS,
      );
      const wide: string[] = [];
      for (let i = 0; i < fanOuts; i++) {
        wide.push(
          asString(
            (await ask(`items/${wideId}/${EXTENSION_RUN_FOREACH_ITEMS}`)).runId,
            `fan-out ${i}`,
          ),
        );
      }
      for (const runId of wide) {
        await waitForRun(ctx, runId, ["completed", "failed"], 60_000, "a fan-out run");
      }
      const items = ctx.db.query<{ status: string; error: string | null; retryCount: number }>(
        sql`SELECT status, error, "retryCount" FROM workflow_run_steps WHERE "runId" IN (${sqlList(wide)}) AND "nodeId" LIKE 'each#%'`,
      );
      const ranItems = items.filter((item) => item.status === "completed").length;
      const refusedItems = items.filter((item) =>
        String(item.error).includes(`at most ${EXTENSION_SCRIPT_RUNS_PER_MINUTE} script runs`),
      );
      const withinScriptMinute = Date.now() - firstScriptAt < 50_000;
      expect(
        refusedItems.length > 0 &&
          refusedItems.every((item) => Number(item.retryCount) === 0) &&
          (!withinScriptMinute || ranItems + scriptRuns === EXTENSION_SCRIPT_RUNS_PER_MINUTE),
        `the script runs per minute: ${JSON.stringify({ ranItems, scriptRuns, refused: refusedItems.length, fanOuts })}`,
      );
      // The same budget: a hook's script-run call is refused once the workflow nodes used it.
      // script_run throws on a refusal, and the hook reports the error.
      const hookRun = await ask(`run/${a}-echo`);
      expect(
        !withinScriptMinute ||
          (String(hookRun.threw).includes("failed with 429") &&
            String(hookRun.threw).includes(
              `at most ${EXTENSION_SCRIPT_RUNS_PER_MINUTE} script runs`,
            )),
        `a hook's script-run after the nodes used the budget: ${JSON.stringify(hookRun)}`,
      );

      // ---------------------------------------------------------------- agents, as on main
      const session = await ctx.connectMcp(workerId);
      let agentRun: string;
      try {
        const answer = expectToolOk(
          await callTool(session, "trigger-workflow", { id: personWorkflowId }),
          "an agent triggers a person's workflow",
        );
        agentRun = asString(answer.data.runId, "the agent's run");
      } finally {
        await session.close();
      }
      await waitForRun(ctx, agentRun, "completed", 30_000, "the agent's run");
      const agentRow = ctx.db.get<{ triggeredByAgentId: string | null }>(
        sql`SELECT "triggeredByAgentId" FROM workflow_runs WHERE id = ${agentRun}`,
      );
      expect(
        agentRow?.triggeredByAgentId === workerId,
        `the agent's run: ${JSON.stringify(agentRow)}`,
      );

      // ---------------------------------------------------------------- after a version change
      const upgraded = await ctx.api("POST", "/api/extensions/install", {
        apiKey: admin.token,
        body: { manifest: manifest("2.0.0"), files },
      });
      expectStatus(upgraded, [200], "install version 2");
      expect(
        asRecord(asRecord(upgraded.json).extension).activeVersion === 2,
        `version 2 did not activate: ${upgraded.text.slice(0, 400)}`,
      );
      expectForbidden(await ask(`retry/${failed}`), "retry a run of version 1");

      // ---------------------------------------------------------------- the per-minute limit
      const burst = await probe(`burst/80/${routeId}`);
      const triggers = Number(burst.triggers);
      const sends = Number(burst.sends);
      const withinOneMinute = Date.now() - firstCreatingAt < 50_000;
      expect(
        String(burst.refusal).includes("at most 60") &&
          triggers > 0 &&
          sends > 0 &&
          triggers + sends < 60 &&
          (!withinOneMinute || triggers + sends + creating === 60),
        `the shared limit: ${JSON.stringify({ triggers, sends, creating, refusal: burst.refusal })}`,
      );
      expect(
        await pollUntil(() => runsOf(ctx, routeId) === triggers, 10_000, 250),
        `burst runs: ${runsOf(ctx, routeId)} of ${triggers}`,
      );
      // Every accepted send returned the id of a task it created.
      const taskIds = (burst.taskIds as unknown[]).filter((id) => typeof id === "string");
      expect(taskIds.length === sends, `burst task ids: ${JSON.stringify(burst.taskIds)}`);
      const sentTasks = ctx.db.get<{ n: number | string }>(
        sql`SELECT count(*) AS n FROM agent_tasks WHERE id IN (${sqlList(taskIds)})`,
      )?.n;
      expect(Number(sentTasks) === sends, `burst tasks: ${sentTasks} of ${sends}`);
      await personRetryOfExtensionRun(sut, seeded.runs);
    } finally {
      await sut.stop();
    }
  },
};

type FixtureSut = Awaited<ReturnType<ScenarioContext["startFixtureSut"]>>;
type SeededRuns = { extension: string; person: string };

/**
 * The base fixture with a failed run that an extension started, with an agent-task node (a
 * direct database write, as a run from before the node rule), and the same run started by a
 * person.
 */
async function seededFixture(mark: string) {
  const workflowId = crypto.randomUUID();
  const runs: SeededRuns = { extension: crypto.randomUUID(), person: crypto.randomUUID() };
  // Older than any attempt that the retry writes.
  const now = "2026-01-01T00:00:00.000Z";
  const { fixture } = editDbFixture(
    await loadDbFixture("base-db"),
    `extension-workflow-trigger-${mark}`,
    (db) => {
      db.run("INSERT INTO workflows (id, name, definition) VALUES (?, ?, ?)", [
        workflowId,
        `e2e-trg-fixture-${mark}`,
        JSON.stringify({
          nodes: [{ id: "ask", type: "agent-task", config: { template: `e2e trigger ${mark}` } }],
        }),
      ]);
      for (const [runId, starter] of [
        [runs.extension, "extension:fixture-extension@1"],
        [runs.person, null],
      ] as const) {
        db.run(
          `INSERT INTO workflow_runs (id, workflowId, status, triggerData, context, error, startedAt, finishedAt, triggeredByAgentId)
           VALUES (?, ?, 'failed', '{}', '{"trigger":{}}', 'seeded', ?, ?, ?)`,
          [runId, workflowId, now, now, starter],
        );
        db.run(
          `INSERT INTO workflow_run_steps (id, runId, nodeId, nodeType, status, error, startedAt, finishedAt, idempotencyKey)
           VALUES (?, ?, 'ask', 'agent-task', 'failed', 'seeded', ?, ?, ?)`,
          [crypto.randomUUID(), runId, now, now, `${runId}:ask:0`],
        );
      }
    },
    { migrate: true },
  );
  return { fixture, runs };
}

/**
 * A person's retry (HTTP, no node check in the route) of the seeded runs reaches BaseExecutor.run:
 * the extension's run stays restricted and creates no task, the person's run creates its task as
 * on main.
 */
async function personRetryOfExtensionRun(sut: FixtureSut, runs: SeededRuns): Promise<void> {
  const tasksOf = (runId: string) =>
    Number(
      sut.db.get<{ n: number | string }>(
        sql`SELECT count(*) AS n FROM agent_tasks WHERE "workflowRunId" = ${runId}`,
      )?.n,
    );
  // A retry resets the failed row to pending and runs the node as a new attempt row
  // (`:ask:1`), on both engines: read the newest attempt.
  const stepOf = (runId: string) =>
    sut.db.get<{ status: string; error: string | null }>(
      sql`SELECT status, error FROM workflow_run_steps WHERE "runId" = ${runId} ORDER BY "startedAt" DESC, "idempotencyKey" DESC LIMIT 1`,
    );
  for (const runId of [runs.extension, runs.person]) {
    expectStatus(
      await sut.api("POST", `/api/workflow-runs/${runId}/retry`),
      [200],
      `a person retries ${runId}`,
    );
  }
  expect(
    await pollUntil(() => tasksOf(runs.person) === 1, 15_000, 250),
    `the person's run did not create its task: ${JSON.stringify(stepOf(runs.person))}`,
  );
  expect(
    await pollUntil(
      () => String(stepOf(runs.extension)?.error).includes('cannot run "agent-task" nodes'),
      15_000,
      250,
    ),
    `the extension's run was not restricted: ${JSON.stringify(stepOf(runs.extension))}`,
  );
  const extensionRun = sut.db.get<{ status: string; error: string | null }>(
    sql`SELECT status, error FROM workflow_runs WHERE id = ${runs.extension}`,
  );
  expect(
    extensionRun?.status === "failed" &&
      String(extensionRun.error).includes('cannot run "agent-task" nodes') &&
      tasksOf(runs.extension) === 0,
    `the extension's run after the retry: ${JSON.stringify(extensionRun)}, ${tasksOf(runs.extension)} task(s)`,
  );
}
