import { sql } from "../db";
import { asRecord, asRecords, asString, expect, expectStatus, pollUntil } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import { Cleanup } from "./platformb-helpers";

/**
 * A package without hooks: `assets.hooks` is optional.
 *
 * An inline bundle that ships only a script and its schedule installs, enables and runs. It has
 * no handlers and no `ext:` agent, and its scheduled script runs as the extension. An upgrade to
 * a version with hooks loads them: a REST task with the marker is blocked. An upgrade back to a
 * version without hooks removes those handlers: the same task is created. Install and version
 * activation both take each step. A manifest with no hooks and no asset is refused. Disable turns
 * the schedule off, and uninstall removes the script and the schedule.
 */

type Json = Record<string, unknown>;

// Early on 1 January: never due while the suite runs.
const CRON = "0 3 1 1 *";

function script(label: string): string {
  return `export default async function collect(args: { label?: string }) {
  return { version: "${label}", label: args.label ?? "" };
}
`;
}

function hooks(marker: string): string {
  return `import { block, type SwarmExtension } from "swarm-extension";

const extension: SwarmExtension = (api) => {
  api.on("pre.task.create", async (event) => {
    if (!event.description.includes("${marker}")) return;
    return block("The hooks-optional probe blocks this task.");
  });
};

export default extension;
`;
}

function bundle(name: string, version: string, label: string, hooksFor?: string) {
  return {
    manifest: {
      name,
      description: "Hooks optional probe",
      version,
      runtime: "api",
      assets: {
        ...(hooksFor ? { hooks: "hooks.ts" } : {}),
        scripts: [{ name: `${name}-collect`, file: "scripts/collect.ts", description: "Collect" }],
        schedules: [
          {
            name: `${name}-yearly`,
            script: `${name}-collect`,
            cronExpression: CRON,
            args: { label: "schedule" },
          },
        ],
      },
    },
    files: {
      "scripts/collect.ts": script(label),
      ...(hooksFor ? { "hooks.ts": hooks(hooksFor) } : {}),
    },
  };
}

async function install(ctx: ScenarioContext, body: Json, label: string): Promise<Json> {
  const send = () => ctx.api("POST", "/api/extensions/install", { body });
  // The config write reloads the API's env on a short debounce: retry until inline install lands.
  let installed = await send();
  const deadline = Date.now() + 15_000;
  while (
    installed.status === 400 &&
    asRecord(installed.json).error === "inline_install_disabled" &&
    Date.now() < deadline
  ) {
    await Bun.sleep(500);
    installed = await send();
  }
  expectStatus(installed, [200], label);
  return asRecord(installed.json);
}

