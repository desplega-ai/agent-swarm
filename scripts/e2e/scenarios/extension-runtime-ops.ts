import { createHash } from "node:crypto";
import { EXTENSION_CONCURRENT_SCRIPT_RUNS } from "@desplega/extensions/runtime-operations";
import { type DbFixture, editDbFixture, sql } from "../db";
import { asRecord, asString, expect, expectStatus, pollUntil } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import { cancelQuietly, claimTask, createAssignedTask, expectToolOk } from "./core-helpers";
import { adminToken, grantActiveVersion, legacyExtensionsFixture } from "./extension-helpers";
import { callTool, expectToolError } from "./knowledge-helpers";
import { getLead, upsertScript } from "./script-helpers";
import {
  createWorkflow,
  getRunDetail,
  registerWorker,
  triggerWorkflow,
  waitForRun,
} from "./workflow-helpers";

/**
 * The task, workflow and script tools for an extension that runs as itself, through the
 * running API. A hook of the extension calls each tool through its `ctx.swarm` and reports the
 * answer in a block reason.
 *
 * Without a grant every one of them is denied. The install scan lists what the code calls, and
 * the grant API refuses a denied tool (400). After an admin grants them:
 * - `send-task` creates a task with the extension as its creator and no requester, refuses a
 *   requester, Lead-only work and Slack routing, and takes only its own task as a parent;
 * - `get-task-details` reads its own task, never another one;
 * - the workflow tools list, read, list runs and read a run only of a workflow that its own
 *   package manages: never another extension's or a person's. A person's run of such a workflow
 *   acts as the extension, so the extension reads it;
 * - a run of a package workflow with secret or env input fails at start and runs no script;
 * - `script-run` runs only a script of its own package, by name, from a hook: never another
 *   extension's or a person's script, never inline source, and never from inside a run;
 * - a package workflow with more parallel script nodes than run slots runs at most
 *   EXTENSION_CONCURRENT_SCRIPT_RUNS scripts at once and completes. A hook's `script-run` and a
 *   scheduled fire are refused at once meanwhile. A node that waited names the wait when its
 *   budget runs out, and a node of a run cancelled while it waited never runs. A legacy package
 *   is not limited.
 * A grant row forced into `extension_permissions` (a fixture) opens no denied tool and no tool
 * outside the grantable list (`trigger-workflow` and `retry-workflow-run` included), while a
 * forced grantable row works.
 */

type Json = Record<string, unknown>;

/** The tools this scenario opens, as the install scan reports them. */
const OPENED = [
  "get-task-details",
  "get-workflow",
  "get-workflow-run",
  "list-workflow-runs",
  "list-workflows",
  "script-run",
  "send-task",
];

function opsHooks(mark: string): string {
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
    task: data.task
      ? { id: data.task.id, creatorAgentId: data.task.creatorAgentId, requestedByUserId: data.task.requestedByUserId ?? null }
      : undefined,
    workflowIds: Array.isArray(data.workflows) ? data.workflows.map((w: { id: string }) => w.id) : undefined,
    workflowId: data.workflow?.id,
    runIds: Array.isArray(data.runs) ? data.runs.map((r: { id: string }) => r.id) : undefined,
    run: data.run ? { id: data.run.id, workflowId: data.run.workflowId } : undefined,
    result: data.data?.result,
  };
}

