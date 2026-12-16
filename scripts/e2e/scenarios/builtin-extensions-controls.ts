import { createHmac } from "node:crypto";
import { sql, sqlIdent } from "../db";
import { asRecord, asRecords, asString, expect, expectStatus, pollUntil } from "../http";
import type { FixtureSut, Scenario, ScenarioContext } from "../run";
import { createUser, grantFixtureAdmin } from "./core-helpers";
import { installedAssetId, installInlineBundle } from "./extensions-asset-kinds";
import {
  callTool,
  expectToolError,
  expectToolOk,
  registerLead,
  registerWorker,
} from "./platformb-helpers";
import { upsertScript } from "./script-helpers";
import {
  createWorkflow,
  expectRunStatus,
  getRunDetail,
  type RunDetail,
  respondApproval,
  triggerWorkflow,
  waitForApproval,
} from "./workflow-helpers";

async function checkGuards(ctx: ScenarioContext, coreId: string, dreamingId: string, lead: string) {
  const { api } = ctx;
  const connection = await ctx.connectMcp(lead);
  try {
    const list = expectToolOk(await callTool(connection, "extension-list"), "list built-ins");
    const rows = asRecords(list.data, "extensions");
    expect(
      rows.length === 6 &&
        rows.every((r) => r.source === "builtin" && r.required === (r.id === coreId)),
      "MCP lost source or required status",
    );
    const core = `/api/extensions/${coreId}`;
    const dreaming = `/api/extensions/${dreamingId}`;
    const read = await api("GET", core);
    expectStatus(read, [200], "read the required group");
    const detail = asRecord(asRecord(read.json).extension);
    expect(
      detail.source === "builtin" && detail.required === true,
      "core detail omitted required status",
    );
    expectStatus(
      await api("PATCH", core, { body: { required: false } }),
      [400],
      "refuse a required override",
    );
    expectStatus(await api("POST", `${core}/disable`), [409], "keep required group enabled");
    expectToolError(
      await callTool(connection, "extension-disable", { id: coreId }),
      "required",
      "MCP required disable",
    );
    expectStatus(await api("DELETE", core), [409], "protect enabled built-in");
    expectToolOk(
      await callTool(connection, "extension-disable", { id: dreamingId }),
      "disable optional group",
    );
    expectStatus(await api("DELETE", dreaming), [409], "protect disabled built-in");
    expectToolError(
      await callTool(connection, "extension-delete", { id: dreamingId }),
      "built-in",
      "MCP disabled uninstall",
    );
    expectStatus(
      await api("POST", `${dreaming}/activate-version`, { body: { version: 1 } }),
      [409],
      "refuse manual built-in activation",
    );
    expectToolError(
      await callTool(connection, "extension-activate-version", { id: dreamingId, version: 1 }),
      "server upgrade",
      "MCP manual activation",
    );
    const collision = {
      manifest: {
        name: "swarm-dreaming",
        description: "Name collision",
        version: "2.0.0",
        runtime: "api",
        assets: { hooks: "hooks.ts" },
      },
      files: { "hooks.ts": "export default () => {};" },
    };
    expectStatus(
      await api("POST", "/api/extensions/install", { body: collision }),
      [409],
      "prevent inline overwrite",
    );
    expectToolError(
      await callTool(connection, "extension-install", collision),
      "reserved",
      "MCP inline overwrite",
    );
    const enabled = expectToolOk(
      await callTool(connection, "extension-enable", { id: dreamingId }),
      "enable optional group",
    );
    expect(
      enabled.data.id === dreamingId &&
        enabled.data.source === "builtin" &&
        enabled.data.required === false &&
        enabled.data.enabled === true &&
        enabled.data.activeVersion === 1,
      "activation changed built-in identity",
    );
    const schedule = installedAssetId(ctx, dreamingId, "schedule");
    const timing = async () => asRecord((await api("GET", `/api/schedules/${schedule}`)).json);
    const before = await timing();
    expect(before.enabled && before.nextRunAt, "re-enabling the parent lost the original schedule");
    expectStatus(await api("POST", `${dreaming}/enable`), [200], "repeat parent enable");
    const after = await timing();
    expect(
      before.nextRunAt === after.nextRunAt && before.lastUpdatedAt === after.lastUpdatedAt,
      "repeat enable reset the schedule",
    );
  } finally {
    await connection.close();
  }
}

