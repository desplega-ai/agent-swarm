import { sql } from "../db";
import { asRecord, asString, expect, expectStatus } from "../http";
import type { Scenario, ScenarioContext } from "../run";

/**
 * An upgrade that adds setup to an asset turns it off until an operator turns it on (extensions
 * stack, step 7.5), through the running API.
 *
 * Version 1 of an inline extension ships a script-target schedule and a workflow that need no
 * setup: extension enable turns both on. Version 2, installed while the extension is enabled,
 * gives the schedule a placeholder: the upgrade turns the schedule off and leaves the workflow
 * on. The operator sets the parameter and turns the schedule on. Version 3 adds a second
 * placeholder: the schedule is off again, because the new parameter is not set, and the
 * operator's parameter stays. Version 4, activated while the extension is disabled, gives the
 * workflow a required integration: the next enable leaves both assets off. Every asset stays
 * managed.
 */

const HOOKS = `import type { SwarmExtension } from "swarm-extension";
const extension: SwarmExtension = () => {};
export default extension;
`;
const SCRIPT =
  "export default async function collect(args: { hours?: number }) {\n  return { hours: args.hours ?? 0 };\n}\n";

// Early on 1 January: never due while the suite runs.
const CRON = "0 3 1 1 *";

type Json = Record<string, unknown>;

type Version = {
  version: string;
  /** The placeholders of the schedule. */
  placeholders: string[];
  /** The integrations the workflow requires. */
  requires: string[];
};

