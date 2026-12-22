/**
 * The adoption of a seeded swarm by the built-in extensions (`src/be/extensions/builtin-adopt.ts`):
 * the updates after it, a stop inside it, a conflict, and the kinds that join later. The whole
 * adoption on a real boot is in scripts/e2e/scenarios/builtin-extensions-adoption.ts.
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
import { type BuiltinCatalogEntry, composeBuiltinCatalog } from "../be/extensions/builtin-catalog";
import type { BuiltinGroupName } from "../be/extensions/builtin-groups";
import { installBuiltinExtensions, seedBuiltInContent } from "../be/extensions/builtin-install";
import { getExtensionByName, listExtensions } from "../be/extensions/db";
import { buildSeeders, getSeedState, recordSeedState, runSeeders } from "../be/seed";
import { agentFsProvisionSeeder } from "../be/seed/agent-fs-provision";
import { appsSeeder } from "../be/seed/apps-seeder";
import { findWorkflowByName } from "../be/seed/workflows-seeder";
import { getStorage } from "../be/storage";
import { disableExtension, stopExtensionRuntime } from "../extensions/lifecycle";
import { restrictedAssetOwner } from "../extensions/principal";
import type { Workflow } from "../types";
import { postgres, saveEnv, sqlite } from "./resource-test-helpers";

type Row = Record<string, unknown>;
const TABLES = {
  scripts: sql`SELECT * FROM scripts ORDER BY id`,
  skills: sql`SELECT * FROM skills ORDER BY id`,
  skill_files: sql`SELECT * FROM skill_files ORDER BY id`,
  workflows: sql`SELECT * FROM workflows ORDER BY id`,
  workflow_versions: sql`SELECT * FROM workflow_versions ORDER BY id`,
  scheduled_tasks: sql`SELECT * FROM scheduled_tasks ORDER BY id`,
};
const TRACKING = {
  extensions: sql`SELECT * FROM extensions ORDER BY id`,
  extension_versions: sql`SELECT * FROM extension_versions ORDER BY id`,
  extension_assets: sql`SELECT * FROM extension_assets ORDER BY id`,
  extension_runs: sql`SELECT * FROM extension_runs ORDER BY id`,
};

const db = () => getStorage().executor;
const read = async (tables: Record<string, ReturnType<typeof sql>>) => {
  const rows: Record<string, Row[]> = {};
  for (const [name, query] of Object.entries(tables)) rows[name] = await db().query<Row>(query);
  return rows;
};
const schedule = async (name: string) => (await beDb.getScheduledTaskByName(name))!;
const workflow = async (name: string) => (await findWorkflowByName(name))!;
const skill = async (name: string) => (await beDb.getSkillByName(name, "swarm"))!;
const names = async () => (await listExtensions()).map((extension) => extension.name).sort();

/** `kind name state` of each asset that the extension tracks and that is not simply managed. */
async function states(extension: string, all = false): Promise<string[]> {
  const rows = await listAssetRows((await getExtensionByName(extension))!.id);
  return rows
    .filter((row) => all || row.state !== "managed")
    .map((row) => `${row.kind} ${row.name} ${row.state}`)
    .sort();
}

/** The real entry of a group. `edit` changes its files and manifest, as a new release does. */
async function entry(
  name: BuiltinGroupName,
  options: {
    kinds?: ExtensionAssetKind[];
    edit?: (files: Record<string, string>, manifest: BuiltinCatalogEntry["manifest"]) => void;
  } = {},
): Promise<BuiltinCatalogEntry> {
  const catalog = await composeBuiltinCatalog({
    dialect: getStorage().capabilities.dbQueryDialect,
    enabledKinds: new Set(options.kinds ?? ["skill", "workflow", "schedule"]),
  });
  const copy = {
    ...catalog[name],
    files: { ...catalog[name].files },
    manifest: structuredClone(catalog[name].manifest),
  };
  options.edit?.(copy.files, copy.manifest);
  return copy;
}

/** Run the seeders of the kinds that are on. */
const seed = () =>
  runSeeders(
    buildSeeders().filter((seeder) => seeder !== agentFsProvisionSeeder),
    { quiet: true, scriptEmbeddingMode: "skip" },
  );

/** The definition with one setting that no template has. */
const otherDefinition = ({ definition }: Workflow) => ({
  ...definition,
  onNodeFailure:
    definition.onNodeFailure === "continue" ? ("fail" as const) : ("continue" as const),
});

