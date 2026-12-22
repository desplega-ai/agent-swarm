import { sql } from "../db";
import { asRecord, asString, expect, expectStatus, pollUntil } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import { adminToken, grantActiveVersion, installInline } from "./extension-helpers";
import { Cleanup, callTool, expectToolOk, registerLead, retireAgent } from "./platformb-helpers";

/**
 * `setup.task`: the Lead gets one task at the first enable of an installation.
 *
 * `setup.script` runs before it, as the extension: with its grant it reads configs but no
 * secret value, and a call without a grant is refused. A failed script leaves no task and an
 * error in the run log, and the next enable or API start runs it again.
 *
 * A blocking gate fails the next create: the enable still succeeds, the run log shows the
 * error, and a second enable retries. Two concurrent enables then create one task, and a
 * disable and enable, an upgrade and an API restart create no second one. From that task the
 * Lead asks a person, saves the values with `update-schedule` and turns the schedule on, which
 * stays managed by the extension.
 */

const PROMPT = "Draft the competitor list, ask a person, then turn on the weekly update.\n";
// Early on 1 January: never due while the suite runs.
const CRON = "0 3 1 1 *";

// Fails its first run. `kv_incr` on its own state needs no grant.
const attempts = `const attempt = await ctx.swarm.kv_incr({ key: "setup-attempts" });
  if (attempt.data.value === 1) throw new Error("setup check failed on purpose");`;

const checkScript = (secretKey: string) => `export default async function check(_args: unknown, ctx: any) {
  ${attempts}
  const read = await ctx.swarm.config_get({ key: "${secretKey}", includeSecrets: true });
  const listed = await ctx.swarm.task_list({});
  return { values: read.data.configs.map((c: any) => c.value), tasksRead: listed.success };
}
`;

