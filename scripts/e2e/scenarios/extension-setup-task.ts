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
import {
  Cleanup,
  callTool,
  expectToolOk,
  registerLead,
  registerWorker,
  retireAgent,
} from "./platformb-helpers";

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
 * A request from the setup sends the person who enabled a chat card, never to the task. An
 * unfinished setup (cancelled, timed out, stopped) runs again once, on request.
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
      // The person who enabled has no chat account yet. Then they link Slack.
      const slackId = `U0SET${ctx.nonce
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, "")
        .slice(0, 8)}`;
      ctx.slack.addUser({ id: slackId, name: slackId.toLowerCase() });
      // Top level only: a resolved card is edited in place and may get a thread reply.
      const cards = () =>
        ctx.slack.messages(ctx.slack.openDm(slackId).id).filter((m) => !m.thread_ts);
      const messaged = async (requestId: string, label: string) => {
        const found = await pollUntil(
          () => cards().some((m) => JSON.stringify(m).includes(`/approval-requests/${requestId}`)),
          15_000,
          100,
        );
        expect(found, `no message to the enabler ${label}: ${JSON.stringify(cards())}`);
      };
      const request = async (
        taskId: string,
        extra: Record<string, unknown> = {},
        who = leadId!,
      ) => {
        // As a runner session does: the source task header ties the request to the task.
        const asked = await ctx.api("POST", "/api/mcp-bridge", {
          agentId: who,
          headers: { "x-source-task-id": taskId },
          body: {
            tool: "request-human-input",
            args: {
              title: `Approve ${name}`,
              questions: [{ id: "ok", type: "approval", label: "Use this list?" }],
              // SPIKE (ask-stop-resume): a blocking ask would end the setup task.
              blocking: false,
              ...extra,
            },
          },
        });
        expectStatus(asked, [200], "request-human-input");
        return asString(asRecord(asked.json).requestId, "approval request id");
      };
      const answer = async (requestId: string, approved: boolean) =>
        expectStatus(
          await ctx.api("POST", `/api/approval-requests/${requestId}/respond`, {
            apiKey: admin!.token,
            body: { responses: { ok: { approved } } },
          }),
          [200],
          "a person answers",
        );
      const cancelRequest = async (requestId: string) =>
        expectStatus(
          await ctx.api("POST", `/api/approval-requests/${requestId}/cancel`, { body: {} }),
          [200],
          "cancel the approval",
        );
      const schedule = () =>
        ctx.db.get<{ id: string; enabled: unknown }>(
          sql`SELECT id, enabled FROM scheduled_tasks WHERE name = ${`${name}-weekly`}`,
        )!;
      expect(!Number(schedule().enabled), "a schedule with placeholders started enabled");
      const requestId = await request(task.id);
      await answer(requestId, true);
      const followUp = ctx.db.get<{ id: string; agentId: string }>(
        sql`SELECT id, "agentId" FROM agent_tasks WHERE "parentTaskId" = ${task.id} AND "taskType" = 'hitl-follow-up'`,
      );
      expect(followUp?.agentId === leadId, `follow-up ${JSON.stringify(followUp)}`);
      expect(cards().length === 0, `a message without a chat account: ${JSON.stringify(cards())}`);

      // A request from below the setup task reaches them now. The task still borrows nothing.
      expectStatus(
        await ctx.api("POST", `/api/users/${admin.userId}/identities`, {
          body: { kind: "slack", externalId: slackId },
        }),
        [200],
        "link Slack",
      );
      const second = await request(followUp!.id);
      await messaged(second, "for a follow-up of the setup");
      const borrowed = ctx.db.query(
        sql`SELECT id FROM agent_tasks WHERE (id = ${task.id} OR "parentTaskId" = ${task.id})
              AND ("requestedByUserId" IS NOT NULL OR "slackUserId" IS NOT NULL)`,
      );
      expect(borrowed.length === 0, `tasks with the person's rights ${JSON.stringify(borrowed)}`);
      // Only the agent that works on the task can send them a card.
      const worker = await registerWorker(ctx, `${name}-worker`);
      cleanup.add("retire the worker", () => retireAgent(ctx, worker));
      const sent = cards().length;
      await cancelRequest(await request(task.id, {}, worker));
      await cancelRequest(second);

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

      // Run the setup again: the page reads the state, then asks for one new task.
      const setup = async () =>
        asRecord(asRecord((await ctx.api("GET", `/api/extensions/${radarId}`)).json).setupState);
      const runAgain = (who: { apiKey?: string; agentId?: string }) =>
        ctx.api("POST", `/api/extensions/${radarId}/setup/run`, who);
      expect((await setup()).canRunAgain === false, "a live setup may run again");
      expectStatus(await runAgain({ apiKey: admin.token }), [409], "run while the setup is live");
      for (const open of ctx.db.query<{ id: string }>(
        sql`SELECT id FROM agent_tasks WHERE (id = ${task.id} OR "parentTaskId" = ${task.id})
              AND status NOT IN ('completed', 'failed', 'cancelled')`,
      )) {
        expectStatus(
          await ctx.api("POST", `/api/tasks/${open.id}/cancel`, { body: {} }),
          [200],
          "cancel the setup",
        );
      }
      const stopped = await setup();
      expect(
        stopped.canRunAgain === true && asRecord(stopped.approval).status === "cancelled",
        `state after a cancelled setup ${JSON.stringify(stopped)}`,
      );
      expect(cards().length === sent, `another agent sent a card: ${JSON.stringify(cards())}`);
      expectStatus(await runAgain({ agentId: worker }), [403], "a worker runs the setup");
      const both = await Promise.all([
        runAgain({ apiKey: admin.token }),
        runAgain({ apiKey: admin.token }),
      ]);
      expect(
        both
          .map((response) => response.status)
          .sort()
          .join() === "200,409",
        `two runs at once: ${both.map((response) => response.status)}`,
      );
      const rerun = tasks().filter((row) => row.id !== task.id);
      expect(
        rerun.length === 1 &&
          rerun[0]!.requestedByUserId === null &&
          rerun[0]!.created_by === admin.userId &&
          rerun[0]!.task.includes(PROMPT.trim()),
        `new setup task ${JSON.stringify(rerun)}`,
      );

      // The other ways a setup ends. The Lead finishes its open tasks each time.
      const finish = async () => {
        for (const open of ctx.db.query<{ id: string }>(
          sql`SELECT id FROM agent_tasks WHERE "agentId" = ${leadId!}
                AND status NOT IN ('completed', 'failed', 'cancelled')`,
        )) {
          expectStatus(
            await ctx.api("POST", "/api/mcp-bridge", {
              agentId: leadId!,
              headers: { "x-source-task-id": open.id },
              body: {
                tool: "store-progress",
                args: { taskId: open.id, status: "completed", output: "Done." },
              },
            }),
            [200],
            "finish the setup task",
          );
        }
      };
      const current = () =>
        ctx.db.get<{ setupTaskId: string }>(
          sql`SELECT "setupTaskId" FROM extensions WHERE id = ${radarId}`,
        )!.setupTaskId;
      const newRun = async () => {
        const response = await runAgain({});
        expectStatus(response, [200], "run the setup with the operator key");
        return asString(asRecord(response.json).taskId, "setup task id");
      };
      const mayRunAgain = async (expected: boolean, label: string) => {
        const read = await setup();
        expect(read.canRunAgain === expected, `${label}: ${JSON.stringify(read)}`);
      };

      // Asked over REST from the admin's run: a message, and no second run while it waits.
      const overRest = await ctx.api("POST", "/api/approval-requests", {
        agentId: leadId,
        body: {
          title: `Approve ${name}`,
          questions: [{ id: "ok", type: "approval", label: "Use this list?" }],
          approvers: { policy: "any" },
          sourceTaskId: rerun[0]!.id,
        },
      });
      expectStatus(overRest, [201], "request over REST");
      const restId = asString(asRecord(asRecord(overRest.json).approvalRequest).id, "request id");
      await messaged(restId, "for a REST request");
      await finish();
      await mayRunAgain(false, "while the approval waits");
      await cancelRequest(restId);
      await mayRunAgain(true, "after a cancelled approval");

      // No known person: no message, and the request stays on the extension.
      const before = cards().length;
      await newRun();
      const timing = await request(current(), { timeoutSeconds: 1 });
      await finish();
      expect(asRecord((await setup()).approval).id === timing, "the request is not on the page");
      await Bun.sleep(1100);
      expectStatus(await ctx.api("POST", "/api/heartbeat/sweep"), [200], "sweep");
      const timedOut = await pollUntil(
        async () => asRecord((await setup()).approval).status === "timeout",
        15_000,
        200,
      );
      expect(timedOut, "the request never timed out");
      await finish();
      await mayRunAgain(true, "after a timed-out approval");

      // A rejection is an answer: the setup is finished.
      await newRun();
      await answer(await request(current()), false);
      await finish();
      await mayRunAgain(false, "after a rejected approval");
      expectStatus(await runAgain({}), [409], "run after a finished setup");
      expect(cards().length === before, `a message without a person: ${JSON.stringify(cards())}`);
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

    // A staged version without the script changes nothing: the active one still needs it.
    const staged = prepared(mark);
    staged.manifest.version = "2.0.0";
    staged.manifest.setup = { task: "prompts/setup.md" } as typeof staged.manifest.setup;
    // A Lead cannot grant the new operation, so the version waits.
    staged.files["scripts/prepare.ts"] += `export const wait = (ctx: ScriptContext) =>
  ctx.swarm.memory_search({ query: "x" });
`;
    const stagedResponse = await onA("POST", "/api/extensions/install", {
      agentId: leadId,
      body: staged,
    });
    expectStatus(stagedResponse, [200], "stage version 2");
    expect(
      asRecord(asRecord(stagedResponse.json).extension).activeVersion === 1,
      `version 2 is not staged: ${JSON.stringify(stagedResponse.json)}`,
    );
    const whileStaged = await onA("POST", `/api/extensions/${id}/setup/run`, {
      apiKey: admin.token,
    });
    expectStatus(whileStaged, [200], "run the setup with a staged version");
    expect(
      typeof asRecord(whileStaged.json).scriptRunId === "string" && tasks(id).length === 0,
      `the staged version skipped the script: ${JSON.stringify(whileStaged.json)}`,
    );
    await reaches(id, "failed");

    // The retry, raced.
    await grantActiveVersion(onA, admin, id, ["db-query"]);
    await Promise.all([post(onA, id, "enable"), post(onB, id, "enable"), post(onA, id, "enable")]);
    await finished(id, 3, "one run after three enables");
    expect((await shownSetup(id)) === "null", `setup when done: ${await shownSetup(id)}`);
    const scriptRuns = db.query<{ id: string; agentId: string; status: string; output: string }>(
      sql`SELECT id, "agentId", status, output FROM script_runs WHERE "scriptName" = ${`${mark}-prepare`}
          ORDER BY "finishedAt"`,
    );
    expect(
      scriptRuns.map((run) => run.status).join() === "failed,failed,completed" &&
        scriptRuns.every((run) => run.agentId === `extension:${id}@1`) &&
        scriptRuns[2]!.id === state(id).runId &&
        JSON.parse(scriptRuns[2]!.output).secret === false &&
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

    // Run again from the extension page: a failed script runs again, a running one never twice.
    const again = await install(`${mark}-again`, { hold: true });
    const setupState = async () =>
      asRecord(asRecord((await onA("GET", `/api/extensions/${again}`)).json).setupState);
    const runAgain = (api: ApiClient) =>
      api("POST", `/api/extensions/${again}/setup/run`, { apiKey: admin.token });
    // No grant yet: the run fails before it can hang.
    await post(onA, again, "enable");
    await reaches(again, "failed");
    expect((await setupState()).canRunAgain === true, "a failed script may not run again");
    await grantActiveVersion(onA, admin, again, ["db-query"]);
    const both = await Promise.all([runAgain(onA), runAgain(onB)]);
    expect(
      both
        .map((response) => response.status)
        .sort()
        .join() === "200,409",
      `two runs at once: ${both.map((response) => response.status)}`,
    );
    expect(await pollUntil(() => held(again), 30_000, 100), "the script did not run again");
    const won = asRecord(both.find((response) => response.status === 200)!.json);
    expect(won.scriptRunId === state(again).runId, `run ID ${JSON.stringify(won)}`);
    expect((await setupState()).canRunAgain === false, "a running script may run again");
    expectStatus(await runAgain(onB), [409], "run while the script runs");
    expect(counted(again) === 2 && tasks(again).length === 0, "the running script started twice");
    // A disable and an enable end the hanging run.
    await post(onA, again, "disable");
    await post(onA, again, "enable");
    await finished(again, 3, "after the run again");
    expect((await setupState()).canRunAgain === false, "a live setup task may run again");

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
      counted(id) === 3 && tasks(id).length === 1,
      `a later enable or start ran the setup again: ${counted(id)} runs`,
    );
  } finally {
    db.close();
    if (b !== a) await stopSut(b, false);
    await stopSut(a, false);
  }
}
