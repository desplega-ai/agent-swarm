import { createHash } from "node:crypto";
import { type DbFixture, editDbFixture, sql } from "../db";
import { asRecord, asString, expect, expectStatus } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import { cancelQuietly, createAssignedTask } from "./core-helpers";
import { adminToken, grantActiveVersion, legacyExtensionsFixture } from "./extension-helpers";
import { callTool, expectToolError } from "./knowledge-helpers";
import { getLead, upsertScript } from "./script-helpers";
import { createWorkflow, registerWorker, triggerWorkflow, waitForRun } from "./workflow-helpers";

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
 * - the workflow tools list, read, trigger, list runs, read a run and retry a run only of a
 *   workflow that its own package manages: never another extension's or a person's. A run it
 *   triggers acts as the extension and records it as the trigger;
 * - `script-run` runs only a script of its own package, by name, from a hook: never another
 *   extension's or a person's script, never inline source, and never from inside a run.
 * A grant row forced into `extension_permissions` (a fixture) opens no denied tool and no tool
 * outside the grantable list, while a forced grantable row works.
 */

type Json = Record<string, unknown>;

/** The tools this scenario opens, as the install scan reports them. */
const OPENED = [
  "get-task-details",
  "get-workflow",
  "get-workflow-run",
  "list-workflow-runs",
  "list-workflows",
  "retry-workflow-run",
  "script-run",
  "send-task",
  "trigger-workflow",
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
    runId: data.runId,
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
    const task = "e2e runtime ops ${mark} " + args.key;
    let result: unknown;
    try {
      if (op === "send") {
        const extra =
          first === "parent" ? { parentTaskId: second }
          : first === "requester" ? { requestedByUserId: second }
          : first === "lead" ? { leadOnly: true }
          : first === "slack" ? { slackChannelId: "C0E2EOPS", slackThreadTs: "1700000000.000100" }
          : {};
        result = await ctx.swarm.task_send({ task, allowDuplicate: true, ...extra });
      } else if (op === "get") {
        result = await ctx.swarm.task_get({ taskId: first });
      } else if (op === "list") {
        result = await ctx.swarm.workflow_list({});
      } else if (op === "getwf") {
        result = await ctx.swarm.workflow_get({ id: first });
      } else if (op === "trigger") {
        result = await ctx.swarm.workflow_trigger({ id: first, wait: false });
      } else if (op === "runs") {
        result = await ctx.swarm.workflow_listRuns({ workflowId: first });
      } else if (op === "getrun") {
        result = await ctx.swarm.workflow_getRun({ id: first });
      } else if (op === "retry") {
        result = await ctx.swarm.workflow_retryRun({ id: first });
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

const NO_HOOKS = `import type { SwarmExtension } from "swarm-extension";

const extension: SwarmExtension = () => {};

export default extension;
`;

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
  runId?: string;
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
      for (const [key, value] of [
        ["EXTENSION_ALLOW_INLINE_INSTALL", "true"],
        // A hook here runs a script and starts runs: keep it clear of the 5 s handler limit.
        ["EXTENSION_HANDLER_TIMEOUT_MS", "30000"],
      ]) {
        const flag = await ctx.api("PUT", "/api/config", {
          body: { scope: "global", key, value, isSecret: false },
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
      const personWorkflow = async (suffix: string, args: Json) => {
        const id = await createWorkflow(ctx, `${person}-${suffix}`, {
          nodes: [
            {
              id: "step",
              type: "swarm-script",
              config: { scriptName: `${person}-echo`, scope: "global", args },
            },
          ],
        });
        personWorkflowIds.push(id);
        return id;
      };
      const personWorkflowId = await personWorkflow("flow", { label: "person" });
      const personRun = (await triggerWorkflow(ctx, personWorkflowId)).runId;
      await waitForRun(ctx, personRun, "completed", 30_000, "the person's workflow run");
      const personFailing = await personWorkflow("failing", { fail: "yes" });
      const personFailedRun = (await triggerWorkflow(ctx, personFailing)).runId;
      await waitForRun(ctx, personFailedRun, "failed", 30_000, "the person's failed run");
      const foreignTask = await createAssignedTask(
        ctx,
        workerId,
        `e2e runtime ops ${mark} foreign`,
      );
      taskIds.push(foreignTask);

      // The extension under test.
      const installedA = await installInline(ctx, {
        manifest: {
          name: a,
          description: "Runtime ops",
          version: "1.0.0",
          runtime: "api",
          assets: {
            hooks: "hooks.ts",
            scripts: [
              { name: `${a}-echo`, file: "scripts/echo.ts", description: "Echo" },
              { name: `${a}-nest`, file: "scripts/nest.ts", description: "Nest" },
            ],
            workflows: [
              { file: "workflows/flow.yaml" },
              { file: "workflows/failing.yaml" },
              { file: "workflows/nest.yaml" },
            ],
          },
        },
        files: {
          "hooks.ts": opsHooks(mark),
          "scripts/echo.ts": ECHO_SCRIPT,
          "scripts/nest.ts": NEST_SCRIPT(`${a}-echo`),
          "workflows/flow.yaml": workflowFile(`${a}-flow`, `${a}-echo`, { label: "flow" }),
          "workflows/failing.yaml": workflowFile(`${a}-failing`, `${a}-echo`, { fail: "yes" }),
          "workflows/nest.yaml": workflowFile(`${a}-nest`, `${a}-nest`, {}),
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
      const failingId = idOf(ctx, "workflows", `${a}-failing`);
      const nestId = idOf(ctx, "workflows", `${a}-nest`);
      const bFlowId = idOf(ctx, "workflows", `${b}-flow`);

      const ask = async (key: string): Promise<Report> => {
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
        [`trigger/${flowId}`, "trigger-workflow"],
        [`runs/${flowId}`, "list-workflow-runs"],
        [`getrun/${personRun}`, "get-workflow-run"],
        [`retry/${personRun}`, "retry-workflow-run"],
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

      // ---------------------------------------------------------------- workflows
      const listed = await ask("list");
      expect(
        listed.success === true &&
          JSON.stringify([...(listed.workflowIds ?? [])].sort()) ===
            JSON.stringify([flowId, failingId, nestId].sort()),
        `list-workflows shows only its own: ${JSON.stringify(listed)}`,
      );
      const read = await ask(`getwf/${flowId}`);
      expect(
        read.success === true && read.workflowId === flowId,
        `get-workflow: ${JSON.stringify(read)}`,
      );
      expectForbidden(await ask(`getwf/${bFlowId}`), "another extension's workflow");
      expectForbidden(await ask(`getwf/${personWorkflowId}`), "a person's workflow");
      expectForbidden(await ask(`trigger/${bFlowId}`), "trigger another extension's workflow");
      expectForbidden(await ask(`trigger/${personWorkflowId}`), "trigger a person's workflow");
      expectForbidden(await ask(`runs/${personWorkflowId}`), "the runs of a person's workflow");
      expectForbidden(await ask(`getrun/${personRun}`), "a person's run");
      expectForbidden(await ask(`retry/${personFailedRun}`), "retry a person's failed run");

      const triggered = await ask(`trigger/${flowId}`);
      const ownRun = asString(
        triggered.runId,
        `trigger its workflow: ${JSON.stringify(triggered)}`,
      );
      await waitForRun(ctx, ownRun, "completed", 30_000, "the extension's run");
      const runRow = ctx.db.get<{ principal: string; triggeredByAgentId: string | null }>(
        sql`SELECT principal, "triggeredByAgentId" FROM workflow_runs WHERE id = ${ownRun}`,
      );
      expect(
        runRow?.triggeredByAgentId === actor &&
          asRecord(JSON.parse(runRow.principal)).ok === "extension" &&
          asRecord(JSON.parse(runRow.principal)).extensionId === aId,
        `the run acts as the extension and records it: ${JSON.stringify(runRow)}`,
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
      const failed = (await triggerWorkflow(ctx, failingId)).runId;
      await waitForRun(ctx, failed, "failed", 30_000, "the failing run");
      const retried = await ask(`retry/${failed}`);
      expect(retried.success === true, `retry its failed run: ${JSON.stringify(retried)}`);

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
const FORCED_OUTSIDE = ["cancel-task", "steer-task", "poll-task", "memory-store"];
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
  const base = await legacyExtensionsFixture(`extension-runtime-ops-${mark}`, [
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
  const sut = await ctx.startFixtureSut(fixture);
  try {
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
