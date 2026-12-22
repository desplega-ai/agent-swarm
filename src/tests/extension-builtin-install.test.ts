/**
 * The boot installer of the built-in extensions (`src/be/extensions/builtin-install.ts`): when it
 * may run, what each seed switch leaves out, and what a failure costs. The parity with the seeders
 * on a real boot is in scripts/e2e/scenarios/builtin-extensions-fresh.ts.
 *
 * Runs on SQLite, and on Postgres under STORAGE_TX_REPLAY when STORAGE_TEST_POSTGRES_URL is set.
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  type Mock,
  spyOn,
  test,
} from "bun:test";
import type { ExtensionAssetKind } from "@desplega/extensions/specs";
import { sql } from "@desplega/storage";
import * as beDb from "../be/db";
import { listAssetRows } from "../be/extensions/assets";
import type { BuiltinCatalogEntry } from "../be/extensions/builtin-catalog";
import { installBuiltinExtensions, seedBuiltInContent } from "../be/extensions/builtin-install";
import { getExtensionByName, listExtensionRuns, listExtensions } from "../be/extensions/db";
import { getScript } from "../be/scripts/db";
import { buildSeeders, runSeeders } from "../be/seed";
import { agentFsProvisionSeeder } from "../be/seed/agent-fs-provision";
import { createWorkflowsSeeder } from "../be/seed/workflows-seeder";
import { scriptsSeeder } from "../be/seed-scripts";
import { getStorage } from "../be/storage";
import { disableExtension, stopExtensionRuntime } from "../extensions/lifecycle";
import { restrictedAssetOwner } from "../extensions/principal";
import { postgres, saveEnv, sqlite } from "./resource-test-helpers";

const SWITCHES = [
  "SEED_SCRIPTS_ENABLED",
  "SEED_SKILLS_ENABLED",
  "SEED_WORKFLOWS_ENABLED",
  "SEED_SCHEDULES_ENABLED",
] as const;
/**
 * The switches turned off together, compared with the seeders. Type checks of the seeded scripts
 * take several seconds, so one case has them. The e2e scenario compares the full set.
 */
const OFF = [
  ["SEED_SCRIPTS_ENABLED"],
  ["SEED_SCRIPTS_ENABLED", "SEED_SKILLS_ENABLED"],
  ["SEED_SCRIPTS_ENABLED", "SEED_WORKFLOWS_ENABLED"],
  ["SEED_SCRIPTS_ENABLED", "SEED_SCHEDULES_ENABLED"],
  ["SEED_SCRIPTS_ENABLED", "SEED_AUTOMATIONS_ENABLED"],
  ["SEED_SKILLS_ENABLED", "SEED_WORKFLOWS_ENABLED"],
];
const ALL: ExtensionAssetKind[] = ["script", "skill", "workflow", "schedule"];
const AUTO = { autoEnableCandidate: true, templateRecommendsEnabled: true };

type Probe = {
  required?: boolean;
  /** The text a new release changes. */
  text?: string;
  kinds?: ExtensionAssetKind[];
  source?: string;
  timezone?: string;
  cronExpression?: string;
};

/** A small built-in extension: one script, and one workflow and one script schedule on top of it. */
function probe(name: string, options: Probe = {}): BuiltinCatalogEntry {
  const { text = "one", timezone = "UTC" } = options;
  const script = `${name}-collect`;
  return {
    manifestFile: "manifest.json",
    readme: null,
    required: options.required ?? false,
    externalPrerequisites: [],
    metadata: {
      enabledKinds: new Set(options.kinds ?? ALL),
      workflows: { [`${name}-flow`]: AUTO },
      schedules: { [`${name}-daily`]: AUTO },
    },
    files: {
      "scripts/collect.ts":
        options.source ??
        `export default async function collect() {\n  return { text: "${text}" };\n}\n`,
      "workflows/flow.json": JSON.stringify({
        name: `${name}-flow`,
        description: "Collect",
        definition: {
          nodes: [
            { id: "a", type: "swarm-script", config: { scriptName: script, scope: "global" } },
          ],
        },
      }),
    },
    manifest: {
      name,
      description: "Installer probe",
      version: "1.0.0",
      runtime: "api",
      assets: {
        scripts: [
          { name: script, file: "scripts/collect.ts", description: "Collect", intent: "Collect" },
        ],
        workflows: [{ file: "workflows/flow.json" }],
        schedules: [
          {
            name: `${name}-daily`,
            script,
            cronExpression: options.cronExpression ?? "0 3 * * *",
            timezone,
            ...(timezone.includes("{{") ? { placeholders: ["TIMEZONE"] } : {}),
          },
        ],
      },
    },
  };
}