function bundle(name: string, v: Version) {
  const requires = v.requires.length
    ? `requires:\n${v.requires.map((id) => `  - ${id}\n`).join("")}`
    : "";
  return {
    manifest: {
      name,
      description: "Setup gate probe",
      version: v.version,
      runtime: "api",
      assets: {
        hooks: "hooks.ts",
        scripts: [{ name: `${name}-collect`, file: "scripts/collect.ts", description: "Collect" }],
        schedules: [
          {
            name: `${name}-daily`,
            script: `${name}-collect`,
            cronExpression: CRON,
            args: { hours: 24 },
            ...(v.placeholders.length ? { placeholders: v.placeholders } : {}),
          },
        ],
        workflows: [{ file: "workflows/report.yaml" }],
      },
    },
    files: {
      "hooks.ts": HOOKS,
      "scripts/collect.ts": SCRIPT,
      "workflows/report.yaml": `name: ${name}-report
description: Collect on demand
${requires}definition:
  nodes:
    - id: collect
      type: swarm-script
      config:
        scriptName: ${name}-collect
        scope: global
`,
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
  return asRecord(asRecord(installed.json).extension);
}

const json = (value: unknown) => JSON.stringify(value);

export const extensionsAssetSetup: Scenario = {
  name: "extensions-asset-setup",
  order: 663.8,
  async run(ctx) {
    const name = `e2e-setup-${ctx.nonce}`.toLowerCase().replace(/[^a-z0-9-]/g, "");
    let configId: string | undefined;
    let extensionId: string | undefined;

    const scheduleId = () =>
      asString(
        ctx.db.get<{ id: string }>(
          sql`SELECT id FROM scheduled_tasks WHERE name = ${`${name}-daily`}`,
        )?.id,
        "schedule id",
      );
    /** Whether the schedule and the workflow are on. */
    const enabled = () => ({
      schedule: Boolean(
        ctx.db.get<{ enabled: number | boolean }>(
          sql`SELECT enabled FROM scheduled_tasks WHERE name = ${`${name}-daily`}`,
        )?.enabled,
      ),
      workflow: Boolean(
        ctx.db.get<{ enabled: number | boolean }>(
          sql`SELECT enabled FROM workflows WHERE name = ${`${name}-report`}`,
        )?.enabled,
      ),
    });
    const expectEnabled = (want: { schedule: boolean; workflow: boolean }, label: string) =>
      expect(json(enabled()) === json(want), `${label}: enabled ${json(enabled())}`);
    const states = () =>
      ctx.db
        .query<{ kind: string; state: string }>(
          sql`SELECT kind, state FROM extension_assets WHERE "extensionId" = ${extensionId ?? ""} ORDER BY kind`,
        )
        .map((row) => `${row.kind}:${row.state}`)
        .join(",");
    const expectManaged = (label: string) =>
      expect(
        states() === "schedule:managed,script:managed,workflow:managed",
        `${label}: asset states ${states()}`,
      );
    const toggle = async (action: "enable" | "disable") =>
      expectStatus(
        await ctx.api("POST", `/api/extensions/${extensionId}/${action}`),
        [200],
        `${action} the extension`,
      );

    const V1: Version = { version: "1.0.0", placeholders: [], requires: [] };
    try {
      const flag = await ctx.api("PUT", "/api/config", {
        body: {
          scope: "global",
          key: "EXTENSION_ALLOW_INLINE_INSTALL",
          value: "true",
          isSecret: false,
        },
      });
      expectStatus(flag, [200, 201], "allow inline extension install");
      configId = String(asRecord(flag.json).id ?? "");

      // Version 1 needs no setup: enable turns both assets on.
      extensionId = asString(
        (await install(ctx, bundle(name, V1), "install version 1")).id,
        "extension id",
      );
      await toggle("enable");
      expectEnabled({ schedule: true, workflow: true }, "version 1 after enable");

      // Version 2, while the extension is enabled: the schedule now needs a parameter.
      const v2 = await install(
        ctx,
        bundle(name, { ...V1, version: "2.0.0", placeholders: ["CHANNEL"] }),
        "install version 2",
      );
      expect(v2.activeVersion === 2, `version 2 is not active: ${json(v2)}`);
      expectEnabled({ schedule: false, workflow: true }, "version 2 adds a placeholder");
      expectManaged("version 2");

      // The operator sets the parameter and turns the schedule on.
      expectStatus(
        await ctx.api("PUT", `/api/schedules/${scheduleId()}`, {
          body: { params: { CHANNEL: "C-ops" }, enabled: true },
        }),
        [200],
        "operator sets CHANNEL and turns the schedule on",
      );
      expectEnabled({ schedule: true, workflow: true }, "after the operator's setup");

      // Version 3 adds a second placeholder: TEAM is not set, so the schedule is off again.
      const v3 = await install(
        ctx,
        bundle(name, { ...V1, version: "3.0.0", placeholders: ["CHANNEL", "TEAM"] }),
        "install version 3",
      );
      expect(v3.activeVersion === 3, `version 3 is not active: ${json(v3)}`);
      expectEnabled({ schedule: false, workflow: true }, "version 3 adds a second placeholder");
      const schedule = await ctx.api("GET", `/api/schedules/${scheduleId()}`);
      expectStatus(schedule, [200], "read the schedule");
      expect(
        json(asRecord(schedule.json).params) === json({ CHANNEL: "C-ops" }) &&
          json(asRecord(schedule.json).requiredParams) === json(["CHANNEL", "TEAM"]),
        `version 3 schedule: ${json(schedule.json)}`,
      );
      expectManaged("version 3");

      // Version 4, activated while the extension is disabled: the workflow now requires an
      // integration. Disable recorded it as on, and the next enable still leaves it off.
      await toggle("disable");
      await install(
        ctx,
        bundle(name, {
          version: "4.0.0",
          placeholders: ["CHANNEL", "TEAM"],
          requires: ["linear"],
        }),
        "install version 4",
      );
      expectStatus(
        await ctx.api("POST", `/api/extensions/${extensionId}/activate-version`, {
          body: { version: 4 },
        }),
        [200],
        "activate version 4",
      );
      await toggle("enable");
      expectEnabled({ schedule: false, workflow: false }, "version 4 after enable");
      expectManaged("version 4");
    } finally {
      if (extensionId) {
        await ctx.api("POST", `/api/extensions/${extensionId}/disable`);
        await ctx.api("DELETE", `/api/extensions/${extensionId}`);
      }
      // Assets that uninstall kept: the user's.
      for (const row of ctx.db.query<{ id: string }>(
        sql`SELECT id FROM scheduled_tasks WHERE name LIKE ${`${name}-%`}`,
      ))
        await ctx.api("DELETE", `/api/schedules/${row.id}`);
      for (const row of ctx.db.query<{ id: string }>(
        sql`SELECT id FROM workflows WHERE name LIKE ${`${name}-%`}`,
      ))
        await ctx.api("DELETE", `/api/workflows/${row.id}`);
      await ctx.api("DELETE", `/api/scripts/${name}-collect?scope=global`);
      if (configId) await ctx.api("DELETE", `/api/config/${configId}`);
    }
  },
};