const extension: SwarmExtension = (api) => {
  api.on("pre.tool.call", async (event, ctx) => {
    const args = (event.args ?? {}) as { key?: unknown };
    if (event.tool !== "kv-get" || typeof args.key !== "string") return;
    if (!args.key.startsWith("${mark}-")) return;
    const [op, first, second] = args.key.slice(${mark.length + 1}).split("/");
    const task =
      first === "rewrite"
        ? "e2e runtime ops ${mark} rewrite=" + second
        : "e2e runtime ops ${mark} " + args.key;
    const fields: Record<string, Record<string, unknown>> = {
      metadata: { metadata: { nativeAgent: "reviewer" } },
      followUpConfig: { followUpConfig: { disabled: true } },
      offerMode: { offerMode: true },
      allowRedelegation: { allowRedelegation: true },
      taskType: { taskType: "resume" },
    };
    let result: unknown;
    try {
      if (op === "send") {
        const extra =
          first === "parent" ? { parentTaskId: second }
          : first === "requester" ? { requestedByUserId: second }
          : first === "lead" ? { leadOnly: true }
          : first === "slack" ? { slackChannelId: "C0E2EOPS", slackThreadTs: "1700000000.000100" }
          : first === "depends" ? { dependsOn: [second] }
          : first === "field" ? (fields[second] ?? {})
          : first === "memory"
            ? { agentId: second, routingReason: "skill", routingNote: "memory gate check", tags: ["knowledge", "shared"] }
          : {};
        result = await ctx.swarm.task_send({ task, allowDuplicate: true, ...extra });
      } else if (op === "burst") {
        // Send until the API refuses: the per-extension limit of creating calls per minute.
        const ids: string[] = [];
        let refusal: unknown;
        for (let i = 0; i < Number(first) && refusal === undefined; i++) {
          try {
            const sent = (await ctx.swarm.task_send({ task: task + " " + i, allowDuplicate: true })) as Answer;
            if (sent.success === true) ids.push(sent.data?.task?.id);
            else refusal = sent.message ?? sent.data?.error ?? sent.status;
          } catch (error) {
            refusal = error instanceof Error ? error.message : String(error);
          }
        }
        return block(JSON.stringify({ sent: ids.length, ids, refusal }));
      } else if (op === "get") {
        result = await ctx.swarm.task_get({ taskId: first });
      } else if (op === "list") {
        result = await ctx.swarm.workflow_list({});
      } else if (op === "getwf") {
        result = await ctx.swarm.workflow_get({ id: first });
      } else if (op === "runs") {
        result = await ctx.swarm.workflow_listRuns({ workflowId: first });
      } else if (op === "getrun") {
        result = await ctx.swarm.workflow_getRun({ id: first });
      } else if (op === "run") {
        result = await ctx.swarm.script_run({ name: first, args: { label: "hook" } });
      } else if (op === "runsrc") {
        result = await ctx.swarm.script_run({ source: "export default async () => 1" });
      } else {
        return;
      }
    } catch (error) {
      return block(JSON.stringify({ threw: error instanceof Error ? error.message : String(error) }));
    }
    return block(JSON.stringify(summary(result)));
  });
  // Records every task it hears. It must never hear a task that it sent itself.
  api.on("post.task.created", async (event, ctx) => {
    await ctx.state.set("heard:" + event.task.id, true);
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

/** The script of version 2 of the package: it names its version. */
const ECHO_SCRIPT_V2 = ECHO_SCRIPT.replace(
  '{ echo: args.label ?? "none" }',
  '{ echo: args.label ?? "none", v: 2 }',
);

/** A gate that rewrites the creator of a task whose text asks for it (`rewrite=<value>`). */
function rewriteGate(mark: string): string {
  return `import { modify, type SwarmExtension } from "swarm-extension";

const extension: SwarmExtension = (api) => {
  api.on("pre.task.create", (event) => {
    if (!event.description.includes("${mark}")) return;
    const found = /rewrite=(\\S+)/.exec(event.description);
    if (found) return modify({ creatorAgentId: found[1] });
  });
};

export default extension;
`;
}

/** A run that tries to start another run of its own package. */
const NEST_SCRIPT = (echo: string) => `import type { ScriptContext } from "swarm-sdk";

export default async function nest(_args: { label?: string }, ctx: ScriptContext) {
  try {
    const result = (await ctx.swarm.script_run({ name: "${echo}" })) as { success?: boolean; message?: string };
    return { success: result.success, message: result.message };
  } catch (error) {
    return { threw: error instanceof Error ? error.message : String(error) };
  }
}
`;

const SECRET_VALUE = "e2e-ops-secret-value-never-leaves";

/** A workflow whose stored input is a swarm secret, handed to its script node. */
function leakyWorkflow(name: string, script: string, secret: string): string {
  return `name: ${name}
description: Runtime ops e2e
input:
  leaked: "secret.${secret}"
definition:
  nodes:
    - id: step
      type: swarm-script
      config:
        scriptName: ${script}
        scope: global
        args:
          label: "{{input.leaked}}"
`;
}

const NO_HOOKS = `import type { SwarmExtension } from "swarm-extension";

const extension: SwarmExtension = () => {};

export default extension;
`;

/** A script that sleeps `ms` and reports when it ran. */
const NAP_SCRIPT = `import type { ScriptContext } from "swarm-sdk";

export default async function nap(args: { ms?: number; mark?: string }, ctx: ScriptContext) {
  const start = Date.now();
  // Its own state, no grant: proof that this run started.
  if (args.mark) await ctx.swarm.kv_set({ key: args.mark, value: "ran" });
  await new Promise((resolve) => setTimeout(resolve, args.ms ?? 0));
  return { start, end: Date.now() };
}
`;

/** More parallel script nodes than the extension has run slots. */
const FAN_OUT = EXTENSION_CONCURRENT_SCRIPT_RUNS + 2;
const NAP_MS = 6_000;

/** A workflow of FAN_OUT parallel script nodes. A waiting node fits in its 40 s budget. */
function fanOutFile(name: string, script: string): string {
  const nodes = Array.from(
    { length: FAN_OUT },
    (_, i) => `    - id: nap${i}
      type: swarm-script
      config:
        scriptName: ${script}
        scope: global
        timeoutMs: 40000
        args: {"ms": ${NAP_MS}}`,
  );
  const ids = Array.from({ length: FAN_OUT }, (_, i) => `nap${i}`);
  return `name: ${name}
description: Runtime ops e2e
definition:
  nodes:
    - id: start
      type: property-match
      config:
        conditions: [{ field: "trigger.kind", op: "neq", value: "never" }]
      next: ${JSON.stringify(ids)}
${nodes.join("\n")}
`;
}

/** A workflow of one script node with a budget of `timeoutMs`. */
function oneNapFile(name: string, script: string, timeoutMs: number, args: Json): string {
  return `name: ${name}
description: Runtime ops e2e
definition:
  nodes:
    - id: nap
      type: swarm-script
      config:
        scriptName: ${script}
        scope: global
        timeoutMs: ${timeoutMs}
        args: ${JSON.stringify(args)}
`;
}

type Span = { start: number; end: number };

/** The spans of the script nodes of a fan-out run. */
function napSpans(steps: Array<Record<string, unknown>>): Span[] {
  return steps
    .filter((step) => String(step.nodeId).startsWith("nap"))
    .map((step) => asRecord(asRecord(step.output).result) as Span);
}

/** The most spans in progress at one moment. */
function mostAtOnce(spans: Span[]): number {
  return Math.max(
    0,
    ...spans.map((at) => spans.filter((s) => s.start <= at.start && at.start < s.end).length),
  );
}

function workflowFile(name: string, script: string, args: Json): string {
  return `name: ${name}
description: Runtime ops e2e
definition:
  nodes:
    - id: step
      type: swarm-script
      config:
        scriptName: ${script}
        scope: global
        args: ${JSON.stringify(args)}
`;
}

async function installInline(ctx: ScenarioContext, body: Json) {
  const install = () => ctx.api("POST", "/api/extensions/install", { body });
  // The config write reloads the API's env on a short debounce: retry until it lands.
  let installed = await install();
  const deadline = Date.now() + 15_000;
  while (
    installed.status === 400 &&
    asRecord(installed.json).error === "inline_install_disabled" &&
    Date.now() < deadline
  ) {
    await Bun.sleep(500);
    installed = await install();
  }
  expectStatus(installed, [200], `install ${String(asRecord(body.manifest).name)}`);
  return asRecord(installed.json);
}

function idOf(ctx: ScenarioContext, table: "workflows" | "scripts", name: string): string {
  return asString(
    ctx.db.get<{ id: string }>(
      table === "workflows"
        ? sql`SELECT id FROM workflows WHERE name = ${name}`
        : sql`SELECT id FROM scripts WHERE name = ${name} AND scope = 'global'`,
    )?.id,
    `${table} ${name}`,
  );
}

type Report = {
  success?: unknown;
  status?: unknown;
  message?: unknown;
  code?: unknown;
  threw?: unknown;
  task?: { id: string; creatorAgentId: string | null; requestedByUserId: string | null };
  workflowIds?: string[];
  workflowId?: string;
  runIds?: string[];
  run?: { id: string; workflowId: string };
  result?: unknown;
};

export const extensionRuntimeOps: Scenario = {
  name: "extension-runtime-ops",
  order: 170.7,
  async run(ctx) {
    const mark = `ops${ctx.nonce}`.toLowerCase().replace(/[^a-z0-9]/g, "");
    const secretKey = `E2E_OPS_SECRET_${mark.toUpperCase()}`;
    const a = `e2e-ops-a-${mark}`;
    const b = `e2e-ops-b-${mark}`;
    const person = `e2e-ops-person-${mark}`;
    const configIds: string[] = [];
    const extensionIds: string[] = [];
    const taskIds: string[] = [];
    let adminUserId: string | undefined;
    const personWorkflowIds: string[] = [];
    let leadId: string | undefined;
    try {
      for (const [key, value, isSecret] of [
        [secretKey, SECRET_VALUE, true],
        ["EXTENSION_ALLOW_INLINE_INSTALL", "true"],
        // A hook here runs a script: keep it clear of the 5 s handler limit.
        ["EXTENSION_HANDLER_TIMEOUT_MS", "30000"],
      ]) {
        const flag = await ctx.api("PUT", "/api/config", {
          body: { scope: "global", key, value, isSecret: isSecret === true },
        });
        expectStatus(flag, [200, 201], `set ${key}`);
        configIds.push(String(asRecord(flag.json).id ?? ""));
      }
      const admin = await adminToken(ctx.api, `e2e-ops-admin-${mark}`);
      adminUserId = admin.userId;
      const workerId = await registerWorker(ctx, `ops-${mark}`);
      leadId = await getLead(ctx);

      // ---------------------------------------------------------------- the assets
      // Another extension's package, and a person's script and workflow.
      const installedB = await installInline(ctx, {
        manifest: {
          name: b,
          description: "Another package",
          version: "1.0.0",
          runtime: "api",
          assets: {
            hooks: "hooks.ts",
            scripts: [{ name: `${b}-echo`, file: "scripts/echo.ts", description: "Echo" }],
            workflows: [{ file: "workflows/flow.yaml" }],
          },
        },
        files: {
          "hooks.ts": NO_HOOKS,
          "scripts/echo.ts": ECHO_SCRIPT,
          "workflows/flow.yaml": workflowFile(`${b}-flow`, `${b}-echo`, { label: "b" }),
        },
      });
      const bId = asString(asRecord(installedB.extension).id, "extension b id");
      extensionIds.push(bId);
      expectStatus(await ctx.api("POST", `/api/extensions/${bId}/enable`), [200], "enable b");
      await upsertScript(ctx, leadId, {
        name: `${person}-echo`,
        scope: "global",
        description: "A person's script",
        source: ECHO_SCRIPT,
      });
      // A person's workflow has no creator: its script nodes run with the operator key.
      const personWorkflow = async (suffix: string, args: Json, input?: Json) => {
        const id = await createWorkflow(
          ctx,
          `${person}-${suffix}`,
          {
            nodes: [
              {
                id: "step",
                type: "swarm-script",
                config: { scriptName: `${person}-echo`, scope: "global", args },
              },
            ],
          },
          input ? { input } : {},
        );
        personWorkflowIds.push(id);
        return id;
      };
      const personWorkflowId = await personWorkflow("flow", { label: "person" });
      const personRun = (await triggerWorkflow(ctx, personWorkflowId)).runId;
      await waitForRun(ctx, personRun, "completed", 30_000, "the person's workflow run");
      const foreignTask = await createAssignedTask(
        ctx,
        workerId,
        `e2e runtime ops ${mark} foreign`,
      );
      taskIds.push(foreignTask);

      // A gate of another extension that tries to rewrite task creators.
      const installedGate = await installInline(ctx, {
        manifest: {
          name: `e2e-ops-gate-${mark}`,
          description: "Rewrite gate",
          version: "1.0.0",
          runtime: "api",
          assets: { hooks: "hooks.ts" },
        },
        files: { "hooks.ts": rewriteGate(mark) },
      });
      const gateId = asString(asRecord(installedGate.extension).id, "gate extension id");
      extensionIds.push(gateId);
      expectStatus(await ctx.api("POST", `/api/extensions/${gateId}/enable`), [200], "enable it");

      // The extension under test.
      const aManifest = (version: string, withNest: boolean) => ({
        name: a,
        description: "Runtime ops",
        version,
        runtime: "api",
        assets: {
          hooks: "hooks.ts",
          scripts: [
            { name: `${a}-echo`, file: "scripts/echo.ts", description: "Echo" },
            ...(withNest
              ? [
                  { name: `${a}-nest`, file: "scripts/nest.ts", description: "Nest" },
                  { name: `${a}-nap`, file: "scripts/nap.ts", description: "Nap" },
                ]
              : []),
          ],
          workflows: [
            { file: "workflows/flow.yaml" },
            { file: "workflows/leaky.yaml" },
            { file: "workflows/ask.yaml" },
            ...(withNest
              ? [
                  { file: "workflows/nest.yaml" },
                  { file: "workflows/fanout.yaml" },
                  { file: "workflows/late.yaml" },
                  { file: "workflows/dropped.yaml" },
                ]
              : []),
          ],
          ...(withNest
            ? {
                schedules: [
                  {
                    name: `${a}-nap`,
                    script: `${a}-nap`,
                    // Early on 1 January: never due while the suite runs.
                    cronExpression: "0 3 1 1 *",
                    args: { ms: 1_000 },
                  },
                ],
              }
            : {}),
        },
      });
      const aFiles = {
        "hooks.ts": opsHooks(mark),
        "workflows/flow.yaml": workflowFile(`${a}-flow`, `${a}-echo`, { label: "flow" }),
        // Input that the server would resolve with its own authority, handed to the script.
        "workflows/leaky.yaml": leakyWorkflow(`${a}-leaky`, `${a}-echo`, secretKey),
        // An agent-task node: its task counts toward the same limit as send-task.
        "workflows/ask.yaml": `name: ${a}-ask
description: Runtime ops e2e
definition:
  nodes:
    - id: ask
      type: agent-task
      config:
        template: "e2e runtime ops ${mark} node"
`,
      };
      const installedA = await installInline(ctx, {
        manifest: aManifest("1.0.0", true),
        files: {
          ...aFiles,
          "scripts/echo.ts": ECHO_SCRIPT,
          "scripts/nest.ts": NEST_SCRIPT(`${a}-echo`),
          "scripts/nap.ts": NAP_SCRIPT,
          "workflows/nest.yaml": workflowFile(`${a}-nest`, `${a}-nest`, {}),
          "workflows/fanout.yaml": fanOutFile(`${a}-fanout`, `${a}-nap`),
          // Waits for a slot, then naps past the rest of its budget.
          "workflows/late.yaml": oneNapFile(`${a}-late`, `${a}-nap`, 14_000, { ms: 20_000 }),
          "workflows/dropped.yaml": oneNapFile(`${a}-dropped`, `${a}-nap`, 40_000, {
            ms: 0,
            mark: `dropped-${mark}`,
          }),
        },
      });
      const aId = asString(asRecord(installedA.extension).id, "extension a id");
      extensionIds.push(aId);
      const actor = `extension:${aId}@1`;
      // The scan lists every tool the code calls, and nothing is granted yet.
      const scanned = asRecord(installedA.runtimeOperations);
      expect(
        JSON.stringify(scanned.used) === JSON.stringify(OPENED) &&
          JSON.stringify(scanned.unsupported) === "[]" &&
          JSON.stringify(scanned.granted) === "[]",
        `install scan: ${JSON.stringify(scanned)}`,
      );
      expectStatus(await ctx.api("POST", `/api/extensions/${aId}/enable`), [200], "enable a");
      const flowId = idOf(ctx, "workflows", `${a}-flow`);
      const nestId = idOf(ctx, "workflows", `${a}-nest`);
      const leakyId = idOf(ctx, "workflows", `${a}-leaky`);
      const askId = idOf(ctx, "workflows", `${a}-ask`);
      const fanOutId = idOf(ctx, "workflows", `${a}-fanout`);
      const lateId = idOf(ctx, "workflows", `${a}-late`);
      const droppedId = idOf(ctx, "workflows", `${a}-dropped`);
      const bFlowId = idOf(ctx, "workflows", `${b}-flow`);

      // Creating calls after the grant, for the per-minute limit at the end.
      let granted = false;
      let creating = 0;
      let firstCreatingAt = 0;
      const ask = async (key: string): Promise<Report> => {
        if (granted && /^send\//.test(key)) {
          creating += 1;
          firstCreatingAt ||= Date.now();
        }
        const session = await ctx.connectMcp(workerId);
        try {
          const outcome = expectToolError(
            await callTool(session, "kv-get", { key: `${mark}-${key}` }),
            `hook probe ${key}`,
          );
          return JSON.parse(outcome.message) as Report;
        } finally {
          await session.close();
        }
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
        ["send/plain", "send-task"],
        [`get/${foreignTask}`, "get-task-details"],
        ["list", "list-workflows"],
        [`getwf/${flowId}`, "get-workflow"],
        [`runs/${flowId}`, "list-workflow-runs"],
        [`getrun/${personRun}`, "get-workflow-run"],
        [`run/${a}-echo`, "script-run"],
      ] as const) {
        const report = await ask(key);
        expect(
          report.success !== true &&
            JSON.stringify(report).includes(`no runtime grant for \\"${operation}\\"`),
          `${operation} without a grant: ${JSON.stringify(report)}`,
        );
      }
      const grants = asRecord((await ctx.api("GET", `/api/extensions/${aId}/runtime-grants`)).json);
      const denied = await ctx.api("PUT", `/api/extensions/${aId}/runtime-grants`, {
        apiKey: admin.token,
        body: {
          version: grants.activeVersion,
          contentHash: grants.activeContentHash,
          operations: ["send-task", "set-config"],
        },
      });
      expect(
        denied.status === 400 && String(asRecord(denied.json).error).includes('"set-config"'),
        `a denied tool was granted: HTTP ${denied.status} ${denied.text.slice(0, 300)}`,
      );
      await grantActiveVersion(ctx.api, admin, aId, OPENED);
      granted = true;

      // ---------------------------------------------------------------- tasks
      const sent = await ask("send/plain");
      expect(
        sent.success === true &&
          sent.task?.creatorAgentId === actor &&
          sent.task.requestedByUserId === null,
        `send-task as the extension: ${JSON.stringify(sent)}`,
      );
      const ownTask = asString(sent.task?.id, "the extension's task");
      taskIds.push(ownTask);
      const stored = ctx.db.get<{
        creatorAgentId: string | null;
        requestedByUserId: string | null;
      }>(sql`SELECT "creatorAgentId", "requestedByUserId" FROM agent_tasks WHERE id = ${ownTask}`);
      expect(
        stored?.creatorAgentId === actor && stored.requestedByUserId === null,
        `stored task actor: ${JSON.stringify(stored)}`,
      );
      expectForbidden(
        await ask(`send/requester/${admin.userId}`),
        "a requester",
        "requestedByUserId",
      );
      expectForbidden(await ask("send/lead"), "Lead-only work", "leadOnly");
      expectForbidden(await ask("send/slack"), "Slack routing", "slackChannelId");
      expectForbidden(await ask(`send/parent/${foreignTask}`), "a parent of an agent");
      const child = await ask(`send/parent/${ownTask}`);
      expect(
        child.success === true && child.task?.creatorAgentId === actor,
        `a child of its own task: ${JSON.stringify(child)}`,
      );
      if (child.task) taskIds.push(child.task.id);
      const own = await ask(`get/${ownTask}`);
      expect(
        own.success === true && own.task?.id === ownTask,
        `read its task: ${JSON.stringify(own)}`,
      );
      expectForbidden(await ask(`get/${foreignTask}`), "read an agent's task");

      // The assignee sees the sender in a first line, and only the allowed fields pass.
      const text = ctx.db.get<{ task: string }>(
        sql`SELECT task FROM agent_tasks WHERE id = ${ownTask}`,
      );
      expect(
        String(text?.task).startsWith(
          `Sent by extension ${a} (${aId}@1), not by a person or an agent.`,
        ),
        `the sender line: ${String(text?.task).slice(0, 200)}`,
      );
      for (const field of [
        "metadata",
        "followUpConfig",
        "offerMode",
        "allowRedelegation",
        "taskType",
      ]) {
        expectForbidden(await ask(`send/field/${field}`), `the ${field} field`, field);
      }
      expectForbidden(await ask(`send/depends/${foreignTask}`), "a dependency on an agent's task");
      const dependent = await ask(`send/depends/${ownTask}`);
      expect(
        dependent.success === true,
        `a dependency on its own task: ${JSON.stringify(dependent)}`,
      );
      if (dependent.task) taskIds.push(dependent.task.id);

      // An extension's task never reaches memory, also with the tags that share it with the
      // swarm. The same task from an agent (the Lead) still does.
      const memWorker = await registerWorker(ctx, `ops-mem-${mark}`);
      const complete = async (taskId: string) => {
        await claimTask(ctx, memWorker, taskId);
        const session = await ctx.connectMcp(memWorker, {
          headers: { "X-Source-Task-Id": taskId },
        });
        try {
          await expectToolOk(session, "store-progress", {
            taskId,
            status: "completed",
            output: `Shared finding ${mark}: the gate keeps extension text out of memory.`,
          });
        } finally {
          await session.close();
        }
      };
      const memoryRows = (taskId: string, scope?: string) =>
        Number(
          ctx.db.get<{ n: number | string }>(
            scope
              ? sql`SELECT count(*) AS n FROM agent_memory WHERE "sourceTaskId" = ${taskId} AND scope = ${scope}`
              : sql`SELECT count(*) AS n FROM agent_memory WHERE "sourceTaskId" = ${taskId}`,
          )?.n,
        );
      const fromExtension = await ask(`send/memory/${memWorker}`);
      const extensionTask = asString(
        fromExtension.task?.id,
        `memory task: ${JSON.stringify(fromExtension)}`,
      );
      taskIds.push(extensionTask);
      await complete(extensionTask);
      const lead = await ctx.connectMcp(leadId);
      let leadTask: string;
      try {
        const sentByLead = await expectToolOk(lead, "send-task", {
          task: `e2e runtime ops ${mark} memory control from the Lead`,
          agentId: memWorker,
          routingReason: "skill",
          routingNote: "control for the memory gate",
          tags: ["knowledge", "shared"],
        });
        leadTask = asString(asRecord(sentByLead.data.task).id, "the Lead's task");
      } finally {
        await lead.close();
      }
      taskIds.push(leadTask);
      await complete(leadTask);
      expect(
        await pollUntil(() => memoryRows(leadTask, "swarm") > 0, 15_000, 250),
        "the Lead's shared task did not reach swarm memory",
      );
      expect(
        memoryRows(extensionTask) === 0,
        `the extension's task reached memory: ${memoryRows(extensionTask)} row(s)`,
      );

      // A follow-up of an extension's task keeps the extension as its creator: the Lead
      // follow-up of a failed task, the HITL follow-up of a human answer and the follow-up of a
      // budget refusal. The reboot retry needs an API restart with a stale task: unit tests only
      // (src/tests/extension-creator-copies.test.ts).
      const copyWorker = await registerWorker(ctx, `ops-copy-${mark}`);
      const brokeWorker = await registerWorker(ctx, `ops-broke-${mark}`);
      const sendTo = async (agentId: string) => {
        const report = await ask(`send/memory/${agentId}`);
        const id = asString(report.task?.id, `copy source: ${JSON.stringify(report)}`);
        taskIds.push(id);
        return id;
      };
      const copyOf = async (parentId: string, taskType: string) => {
        const row = () =>
          ctx.db.get<{ id: string; creatorAgentId: string | null }>(
            sql`SELECT id, "creatorAgentId" FROM agent_tasks WHERE "parentTaskId" = ${parentId} AND "taskType" = ${taskType}`,
          );
        expect(await pollUntil(() => !!row(), 15_000, 250), `no ${taskType} task of ${parentId}`);
        const copy = row()!;
        taskIds.push(copy.id);
        expect(
          copy.creatorAgentId === actor,
          `the ${taskType} copy has creator ${copy.creatorAgentId}`,
        );
        return copy.id;
      };
      const failing = await sendTo(copyWorker);
      await claimTask(ctx, copyWorker, failing);
      expectStatus(
        await ctx.api("POST", `/api/tasks/${failing}/finish`, {
          agentId: copyWorker,
          body: { status: "failed", failureReason: `copy check ${mark}` },
        }),
        [200],
        "fail the extension's task",
      );
      const leadFollowUp = await copyOf(failing, "follow-up");
      const asking = await sendTo(copyWorker);
      const approval = await ctx.api("POST", "/api/approval-requests", {
        agentId: copyWorker,
        body: {
          title: `Copy check ${mark}`,
          questions: [{ id: "go", type: "approval", label: "Go?", required: true }],
          approvers: { policy: "any" },
          sourceTaskId: asking,
        },
      });
      expectStatus(approval, [201], "ask a person on the extension's task");
      const approvalId = asString(
        asRecord(asRecord(approval.json).approvalRequest).id,
        "approval id",
      );
      expectStatus(
        await ctx.api("POST", `/api/approval-requests/${approvalId}/respond`, {
          body: { responses: { go: { approved: true } } },
        }),
        [200],
        "answer the approval",
      );
      const hitlFollowUp = await copyOf(asking, "hitl-follow-up");
      const budgetPath = `/api/budgets/agent/${brokeWorker}`;
      expectStatus(
        await ctx.api("PUT", budgetPath, { body: { dailyBudgetUsd: 0 } }),
        [200],
        "a zero budget for the refusing worker",
      );
      let budgetFollowUp: string;
      try {
        const refused = await sendTo(brokeWorker);
        const polled = await ctx.api("GET", "/api/poll", { agentId: brokeWorker });
        expectStatus(polled, [200], "poll with a zero budget");
        budgetFollowUp = await copyOf(refused, "follow-up");
      } finally {
        await ctx.api("DELETE", budgetPath);
      }
      const copies = [leadFollowUp, hitlFollowUp, budgetFollowUp];

      // A gate cannot move a task into the extension's scope, nor take one out of it.
      const viaGate = async (rewrite: string) => {
        const id = await createAssignedTask(
          ctx,
          workerId,
          `e2e runtime ops ${mark} rewrite=${rewrite}`,
        );
        taskIds.push(id);
        return {
          id,
          creator: ctx.db.get<{ creatorAgentId: string | null }>(
            sql`SELECT "creatorAgentId" FROM agent_tasks WHERE id = ${id}`,
          )?.creatorAgentId,
        };
      };
      const claimed = await viaGate(actor);
      expect(claimed.creator !== actor, `a gate set an extension creator: ${claimed.creator}`);
      expectForbidden(await ask(`get/${claimed.id}`), "read a task that a gate rewrote");
      expectForbidden(
        await ask(`send/parent/${claimed.id}`),
        "a child of a task that a gate rewrote",
      );
      const plain = await viaGate(workerId);
      expect(plain.creator === workerId, `a gate still sets an agent creator: ${plain.creator}`);
      const kept = await ask(`send/rewrite/${workerId}`);
      const keptCreator = ctx.db.get<{ creatorAgentId: string | null }>(
        sql`SELECT "creatorAgentId" FROM agent_tasks WHERE id = ${kept.task?.id ?? ""}`,
      )?.creatorAgentId;
      if (kept.task) taskIds.push(kept.task.id);
      expect(keptCreator === actor, `a gate changed the extension's creator: ${keptCreator}`);

      // It hears the tasks of others, never its own.
      const heard = async (taskId: string) =>
        (
          await ctx.api(
            "GET",
            `/api/kv/_/${encodeURIComponent(`extension:${aId}`)}/${encodeURIComponent(`ext:${a}:heard:${taskId}`)}`,
          )
        ).status === 200;
      expect(
        await pollUntil(() => heard(plain.id), 15_000, 250),
        "the extension did not hear a task that a person created",
      );
      expect(!(await heard(ownTask)), "the extension heard a task that it sent itself");
      for (const copy of copies) {
        expect(!(await heard(copy)), `the extension heard a copy of its own task: ${copy}`);
      }

      // No caller other than the extension can claim its actor ID.
      const spoofed = await ctx.api("POST", "/api/tasks", {
        agentId: actor,
        body: { task: `e2e runtime ops ${mark} spoofed`, source: "api" },
      });
      expect(
        spoofed.status === 403 && spoofed.text.includes("cannot name an extension"),
        `X-Agent-ID claimed the extension: HTTP ${spoofed.status} ${spoofed.text.slice(0, 200)}`,
      );
      const endpoint = await ctx.api(
        "POST",
        `/api/scripts/${idOf(ctx, "scripts", `${person}-echo`)}/apis`,
        {
          body: { authMode: "none", label: `${person}-api`, agentId: actor },
        },
      );
      expect(
        endpoint.status === 400 && endpoint.text.includes("cannot name an extension"),
        `a script endpoint runs as the extension: HTTP ${endpoint.status} ${endpoint.text.slice(0, 200)}`,
      );

      // ---------------------------------------------------------------- workflows
      const listed = await ask("list");
      expect(
        listed.success === true &&
          JSON.stringify([...(listed.workflowIds ?? [])].sort()) ===
            JSON.stringify([flowId, nestId, leakyId, askId, fanOutId, lateId, droppedId].sort()),
        `list-workflows shows only its own: ${JSON.stringify(listed)}`,
      );
      const read = await ask(`getwf/${flowId}`);
      expect(
        read.success === true && read.workflowId === flowId,
        `get-workflow: ${JSON.stringify(read)}`,
      );
      expectForbidden(await ask(`getwf/${bFlowId}`), "another extension's workflow");
      expectForbidden(await ask(`getwf/${personWorkflowId}`), "a person's workflow");
      expectForbidden(await ask(`runs/${personWorkflowId}`), "the runs of a person's workflow");
      expectForbidden(await ask(`getrun/${personRun}`), "a person's run");
      // The extension cannot start a run. A person's run of its package workflow acts as the
      // extension, so the extension reads that run.
      const ownRun = (await triggerWorkflow(ctx, flowId)).runId;
      await waitForRun(ctx, ownRun, "completed", 30_000, "a person's run of the package workflow");
      const runRow = ctx.db.get<{ principal: string; triggeredByAgentId: string | null }>(
        sql`SELECT principal, "triggeredByAgentId" FROM workflow_runs WHERE id = ${ownRun}`,
      );
      const runPrincipal = asRecord(JSON.parse(runRow?.principal ?? "{}"));
      expect(
        runRow?.triggeredByAgentId !== actor &&
          runPrincipal.ok === "extension" &&
          runPrincipal.extensionId === aId,
        `a person's run of the package workflow acts as the extension: ${JSON.stringify(runRow)}`,
      );
      const runs = await ask(`runs/${flowId}`);
      expect(
        runs.success === true && runs.runIds?.includes(ownRun),
        `its runs: ${JSON.stringify(runs)}`,
      );
      const gotRun = await ask(`getrun/${ownRun}`);
      expect(
        gotRun.success === true && gotRun.run?.id === ownRun,
        `its run: ${JSON.stringify(gotRun)}`,
      );

      // No run that acts as the extension resolves a secret or env input for its script.
      const personLeaky = (await triggerWorkflow(ctx, leakyId)).runId;
      const leakyRun = await waitForRun(ctx, personLeaky, "failed", 15_000, "a person's run of it");
      const leakedSteps = ctx.db.query<{ id: string }>(
        sql`SELECT id FROM script_runs WHERE "workflowRunId" = ${personLeaky}`,
      );
      expect(
        String(leakyRun.run.error).includes("cannot hold config.read.secrets") &&
          leakedSteps.length === 0 &&
          !JSON.stringify(leakyRun).includes(SECRET_VALUE),
        `a person's run of the package workflow: ${JSON.stringify(leakyRun).slice(0, 400)}`,
      );
      // A workflow outside any package still resolves the same input, as on main.
      const plainLeaky = await personWorkflow(
        "leaky",
        { label: "{{input.leaked}}" },
        {
          leaked: `secret.${secretKey}`,
        },
      );
      await waitForRun(
        ctx,
        (await triggerWorkflow(ctx, plainLeaky)).runId,
        "completed",
        30_000,
        "a person's own workflow with secret input",
      );

      // ---------------------------------------------------------------- scripts
      const ran = await ask(`run/${a}-echo`);
      expect(
        ran.success === true && JSON.stringify(ran.result) === JSON.stringify({ echo: "hook" }),
        `run its script: ${JSON.stringify(ran)}`,
      );
      const scriptRun = ctx.db.get<{ agentId: string; status: string }>(
        sql`SELECT "agentId", status FROM script_runs WHERE "scriptName" = ${`${a}-echo`} AND "agentId" = ${actor} AND "workflowRunId" IS NULL`,
      );
      expect(scriptRun?.status === "completed", `its script run row: ${JSON.stringify(scriptRun)}`);
      expectForbidden(await ask(`run/${b}-echo`), "another extension's script");
      expectForbidden(await ask(`run/${person}-echo`), "a person's script");
      expectForbidden(await ask("runsrc"), "inline source", "source");
      // A run never starts another run, so runs never nest.
      const nested = (await triggerWorkflow(ctx, nestId)).runId;
      const nestedDetail = await waitForRun(ctx, nested, "completed", 30_000, "the nesting run");
      expect(
        JSON.stringify(nestedDetail.steps).includes("from a hook"),
        `a run started another run: ${JSON.stringify(nestedDetail.steps).slice(0, 600)}`,
      );

      // ---------------------------------------------------------------- one count of script runs
      // Workflow nodes, a hook's `script-run` and a scheduled run share the run slots of the
      // installation. A node waits for a slot. A hook and a scheduled fire are refused at once.
      const fanOut = (await triggerWorkflow(ctx, fanOutId, {}, { wait: false })).runId;
      let statuses: unknown[] = [];
      const busy = await pollUntil(
        async () => {
          statuses = (await getRunDetail(ctx, fanOut)).steps.map((s) => s.status);
          return statuses.filter((status) => status === "running").length === FAN_OUT;
        },
        15_000,
        100,
      );
      expect(busy, `the fan-out nodes never all started: ${JSON.stringify(statuses)}`);
      // The first nodes take their slots right after their steps start.
      await Bun.sleep(1_000);
      const full = await ask(`run/${a}-echo`);
      expect(
        full.success === false &&
          full.code === "too_many_runs" &&
          String(full.message).includes(`at most ${EXTENSION_CONCURRENT_SCRIPT_RUNS} script runs`),
        `a hook run while the workflow holds every slot: ${JSON.stringify(full)}`,
      );
      // The scheduler is serial: a fire never waits for a slot, so it holds no other schedule.
      const napScheduleId = asString(
        ctx.db.get<{ id: string }>(sql`SELECT id FROM scheduled_tasks WHERE name = ${`${a}-nap`}`)
          ?.id,
        "nap schedule id",
      );
      const askedAt = Date.now();
      const scheduled = await ctx.api("POST", `/api/schedules/${napScheduleId}/run`);
      const napRun = ctx.db.get<{ status: string; error: string | null }>(
        sql`SELECT status, error FROM script_runs WHERE "scheduleId" = ${napScheduleId}`,
      );
      expect(
        Date.now() - askedAt < 3_000 &&
          String(asRecord(scheduled.json).error).includes("Too many runs") &&
          napRun?.status === "failed" &&
          String(napRun.error).includes(`at most ${EXTENSION_CONCURRENT_SCRIPT_RUNS} script runs`),
        `a scheduled fire while the workflow holds every slot: ${Date.now() - askedAt} ms, HTTP ${scheduled.status} ${scheduled.text.slice(0, 300)}, ${JSON.stringify(napRun)}`,
      );
      // A node that waited keeps the rest of its budget, and its timeout names the wait. A node
      // of a run cancelled while it waited never runs its script.
      const late = (await triggerWorkflow(ctx, lateId, {}, { wait: false })).runId;
      const dropped = (await triggerWorkflow(ctx, droppedId, {}, { wait: false })).runId;
      const waits = await pollUntil(
        async () =>
          (await getRunDetail(ctx, dropped)).steps.some((s) => s.status === "running") &&
          (await getRunDetail(ctx, late)).steps.some((s) => s.status === "running"),
        10_000,
        100,
      );
      expect(waits, "the late and the dropped node never started to wait");
      expectStatus(
        await ctx.api("POST", `/api/workflow-runs/${dropped}/cancel`),
        [200],
        "cancel the run of a waiting node",
      );
      const fanOutDetail = await waitForRun(ctx, fanOut, "completed", 60_000, "the fan-out run");
      const spans = napSpans(fanOutDetail.steps);
      expect(
        spans.length === FAN_OUT &&
          spans.every((s) => s.end > s.start) &&
          mostAtOnce(spans) <= EXTENSION_CONCURRENT_SCRIPT_RUNS,
        `script runs of the extension at once: ${mostAtOnce(spans)} of ${JSON.stringify(spans)}`,
      );
      const lateDetail = await waitForRun(ctx, late, "failed", 30_000, "the late run");
      expect(
        /Step timed out after 14000ms, \d+ ms of it waiting for a free script run slot of the extension \(at most 8 at once\)/.test(
          JSON.stringify(lateDetail.steps),
        ),
        `the timeout of a node that waited: ${JSON.stringify(lateDetail.steps).slice(0, 600)}`,
      );
      // The dropped node got its slot with the first free ones, then saw its run ended.
      await Bun.sleep(2_000);
      const droppedMark = await ctx.api(
        "GET",
        `/api/kv/_/${encodeURIComponent(`extension:${aId}`)}/${encodeURIComponent(`dropped-${mark}`)}`,
      );
      expect(
        droppedMark.status === 404,
        `a cancelled run's waiting node ran its script: HTTP ${droppedMark.status} ${droppedMark.text.slice(0, 200)}`,
      );

      // ---------------------------------------------------------------- after a version change
      // Version 2 changes its script and drops the nesting script and workflow. An admin installs
      // it, so it gets its grants and activates.
      const upgraded = await ctx.api("POST", "/api/extensions/install", {
        apiKey: admin.token,
        body: {
          manifest: aManifest("2.0.0", false),
          files: { ...aFiles, "scripts/echo.ts": ECHO_SCRIPT_V2 },
        },
      });
      expectStatus(upgraded, [200], "install version 2");
      expect(
        asRecord(asRecord(upgraded.json).extension).activeVersion === 2,
        `version 2 did not activate: ${upgraded.text.slice(0, 400)}`,
      );
      const ranV2 = await ask(`run/${a}-echo`);
      expect(
        ranV2.success === true &&
          JSON.stringify(ranV2.result) === JSON.stringify({ echo: "hook", v: 2 }),
        `run its version 2 script: ${JSON.stringify(ranV2)}`,
      );
      expectForbidden(await ask(`run/${a}-nest`), "a script that version 2 dropped");
      // A detached script is the user's, also after an edit.
      const echoId = idOf(ctx, "scripts", `${a}-echo`);
      expectStatus(
        await ctx.api("POST", `/api/assets/script/${echoId}/detach`),
        [200],
        "detach its script",
      );
      expectForbidden(await ask(`run/${a}-echo`), "a detached script");
      await upsertScript(ctx, leadId, {
        name: `${a}-echo`,
        scope: "global",
        description: "Edited after detach",
        source: ECHO_SCRIPT,
      });
      expectForbidden(await ask(`run/${a}-echo`), "a detached and edited script");

      // ---------------------------------------------------------------- the per-minute limit
      // One agent-task node of its workflow first: send-task and the node share one count, so
      // the burst gets one call fewer.
      const asked = (await triggerWorkflow(ctx, askId)).runId;
      await waitForRun(ctx, asked, "waiting", 30_000, "the agent-task node run");
      const nodeTask = ctx.db.get<{ id: string; creatorAgentId: string | null }>(
        sql`SELECT id, "creatorAgentId" FROM agent_tasks WHERE "workflowRunId" = ${asked}`,
      );
      taskIds.push(asString(nodeTask?.id, "the node's task id"));
      expect(
        nodeTask?.creatorAgentId === `extension:${aId}@2`,
        `node task: ${JSON.stringify(nodeTask)}`,
      );
      creating += 1;
      firstCreatingAt ||= Date.now();
      const burst = asRecord(
        JSON.parse(
          expectToolError(
            await (async () => {
              const session = await ctx.connectMcp(workerId);
              try {
                return await callTool(session, "kv-get", { key: `${mark}-burst/80` });
              } finally {
                await session.close();
              }
            })(),
            "the burst probe",
          ).message,
        ),
      );
      const burstIds = (burst.ids as string[]) ?? [];
      taskIds.push(...burstIds);
      const withinOneMinute = Date.now() - firstCreatingAt < 50_000;
      // The node ran just before the burst and takes one place in the shared count, so the burst
      // stops below 60 however old the earlier calls are. The exact sum holds within the minute.
      expect(
        String(burst.refusal).includes("at most 60") &&
          burstIds.length < 60 &&
          (!withinOneMinute || burstIds.length + creating === 60),
        `the limit of creating calls: ${JSON.stringify({ sent: burstIds.length, creating, refusal: burst.refusal })}`,
      );
    } finally {
      for (const taskId of taskIds) await cancelQuietly(ctx, taskId);
      for (const id of extensionIds) {
        await ctx.api("POST", `/api/extensions/${id}/disable`);
        await ctx.api("DELETE", `/api/extensions/${id}`);
      }
      for (const id of personWorkflowIds) await ctx.api("DELETE", `/api/workflows/${id}`);
      if (leadId) {
        await ctx.api("DELETE", `/api/scripts/${person}-echo?scope=global`, { agentId: leadId });
      }
      // People cannot be deleted: leave the extra admin without admin rights.
      if (adminUserId) {
        await ctx.api("PUT", `/api/users/${adminUserId}/roles`, { body: { roles: ["viewer"] } });
      }
      for (const id of configIds) if (id) await ctx.api("DELETE", `/api/config/${id}`);
    }
    await forcedGrants(ctx, mark);
  },
};

/** Tools whose grant row the fixture forces: denied tools, a tool outside both lists, a control. */
const FORCED_DENIED = [
  "set-config",
  "list-config",
  "manage-user",
  "script-upsert",
  "create-workflow",
  "delete-schedule",
  "skill-install",
  "app-upsert",
  "create_page",
  "slack-create-channel",
  "extension-enable",
  "runtime-pool-upsert",
  "mcp-server-create",
];
// Not grantable yet: a later PR opens workflow runs that an extension starts.
const FORCED_OUTSIDE = [
  "trigger-workflow",
  "retry-workflow-run",
  "cancel-task",
  "steer-task",
  "poll-task",
  "memory-store",
];
const FORCED_CONTROL = "list-workflows";

/**
 * A principal-mode installation whose active version holds a grant row for every tool in
 * FORCED_DENIED, FORCED_OUTSIDE and FORCED_CONTROL (a direct database write, as a bug or an older
 * release could leave), with a live run credential.
 */
function forcedFixture(
  base: DbFixture,
  extensionId: string,
): { fixture: DbFixture; token: string } {
  const token = `aseext_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex")}`;
  const now = new Date().toISOString();
  const edited = editDbFixture(base, `${base.name}-forced`, (db) => {
    db.run(`UPDATE extensions SET identityMode = 'principal' WHERE id = ?`, [extensionId]);
    db.run(`UPDATE extension_versions SET identityMode = 'principal' WHERE extensionId = ?`, [
      extensionId,
    ]);
    const contentHash = db.get<{ contentHash: string }>(
      "SELECT contentHash FROM extension_versions WHERE extensionId = ? AND version = 1",
      [extensionId],
    )?.contentHash;
    if (!contentHash) throw new Error("forced fixture: version 1 is missing");
    for (const operation of [...FORCED_DENIED, ...FORCED_OUTSIDE, FORCED_CONTROL]) {
      db.run(
        `INSERT INTO extension_permissions (extensionId, version, operation, contentHash, createdAt)
         VALUES (?, 1, ?, ?, ?)`,
        [extensionId, operation, contentHash, now],
      );
    }
    db.run(
      `INSERT INTO extension_run_credentials (id, tokenHash, extensionId, version, contentHash, expiresAt, createdAt)
       VALUES (?, ?, ?, 1, ?, ?, ?)`,
      [
        `${extensionId}-credential`,
        createHash("sha256").update(token).digest("hex"),
        extensionId,
        contentHash,
        new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        now,
      ],
    );
  });
  return { fixture: edited.fixture, token };
}

/** No grant row opens a denied tool or a tool outside the grantable list. */
async function forcedGrants(ctx: ScenarioContext, mark: string): Promise<void> {
  const id = `forced-${mark}`;
  const name = `e2e-forced-${mark}`;
  // A legacy-mode package with server-ref workflow input: it runs as on main.
  const legacyName = `e2e-legacy-ops-${mark}`;
  const legacySecret = `E2E_LEGACY_SECRET_${mark.toUpperCase()}`;
  const legacy = {
    manifest: {
      name: legacyName,
      description: "Legacy server-ref input",
      version: "1.0.0",
      runtime: "api",
      assets: {
        hooks: "hooks.ts",
        scripts: [
          { name: `${legacyName}-echo`, file: "scripts/echo.ts", description: "Echo" },
          { name: `${legacyName}-nap`, file: "scripts/nap.ts", description: "Nap" },
        ],
        workflows: [{ file: "workflows/leaky.yaml" }, { file: "workflows/fanout.yaml" }],
      },
    },
    files: {
      "hooks.ts": NO_HOOKS,
      "scripts/echo.ts": ECHO_SCRIPT,
      "scripts/nap.ts": NAP_SCRIPT,
      "workflows/leaky.yaml": leakyWorkflow(
        `${legacyName}-leaky`,
        `${legacyName}-echo`,
        legacySecret,
      ),
      "workflows/fanout.yaml": fanOutFile(`${legacyName}-fanout`, `${legacyName}-nap`),
    },
  };
  const base = await legacyExtensionsFixture(`extension-runtime-ops-${mark}`, [
    { id: `legacy-${mark}`, name: legacyName, ...legacy, enabled: true },
    {
      id,
      name,
      manifest: {
        name,
        description: "Forced grants",
        version: "1.0.0",
        runtime: "api",
        assets: { hooks: "hooks.ts" },
      },
      files: { "hooks.ts": NO_HOOKS },
      enabled: true,
    },
  ]);
  const { fixture, token } = forcedFixture(base, id);
  const sut = await ctx.startFixtureSut(fixture, { EXTENSION_ALLOW_INLINE_INSTALL: "true" });
  try {
    // Installing the same bundle again adds its assets and keeps it legacy.
    expectStatus(
      await sut.api("PUT", "/api/config", {
        body: { scope: "global", key: legacySecret, value: "legacy-secret", isSecret: true },
      }),
      [200, 201],
      "store the legacy package's secret",
    );
    const reinstalled = await sut.api("POST", "/api/extensions/install", { body: legacy });
    expectStatus(reinstalled, [200], "add the legacy package's assets");
    expect(
      asRecord(asRecord(reinstalled.json).extension).identityMode === "legacy",
      `the legacy package left legacy mode: ${reinstalled.text.slice(0, 300)}`,
    );
    for (const action of ["disable", "enable"]) {
      expectStatus(
        await sut.api("POST", `/api/extensions/legacy-${mark}/${action}`),
        [200],
        `${action} the legacy package`,
      );
    }
    const runLegacy = async (workflow: string, label: string) => {
      const workflowId = asString(
        sut.db.get<{ id: string }>(sql`SELECT id FROM workflows WHERE name = ${workflow}`)?.id,
        `${label} id`,
      );
      const triggered = await sut.api("POST", `/api/workflows/${workflowId}/trigger?wait=false`, {
        body: {},
      });
      expectStatus(triggered, [201], `trigger ${label}`);
      const runId = asString(asRecord(triggered.json).runId, `${label} run id`);
      let detail: Record<string, unknown> = {};
      for (let i = 0; i < 160 && !["completed", "failed"].includes(String(detail.status)); i++) {
        await Bun.sleep(250);
        const json = asRecord((await sut.api("GET", `/api/workflow-runs/${runId}`)).json);
        detail = { ...asRecord(json.run), steps: json.steps };
      }
      expect(detail.status === "completed", `${label}: ${JSON.stringify(detail).slice(0, 600)}`);
      return detail.steps as Array<Record<string, unknown>>;
    };
    await runLegacy(`${legacyName}-leaky`, "a legacy package run with secret input");
    // A legacy package's scripts run as its agent: no limit of the extension's run slots.
    const legacySpans = napSpans(
      await runLegacy(`${legacyName}-fanout`, "a legacy package fan-out"),
    );
    expect(
      mostAtOnce(legacySpans) > EXTENSION_CONCURRENT_SCRIPT_RUNS,
      `legacy script runs at once: ${mostAtOnce(legacySpans)} of ${JSON.stringify(legacySpans)}`,
    );

    const bridge = (tool: string) =>
      sut.api("POST", "/api/mcp-bridge", { apiKey: token, body: { tool, args: {} } });
    const control = await bridge(FORCED_CONTROL);
    expect(
      control.status === 200 && asRecord(control.json).success === true,
      `the forced control grant did not work: HTTP ${control.status} ${control.text.slice(0, 300)}`,
    );
    for (const tool of FORCED_DENIED) {
      const called = await bridge(tool);
      expect(
        called.status === 403 &&
          String(asRecord(called.json).error).includes(`no grant can give an extension "${tool}"`),
        `forced ${tool}: HTTP ${called.status} ${called.text.slice(0, 300)}`,
      );
    }
    for (const tool of FORCED_OUTSIDE) {
      const called = await bridge(tool);
      expect(
        called.status === 403 &&
          String(asRecord(called.json).error).includes(`no runtime grant for "${tool}"`),
        `forced ${tool}: HTTP ${called.status} ${called.text.slice(0, 300)}`,
      );
    }
  } finally {
    await sut.stop();
  }
}