const db = () => getStorage().executor;

/** Each asset as `kind name on|off creator`, with what a schedule fires next. */
async function assets(): Promise<string[]> {
  const rows: { line: string }[] = [];
  const q = async (kind: string, text: ReturnType<typeof sql>) => {
    for (const row of await db().query<Record<string, unknown>>(text)) {
      const values = Object.entries(row).map(([key, value]) => `${key}=${value ?? "none"}`);
      rows.push({ line: `${kind} ${values.join(" ")}` });
    }
  };
  await q(
    "script",
    sql`SELECT name, "contentHash" AS hash, "createdByAgentId" AS agent FROM scripts`,
  );
  await q("skill", sql`SELECT name, "isEnabled" AS "on", "ownerAgentId" AS agent FROM skills`);
  await q(
    "workflow",
    sql`SELECT name, enabled AS "on", "createdByAgentId" AS agent FROM workflows`,
  );
  await q(
    "schedule",
    sql`SELECT name, enabled AS "on", "createdByAgentId" AS agent, "cronExpression" AS cron, timezone FROM scheduled_tasks`,
  );
  return rows.map((row) => row.line).sort();
}

const names = async () => (await listExtensions()).map((extension) => extension.name).sort();
const schedule = async (name: string) => (await beDb.getScheduledTaskByName(name))!;