function checkOrigin(ctx: ScenarioContext, runId: string, id: string, agentId?: string) {
  const row = ctx.db.get<{ principal: string }>(
    sql`SELECT principal FROM workflow_runs WHERE id = ${runId}`,
  );
  expect(row?.principal, "missing execution identity");
  const caller = asRecord(JSON.parse(row.principal));
  expect(
    caller.kind === (agentId ? "builtin" : "extension") &&
      caller.extensionId === id &&
      caller.version === 1 &&
      caller.agentId === agentId &&
      !Object.hasOwn(caller, "ok"),
    `incorrect stored principal ${row.principal}`,
  );
  if (agentId)
    expect(
      ctx.db.get(
        sql`SELECT 1 FROM extension_origins WHERE kind = 'workflow-run' AND "entityId" = ${runId} AND "extensionId" = ${id} AND version = 1`,
      ),
      "missing versioned workflow origin",
    );
}

async function ordinaryControl(ctx: ScenarioContext, worker: string) {
  const name = `ordinary-${ctx.nonce}`;
  const script = `${name}-echo`;
  const installed = await installInlineBundle(
    ctx,
    {
      name,
      description: "Ordinary caller control",
      version: "1.0.0",
      runtime: "api",
      assets: {
        scripts: [{ name: script, file: "echo.ts", description: "Echo" }],
        workflows: [{ file: "flow.json" }],
      },
    },
    {
      "echo.ts": "export default async function run() { return 7; }",
      "flow.json": JSON.stringify({
        name: `${name}-flow`,
        definition: {
          nodes: [
            { id: "echo", type: "swarm-script", config: { scriptName: script, scope: "global" } },
          ],
        },
      }),
    },
  );
  const id = asString(installed.id, "ordinary ID");
  expect(
    installed.source === "inline" && installed.required === false,
    "ordinary installation gained built-in status",
  );
  expectStatus(
    await ctx.api("POST", `/api/extensions/${id}/enable`),
    [200],
    "enable ordinary package",
  );
  const { runId } = await triggerWorkflow(
    ctx,
    installedAssetId(ctx, id, "workflow"),
    {},
    { agentId: worker, wait: false },
  );
  await expectRunStatus(ctx, runId, "completed");
  checkOrigin(ctx, runId, id);
}

async function externalPrerequisite(ctx: ScenarioContext, lead: string) {
  const name = "claude-code-changelog-check";
  const target = ctx.db.get<{ id: string }>(
    "SELECT id FROM workflows WHERE name='claude-code-changelog-watch'",
  );
  expect(target, "missing external prerequisite consumer");
  const enable = () =>
    ctx.api("PUT", `/api/workflows/${target.id}`, { agentId: lead, body: { enabled: true } });
  const body = {
    name,
    description: "Local stand-in",
    intent: "Resolve the exact prerequisite",
    source: "export default async function run() { return 1; }",
  };
  await upsertScript(ctx, lead, { ...body, scope: "agent" });
  const missing = await enable();
  expectStatus(missing, [400], "an agent script cannot satisfy a global prerequisite");
  expect(missing.text.includes(name), "missing prerequisite was not named");
  await upsertScript(ctx, lead, { ...body, scope: "global" });
  expectStatus(await enable(), [200], "resolve an explicitly declared global dependency");

  const sweep = "pr-review-status-sweep";
  const consumer = ctx.db.get<{ id: string }>(sql`SELECT id FROM workflows WHERE name=${sweep}`);
  expect(consumer, "missing agent-scoped prerequisite consumer");
  const enableSweep = () =>
    ctx.api("PUT", `/api/workflows/${consumer.id}`, {
      agentId: lead,
      body: { enabled: true, params: { REPO_URL: "local/repository" } },
    });
  await upsertScript(ctx, lead, { ...body, name: sweep, scope: "global" });
  const wrongScope = await enableSweep();
  expectStatus(wrongScope, [400], "a global script cannot satisfy an agent prerequisite");
  expect(wrongScope.text.includes(sweep), `missing agent prerequisite: ${wrongScope.text}`);
  await upsertScript(ctx, lead, { ...body, name: sweep, scope: "agent" });
  expectStatus(await enableSweep(), [200], "resolve the caller's own agent prerequisite");
}

