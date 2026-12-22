import { sql } from "../db";
import { asRecord, asString, expect, expectStatus, pollUntil } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import { adminToken, installInline } from "./extension-helpers";
import {
  Cleanup,
  callTool,
  expectToolOk,
  registerLead,
  registerWorker,
  retireAgent,
} from "./platformb-helpers";

/**
 * `setup.task`: the Lead gets one task at the first enable of an installation.
 *
 * A blocking gate fails the first create: the enable still succeeds, the run log shows the
 * error, and a second enable retries. Two concurrent enables then create one task, and a
 * disable and enable, an upgrade and an API restart create no second one. From that task the
 * Lead asks a person, saves the values with `update-schedule` and turns the schedule on, which
 * stays managed by the extension. A cancelled setup runs again once, on request.
 */

const PROMPT = "Draft the competitor list, ask a person, then turn on the weekly update.\n";
// Early on 1 January: never due while the suite runs.
const CRON = "0 3 1 1 *";

function radar(name: string, version: string) {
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
      "prompts/setup.md": PROMPT,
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

      // Run the setup again: the page reads the state, then asks for one new task.
      const setup = async () =>
        asRecord(asRecord((await ctx.api("GET", `/api/extensions/${radarId}`)).json).setup);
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
        stopped.canRunAgain === true && asRecord(stopped.approval).id === requestId,
        `state after a cancelled setup ${JSON.stringify(stopped)}`,
      );
      const worker = await registerWorker(ctx, `${name}-worker`);
      cleanup.add("retire the worker", () => retireAgent(ctx, worker));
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
    });
  },
};