function radar(name: string, version: string, secretKey: string) {
  return {
    manifest: {
      name,
      description: "Setup task probe",
      version,
      runtime: "api",
      setup: { task: "prompts/setup.md", script: `${name}-check` },
      assets: {
        scripts: [
          { name: `${name}-collect`, file: "scripts/collect.ts", description: "Collect" },
          { name: `${name}-check`, file: "scripts/check.ts", description: "Setup check" },
        ],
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
      "prompts/setup.md": PROMPT,
      "scripts/check.ts": checkScript(secretKey),
      "scripts/collect.ts": `export default async function collect(args: { product?: string }) {
  return { product: args.product };
}
`,
    },
  };
}

// Its first setup fails, so only the next API start can create its task.
function atBoot(name: string) {
  return {
    manifest: {
      name,
      description: "Setup at API start",
      version: "1.0.0",
      runtime: "api",
      setup: { task: "prompts/setup.md", script: `${name}-check` },
      assets: {
        scripts: [{ name: `${name}-check`, file: "scripts/check.ts", description: "Setup check" }],
      },
    },
    files: {
      "prompts/setup.md": PROMPT,
      "scripts/check.ts": `export default async function check(_args: unknown, ctx: any) {
  ${attempts}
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
    const configIds: string[] = [];
    const secretKey = `E2E_SETUP_SECRET_${name.toUpperCase().replace(/-/g, "_")}`;
    let leadId: string | undefined;
    let ownLeadId: string | undefined;
    let admin: { userId: string; token: string } | undefined;
    cleanup.add("delete config", async () => {
      for (const id of configIds) await ctx.api("DELETE", `/api/config/${id}`);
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
      configIds.push(asString(asRecord(flag.json).id, "config id"));
      const secret = await ctx.api("PUT", "/api/config", {
        body: { scope: "global", key: secretKey, value: `hidden-${ctx.nonce}`, isSecret: true },
      });
      expectStatus(secret, [200, 201], "store a secret");
      configIds.push(asString(asRecord(secret.json).id, "secret config id"));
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
      const radarId = await install(radar(name, "1.0.0", secretKey));
      extensionIds.push(radarId);
      await grantActiveVersion(ctx.api, admin, radarId, ["get-config"]);
      const gateId = await install(gate(`${name}-gate`, name));
      extensionIds.push(gateId);
      await enable(gateId);

      const tasks = (of = name) =>
        ctx.db.query<{
          id: string;
          agentId: string;
          creatorAgentId: string;
          requestedByUserId: string | null;
          created_by: string | null;
          task: string;
        }>(
          sql`SELECT id, "agentId", "creatorAgentId", "requestedByUserId", created_by, task
              FROM agent_tasks WHERE CAST(tags AS TEXT) LIKE ${`%"extension:${of}"%`}
                AND CAST(tags AS TEXT) LIKE '%extension-setup%'`,
        );
      const runs = (id = radarId) =>
        ctx.db.query<{ action: string; message: string | null }>(
          sql`SELECT action, message FROM extension_runs WHERE "extensionId" = ${id} AND event = 'lifecycle.setup-task'`,
        );
      const scriptRuns = () =>
        ctx.db.query<{ agentId: string; status: string; output: string | null }>(
          sql`SELECT "agentId", status, output FROM script_runs WHERE "scriptName" = ${`${name}-check`} ORDER BY "startedAt"`,
        );

      // Failed script: the enable succeeds, there is no task and the run log has the error.
      expect((await enable(radarId)).enabled === true, "enable failed with a failed setup script");
      expect(tasks().length === 0, "a failed setup script left a task");
      expect(
        runs().length === 1 &&
          runs()[0]!.action === "error" &&
          runs()[0]!.message!.includes("setup check failed on purpose"),
        `runs after a failed script ${JSON.stringify(runs())}`,
      );

      // Blocked create: the enable succeeds and says why in the run log.
      expect((await enable(radarId)).enabled === true, "enable failed with a blocked setup task");
      expect(tasks().length === 0, "the gate did not block the setup task");
      expect(
        runs()
          .map((row) => row.action)
          .join() === "error,error",
        `runs ${JSON.stringify(runs())}`,
      );

      // Retry by enabling again, twice at once: one task.
      expectStatus(
        await ctx.api("POST", `/api/extensions/${gateId}/disable`),
        [200],
        "disable gate",
      );
      await Promise.all([enable(radarId), enable(radarId)]);
      const created = tasks();
      expect(created.length === 1, `setup tasks after two enables: ${JSON.stringify(created)}`);
      // Once per attempt, never twice for the two enables, and always as the extension.
      const checks = scriptRuns();
      expect(
        checks.map((row) => row.status).join() === "failed,completed,completed" &&
          checks.every((row) => row.agentId === `extension:${radarId}@1`),
        `setup script runs ${JSON.stringify(checks)}`,
      );
      const seen = asRecord(JSON.parse(checks[2]!.output ?? "{}"));
      expect(
        JSON.stringify(seen.values) === JSON.stringify(["********"]) && seen.tasksRead === false,
        `the setup script saw ${JSON.stringify(seen)}`,
      );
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
      await install(radar(name, "1.1.0", secretKey));
      const bootName = `${name}-boot`;
      const bootId = await install(atBoot(bootName));
      extensionIds.push(bootId);
      await enable(bootId);
      expect(tasks(bootName).length === 0, "a failed setup script left a task");
      await ctx.restartSut();
      expect(
        await pollUntil(() => tasks(bootName).length === 1, 30_000, 200),
        `the API start did not finish the setup: ${JSON.stringify(runs(bootId))}`,
      );
      await enable(radarId);
      await applied("after disable, enable, upgrade and restart");
      expect(tasks().length === 1, `setup tasks: ${JSON.stringify(tasks())}`);
      expect(
        runs()
          .map((row) => row.action)
          .sort()
          .join() === "continue,error,error",
        `runs ${JSON.stringify(runs())}`,
      );
    });
  },
};
