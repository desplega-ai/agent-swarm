import { openReadOnlyDb, seedOfflineDb, sql } from "../db";
import {
  type ApiClient,
  asRecord,
  asString,
  createApiClient,
  expect,
  expectStatus,
  pollUntil,
} from "../http";
import type { Scenario, ScenarioContext } from "../run";
import { restartSut, startSut, stopSut, sutDbTarget } from "../sut";
import { adminToken, grantActiveVersion, installInline } from "./extension-helpers";
import { Cleanup, callTool, expectToolOk, registerLead, retireAgent } from "./platformb-helpers";

/**
 * `setup.task`: the Lead gets one task at the first enable of an installation. Until then the
 * extension shows the prompt of its active version, not the one of a staged version.
 *
 * A blocking gate fails the first create: the enable still succeeds, the run log shows the
 * error, and a second enable retries. Two concurrent enables then create one task, and a
 * disable and enable, an upgrade and an API restart create no second one. From that task the
 * Lead asks a person, saves the values with `update-schedule` and turns the schedule on, which
 * stays managed by the extension.
 *
 * `setup.script` runs first, once, as the extension (`setupScript` below). The extension shows it
 * until it succeeded.
 */

const PROMPT = "Draft the competitor list, ask a person, then turn on the weekly update.\n";
// Early on 1 January: never due while the suite runs.
const CRON = "0 3 1 1 *";

function radar(name: string, version: string, prompt = PROMPT) {
  return {
    manifest: {
      name,
      description: "Setup task probe",
      version,
      runtime: "api",
      setup: { task: "prompts/setup.md" },
      assets: {
        scripts: [{ name: `${name}-collect`, file: "scripts/collect.ts", description: "Collect" }],
        schedules: [
          {
            name: `${name}-weekly`,
            script: `${name}-collect`,
            cronExpression: CRON,
            placeholders: ["PRODUCT"],
            args: { product: "{{PRODUCT}}" },
          },
        ],
      },
    },
    files: {
      "prompts/setup.md": prompt,
      "scripts/collect.ts": `export default async function collect(args: { product?: string }) {
  return { product: args.product };
}
`,
    },
  };
}

// Blocks only the setup task of `target`, by the origin that extension tasks carry.
function gate(name: string, target: string) {
  return {
    manifest: {
      name,
      description: "Blocks one setup task",
      version: "1.0.0",
      runtime: "api",
      assets: { hooks: "hooks.ts" },
    },
    files: {
      "hooks.ts": `import { block, type SwarmExtension } from "swarm-extension";

const extension: SwarmExtension = (api) => {
  api.on("pre.task.create", (event) => {
    if (event.origin === "extension:${target}") return block("The gate blocks this setup task.");
  });
};

export default extension;
`,
    },
  };
}

