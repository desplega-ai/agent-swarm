import { sql } from "../db";
import { asRecord, asString, expect, expectStatus, pollUntil } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import { cancelQuietly } from "./core-helpers";
import { adminToken, grantActiveVersion, installInline } from "./extension-helpers";
import { callTool, expectToolError, expectToolOk } from "./knowledge-helpers";
import { createWorkflow, registerWorker, triggerWorkflow, waitForRun } from "./workflow-helpers";

/**
 * `trigger-workflow` and `retry-workflow-run` for an extension that runs as itself, through the
 * running API. A hook of the extension calls them through its `ctx.swarm` and reports the answer
 * in a block reason.
 *
 * - Without a grant both are denied, with the grant API in the reason.
 * - With the grants, a hook starts a workflow of its own package: the run acts as the extension
 *   and records its actor ID as the starter. Another extension's workflow, a person's workflow
 *   and an unknown ID get one refusal.
 * - A workflow with a node outside the node rule (agent-task, an agent-task foreach body, an
 *   event wait) or with secret input is refused before a run exists. A person still runs the
 *   agent-task workflow, as on main. The executor wall behind this check has no black-box handle
 *   (the tool checks the definition that the run pins): src/tests/extension-workflow-trigger.test.ts.
 * - It retries a failed run that it started, not a person's run, and not a run of an older version.
 * - A script node of its own workflow that starts the workflow again is refused: a run never
 *   starts a run. An agent's trigger records the agent, as on main.
 * - Its starts, retries and sends share one count of 60 per minute.
 */

type Json = Record<string, unknown>;

/** The tools that the hooks and scripts call, as the install scan reports them. */
const OPENED = ["retry-workflow-run", "send-task", "trigger-workflow"];

function hooks(mark: string): string {
  return `
import { block, type SwarmExtension } from "swarm-extension";

type Answer = { success?: boolean; status?: number; message?: string; data?: Record<string, any> };

function summary(result: unknown) {
  const answer = (result ?? {}) as Answer;
  const data = answer.data ?? {};
  return {
    success: answer.success,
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
          await ctx.swarm.workflow_trigger({ id: first, triggerData: { id: first }, wait: false }),
        )));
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
          const answer = (
            i % 2 === 0
              ? await ctx.swarm.workflow_trigger({ id: second, wait: false })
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

export default async function echo(args: { label?: string; fail?: string }, _ctx: ScriptContext) {
  if (args.fail) throw new Error("echo failed on purpose");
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
  message?: unknown;
  code?: unknown;
  runId?: string;
  threw?: unknown;
};

export const extensionWorkflowTrigger: Scenario = {
  name: "extension-workflow-trigger",
  order: 170.72,
  async run(ctx) {
    const mark = `trg${ctx.nonce}`.toLowerCase().replace(/[^a-z0-9]/g, "");
    const secretKey = `E2E_TRG_SECRET_${mark.toUpperCase()}`;
    const a = `e2e-trg-a-${mark}`;
    const b = `e2e-trg-b-${mark}`;
    const configIds: string[] = [];
    const extensionIds: string[] = [];
    const taskIds: string[] = [];
    const personWorkflowIds: string[] = [];
    let adminUserId: string | undefined;
    try {
      for (const [key, value, isSecret] of [
        [secretKey, "e2e-trigger-secret", true],
        ["EXTENSION_ALLOW_INLINE_INSTALL", "true"],
        ["EXTENSION_HANDLER_TIMEOUT_MS", "30000"],
      ]) {
        const flag = await ctx.api("PUT", "/api/config", {
          body: { scope: "global", key, value, isSecret: isSecret === true },
        });
        expectStatus(flag, [200, 201], `set ${key}`);
        configIds.push(String(asRecord(flag.json).id ?? ""));
      }
      const admin = await adminToken(ctx.api, `e2e-trg-admin-${mark}`);
      adminUserId = admin.userId;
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
      extensionIds.push(bId);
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
      personWorkflowIds.push(personWorkflowId);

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
          workflows: ["flow", "fail", "route", "ask", "each", "event", "leaky", "self"].map(
            (name) => ({ file: `workflows/${name}.yaml` }),
          ),
        },
      });
      const files = {
        "hooks.ts": hooks(mark),
        "scripts/echo.ts": ECHO_SCRIPT,
        "scripts/self.ts": SELF_SCRIPT,
        "workflows/flow.yaml": oneNode(`${a}-flow`, scriptNode(`${a}-echo`, { label: "flow" })),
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
      };
      const installedA = await installInline(ctx.api, { manifest: manifest("1.0.0"), files });
      const aId = asString(asRecord(installedA.extension).id, "extension a id");
      extensionIds.push(aId);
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
        if (/^(trigger|retry)\//.test(key)) counted();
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
      const started = await ask(`trigger/${flowId}`);
      const ownRun = asString(started.runId, `trigger its workflow: ${JSON.stringify(started)}`);
      await waitForRun(ctx, ownRun, "completed", 30_000, "the extension's run");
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
      // A person runs the agent-task workflow as on main: the node creates its task as the
      // extension, in the same count.
      const askId = idOf(ctx, `${a}-ask`);
      const personAsk = (await triggerWorkflow(ctx, askId)).runId;
      counted();
      await waitForRun(ctx, personAsk, "waiting", 30_000, "a person's run of the ask workflow");
      const askTask = ctx.db.get<{ id: string; creatorAgentId: string | null }>(
        sql`SELECT id, "creatorAgentId" FROM agent_tasks WHERE "workflowRunId" = ${personAsk}`,
      );
      taskIds.push(asString(askTask?.id, "the ask task"));
      expect(askTask?.creatorAgentId === actor, `the ask task: ${JSON.stringify(askTask)}`);

      // ---------------------------------------------------------------- retries
      const failed = asString((await ask(`trigger/${failId}`)).runId, "the failing run");
      await waitForRun(ctx, failed, "failed", 30_000, "the extension's failing run");
      const retried = await ask(`retry/${failed}`);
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
      counted(); // The script node's call passed the grant check before the tool refused it.
      const loopDetail = await waitForRun(ctx, looped, "completed", 30_000, "the self run");
      expect(
        JSON.stringify(loopDetail.steps).includes("only from a hook") && runsOf(ctx, selfId) === 1,
        `a run started its own workflow: ${runsOf(ctx, selfId)} run(s), ${JSON.stringify(loopDetail.steps).slice(0, 600)}`,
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
      taskIds.push(...((burst.taskIds as string[]) ?? []));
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
    } finally {
      for (const taskId of taskIds) await cancelQuietly(ctx, taskId);
      for (const id of extensionIds) {
        await ctx.api("POST", `/api/extensions/${id}/disable`);
        await ctx.api("DELETE", `/api/extensions/${id}`);
      }
      for (const id of personWorkflowIds) await ctx.api("DELETE", `/api/workflows/${id}`);
      if (adminUserId) {
        await ctx.api("PUT", `/api/users/${adminUserId}/roles`, { body: { roles: ["viewer"] } });
      }
      for (const id of configIds) if (id) await ctx.api("DELETE", `/api/config/${id}`);
    }
  },
};