for (const engine of [sqlite(), postgres()])
  describe.skipIf(engine.skip)(
    `boot installer of the built-in extensions, on ${engine.name}`,
    () => {
      const restore = saveEnv(
        "BUILTIN_EXTENSIONS_INSTALL",
        "SEED_AUTOMATIONS_ENABLED",
        "AGENT_FS_API_URL",
        ...SWITCHES,
      );
      let output: Mock<typeof console.log>[] = [];
      const logged = () => output.flatMap((spy) => spy.mock.calls.map((call) => call.join(" ")));

      const clear = async () => {
        await stopExtensionRuntime();
        for (const table of [
          sql`DELETE FROM extensions`,
          sql`DELETE FROM scheduled_tasks`,
          sql`DELETE FROM workflows`,
          sql`DELETE FROM scripts`,
          sql`DELETE FROM skills`,
          sql`DELETE FROM seed_state`,
          sql`DELETE FROM agents`,
        ])
          await db().run(table);
      };

      beforeAll(async () => {
        await engine.open();
      }, 60_000);
      afterAll(async () => {
        restore();
        await stopExtensionRuntime();
        await engine.close();
      });
      beforeEach(async () => {
        for (const key of SWITCHES) delete process.env[key];
        delete process.env.SEED_AUTOMATIONS_ENABLED;
        delete process.env.AGENT_FS_API_URL;
        process.env.BUILTIN_EXTENSIONS_INSTALL = "true";
        await clear();
        output = [
          spyOn(console, "log").mockImplementation(() => {}),
          spyOn(console, "warn").mockImplementation(() => {}),
          spyOn(console, "error").mockImplementation(() => {}),
        ];
      }, 60_000);
      afterEach(() => {
        for (const spy of output) spy.mockRestore();
      });

      test("off by default: the seeders run and the installer reads nothing", async () => {
        const scripts = spyOn(scriptsSeeder, "items").mockReturnValue([]);
        const read = spyOn(getStorage().repos.maintenance, "hasSwarmContent");
        const provision = spyOn(agentFsProvisionSeeder, "items");
        try {
          for (const value of [undefined, "false", "maybe"]) {
            if (value === undefined) delete process.env.BUILTIN_EXTENSIONS_INSTALL;
            else process.env.BUILTIN_EXTENSIONS_INSTALL = value;
            await seedBuiltInContent();
          }
          expect(read).not.toHaveBeenCalled();
          expect(provision).toHaveBeenCalledTimes(3);
        } finally {
          read.mockRestore();
          scripts.mockRestore();
          scripts.mockRestore();
          provision.mockRestore();
        }
        expect(await names()).toEqual([]);
        expect((await beDb.listWorkflows()).length).toBeGreaterThan(0);
      }, 60_000);

      test("a swarm that already started is refused with a report, and the seeders run", async () => {
        const scripts = spyOn(scriptsSeeder, "items").mockReturnValue([]);
        await beDb.createAgent({ name: "worker", isLead: false, status: "idle" });
        await seedBuiltInContent();
        scripts.mockRestore();
        expect(await names()).toEqual([]);
        expect((await beDb.listWorkflows()).length).toBeGreaterThan(0);
        const output = logged().join("\n");
        expect(output).toContain("already holds swarm content");
        expect(output).toContain("adoption report, nothing was changed: manage=0 ");
      }, 60_000);

      for (const off of OFF)
        test(`the same assets as the seeders, with ${off.join(" and ")} off`, async () => {
          for (const key of off) process.env[key] = "false";
          // `runAllSeeders` holds the switches of the process start. A boot reads them once too.
          const seeders = buildSeeders().map((seeder) =>
            seeder.kind === "workflow" ? createWorkflowsSeeder() : seeder,
          );
          await runSeeders(seeders, { quiet: true, scriptEmbeddingMode: "skip" });
          const seeded = await assets();
          await clear();

          const provision = spyOn(agentFsProvisionSeeder, "items");
          await seedBuiltInContent();
          const provisioned = provision.mock.calls.length;
          provision.mockRestore();
          expect(provisioned).toBe(1);
          expect(await assets()).toEqual(seeded);
          expect(await db().query(sql`SELECT id FROM agents`)).toEqual([]);

          // The next boot is no first boot, but the installer set this database up.
          await seedBuiltInContent();
          expect(await assets()).toEqual(seeded);
          const summaries = logged().filter((line) =>
            line.startsWith("[builtin-extensions] installed="),
          );
          expect(summaries.at(-1)).toContain("installed=0 updated=0 unchanged=");
        }, 90_000);

      test("every seed switch off installs nothing, and the next boot is still a first boot", async () => {
        for (const key of SWITCHES) process.env[key] = "false";
        await seedBuiltInContent();
        expect(await names()).toEqual([]);
        expect(await getStorage().repos.maintenance.hasSwarmContent()).toBe(false);
      }, 60_000);

      test("a failed extension keeps nothing, the others install, and the next boot tries again", async () => {
        const entries = [
          probe("swarm-core", { required: true }),
          probe("probe-bad", { source: "export default function (" }),
          probe("probe-late"),
        ];
        // `probe-late` fails inside its transaction, after its script is written.
        const create = beDb.createWorkflow;
        const failing = spyOn(beDb, "createWorkflow").mockImplementation(async (data) => {
          if (data.name === "probe-late-flow") throw new Error("disk full");
          return create(data);
        });
        const first = await installBuiltinExtensions([...entries, probe("probe-ok")]);
        failing.mockRestore();
        expect(first).toMatchObject({
          installed: ["swarm-core", "probe-ok"],
          failed: ["probe-bad", "probe-late"],
          deferred: [],
        });
        expect(await names()).toEqual(["probe-ok", "swarm-core"]);
        const scripts = await db().query<{ name: string }>(
          sql`SELECT name FROM scripts ORDER BY name`,
        );
        expect(scripts.map((row) => row.name)).toEqual(["probe-ok-collect", "swarm-core-collect"]);
        expect(logged().at(-1)).toContain("Not up to date: probe-bad, probe-late");

        const core = (await getExtensionByName("swarm-core"))!;
        const runs = await listExtensionRuns(core.id, 10);
        expect(
          runs.map(({ event, action, subject }) => `${event} ${action} ${subject}`).sort(),
        ).toEqual([
          "lifecycle.boot-install.failed error probe-bad",
          "lifecycle.boot-install.failed error probe-late",
        ]);

        const second = await installBuiltinExtensions([
          entries[0]!,
          probe("probe-bad"),
          entries[2]!,
        ]);
        expect(second).toMatchObject({
          installed: ["probe-bad", "probe-late"],
          unchanged: ["swarm-core"],
          failed: [],
        });
      }, 60_000);

      test("a failed required extension defers the ones after it", async () => {
        const bad = probe("swarm-core", { required: true, source: "export default function (" });
        const report = await installBuiltinExtensions([bad, probe("probe-ok")]);
        expect(report).toMatchObject({ failed: ["swarm-core"], deferred: ["probe-ok"] });
        expect(await assets()).toEqual([]);
        expect(logged().some((line) => line.includes("probe-ok deferred: swarm-core"))).toBe(true);

        // An installed one that fails to update keeps its content and defers the rest too.
        const good = probe("swarm-core", { required: true });
        await installBuiltinExtensions([good, probe("probe-ok")]);
        const before = await assets();
        const upgrade = await installBuiltinExtensions([bad, probe("probe-ok", { text: "two" })]);
        expect(upgrade).toMatchObject({ failed: ["swarm-core"], deferred: ["probe-ok"] });
        expect(await assets()).toEqual(before);
        const own = (await getExtensionByName("probe-ok"))!;
        expect((await listExtensionRuns(own.id, 10)).map((run) => run.event)).toEqual([
          "lifecycle.boot-install.deferred",
        ]);
      }, 60_000);

      test("an update keeps what the operator chose", async () => {
        await installBuiltinExtensions([probe("probe-a"), probe("probe-b")]);
        expect((await schedule("probe-a-daily")).enabled).toBe(true);
        await disableExtension((await getExtensionByName("probe-a"))!.id);
        await beDb.updateScheduledTask((await schedule("probe-b-daily")).id, {
          enabled: false,
          cronExpression: "0 7 * * *",
        });
        const entries = [probe("probe-a", { text: "two" }), probe("probe-b", { text: "two" })];
        expect(await installBuiltinExtensions(entries)).toMatchObject({
          updated: ["probe-a", "probe-b"],
        });
        expect((await getExtensionByName("probe-a"))?.enabled).toBe(false);
        expect((await schedule("probe-a-daily")).enabled).toBe(false);
        expect(await schedule("probe-b-daily")).toMatchObject({
          enabled: false,
          cronExpression: "0 7 * * *",
        });
        expect(await installBuiltinExtensions(entries)).toMatchObject({
          unchanged: ["probe-a", "probe-b"],
        });
      }, 60_000);

      test("a schedule waits for the kind of its target", async () => {
        const without = await installBuiltinExtensions([
          probe("probe-a", { kinds: ["workflow", "schedule"] }),
        ]);
        expect(without.failed).toEqual([]);
        expect(await beDb.getScheduledTaskByName("probe-a-daily")).toBeNull();
        expect(await installBuiltinExtensions([probe("probe-a")])).toMatchObject({
          updated: ["probe-a"],
        });
        const live = await schedule("probe-a-daily");
        expect(live.enabled).toBe(true);
        expect(live.nextRunAt).toBeTruthy();

        // Off again: the extension has the script, so its schedule stays managed.
        await installBuiltinExtensions([probe("probe-a", { kinds: ["workflow", "schedule"] })]);
        expect((await schedule("probe-a-daily")).id).toBe(live.id);
      }, 60_000);

      test("two boots at the same time install one set", async () => {
        const entries = () => [probe("swarm-core", { required: true }), probe("probe-ok")];
        const reports = await Promise.all([
          installBuiltinExtensions(entries()),
          installBuiltinExtensions(entries()),
        ]);
        expect(reports.flatMap((report) => [...report.failed, ...report.deferred])).toEqual([]);
        expect(reports.flatMap((report) => report.installed).sort()).toEqual([
          "probe-ok",
          "swarm-core",
        ]);
        expect(await assets()).toHaveLength(6);
        const versions = await db().query(sql`SELECT id FROM extension_versions`);
        expect(versions).toHaveLength(2);
      }, 60_000);

      test("off again: the seeders keep each asset, and without the extension rows it is a seeded swarm", async () => {
        process.env.SEED_SCRIPTS_ENABLED = "false";
        await seedBuiltInContent();
        const installed = await assets();
        const scripts = spyOn(scriptsSeeder, "items").mockReturnValue([]);
        process.env.BUILTIN_EXTENSIONS_INSTALL = "false";
        // The seeders hold the switches of the process start: skip the schedules that have no script.
        const kept = async () =>
          (await assets()).filter((line) =>
            installed.some((old) => old.split(" ")[1] === line.split(" ")[1]),
          );
        await seedBuiltInContent();
        expect(await kept()).toEqual(installed);
        expect(await names()).toHaveLength(6);

        await db().run(sql`DELETE FROM extensions`);
        expect(await db().query(sql`SELECT id FROM extension_assets`)).toEqual([]);
        await seedBuiltInContent();
        expect(await kept()).toEqual(installed);
        process.env.BUILTIN_EXTENSIONS_INSTALL = "true";
        await seedBuiltInContent();
        scripts.mockRestore();
        expect(await names()).toEqual([]);
      }, 60_000);

      test("on again after a release: the seeder's update is managed, an asset it added is not", async () => {
        await installBuiltinExtensions([probe("probe-a")]);
        const next = probe("probe-a", { text: "two" });
        const write = (name: string, source = next.files["scripts/collect.ts"]!) => {
          const script = { name, source, description: "Collect", intent: "Collect" };
          const item = { key: name, contentHash: "", script };
          return scriptsSeeder.apply(item, "update", { scriptEmbeddingMode: "skip" });
        };
        /** The extension whose rules refuse the script, or null: it runs as a seeded one. */
        const restrictedBy = async () => {
          const script = await getScript({ name: "probe-a-collect", scope: "global" });
          return (await restrictedAssetOwner("script", script!))?.record.name ?? null;
        };
        expect(await restrictedBy()).toBeNull();
        await write("probe-a-collect");
        expect(await restrictedBy()).toBe("probe-a");
        await write("probe-a-added");
        next.manifest.assets.scripts!.push({
          name: "probe-a-added",
          file: "scripts/collect.ts",
          description: "Collect",
        });
        expect((await installBuiltinExtensions([next])).updated).toEqual(["probe-a"]);
        expect(await restrictedBy()).toBeNull();
        const { id } = (await getExtensionByName("probe-a"))!;
        const states = (await listAssetRows(id)).map((row) => `${row.name} ${row.state}`).sort();
        expect(states).toEqual([
          "probe-a-added replaced",
          "probe-a-collect managed",
          "probe-a-daily managed",
          "probe-a-flow managed",
        ]);
      }, 60_000);

      test("a new cron with the time zone as a parameter uses its value, or turns the schedule off", async () => {
        const timezone = "{{TIMEZONE}}";
        await installBuiltinExtensions([
          probe("probe-a", { timezone }),
          probe("probe-b", { timezone }),
        ]);
        const nextRunAt = "2099-01-01T00:00:00.000Z";
        await beDb.updateScheduledTask((await schedule("probe-a-daily")).id, {
          enabled: true,
          nextRunAt,
          params: { TIMEZONE: "Asia/Tokyo" },
        });
        await beDb.updateScheduledTask((await schedule("probe-b-daily")).id, {
          enabled: true,
          nextRunAt,
        });
        const cronExpression = "0 4 * * *";
        const report = await installBuiltinExtensions([
          probe("probe-a", { timezone, cronExpression }),
          probe("probe-b", { timezone, cronExpression }),
        ]);
        expect(report.updated).toEqual(["probe-a", "probe-b"]);
        const known = await schedule("probe-a-daily");
        expect(known.enabled).toBe(true);
        expect(known.nextRunAt).toContain("T19:00:00"); // 04:00 in Tokyo.
        const unknown = await schedule("probe-b-daily");
        expect(unknown.enabled).toBe(false);
        expect(unknown.nextRunAt).toBeUndefined();
      }, 60_000);
    },
  );