export const extensionSetupTask: Scenario = {
  name: "extension-setup-task",
  order: 664.7,
  async run(ctx: ScenarioContext) {
    const name = `e2e-setup-${ctx.nonce}`.toLowerCase().replace(/[^a-z0-9-]/g, "");
    const cleanup = new Cleanup();
    const extensionIds: string[] = [];
    let configId: string | undefined;
    let leadId: string | undefined;
    let ownLeadId: string | undefined;
    let admin: { userId: string; token: string } | undefined;
    cleanup.add("delete config", async () => {
      if (configId) await ctx.api("DELETE", `/api/config/${configId}`);
    });
    cleanup.add("retire the lead", () => retireAgent(ctx, ownLeadId));
    cleanup.add("demote the admin", async () => {
      if (admin) await ctx.api("PUT", `/api/users/${admin.userId}/roles`, { body: { roles: [] } });
    });
    cleanup.add("uninstall the extensions", async () => {
      for (const id of extensionIds) {
        await ctx.api("POST", `/api/extensions/${id}/disable`);
        await ctx.api("DELETE", `/api/extensions/${id}`);
      }
    });

    await cleanup.around(async () => {
      const flag = await ctx.api("PUT", "/api/config", {
        body: {
          scope: "global",
          key: "EXTENSION_ALLOW_INLINE_INSTALL",
          value: "true",
          isSecret: false,
        },
      });
      expectStatus(flag, [200, 201], "allow inline extension install");
      configId = asString(asRecord(flag.json).id, "config id");
      ownLeadId = await registerLead(ctx, `${name}-lead`);
      admin = await adminToken(ctx.api, `${name}-admin`);

      const install = async (body: Record<string, unknown>) => {
        const installed = await installInline(ctx.api, body);
        return asString(asRecord(installed.extension).id, "extension id");
      };
      const enable = async (id: string) => {
        const response = await ctx.api("POST", `/api/extensions/${id}/enable`, {
          apiKey: admin!.token,
        });
        expectStatus(response, [200], "enable");
        return asRecord(asRecord(response.json).extension);
      };
      const radarId = await install(radar(name, "1.0.0"));
      extensionIds.push(radarId);
      const shownSetup = async () => {
        const read = await ctx.api("GET", `/api/extensions/${radarId}`);
        expectStatus(read, [200], "read the extension");
        return JSON.stringify(asRecord(read.json).setup);
      };
      const promptOfV1 = JSON.stringify({ task: PROMPT });
      expect((await shownSetup()) === promptOfV1, `setup before enable: ${await shownSetup()}`);
      await install(radar(name, "1.0.1", "The prompt of a staged version."));
      expect(
        (await shownSetup()) === promptOfV1,
        `setup with a staged version: ${await shownSetup()}`,
      );
      const gateId = await install(gate(`${name}-gate`, name));
      extensionIds.push(gateId);
      await enable(gateId);

      const tasks = () =>
        ctx.db.query<{
          id: string;
          agentId: string;
          creatorAgentId: string;
          requestedByUserId: string | null;
          created_by: string | null;
          task: string;
        }>(
          sql`SELECT id, "agentId", "creatorAgentId", "requestedByUserId", created_by, task
              FROM agent_tasks WHERE CAST(tags AS TEXT) LIKE ${`%"extension:${name}"%`}
                AND CAST(tags AS TEXT) LIKE '%extension-setup%'`,
        );
      const runs = () =>
        ctx.db.query<{ action: string }>(
          sql`SELECT action FROM extension_runs WHERE "extensionId" = ${radarId} AND event = 'lifecycle.setup-task'`,
        );

      // Blocked create: the enable succeeds and says why in the run log.
      expect((await enable(radarId)).enabled === true, "enable failed with a blocked setup task");
      expect(tasks().length === 0, "the gate did not block the setup task");
      expect(
        runs()
          .map((row) => row.action)
          .join() === "error",
        `runs ${JSON.stringify(runs())}`,
      );

      expect((await shownSetup()) === promptOfV1, "the next enable still sends the prompt");

      // Retry by enabling again, twice at once: one task.
      expectStatus(
        await ctx.api("POST", `/api/extensions/${gateId}/disable`),
        [200],
        "disable gate",
      );
      await Promise.all([enable(radarId), enable(radarId)]);
      const created = tasks();
      expect(created.length === 1, `setup tasks after two enables: ${JSON.stringify(created)}`);
      const task = created[0]!;
      // A suite run may hold another online Lead: the task goes to one of them.
      leadId = task.agentId;
      const assignee = ctx.db.get<{ isLead: unknown }>(
        sql`SELECT "isLead" FROM agents WHERE id = ${leadId}`,
      );
      expect(
        Boolean(Number(assignee?.isLead)) &&
          task.creatorAgentId === `extension:${radarId}@1` &&
          task.requestedByUserId === null &&
          task.created_by === admin.userId &&
          task.task.startsWith(`Sent by extension ${name} (`) &&
          task.task.includes(PROMPT.trim()),
        `setup task ${JSON.stringify(task)}`,
      );

      expect((await shownSetup()) === "null", `setup after it was sent: ${await shownSetup()}`);

      // The Lead asks a person from the task; the answer comes back as the Lead's follow-up.
      const lead = await ctx.connectMcp(leadId);
      const schedule = () =>
        ctx.db.get<{ id: string; enabled: unknown }>(
          sql`SELECT id, enabled FROM scheduled_tasks WHERE name = ${`${name}-weekly`}`,
        )!;
      expect(!Number(schedule().enabled), "a schedule with placeholders started enabled");
      // As a runner session does: the source task header ties the request to the setup task.
      const asked = await ctx.api("POST", "/api/mcp-bridge", {
        agentId: leadId,
        headers: { "x-source-task-id": task.id },
        body: {
          tool: "request-human-input",
          args: {
            title: `Approve ${name}`,
            questions: [{ id: "ok", type: "approval", label: "Use this list?" }],
          },
        },
      });
      expectStatus(asked, [200], "request-human-input");
      const requestId = asString(asRecord(asked.json).requestId, "approval request id");
      expectStatus(
        await ctx.api("POST", `/api/approval-requests/${requestId}/respond`, {
          apiKey: admin.token,
          body: { responses: { ok: { approved: true } } },
        }),
        [200],
        "a person answers",
      );
      const followUp = ctx.db.get<{ agentId: string }>(
        sql`SELECT "agentId" FROM agent_tasks WHERE "parentTaskId" = ${task.id} AND "taskType" = 'hitl-follow-up'`,
      );
      expect(followUp?.agentId === leadId, `follow-up ${JSON.stringify(followUp)}`);

      expectToolOk(
        await callTool(lead, "update-schedule", {
          scheduleId: schedule().id,
          params: { PRODUCT: "Swarm" },
          enabled: true,
        }),
        "the Lead turns the schedule on",
      );
      await lead.close();
      const applied = async (label: string) => {
        const read = await ctx.api("GET", `/api/schedules/${schedule().id}`);
        expectStatus(read, [200], label);
        const row = asRecord(read.json);
        expect(
          row.enabled === true &&
            asRecord(row.params).PRODUCT === "Swarm" &&
            asRecord(row.managedBy).state === "managed",
          `${label}: ${JSON.stringify(row)}`,
        );
      };
      await applied("after the Lead saved the values");
      // The script of the schedule gets the approved value.
      const scheduleId = schedule().id;
      expectStatus(
        await ctx.api("POST", `/api/schedules/${scheduleId}/run`),
        [200],
        "run the schedule now",
      );
      const run = () =>
        ctx.db.get<{ status: string; output: string | null }>(
          sql`SELECT status, output FROM script_runs WHERE "scheduleId" = ${scheduleId}`,
        );
      const done = await pollUntil(() => (run()?.status ?? "running") !== "running", 30_000, 200);
      expect(
        done &&
          run()?.status === "completed" &&
          JSON.parse(run()!.output ?? "{}").product === "Swarm",
        `scheduled run ${JSON.stringify(run())}`,
      );

      // Disable and enable, an upgrade and a restart: no second task, and the values stay.
      expectStatus(await ctx.api("POST", `/api/extensions/${radarId}/disable`), [200], "disable");
      await enable(radarId);
      await install(radar(name, "1.1.0"));
      await ctx.restartSut();
      await enable(radarId);
      await applied("after disable, enable, upgrade and restart");
      expect(tasks().length === 1, `setup tasks: ${JSON.stringify(tasks())}`);
      expect(
        runs()
          .map((row) => row.action)
          .sort()
          .join() === "continue,error",
        `runs ${JSON.stringify(runs())}`,
      );
    });
    await setupScript(ctx);
  },
};