/** Record the live content as what the seeders wrote, as an older release did. */
async function recordAsSeeded(kind: string, name: string): Promise<void> {
  const seeder = buildSeeders().find((candidate) => candidate.kind === kind)!;
  const item = (await seeder.items()).find(({ key }) => key === name)!;
  await recordSeedState(kind, name, (await seeder.upstreamHash(item, { seededParams: true }))!);
}

for (const engine of [sqlite(), postgres()])
  describe.skipIf(engine.skip)(`adoption of a seeded swarm, on ${engine.name}`, () => {
    const restore = saveEnv(
      "BUILTIN_EXTENSIONS_INSTALL",
      "SEED_AUTOMATIONS_ENABLED",
      "SEED_SCRIPTS_ENABLED",
      "SEED_SKILLS_ENABLED",
      "SEED_WORKFLOWS_ENABLED",
      "SEED_SCHEDULES_ENABLED",
      "AGENT_FS_API_URL",
    );
    let output: Mock<typeof console.log>[] = [];
    const logged = () =>
      output.flatMap((spy) => spy.mock.calls.map((call) => call.join(" "))).join("\n");

    beforeAll(async () => {
      await engine.open();
    }, 60_000);
    afterAll(async () => {
      restore();
      await stopExtensionRuntime();
      await engine.close();
    });
    beforeEach(async () => {
      restore();
      // The type checks of the seeded scripts take several seconds. The e2e scenario has them.
      process.env.SEED_SCRIPTS_ENABLED = "false";
      process.env.BUILTIN_EXTENSIONS_INSTALL = "true";
      for (const key of ["SEED_SKILLS_ENABLED", "SEED_WORKFLOWS_ENABLED", "SEED_SCHEDULES_ENABLED"])
        delete process.env[key];
      delete process.env.AGENT_FS_API_URL;
      await stopExtensionRuntime();
      for (const table of [
        sql`DELETE FROM extensions`,
        sql`DELETE FROM scheduled_tasks`,
        sql`DELETE FROM workflows`,
        sql`DELETE FROM scripts`,
        sql`DELETE FROM skills`,
        sql`DELETE FROM seed_state`,
        sql`DELETE FROM import_items`,
      ])
        await db().run(table);
      output = [
        spyOn(console, "log").mockImplementation(() => {}),
        spyOn(console, "warn").mockImplementation(() => {}),
        spyOn(console, "error").mockImplementation(() => {}),
      ];
      await seed();
    }, 60_000);
    afterEach(() => {
      for (const spy of output) spy.mockRestore();
    });

    test("an update after the adoption changes the content and keeps the operator's settings", async () => {
      const nextRunAt = "2099-01-01T00:00:00.000Z";
      await beDb.updateScheduledTask((await schedule("weekly-dora-metrics")).id, {
        enabled: true,
        nextRunAt,
        cronExpression: "15 5 * * 1",
        timezone: "Europe/Madrid",
        params: { REPO_URL: "https://example.com/repo" },
      });
      await beDb.updateWorkflow((await workflow("ralph-loop")).id, {
        enabled: false,
        params: { REPO_URL: "https://example.com/repo" },
        input: { mine: "yes" },
        cooldown: { hours: 7 },
        description: "My words",
      });
      await beDb.updateSkill((await skill("modernize-pr")).id, { isEnabled: false });
      const edited = await workflow("autopilot");
      await beDb.updateWorkflow(edited.id, { definition: otherDefinition(edited) });

      const before = await read(TABLES);
      const first = await installBuiltinExtensions([await entry("swarm-github")]);
      expect(first).toMatchObject({ installed: ["swarm-github"], failed: [] });
      expect(await read(TABLES)).toEqual(before);
      expect(await states("swarm-github")).toEqual(["workflow autopilot replaced"]);
      expect(logged()).toContain("swarm-github adopted seeded assets: manage=8 keep-copy=1");
      expect(await restrictedAssetOwner("workflow", await workflow("ralph-loop"))).toBeNull();

      const tracking = await read(TRACKING);
      const second = await installBuiltinExtensions([await entry("swarm-github")]);
      expect(second.unchanged).toEqual(["swarm-github"]);
      expect(await read({ ...TABLES, ...TRACKING })).toEqual({ ...before, ...tracking });

      const release = await entry("swarm-github", {
        edit(files, manifest) {
          for (const name of ["ralph-loop", "autopilot"]) {
            const path = `workflows/${name}.json`;
            const file = JSON.parse(files[path]!);
            file.definition.nodes[0].label = "New label";
            files[path] = JSON.stringify({ ...file, input: { added: "new" } });
          }
          files["skills/modernize-pr/SKILL.md"] += "\nNew line\n";
          for (const item of manifest.assets.schedules!) {
            item.cronExpression = "5 5 5 5 *";
            if ("task" in item && item.task) files[item.task] = "New prompt {{REPO_URL}}";
          }
        },
      });
      expect((await installBuiltinExtensions([release])).updated).toEqual(["swarm-github"]);
      expect(await schedule("weekly-dora-metrics")).toMatchObject({
        taskTemplate: "New prompt {{REPO_URL}}",
        enabled: true,
        nextRunAt,
        cronExpression: "15 5 * * 1",
        timezone: "Europe/Madrid",
        params: { REPO_URL: "https://example.com/repo" },
      });
      // The operator never set this one, so it follows the package.
      expect(await schedule("weekly-code-health-reports")).toMatchObject({
        taskTemplate: "New prompt {{REPO_URL}}",
        enabled: false,
        cronExpression: "5 5 5 5 *",
      });
      const updated = await workflow("ralph-loop");
      expect(updated.definition.nodes[0]).toMatchObject({ label: "New label" });
      expect(updated).toMatchObject({
        enabled: false,
        params: { REPO_URL: "https://example.com/repo" },
        input: { mine: "yes", added: "new" },
        cooldown: { hours: 7 },
        description: "My words",
      });
      expect(await skill("modernize-pr")).toMatchObject({ isEnabled: false });
      expect((await skill("modernize-pr")).content).toContain("New line");
      const kept = await workflow("autopilot");
      expect(kept.definition).toEqual(otherDefinition(edited));
      expect(kept.input).toEqual(edited.input);
    }, 60_000);

    test("content of an older release is brought up to date and stays on and set up", async () => {
      const params = { REPO_URL: "https://example.com/repo" };
      const name = "weekly-dora-metrics";
      await beDb.updateScheduledTask((await schedule(name)).id, {
        taskTemplate: "Old prompt",
        tags: ["old"],
      });
      await recordAsSeeded("schedule", name);
      const nextRunAt = "2099-01-01T00:00:00.000Z";
      await beDb.updateScheduledTask((await schedule(name)).id, {
        enabled: true,
        nextRunAt,
        cronExpression: "15 5 * * 1",
        params,
      });
      const flow = await workflow("ralph-loop");
      await beDb.updateWorkflow(flow.id, { definition: otherDefinition(flow) });
      await recordAsSeeded("workflow", "ralph-loop");
      await beDb.updateWorkflow(flow.id, { enabled: true, params, input: { mine: "yes" } });

      const release = await entry("swarm-github", {
        edit(files) {
          const path = "workflows/ralph-loop.json";
          const input = { mine: "package", added: "new" };
          files[path] = JSON.stringify({ ...JSON.parse(files[path]!), input });
        },
      });
      await installBuiltinExtensions([release]);
      expect(await states("swarm-github")).toEqual([]);
      const live = await schedule(name);
      expect(live.taskTemplate).not.toBe("Old prompt");
      expect(live.tags).toContain("dora");
      expect(live).toMatchObject({
        enabled: true,
        nextRunAt,
        cronExpression: "15 5 * * 1",
        params,
      });
      const updated = await workflow("ralph-loop");
      expect(updated.definition).toEqual(flow.definition);
      expect(updated).toMatchObject({
        enabled: true,
        params,
        input: { mine: "yes", added: "new" },
      });
      const tables = await read({ ...TABLES, ...TRACKING });
      await installBuiltinExtensions([release]);
      expect(await read({ ...TABLES, ...TRACKING })).toEqual(tables);
    }, 60_000);

    test("a kept copy that the user deletes later does not come back", async () => {
      const edited = await skill("brainstorming");
      await beDb.updateSkill(edited.id, { content: `${edited.content}\nmine` });
      await beDb.deleteSkill((await skill("comms")).id);
      await seedBuiltInContent();
      // The seeders brought a deleted built-in back on every boot, and so does its extension.
      expect(await states("swarm-dev-workflow", true)).toEqual([
        "skill brainstorming replaced",
        "skill comms managed",
      ]);
      await beDb.deleteSkill(edited.id);
      await seedBuiltInContent();
      expect(await skill("brainstorming")).toBeNull();
      process.env.BUILTIN_EXTENSIONS_INSTALL = "false";
      await seedBuiltInContent();
      expect(await skill("brainstorming")).toBeNull();
    }, 60_000);

    test("a stop inside or between two extensions continues at the next boot", async () => {
      const before = await read(TABLES);
      // The write of the first tracking row of `swarm-github` fails: its transaction leaves nothing.
      const { extensions } = getStorage().repos;
      const upsert = extensions.upsertAsset.bind(extensions);
      const failing = spyOn(extensions, "upsertAsset").mockImplementation(async (row) => {
        if (row.name === "ralph-loop") throw new Error("disk full");
        await upsert(row);
      });
      await seedBuiltInContent();
      failing.mockRestore();
      expect(await names()).not.toContain("swarm-github");
      expect(await names()).toHaveLength(5);
      expect(await read(TABLES)).toEqual(before);
      expect(logged()).toContain("swarm-github is not installed: the seeders keep serving");

      const adopted = await read(TRACKING);
      await seedBuiltInContent();
      expect(await names()).toHaveLength(6);
      expect(await read(TABLES)).toEqual(before);
      const now = await read(TRACKING);
      for (const row of adopted.extension_assets!) expect(now.extension_assets).toContainEqual(row);
    }, 60_000);

    /** An ordinary extension that manages the skill `name`. */
    const foreignOwner = async (name: string) => {
      const at = new Date().toISOString();
      await db().run(
        sql`INSERT INTO extensions (id, name, description, runtime, "manifestJson", "contentHash", version, "createdAt", "updatedAt") VALUES ('foreign', 'foreign', 'd', 'api', '{}', 'h', 1, ${at}, ${at})`,
      );
      await getStorage().repos.extensions.upsertAsset({
        id: "foreign-asset",
        extensionId: "foreign",
        kind: "skill",
        assetId: (await skill(name)).id,
        name,
        seededHash: "h",
        state: "managed",
        enabledBefore: null,
        actor: null,
        now: at,
      });
    };

    test("a conflict stops only its own extension, and the seeders keep serving it", async () => {
      await foreignOwner("comms");
      const old = await skill("brainstorming");
      await beDb.updateSkill(old.id, { content: `${old.content}\nold release` });
      await recordAsSeeded("skill", "brainstorming");
      await seedBuiltInContent();
      expect(await names()).toEqual([
        "foreign",
        "swarm-core",
        "swarm-dreaming",
        "swarm-github",
        "swarm-integrations",
        "swarm-reports",
      ]);
      expect(logged()).toContain(
        'swarm-dev-workflow failed: conflict: skill "comms": the extension "foreign" manages it',
      );
      // The seeders brought the older content up to date.
      expect((await skill("brainstorming")).content).toBe(old.content);
      await db().run(sql`DELETE FROM extensions WHERE id = 'foreign'`);
      await seedBuiltInContent();
      expect(await states("swarm-dev-workflow", true)).toEqual([
        "skill brainstorming managed",
        "skill comms managed",
      ]);
    }, 60_000);

    test("a conflict in swarm-core leaves the whole swarm seeded", async () => {
      await foreignOwner("memory");
      const before = await read(TABLES);
      await seedBuiltInContent();
      expect(await names()).toEqual(["foreign"]);
      expect(await read(TABLES)).toEqual(before);
      expect(logged()).toContain("swarm-github deferred: swarm-core");
      expect(logged()).toMatch(/\[seed:workflow\] created=0 updated=0 unchanged=\d+ preserved=0/);
    }, 60_000);

    test("a kind that is switched on later is adopted then, and joins a disabled extension paused", async () => {
      process.env.SEED_SCHEDULES_ENABLED = "false";
      const daily = await schedule("weekly-dora-metrics");
      await beDb.updateScheduledTask(daily.id, {
        enabled: true,
        nextRunAt: "2099-01-01T00:00:00.000Z",
      });
      await beDb.updateScheduledTask((await schedule("gtm-weekly-review")).id, {
        taskTemplate: "Mine",
      });
      await seedBuiltInContent();
      expect((await states("swarm-github", true)).join()).not.toContain("schedule");
      await disableExtension((await getExtensionByName("swarm-github"))!.id);
      expect((await schedule("weekly-dora-metrics")).enabled).toBe(true);

      delete process.env.SEED_SCHEDULES_ENABLED;
      await seedBuiltInContent();
      expect(await states("swarm-integrations")).toEqual(["schedule gtm-weekly-review replaced"]);
      expect(await states("swarm-github", true)).toContain("schedule weekly-dora-metrics managed");
      const paused = await schedule("weekly-dora-metrics");
      expect(paused).toMatchObject({ id: daily.id, enabled: false });
      const { id } = (await getExtensionByName("swarm-github"))!;
      const row = (await listAssetRows(id)).find((asset) => asset.assetId === daily.id);
      expect(row?.enabledBefore).toBe(1);
    }, 60_000);

    test("a schedule follows its target: it waits for its kind, and stays the user's with an edited one", async () => {
      process.env.SEED_WORKFLOWS_ENABLED = "false";
      await seedBuiltInContent();
      // `dreaming-daily` exists and its workflow is not tracked: nothing is decided yet.
      expect(await schedule("dreaming-daily")).not.toBeNull();
      expect(await getExtensionByName("swarm-dreaming")).not.toBeNull();
      expect(await states("swarm-dreaming", true)).toEqual([]);

      delete process.env.SEED_WORKFLOWS_ENABLED;
      const dreaming = await workflow("dreaming");
      await beDb.updateWorkflow(dreaming.id, { definition: otherDefinition(dreaming) });
      await beDb.deleteScheduledTask((await schedule("dreaming-daily")).id);
      await installBuiltinExtensions([await entry("swarm-dreaming")]);
      expect(await states("swarm-dreaming", true)).toEqual([
        "schedule dreaming-daily replaced",
        "schedule goal-driver-10min managed",
        "schedule weekly-dreaming managed",
        "workflow dreaming replaced",
        "workflow goal-ask managed",
        "workflow goal-driver managed",
        "workflow weekly-dreaming managed",
      ]);
      expect(await schedule("dreaming-daily")).toBeNull();
      expect(logged()).toContain('keep-copy schedule "dreaming-daily" (no live row)');
    }, 60_000);

    test("an asset of a file import stays with the import", async () => {
      const { id } = await skill("comms");
      await getStorage().repos.assets.upsertImportItem({
        sourceId: "repo",
        kind: "skill",
        itemKey: "comms",
        entityId: id,
        now: new Date().toISOString(),
      });
      await installBuiltinExtensions([await entry("swarm-dev-workflow")]);
      expect(await states("swarm-dev-workflow")).toEqual(["skill comms replaced"]);
    }, 60_000);

    test("the switch off freezes the adopted assets, and a swarm without the extensions takes updates again", async () => {
      await seedBuiltInContent();
      // The next release, with the switch off: the live content is that of an older version.
      const old = await entry("swarm-github", {
        edit(files) {
          for (const path of Object.keys(files))
            if (path.startsWith("schedules/")) files[path] = "Older prompt";
        },
      });
      await installBuiltinExtensions([old]);
      await beDb.deleteSkill((await skill("comms")).id);
      await db().run(sql`DELETE FROM extension_assets WHERE kind = 'skill' AND name = 'comms'`);
      const tracking = await read(TRACKING);
      const name = "weekly-dora-metrics";
      process.env.BUILTIN_EXTENSIONS_INSTALL = "false";
      // The app seeder reads what the seeders before it wrote in the same boot.
      let seededBeforeApps = false;
      const apps = spyOn(appsSeeder, "items").mockImplementation(async () => {
        seededBeforeApps = (await beDb.getSkillByName("comms", "swarm")) !== null;
        return [];
      });
      await seedBuiltInContent();
      apps.mockRestore();
      expect(seededBeforeApps).toBe(true);
      expect((await schedule(name)).taskTemplate).toBe("Older prompt");
      expect(await restrictedAssetOwner("schedule", await schedule(name))).toBeNull();
      expect(await read(TRACKING)).toEqual(tracking);
      expect(logged()).toContain("assets keep the version they have");
      // An asset that no extension tracks comes from the seeders.
      expect(await skill("comms")).not.toBeNull();
      expect(await getSeedState("skill", "comms")).not.toBeNull();

      await db().run(sql`DELETE FROM extensions WHERE source = 'builtin'`);
      await seedBuiltInContent();
      expect((await schedule(name)).taskTemplate).not.toBe("Older prompt");
    }, 60_000);
  });