export const extensionHooksOptional: Scenario = {
  name: "extension-hooks-optional",
  order: 664.5,
  async run(ctx) {
    const name = `e2e-nohooks-${ctx.nonce}`.toLowerCase().replace(/[^a-z0-9-]/g, "");
    const marker = `NOHOOKS-${ctx.nonce}`;
    const cleanup = new Cleanup();
    const configIds: string[] = [];
    const taskIds: string[] = [];
    let extensionId: string | undefined;
    cleanup.add("cancel the probe tasks", async () => {
      for (const id of taskIds) await ctx.api("POST", `/api/tasks/${id}/cancel`, { body: {} });
    });
    cleanup.add("uninstall the extension", async () => {
      if (!extensionId) return;
      await ctx.api("POST", `/api/extensions/${extensionId}/disable`);
      await ctx.api("DELETE", `/api/extensions/${extensionId}`);
    });
    cleanup.add("delete config", async () => {
      for (const id of configIds) await ctx.api("DELETE", `/api/config/${id}`);
    });

    const record = async () => {
      const response = await ctx.api("GET", `/api/extensions/${extensionId}`);
      expectStatus(response, [200], "read the extension");
      return asRecord(response.json);
    };
    const scheduleRow = () =>
      ctx.db.get<{ id: string; enabled: unknown }>(
        sql`SELECT id, enabled FROM scheduled_tasks WHERE name = ${`${name}-yearly`}`,
      );
    const scheduleEnabled = () => Boolean(Number(scheduleRow()?.enabled ?? 0));
    let finishedRuns = 0;
    // Run the schedule now and return the finished script run.
    const runSchedule = async (label: string) => {
      const scheduleId = asString(scheduleRow()?.id, "schedule id");
      const runs = () =>
        ctx.db.query<{ agentId: string; status: string; output: string | null }>(
          sql`SELECT "agentId", status, output FROM script_runs WHERE "scheduleId" = ${scheduleId} ORDER BY "startedAt"`,
        );
      expectStatus(
        await ctx.api("POST", `/api/schedules/${scheduleId}/run`),
        [200],
        `run the schedule now (${label})`,
      );
      finishedRuns += 1;
      const done = await pollUntil(
        () => runs().filter((row) => row.status !== "running").length >= finishedRuns,
        30_000,
        200,
      );
      expect(done, `the scheduled script never finished (${label}): ${JSON.stringify(runs())}`);
      return runs()[finishedRuns - 1]!;
    };
    const expectScheduledRun = async (version: number, label: string) => {
      const run = await runSchedule(label);
      expect(
        run.status === "completed" &&
          run.agentId === `extension:${extensionId}@${version}` &&
          JSON.parse(run.output ?? "{}").version === `v${version}`,
        `${label}: scheduled run ${JSON.stringify(run)}`,
      );
    };
    // A REST task with the marker: 422 while the hooks are loaded, 201 without them.
    const expectTaskBlocked = async (blocked: boolean, label: string) => {
      const response = await ctx.api("POST", "/api/tasks", {
        body: { task: `${marker} ${label}` },
      });
      expectStatus(response, [blocked ? 422 : 201], label);
      if (!blocked) taskIds.push(asString(asRecord(response.json).id, "task id"));
    };
    const expectEnabled = async (activeVersion: number, label: string) => {
      const extension = asRecord((await record()).extension);
      expect(
        extension.status === "enabled" &&
          extension.activeVersion === activeVersion &&
          extension.lastError === null &&
          extension.agentId === null,
        `${label}: extension ${JSON.stringify(extension)}`,
      );
    };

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

      // Version 1 has no hooks: it installs disabled with its script and schedule.
      const v1 = await install(ctx, bundle(name, "1.0.0", "v1"), "install version 1, no hooks");
      extensionId = asString(asRecord(v1.extension).id, "extension id");
      expect(
        !("hooks" in asRecord(asRecord(v1.manifest).assets)),
        `version 1 manifest: ${JSON.stringify(v1.manifest)}`,
      );
      expect(
        asRecord(v1.extension).status === "disabled" && !scheduleEnabled(),
        `version 1 after install: ${JSON.stringify(v1.extension)}`,
      );

      // Enable turns the assets on. Nothing loads, no agent exists, the script runs.
      expectStatus(
        await ctx.api("POST", `/api/extensions/${extensionId}/enable`),
        [200],
        "enable version 1",
      );
      await expectEnabled(1, "version 1 enabled");
      const extAgents = Number(
        ctx.db.get<{ n: number | string }>(
          sql`SELECT count(*) AS n FROM agents WHERE name = ${`ext:${name}`}`,
        )?.n,
      );
      expect(extAgents === 0, `an extension without hooks has ${extAgents} ext: agent rows`);
      expect(scheduleEnabled(), "enable left the schedule of version 1 off");
      const loadRuns = asRecords(
        (await ctx.api("GET", `/api/extensions/${extensionId}/runs?limit=100`)).json,
        "runs",
      ).filter((run) => run.event === "load");
      expect(loadRuns.length === 0, `version 1 has load runs: ${JSON.stringify(loadRuns)}`);
      await expectScheduledRun(1, "version 1");
      await expectTaskBlocked(false, "version 1 has no handlers");

      // An operator install of version 2 activates it at once and loads its hooks.
      const v2 = await install(
        ctx,
        bundle(name, "2.0.0", "v2", marker),
        "install version 2, with hooks",
      );
      expect(asRecord(v2.extension).activeVersion === 2, "version 2 did not activate");
      await expectEnabled(2, "version 2 enabled");
      await expectTaskBlocked(true, "version 2 hooks block the task");
      await expectScheduledRun(2, "version 2");

      // Version 3 drops the hooks again: their handlers go away.
      const v3 = await install(ctx, bundle(name, "3.0.0", "v3"), "install version 3, no hooks");
      expect(asRecord(v3.extension).activeVersion === 3, "version 3 did not activate");
      await expectEnabled(3, "version 3 enabled");
      await expectTaskBlocked(false, "version 3 has no handlers");
      await expectScheduledRun(3, "version 3");

      // Version activation takes the same steps: back to the hooks, then forward without them.
      for (const [version, blocked] of [
        [2, true],
        [3, false],
      ] as const) {
        expectStatus(
          await ctx.api("POST", `/api/extensions/${extensionId}/activate-version`, {
            body: { version },
          }),
          [200],
          `activate version ${version}`,
        );
        await expectEnabled(version, `version ${version} activated`);
        await expectTaskBlocked(blocked, `version ${version} activated`);
      }

      // A manifest needs hooks or at least one asset. The request schema refuses it.
      const empty = bundle(`${name}-empty`, "1.0.0", "v1");
      const refused = await ctx.api("POST", "/api/extensions/install", {
        body: { manifest: { ...empty.manifest, assets: { scripts: [] } }, files: {} },
      });
      expectStatus(refused, [400], "install a manifest with no hooks and no asset");
      expect(
        asRecord(refused.json).error ===
          "Validation error: manifest.assets: An extension needs hooks or at least one asset",
        `empty manifest refusal: ${refused.text.slice(0, 400)}`,
      );
      expect(
        !ctx.db.get(sql`SELECT id FROM extensions WHERE name = ${`${name}-empty`}`),
        "the refused manifest was stored",
      );

      // Disable turns the schedule off; uninstall removes the script and the schedule.
      expectStatus(
        await ctx.api("POST", `/api/extensions/${extensionId}/disable`),
        [200],
        "disable",
      );
      expect(!scheduleEnabled(), "disable left the schedule on");
      expectStatus(
        await ctx.api("DELETE", `/api/extensions/${extensionId}`),
        [200, 204],
        "uninstall",
      );
      extensionId = undefined;
      const leftovers = ctx.db.query<{ name: string }>(
        sql`SELECT name FROM scripts WHERE name = ${`${name}-collect`} UNION ALL SELECT name FROM scheduled_tasks WHERE name = ${`${name}-yearly`}`,
      );
      expect(leftovers.length === 0, `uninstall left assets: ${JSON.stringify(leftovers)}`);
    });
  },
};