const SECRET = "E2E_SETUP_SCRIPT_SECRET";

// Counts its runs in its own state. Needs a db-query grant. `hold`: the first run hangs.
const PREPARE = `import type { ScriptContext } from "swarm-sdk";

export default async function prepare(args: { hold?: boolean }, ctx: ScriptContext) {
  const secret = ctx.swarm.config.get("${SECRET}") !== undefined;
  await ctx.swarm.kv_incr({ key: "runs" });
  const read = (await ctx.swarm.db_query({ sql: "SELECT 1 AS one" })) as { success?: boolean };
  if (read.success !== true) throw new Error("the prepare script may not read");
  const seen = await ctx.swarm.kv_getOrNull({ key: "held" });
  if (args.hold && seen === null) {
    await ctx.swarm.kv_set({ key: "held", value: true });
    await new Promise((resolve) => setTimeout(resolve, 45_000));
  }
  return { secret };
}
`;

function prepared(name: string, args?: Record<string, unknown>) {
  return {
    manifest: {
      name,
      description: "Setup script probe",
      version: "1.0.0",
      runtime: "api",
      setup: { script: { name: `${name}-prepare`, args }, task: "prompts/setup.md" },
      assets: {
        scripts: [{ name: `${name}-prepare`, file: "scripts/prepare.ts", description: "Prepare" }],
      },
    },
    files: { "prompts/setup.md": PROMPT, "scripts/prepare.ts": PREPARE },
  };
}

/**
 * A script that is refused a call (no grant, though an admin enables) fails: the enable succeeds,
 * no task, the error is on the extension and in its run log. After the grant, enables that race
 * run it once, then create the task. It sees no swarm secret. A run that a disable, an API
 * restart or a crash ends starts again. A later enable runs nothing.
 *
 * On SQLite, two API processes share the database. Postgres lets only one start (its session
 * advisory lock), so there one process takes both roles.
 */