async function taskAndWebhookChecks(ctx: ScenarioContext, lead: string) {
  const { db, api } = ctx;
  const taskSchedule = db.get<{ id: string }>(
    "SELECT id FROM scheduled_tasks WHERE name='daily-status-report'",
  );
  expect(taskSchedule, "missing report schedule");
  const run = await api("POST", `/api/schedules/${taskSchedule.id}/run`, { agentId: lead });
  expectStatus(run, [200], "run a built-in task schedule");
  const taskId = asString(asRecord(asRecord(run.json).task).id, "scheduled task ID");
  expect(
    db.get(sql`SELECT 1 FROM extension_origins o JOIN extension_assets a ON a."extensionId"=o."extensionId"
    WHERE o.kind='task' AND o."entityId"=${taskId} AND o.version=1 AND a.kind='schedule' AND a."assetId"=${taskSchedule.id}`),
    "the built-in task lost its package origin",
  );

  const workflow = db.get<{ id: string }>("SELECT id FROM workflows WHERE name='autopilot'");
  expect(workflow, "missing task workflow");
  const secret = crypto.randomUUID();
  expectStatus(
    await api("PUT", `/api/workflows/${workflow.id}`, {
      body: {
        params: { REPO_URL: "local/repository" },
        triggers: [{ type: "webhook", hmacSecret: secret }],
        enabled: true,
      },
    }),
    [200],
    "configure a task-only webhook",
  );
  const rawBody = JSON.stringify({ request: "local fixture" });
  const signature = `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;
  const event = await api("POST", `/api/webhooks/${workflow.id}`, {
    apiKey: null,
    rawBody,
    headers: { "X-Hub-Signature-256": signature, "Content-Type": "application/json" },
  });
  expectStatus(event, [201], "start a built-in workflow from a signed webhook");
  const runId = asString(asRecord(event.json).runId, "webhook run");
  await expectRunStatus(ctx, runId, "waiting");
  const row = db.get<{ principal: string }>(
    sql`SELECT principal FROM workflow_runs WHERE id=${runId}`,
  );
  const caller = asRecord(JSON.parse(row!.principal));
  expect(
    caller.kind === "builtin" && !caller.agentId && !caller.userId && caller.version === 1,
    "the webhook acquired a caller",
  );
  expect(
    db.get(sql`SELECT 1 FROM agent_tasks WHERE "workflowRunId"=${runId}`),
    "the webhook did not create its first task",
  );
}

async function timerChecks(ctx: ScenarioContext, fixture: FixtureSut, id: string, coreId: string) {
  const { db, api } = ctx;
  const workflow = installedAssetId(ctx, id, "workflow", "dreaming");
  const schedule = installedAssetId(ctx, id, "schedule", "dreaming-daily");
  const path = `/api/schedules/${schedule}`;
  const flow = `/api/workflows/${workflow}`;
  const runs = () =>
    db.query<{ id: string }>(sql`SELECT id FROM workflow_runs WHERE "workflowId"=${workflow}`);
  const timing = async (target: string) => asRecord((await api("GET", target)).json);
  const tick = async (target: string) => {
    const due = new Date(Date.now() + 1100).toISOString();
    expectStatus(
      await api("PATCH", target, { body: { nextRunAt: due } }),
      [200],
      "schedule a real occurrence",
    );
    return due;
  };
  const repeatedCallerReviewPrefix =
    /Execution paused for caller review:\s*Execution paused for caller review:/i;
  const paused = async (reason: RegExp, target = path) => {
    const before = await timing(target);
    const count = runs().length;
    const due = await tick(target);
    const found = await pollUntil(
      async () => reason.test(String((await timing(target)).lastErrorMessage)),
      15000,
      200,
    );
    const after = await timing(target);
    const diag = String(after.lastErrorMessage ?? "");
    expect(found, `missing timer refusal ${reason} (got ${diag})`);
    expect(
      !repeatedCallerReviewPrefix.test(diag),
      `timer refusal repeated the caller review prefix: ${diag}`,
    );
    expect(
      after.enabled === true &&
        after.nextRunAt === due &&
        after.lastRunAt === before.lastRunAt &&
        after.consecutiveErrors === before.consecutiveErrors &&
        runs().length === count,
      "caller review consumed a timer or created a run",
    );
  };
  expectStatus(
    await api("PUT", flow, { body: { cooldown: null } }),
    [200],
    "allow isolated repeated runs",
  );
  expectStatus(
    await api("POST", `${path}/run`),
    [403],
    "an operator without a caller cannot borrow the Lead",
  );
  await paused(/no lead/i);
  const lead = await registerLead(ctx, "real-builtin-lead");
  expect(
    await pollUntil(() => runs().length === 1, 15000, 200),
    "pristine timer did not resume with a real Lead",
  );
  checkOrigin(ctx, runs()[0]!.id, id, lead);
  const independent = await api("POST", "/api/schedules", {
    body: {
      name: "independent-dreaming-timer",
      cronExpression: "0 0 1 1 *",
      targetType: "workflow",
      workflowId: workflow,
    },
  });
  expectStatus(independent, [201], "create a separate timer for the built-in workflow");
  const independentPath = `/api/schedules/${asString(asRecord(independent.json).id, "timer ID")}`;
  await paused(/verified built-in schedule/i, independentPath);
  expectStatus(await api("DELETE", independentPath), [200], "remove the independent timer");
  const worker = await registerWorker(ctx, "real-builtin-worker");
  await checkGuards(ctx, coreId, id, lead);
  await ordinaryControl(ctx, worker);
  await externalPrerequisite(ctx, lead);
  await taskAndWebhookChecks(ctx, lead);
  const userId = await createUser(ctx, "builtin-caller");
  await grantFixtureAdmin(ctx, userId);
  const token = await api("POST", `/api/users/${userId}/mcp-tokens`, { body: {} });
  expectStatus(token, [200], "create a dashboard user token");
  const apiKey = asString(asRecord(token.json).plaintext, "user token");
  const human = await api("POST", `${path}/run`, { apiKey });
  expectStatus(human, [200], "signed-in user runs a built-in schedule");
  const runId = asString((asRecord(human.json).workflowRunIds as string[])[0], "user schedule run");
  const stored = db.get<{ principal: string }>(
    sql`SELECT principal FROM workflow_runs WHERE id=${runId}`,
  );
  const actor = asRecord(JSON.parse(stored!.principal));
  expect(
    actor.kind === "builtin" &&
      actor.extensionId === id &&
      actor.userId === userId &&
      !actor.agentId,
    "human manual run borrowed another identity",
  );
  const taskFlow = db.get<{ id: string }>("SELECT id FROM workflows WHERE name='autopilot'");
  expect(taskFlow, "missing task workflow");
  const direct = await api("POST", `/api/workflows/${taskFlow.id}/trigger?wait=false`, {
    apiKey,
    body: { request: "Manual fixture" },
  });
  expectStatus(direct, [201], "start a built-in workflow as a user");
  const directId = asString(asRecord(direct.json).runId, "direct workflow run");
  await expectRunStatus(ctx, directId, "waiting");
  const directRow = db.get<{ principal: string }>(
    sql`SELECT principal FROM workflow_runs WHERE id=${directId}`,
  );
  const directActor = asRecord(JSON.parse(directRow!.principal));
  expect(
    directActor.kind === "builtin" && directActor.userId === userId && !directActor.agentId,
    "direct workflow trigger lost its user",
  );
  const admin = await createUser(ctx, "builtin-second-admin");
  await grantFixtureAdmin(ctx, admin);
  const adminToken = await api("POST", `/api/users/${admin}/mcp-tokens`, { body: {} });
  expectStatus(adminToken, [200], "create a second administrator token");
  const other = { apiKey: asString(asRecord(adminToken.json).plaintext, "admin token"), body: {} };
  expectStatus(
    await api("POST", `/api/workflow-runs/${directId}/retry`, other),
    [403],
    "a second administrator cannot retry as the original user",
  );
  expectStatus(
    await api("POST", `/api/workflow-runs/${directId}/cancel`, other),
    [200],
    "a second administrator can stop the run",
  );
  await expectRunStatus(ctx, directId, "cancelled");
  const edit = async (params: Record<string, string>) => {
    const changed = await api("PUT", flow, { body: { params } });
    expectStatus(changed, [200], "configure built-in workflow");
    expect(
      asRecord(asRecord(changed.json).managedBy).extensionId === id,
      "params edit detached the workflow",
    );
  };
  await edit({ edited: "operator" });
  await paused(/workflow executable settings changed/i);
  // A manual trigger uses the actual agent, even when a Lead exists.
  const manual = await triggerWorkflow(
    ctx,
    workflow,
    { dryRun: true },
    { agentId: worker, wait: false },
  );
  checkOrigin(ctx, manual.runId, id, worker);
  const disarm = await api("PATCH", path, {
    body: { nextRunAt: new Date(Date.now() + 86400000).toISOString() },
  });
  expectStatus(disarm, [200], "move pending occurrence out of the test window");
  await edit({});
  // A workflow principal refusal already carries the caller review prefix; the scheduler
  // must preserve that single prefix instead of repeating it.
  const retired = crypto.randomUUID();
  const retiredAt = new Date().toISOString();
  await fixture.restart({
    offline: [
      sql`INSERT INTO extension_identity_retirements (id, "extensionId", "extensionName", "agentSnapshot", "createdAt")
        VALUES (${retired}, ${id}, 'swarm-dreaming', '{}', ${retiredAt})`,
      sql`UPDATE workflows SET "createdByAgentId"=${retired} WHERE id=${workflow}`,
    ],
  });
  await paused(/legacy extension runs require ownership conversion/i);
  expectStatus(
    await api("PATCH", path, {
      body: { nextRunAt: new Date(Date.now() + 86400000).toISOString() },
    }),
    [200],
    "move pending occurrence out of the test window after retired-creator check",
  );
  // The replacement has the original name but no longer has the tracked ID.
  const stale = crypto.randomUUID();
  const replacement = installedAssetId(ctx, coreId, "script", "wait-for-task");
  await fixture.restart({
    offline: [
      sql`UPDATE workflows SET "createdByAgentId"=NULL WHERE id=${workflow}`,
      sql`DELETE FROM extension_identity_retirements WHERE id=${retired}`,
      sql`UPDATE scripts SET description='Operator edit' WHERE id=${replacement}`,
      sql`UPDATE extension_assets SET "assetId"=${stale} WHERE "extensionId"=${id} AND kind='workflow' AND "assetId"=${workflow}`,
    ],
  });
  const readiness = async () =>
    asRecord(asRecord((await api("GET", "/api/stats")).json).builtinExtensions);
  expect(
    db.get(
      sql`SELECT 1 FROM extension_assets WHERE "assetId"=${replacement} AND state='replaced'`,
    ) && (await readiness()).degraded === false,
    "a live operator copy should still supply required content",
  );
  expect(
    Boolean(
      db.get<{ enabled: number }>(
        "SELECT enabled FROM workflows WHERE name='pr-review-status-sweep'",
      )?.enabled,
    ),
    "restart forgot an operator-enabled agent prerequisite",
  );
  const state = db.get<{ state: string; assetId: string }>(
    sql`SELECT state,"assetId" FROM extension_assets WHERE "extensionId"=${id} AND kind='workflow' AND name='dreaming'`,
  );
  expect(
    state?.state === "replaced" && state.assetId === stale,
    "a same-name workflow reclaimed a stale managed ID",
  );
  const after = await api("GET", flow);
  expectStatus(after, [200], "read same-name unowned workflow");
  expect(
    !asRecord(after.json).managedBy && !asRecord(after.json).replaces,
    "stale identity was projected by name",
  );
  const before = runs().length;
  const refused = await api("POST", `${path}/run`, { agentId: lead });
  const refusalError = String(asRecord(refused.json).error ?? "");
  const staleDiag = String((await timing(path)).lastErrorMessage ?? "");
  expect(
    refused.status === 403 &&
      /^Execution paused for caller review: /i.test(refusalError) &&
      !repeatedCallerReviewPrefix.test(refusalError) &&
      !repeatedCallerReviewPrefix.test(staleDiag) &&
      /identity|target|workflow|caller/i.test(refusalError) &&
      runs().length === before,
    `a stale workflow ID retained package execution or repeated the caller review prefix (status ${refused.status}): ${refusalError} / diag=${staleDiag}`,
  );
  expect(
    db.query("SELECT id FROM agents").length === 2,
    "an install or restart added a synthetic agent",
  );
  await fixture.restart({
    offline: [sql`UPDATE scripts SET name='local-wait-for-task' WHERE id=${replacement}`],
  });
  const missing = await readiness();
  expect(
    missing.degraded === true &&
      JSON.stringify(missing.requiredFailures) === '["swarm-core"]' &&
      !db.get("SELECT id FROM scripts WHERE name='wait-for-task'"),
    "a reservation without its required script must degrade readiness without creating a new script",
  );
}

const controlsEnv = (parent: ScenarioContext) => ({
  ...parent.llm.env,
  NODE_ENV: "test",
  HEARTBEAT_DISABLE: "true",
  OAUTH_REFRESH_SWEEP_DISABLE: "true",
  SEED_AUTOMATIONS_ENABLED: "true",
  EXTENSION_ALLOW_INLINE_INSTALL: "true",
  EXTENSION_ALLOW_LEAD_ACTIVATION: "true",
  // Only the local setup check uses these placeholders. GitHub stays disabled.
  GITHUB_DISABLE: "true",
  GITHUB_APP_ID: "424242",
  GITHUB_APP_PRIVATE_KEY: "local-placeholder",
  GITHUB_WEBHOOK_SECRET: "local-placeholder",
  SCHEDULER_INTERVAL_MS: "250",
});

const seedKinds = (value: "true" | "false") => ({
  SEED_SCRIPTS_ENABLED: value,
  SEED_SKILLS_ENABLED: value,
  SEED_WORKFLOWS_ENABLED: value,
  SEED_SCHEDULES_ENABLED: value,
});

/**
 * Operator copies without a creator exist before the first built-in install. Adoption
 * marks them replaced. They keep their own caller rules and get no package authority.
 * Runs pinned before adoption keep only a verified caller when they resume.
 * A managed built-in task timer starts a bound user workflow as that workflow's creator.
 */
async function independentCopyChecks(parent: ScenarioContext) {
  const fixture = await parent.startFixtureSut("empty", {
    ...controlsEnv(parent),
    ...seedKinds("false"),
  });
  try {
    const ctx = { ...parent, ...fixture };
    const { api, db } = ctx;
    expect(!db.get("SELECT id FROM extensions LIMIT 1"), "the first boot installed built-ins");
    const lead = await registerLead(ctx, "independent-copy-lead");
    const worker = await registerWorker(ctx, "independent-copy-worker");
    const helper = `independent-helper-${ctx.nonce}`;
    const script = { scope: "global", description: "Operator copy", intent: "Local fixture" };
    await upsertScript(ctx, lead, {
      ...script,
      name: helper,
      source: "export default async function run() { return { ok: true }; }",
    });
    await upsertScript(ctx, lead, {
      ...script,
      name: "swarm-update-check",
      source: "export default async function run() { return { independent: true }; }",
    });
    const create = async (path: string, body: Record<string, unknown>) => {
      const response = await api("POST", path, { body });
      expectStatus(response, [201], `create the operator copy ${body.name}`);
      return asString(asRecord(response.json).id, `${body.name} ID`);
    };
    const yearly = { cronExpression: "0 0 1 1 *", timezone: "UTC" };
    const template = "Custom user status prompt.";
    const taskTimer = await create("/api/schedules", {
      name: "daily-status-report",
      taskTemplate: template,
      ...yearly,
    });
    const scriptTimer = await create("/api/schedules", {
      name: "daily-swarm-update-check",
      targetType: "script",
      scriptName: "swarm-update-check",
      scriptArgs: { custom: true },
      ...yearly,
    });
    const secret = crypto.randomUUID();
    const probeNode = {
      id: "probe",
      type: "swarm-script",
      config: { scriptName: helper, scope: "global" },
    };
    const flow = await create("/api/workflows", {
      name: "ralph-loop",
      triggers: [{ type: "webhook", hmacSecret: secret }],
      definition: { nodes: [probeNode] },
    });
    // An unseeded script workflow behind a replaced workflow timer.
    const target = await create("/api/workflows", {
      name: `independent-target-${ctx.nonce}`,
      definition: { nodes: [probeNode] },
    });
    const flowTimer = await create("/api/schedules", {
      name: "daily-hn-briefing",
      targetType: "workflow",
      workflowId: target,
      ...yearly,
    });
    const gated = await create("/api/workflows", {
      name: "pr-review-status-sweep",
      triggers: [{ type: "webhook", hmacSecret: secret }],
      definition: {
        nodes: [
          {
            id: "gate",
            type: "human-in-the-loop",
            config: {
              title: "Resume after adoption",
              questions: [{ id: "go", type: "approval", label: "Go?" }],
              approvers: { policy: "any" },
            },
            next: { approved: "probe" },
          },
          probeNode,
        ],
      },
    });
    const copies = [
      { kind: "schedule", id: taskTimer, path: `/api/schedules/${taskTimer}` },
      { kind: "schedule", id: scriptTimer, path: `/api/schedules/${scriptTimer}` },
      { kind: "schedule", id: flowTimer, path: `/api/schedules/${flowTimer}` },
      { kind: "workflow", id: flow, path: `/api/workflows/${flow}` },
      { kind: "workflow", id: gated, path: `/api/workflows/${gated}` },
    ];
    for (const copy of copies) {
      const table = copy.kind === "schedule" ? "scheduled_tasks" : "workflows";
      const stored = db.get<{ createdByAgentId: string | null }>(
        sql`SELECT "createdByAgentId" FROM ${sqlIdent(table)} WHERE id = ${copy.id}`,
      );
      expect(stored && !stored.createdByAgentId, `${copy.kind} ${copy.id} has a creator`);
    }
    const principal = (runId: string) =>
      asRecord(
        JSON.parse(
          asString(
            db.get<{ principal: string }>(
              sql`SELECT principal FROM workflow_runs WHERE id = ${runId}`,
            )?.principal,
            "run principal",
          ),
        ),
      );
    const deliver = async (workflowId: string, request: string) => {
      const rawBody = JSON.stringify({ request });
      const event = await api("POST", `/api/webhooks/${workflowId}`, {
        apiKey: null,
        rawBody,
        headers: {
          "X-Hub-Signature-256": `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`,
          "Content-Type": "application/json",
        },
      });
      expectStatus(event, [201], "deliver a signed event without a caller");
      return asString(asRecord(event.json).runId, "event run");
    };

    // Runs that start before adoption pin a worker or no caller, then park on a gate.
    const pinnedWorker = (await triggerWorkflow(ctx, gated, {}, { agentId: worker, wait: false }))
      .runId;
    const pinnedEvent = await deliver(gated, "pinned-callerless");
    for (const runId of [pinnedWorker, pinnedEvent]) await waitForApproval(ctx, runId);
    const pinned = [principal(pinnedWorker), principal(pinnedEvent)];
    expect(
      pinned[0]!.ok === true &&
        pinned[0]!.agentId === worker &&
        pinned[1]!.ok === true &&
        !pinned[1]!.agentId &&
        !pinned[1]!.kind,
      `the pre-adoption runs pinned other callers: ${JSON.stringify(pinned)}`,
    );

    await fixture.restart({ env: seedKinds("true") });
    for (const copy of copies) {
      const owners = db.query<{ state: string }>(
        sql`SELECT state FROM extension_assets WHERE kind = ${copy.kind} AND "assetId" = ${copy.id}`,
      );
      const visible = asRecord((await api("GET", copy.path)).json);
      expect(
        owners.length === 1 &&
          owners[0]!.state === "replaced" &&
          !visible.managedBy &&
          visible.replaces,
        `${copy.kind} ${copy.id} is not an independent replacement`,
      );
    }
    const timing = async (id: string) => asRecord((await api("GET", `/api/schedules/${id}`)).json);
    const fire = async (id: string) => {
      const due = new Date(Date.now() + 1100).toISOString();
      expectStatus(
        await api("PATCH", `/api/schedules/${id}`, { body: { nextRunAt: due } }),
        [200],
        "schedule a real occurrence",
      );
      return due;
    };

    // After adoption a pinned worker resumes. A callerless pin pauses before its script.
    for (const runId of [pinnedWorker, pinnedEvent]) {
      const gate = await waitForApproval(ctx, runId);
      await respondApproval(ctx, asString(gate.id, "pinned gate"), { go: { approved: true } });
    }
    await expectRunStatus(ctx, pinnedWorker, "completed");
    let resumed: RunDetail | undefined;
    const pausedProbe = await pollUntil(
      async () => {
        resumed = await getRunDetail(ctx, pinnedEvent);
        return resumed.steps.some(
          (step) =>
            step.nodeId === "probe" &&
            step.status === "waiting" &&
            /replaced package workflow has no verified caller/i.test(String(step.error)),
        );
      },
      15000,
      200,
    );
    expect(
      pausedProbe &&
        resumed?.run.status === "waiting" &&
        principal(pinnedWorker).agentId === worker,
      `a pre-adoption pin resumed with another caller: ${JSON.stringify(resumed?.steps)}`,
    );

    // The replaced task timer dispatches an ordinary pool task.
    type TaskRow = {
      id: string;
      task: string;
      agentId: string | null;
      creatorAgentId: string | null;
    };
    const timerTasks = (id: string) =>
      db.query<TaskRow>(
        sql`SELECT id, task, "agentId", "creatorAgentId" FROM agent_tasks WHERE "scheduleId" = ${id}`,
      );
    await fire(taskTimer);
    if (!(await pollUntil(() => timerTasks(taskTimer).length > 0, 15000, 200)))
      throw new Error(
        `the replaced task timer did not dispatch: ${(await timing(taskTimer)).lastErrorMessage}`,
      );
    const tasks = timerTasks(taskTimer);
    expect(
      tasks.length === 1 &&
        tasks[0]!.task === template &&
        !tasks[0]!.agentId &&
        !tasks[0]!.creatorAgentId &&
        !db.get(sql`SELECT 1 FROM extension_origins WHERE "entityId" = ${tasks[0]!.id}`),
      `the replaced task timer gained another identity: ${JSON.stringify(tasks)}`,
    );

    // The replaced script workflow accepts a real worker and pauses a callerless event.
    const worked = await triggerWorkflow(ctx, flow, {}, { agentId: worker, wait: false });
    await expectRunStatus(ctx, worked.runId, "completed");
    const workerCaller = principal(worked.runId);
    expect(
      workerCaller.ok === true && workerCaller.agentId === worker && !workerCaller.kind,
      `the worker run has another caller: ${JSON.stringify(workerCaller)}`,
    );
    const held = await expectRunStatus(ctx, await deliver(flow, "callerless"), "waiting");
    expect(
      /replaced package workflow has no verified caller/i.test(String(held.run.error)) &&
        held.steps.every((step) => step.status !== "completed"),
      `a callerless event ran the replaced script workflow: ${held.run.error}`,
    );

    // A managed built-in task timer starts its bound user workflow without a timer task.
    const digest = asString(
      db.get<{ id: string }>("SELECT id FROM scheduled_tasks WHERE name = 'daily-blocker-digest'")
        ?.id,
      "managed task timer",
    );
    expect(
      db.get(
        sql`SELECT 1 FROM extension_assets WHERE kind = 'schedule' AND "assetId" = ${digest} AND state = 'managed'`,
      ),
      "the built-in task timer is not managed",
    );
    const bound = await createWorkflow(
      ctx,
      "bound-digest",
      {
        nodes: [
          { id: "work", type: "agent-task", config: { template: "Bound user workflow task." } },
        ],
      },
      { triggers: [{ type: "schedule", scheduleId: digest }] },
      worker,
    );
    const boundRuns = () =>
      db.query<{ id: string; scheduleId: string }>(
        sql`SELECT id, "scheduleId" FROM workflow_runs WHERE "workflowId" = ${bound}`,
      );
    await fire(digest);
    if (!(await pollUntil(() => boundRuns().length > 0, 15000, 200)))
      throw new Error(
        `the built-in timer did not start its bound workflow: ${(await timing(digest)).lastErrorMessage}`,
      );
    const run = boundRuns()[0]!;
    await expectRunStatus(ctx, run.id, "waiting");
    const boundCaller = principal(run.id);
    const work = db.query<{ task: string }>(
      sql`SELECT task FROM agent_tasks WHERE "workflowRunId" = ${run.id}`,
    );
    expect(
      boundRuns().length === 1 &&
        run.scheduleId === digest &&
        boundCaller.ok === true &&
        boundCaller.agentId === worker &&
        !boundCaller.kind,
      `the bound workflow did not run as its creator: ${JSON.stringify(boundCaller)}`,
    );
    expect(
      timerTasks(digest).length === 0 &&
        work.length === 1 &&
        work[0]!.task === "Bound user workflow task.",
      `the built-in timer created a duplicate or missing task: ${JSON.stringify(work)}`,
    );

    // Replaced timers have no creator. They never start a callerless script or script workflow.
    const refuse = async (label: string, id: string, ran: () => unknown) => {
      const before = await timing(id);
      const due = await fire(id);
      const refused = await pollUntil(
        async () =>
          /replaced package schedule has no verified caller/i.test(
            String((await timing(id)).lastErrorMessage),
          ),
        15000,
        200,
      );
      const after = await timing(id);
      expect(refused, `the callerless ${label} timer was not refused: ${after.lastErrorMessage}`);
      expect(
        after.enabled === true &&
          after.nextRunAt === due &&
          after.lastRunAt === before.lastRunAt &&
          !ran(),
        `the refused ${label} timer consumed its occurrence or ran its ${label}`,
      );
    };
    await refuse("script", scriptTimer, () =>
      db.get(sql`SELECT id FROM script_runs WHERE "scheduleId" = ${scriptTimer}`),
    );
    await refuse("workflow", flowTimer, () =>
      db.get(sql`SELECT id FROM workflow_runs WHERE "workflowId" = ${target}`),
    );
  } finally {
    await fixture.stop();
  }
}

export const builtinExtensionsControls: Scenario = {
  name: "builtin-extensions-controls",
  order: 174.98,
  async run(parent) {
    const fixture = await parent.startFixtureSut("empty", controlsEnv(parent));
    try {
      const ctx = { ...parent, ...fixture };
      const response = await ctx.api("GET", "/api/extensions");
      expectStatus(response, [200], "list fresh built-ins");
      const rows = asRecords(response.json, "extensions");
      expect(
        rows.length === 6 &&
          rows.every(
            (row) =>
              row.enabled &&
              row.source === "builtin" &&
              row.required === (row.name === "swarm-core"),
          ),
        "missing or incorrectly classified built-in group",
      );
      const id = (name: string) => asString(rows.find((row) => row.name === name)?.id, name);
      await timerChecks(ctx, fixture, id("swarm-dreaming"), id("swarm-core"));
    } finally {
      await fixture.stop();
    }
    await independentCopyChecks(parent);
  },
};