async function setupScript(ctx: ScenarioContext) {
  const mark = `e2e-prepare-${ctx.nonce}`.toLowerCase().replace(/[^a-z0-9-]/g, "");
  const env = { EXTENSION_ALLOW_INLINE_INSTALL: "true" };
  const off = { SLACK_DISABLE: "true" };
  const a = await startSut(false, off, env, undefined, ctx.db.engine);
  let b = a;
  const db = openReadOnlyDb(sutDbTarget(a));
  try {
    if (ctx.db.engine === "sqlite") {
      b = await startSut(false, off, {
        ...env,
        API_KEY: a.apiKey,
        AGENT_SWARM_API_KEY: a.apiKey,
        DATABASE_PATH: a.dbPath,
        SECRETS_ENCRYPTION_KEY_FILE: asString(a.env.SECRETS_ENCRYPTION_KEY_FILE, "key file"),
      });
    }
    const onA = createApiClient(a.baseUrl, a.apiKey);
    const onB = createApiClient(b.baseUrl, a.apiKey);
    const leadResponse = await onA("POST", "/api/agents", {
      body: { name: `${mark}-lead`, isLead: true },
    });
    expectStatus(leadResponse, [201], "register a lead");
    const leadId = asString(asRecord(leadResponse.json).id, "lead id");
    expectStatus(
      await onA("PUT", "/api/config", {
        body: { scope: "global", key: SECRET, value: `value-${ctx.nonce}`, isSecret: true },
      }),
      [200, 201],
      "store a secret",
    );
    const admin = await adminToken(onA, `${mark}-admin`);

    const unknown = prepared(`${mark}-unknown`);
    unknown.manifest.setup.script.name = `${mark}-unknown-other`;
    const refused = await onA("POST", "/api/extensions/install", { body: unknown });
    expect(
      refused.status === 400 && JSON.stringify(refused.json).includes("is not declared"),
      `install with an unknown setup script: ${refused.status} ${JSON.stringify(refused.json)}`,
    );

    const install = async (name: string, args?: Record<string, unknown>) =>
      asString(
        asRecord((await installInline(onA, prepared(name, args))).extension).id,
        "extension id",
      );
    const post = async (api: ApiClient, id: string, action: "enable" | "disable") => {
      const response = await api("POST", `/api/extensions/${id}/${action}`, {
        apiKey: admin.token,
      });
      expectStatus(response, [200], action);
      return asRecord(asRecord(response.json).extension);
    };
    const state = (id: string) => {
      const row = db.get<{ setupScript: string | null }>(
        sql`SELECT "setupScript" FROM extensions WHERE id = ${id}`,
      );
      return JSON.parse(row?.setupScript ?? "{}") as {
        status?: string;
        runId?: string;
        leaseUntil?: string;
        error?: string;
      };
    };
    const reaches = async (id: string, status: string, timeoutMs = 30_000) =>
      expect(
        await pollUntil(() => state(id).status === status, timeoutMs, 100),
        `setup script is not ${status}: ${JSON.stringify(state(id))}`,
      );
    const counted = (id: string, key = "runs") =>
      Number(
        db.get<{ value: string }>(
          sql`SELECT value FROM kv_entries WHERE namespace = ${`extension:${id}`} AND key = ${key}`,
        )?.value ?? 0,
      );
    const held = (id: string) =>
      db.get(
        sql`SELECT key FROM kv_entries WHERE namespace = ${`extension:${id}`} AND key = 'held'`,
      ) !== null;
    const tasks = (id: string) =>
      db.query<{ requestedByUserId: string | null; createdAt: string }>(
        sql`SELECT "requestedByUserId", "createdAt" FROM agent_tasks
            WHERE "creatorAgentId" = ${`extension:${id}@1`}`,
      );
    const log = (id: string) =>
      db
        .query<{ event: string; action: string; message: string | null }>(
          sql`SELECT event, action, message FROM extension_runs
              WHERE "extensionId" = ${id} AND event LIKE 'lifecycle.setup-%' ORDER BY "createdAt"`,
        )
        .map((row) => `${row.event} ${row.action} ${row.message ?? ""}`.trim());
    const finished = async (id: string, runs: number, label: string) => {
      const ok = await pollUntil(
        () => state(id).status === "completed" && tasks(id).length === 1,
        45_000,
        100,
      );
      expect(
        ok && counted(id) === runs,
        `${label}: ${JSON.stringify([state(id), counted(id), tasks(id), log(id)])}`,
      );
    };

    const shownSetup = async (shownId: string) =>
      JSON.stringify(asRecord((await onA("GET", `/api/extensions/${shownId}`)).json).setup);
    const bothParts = JSON.stringify({ script: { name: `${mark}-prepare` }, task: PROMPT });

    // No grant: the rights of the admin who enables it do not count.
    const id = await install(mark);
    expect((await shownSetup(id)) === bothParts, `setup before enable: ${await shownSetup(id)}`);
    const started = await post(onA, id, "enable");
    expect(
      started.enabled === true && asRecord(started.setupScript).status === "running",
      `enable does not wait for the script: ${JSON.stringify(started.setupScript)}`,
    );
    await reaches(id, "failed");
    const failed = asRecord(
      asRecord((await onA("GET", `/api/extensions/${id}`)).json).extension ?? {},
    );
    expect(
      failed.enabled === true &&
        String(asRecord(failed.setupScript).error).includes("may not read") &&
        tasks(id).length === 0 &&
        log(id).length === 1 &&
        log(id)[0]!.startsWith("lifecycle.setup-script error") &&
        log(id)[0]!.includes("may not read"),
      `after a failed script: ${JSON.stringify([failed, tasks(id), log(id)])}`,
    );
    expect((await shownSetup(id)) === bothParts, `after a failure: ${await shownSetup(id)}`);

    // The retry, raced.
    await grantActiveVersion(onA, admin, id, ["db-query"]);
    await Promise.all([post(onA, id, "enable"), post(onB, id, "enable"), post(onA, id, "enable")]);
    await finished(id, 2, "one run after three enables");
    expect((await shownSetup(id)) === "null", `setup when done: ${await shownSetup(id)}`);
    const scriptRuns = db.query<{ id: string; agentId: string; status: string; output: string }>(
      sql`SELECT id, "agentId", status, output FROM script_runs WHERE "scriptName" = ${`${mark}-prepare`}
          ORDER BY "finishedAt"`,
    );
    expect(
      scriptRuns.map((run) => run.status).join() === "failed,completed" &&
        scriptRuns.every((run) => run.agentId === `extension:${id}@1`) &&
        scriptRuns[1]!.id === state(id).runId &&
        JSON.parse(scriptRuns[1]!.output).secret === false &&
        tasks(id)[0]!.requestedByUserId === null,
      `script runs ${JSON.stringify(scriptRuns)}, tasks ${JSON.stringify(tasks(id))}`,
    );
    // The same source sees the secret when an agent runs it.
    const asLead = await onA("POST", "/api/scripts/run", {
      agentId: leadId,
      body: { source: PREPARE, args: {} },
    });
    expect(
      asRecord(asRecord(asLead.json).result ?? {}).secret === true,
      `control run ${JSON.stringify(asLead.json)}`,
    );
    await post(onB, id, "disable");
    await post(onB, id, "enable");

    const startHeld = async (api: ApiClient, name: string) => {
      const heldId = await install(name, { hold: true });
      await grantActiveVersion(onA, admin, heldId, ["db-query"]);
      await post(api, heldId, "enable");
      expect(await pollUntil(() => held(heldId), 30_000, 100), `${name} did not start`);
      return heldId;
    };
    // A disable forgets the run in progress, so the next enable starts one.
    const paused = await startHeld(onA, `${mark}-paused`);
    await post(onA, paused, "disable");
    expect(state(paused).status === undefined, "a disable keeps the claim");
    await post(onA, paused, "enable");
    await finished(paused, 2, "disable and enable during the run");

    // A stopped API ends its lease: the next start runs the script again.
    const restarted = await startHeld(onB, `${mark}-restarted`);
    await restartSut(b);
    await finished(restarted, 2, "restart during the run");

    // A killed API keeps its lease: no second run until it ends, then a reload poll takes over.
    const crashed = await startHeld(onA, `${mark}-crashed`);
    a.process.kill("SIGKILL");
    await a.process.exited;
    if (b === a) await restartSut(a);
    await post(onB, crashed, "enable");
    const claim = state(crashed);
    expect(claim.status === "running" && counted(crashed) === 1, "a live lease was taken over");
    const expired = JSON.stringify({ ...claim, leaseUntil: new Date(0).toISOString() });
    await seedOfflineDb(sutDbTarget(a), [
      sql`UPDATE extensions SET "setupScript" = ${expired} WHERE id = ${crashed}`,
    ]);
    await finished(crashed, 2, "the reload poll after a crash");

    expect(
      counted(id) === 2 && tasks(id).length === 1,
      `a later enable or start ran the setup again: ${counted(id)} runs`,
    );
  } finally {
    db.close();
    if (b !== a) await stopSut(b, false);
    await stopSut(a, false);
  }
}
