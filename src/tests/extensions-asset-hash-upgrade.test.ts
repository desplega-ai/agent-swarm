/**
 * The one-time conversion of extension asset rows to package-content hashes. It reads
 * rows only an older release wrote (full-spec hashes), which the black-box API cannot
 * create, so these cases plant them. Runs on SQLite, and on Postgres under
 * STORAGE_TX_REPLAY when STORAGE_TEST_POSTGRES_URL names a maintenance database, as in
 * `bun run test:storage:postgres`.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashOf } from "@desplega/extensions/hashes";
import { sql } from "@desplega/storage";
import {
  closeDb,
  createScheduledTask,
  deleteScheduledTask,
  getScheduledTaskByName,
  initDb,
  listWorkflows,
  updateScheduledTask,
  updateWorkflow,
} from "../be/db";
import { closeDatabase, startPostgres } from "../be/db/runtime";
import {
  EXTENSION_ASSET_HASH_MARKER,
  upgradeExtensionAssetHashes,
} from "../be/extensions/asset-hash-upgrade";
import { liveWorkflowSpec } from "../be/extensions/assets";
import { activateExtensionVersionSnapshot, getExtensionById } from "../be/extensions/db";
import { getScript, upsertScriptByName } from "../be/scripts/db";
import { setScriptEmbeddingProviderForTests } from "../be/scripts/embeddings";
import { getStorage } from "../be/storage";
import {
  activateVersion,
  disableExtension,
  enableExtension,
  installExtensionWithAssets,
  stopExtensionRuntime,
} from "../extensions/lifecycle";
import type { ExtensionManifest, ScheduledTask, Workflow } from "../types";

const HOOKS = `import type { SwarmExtension } from "swarm-extension";
const extension: SwarmExtension = () => {};
export default extension;
`;
const SCRIPT =
  "export default async function collect(args: any) {\n  return { ok: true, args };\n}\n";
const EDITED_SCRIPT = "export default async function collect() {\n  return { edited: true };\n}\n";

function workflowFile(label: string, input = "  channel: C-default\n"): string {
  return `name: digest-report
description: Collect on demand
input:
${input}definition:
  nodes:
    - id: collect
      type: swarm-script
      label: ${label}
      config:
        scriptName: digest-collect
        scope: global
`;
}

function bundle(
  opts: { version?: string; hours?: number; label?: string; input?: string; cron?: string } = {},
) {
  const manifest: ExtensionManifest = {
    name: "digest",
    description: "Digest",
    version: opts.version ?? "1.0.0",
    runtime: "api",
    assets: {
      hooks: "hooks.ts",
      scripts: [{ name: "digest-collect", file: "scripts/collect.ts", description: "Collect" }],
      schedules: [
        {
          name: "digest-daily",
          description: "Daily digest",
          script: "digest-collect",
          cronExpression: opts.cron ?? "0 9 * * *",
          args: { hours: opts.hours ?? 24 },
        },
      ],
      workflows: [{ file: "workflows/report.yaml" }],
    },
  };
  const files = {
    "hooks.ts": HOOKS,
    "scripts/collect.ts": SCRIPT,
    "workflows/report.yaml": workflowFile(opts.label ?? "Collect", opts.input),
  };
  return { manifest, files };
}

async function install(opts: Parameters<typeof bundle>[0] = {}, activate = false) {
  return await installExtensionWithAssets({ ...bundle(opts), activate });
}

/** The pre-operator-field schedule hash: every spec field, as the previous release stored it. */
function legacyScheduleHash(schedule: ScheduledTask): string {
  return hashOf({
    name: schedule.name,
    description: schedule.description || null,
    targetType: schedule.targetType,
    workflowId: schedule.workflowId ?? null,
    taskTemplate: schedule.taskTemplate ?? null,
    scriptName: schedule.scriptName ?? "",
    cronExpression: schedule.cronExpression ?? null,
    intervalMs: schedule.intervalMs ?? null,
    timezone: schedule.timezone,
    scriptArgs: schedule.scriptArgs ?? {},
  });
}

async function workflow(): Promise<Workflow> {
  return (await listWorkflows()).find((w) => w.name === "digest-report") as Workflow;
}

async function schedule(): Promise<ScheduledTask> {
  return (await getScheduledTaskByName("digest-daily"))!;
}

/** Rewrite the schedule and workflow rows as the previous release stored them for pristine content. */
async function plantLegacyHashes(): Promise<void> {
  const { executor } = getStorage();
  const scheduleHash = legacyScheduleHash(await schedule());
  const workflowHash = hashOf(liveWorkflowSpec(await workflow()));
  await executor.run(
    sql`UPDATE extension_assets SET "seededHash" = ${scheduleHash} WHERE kind = 'schedule'`,
  );
  await executor.run(
    sql`UPDATE extension_assets SET "seededHash" = ${workflowHash} WHERE kind = 'workflow'`,
  );
}

async function rows() {
  return await getStorage().executor.query<{ kind: string; state: string; seededHash: string }>(
    sql`SELECT kind, state, "seededHash" FROM extension_assets ORDER BY kind, name`,
  );
}

async function states(): Promise<Record<string, string>> {
  return Object.fromEntries((await rows()).map((row) => [row.kind, row.state]));
}

async function marker(): Promise<string | null> {
  return await getStorage().repos.maintenance.getState(EXTENSION_ASSET_HASH_MARKER);
}

async function editScript(source: string): Promise<void> {
  await upsertScriptByName({
    name: "digest-collect",
    scope: "global",
    source,
    description: "Collect",
    intent: "Collect",
    signatureJson: "{}",
    embeddingMode: "skip",
  });
}

type Engine = { name: string; skip: boolean; open(): Promise<void>; close(): Promise<void> };

const pgAdminUrl = process.env.STORAGE_TEST_POSTGRES_URL;

/** Restore environment variables to their values from before the suite. */
function saveEnv(...keys: string[]) {
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  return () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

function sqlite(): Engine {
  const restore = saveEnv("DATABASE_URL");
  return {
    name: "SQLite",
    skip: false,
    async open() {
      delete process.env.DATABASE_URL;
      initDb(":memory:");
    },
    async close() {
      closeDb();
      restore();
    },
  };
}

function postgres(): Engine {
  const database = `st_ext_hash_upgrade_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const restore = saveEnv("DATABASE_URL", "SWARM_DATA_DIR", "STORAGE_TX_REPLAY");
  let dataDir = "";
  return {
    name: "Postgres under tx replay",
    skip: !pgAdminUrl,
    async open() {
      const admin = new Bun.SQL(pgAdminUrl!);
      try {
        await admin.unsafe(
          `CREATE DATABASE ${database} TEMPLATE template0 ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C'`,
        );
      } finally {
        await admin.close();
      }
      const url = new URL(pgAdminUrl!);
      url.pathname = `/${database}`;
      dataDir = mkdtempSync(join(tmpdir(), "ext-hash-upgrade-pg-"));
      process.env.DATABASE_URL = url.toString();
      process.env.SWARM_DATA_DIR = dataDir;
      // Every transaction runs its callback twice: a side effect in it shows up twice.
      process.env.STORAGE_TX_REPLAY = "1";
      await startPostgres();
    },
    async close() {
      await closeDatabase();
      restore();
      rmSync(dataDir, { recursive: true, force: true });
      const admin = new Bun.SQL(pgAdminUrl!);
      try {
        await admin.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
      } finally {
        await admin.close();
      }
    },
  };
}

for (const engine of [sqlite(), postgres()])
  describe.skipIf(engine.skip)(`extension asset hash upgrade on ${engine.name}`, () => {
    beforeAll(async () => {
      await engine.open();
      setScriptEmbeddingProviderForTests({
        name: "test/noop-extension-hash-upgrade",
        dimensions: 1,
        async embed() {
          return null;
        },
        async embedBatch(texts: string[]) {
          return texts.map(() => null);
        },
      });
    }, 60_000);

    afterAll(async () => {
      await stopExtensionRuntime();
      setScriptEmbeddingProviderForTests(null);
      await engine.close();
    });

    beforeEach(async () => {
      await stopExtensionRuntime();
      const { executor } = getStorage();
      await executor.run(sql`DELETE FROM extensions`);
      await executor.run(sql`DELETE FROM scheduled_tasks`);
      await executor.run(sql`DELETE FROM scripts`);
      await executor.run(sql`DELETE FROM workflows`);
      await executor.run(sql`DELETE FROM agents WHERE name LIKE 'ext:%'`);
      await executor.run(
        sql`DELETE FROM seed_state WHERE kind = 'maintenance' AND key = ${EXTENSION_ASSET_HASH_MARKER}`,
      );
    });

    test("a pristine legacy install stays managed and gets package hashes, once", async () => {
      await install();
      await plantLegacyHashes();
      const legacy = await rows();

      await upgradeExtensionAssetHashes();
      expect(await states()).toEqual({
        schedule: "managed",
        script: "managed",
        workflow: "managed",
      });
      const converted = await rows();
      // Only the formats that included operator fields change.
      expect(converted.find((row) => row.kind === "script")?.seededHash).toBe(
        legacy.find((row) => row.kind === "script")?.seededHash,
      );
      for (const kind of ["schedule", "workflow"])
        expect(converted.find((row) => row.kind === kind)?.seededHash).not.toBe(
          legacy.find((row) => row.kind === kind)?.seededHash,
        );
      expect(await marker()).toBe("complete");

      // The marker stops a second pass, even after a later edit.
      await editScript(EDITED_SCRIPT);
      await upgradeExtensionAssetHashes();
      expect(await rows()).toEqual(converted);
    });

    test("an operator-only edit stays managed, a content edit becomes replaced", async () => {
      // Never enabled: the installation has no linked identity, and is still converted.
      const { extension } = await install();
      expect(extension.enabled).toBe(false);
      await plantLegacyHashes();
      const live = await schedule();
      await updateScheduledTask(live.id, {
        cronExpression: "30 7 * * *",
        timezone: "Europe/Madrid",
      });
      await updateWorkflow((await workflow()).id, {
        description: "Operator description",
        cooldown: { hours: 2 },
        input: { channel: "C-operator" },
      });
      await editScript(EDITED_SCRIPT);

      await upgradeExtensionAssetHashes();
      expect(await states()).toEqual({
        schedule: "managed",
        script: "replaced",
        workflow: "managed",
      });
      expect((await getExtensionById(extension.id))?.agentId).toBeNull();
      // The conversion changes no asset.
      expect(await schedule()).toMatchObject({
        cronExpression: "30 7 * * *",
        timezone: "Europe/Madrid",
      });
      expect((await getScript({ name: "digest-collect", scope: "global" }))?.source).toBe(
        EDITED_SCRIPT,
      );
    });

    test("a schedule args edit becomes replaced, and enable and disable leave it alone", async () => {
      const { extension } = await install();
      await enableExtension(extension.id);
      await plantLegacyHashes();
      await updateScheduledTask((await schedule()).id, { scriptArgs: { hours: 1 } });

      await upgradeExtensionAssetHashes();
      expect((await states()).schedule).toBe("replaced");
      await disableExtension(extension.id);
      expect((await schedule()).enabled).toBe(true);
      await updateScheduledTask((await schedule()).id, { enabled: false });
      await enableExtension(extension.id);
      expect((await schedule()).enabled).toBe(false);
    });

    test("a newer version proves the baseline after a rollback", async () => {
      const { extension } = await install();
      await install({ version: "2.0.0", hours: 48 });
      await activateVersion(extension.id, 2);
      await plantLegacyHashes();
      const live = await schedule();
      await updateScheduledTask(live.id, { cronExpression: "30 7 * * *" });
      // The previous release skipped the cron-edited schedule on the rollback:
      // it kept version 2 content and the version 2 hash.
      await activateExtensionVersionSnapshot(extension.id, 1);

      await upgradeExtensionAssetHashes();
      expect((await states()).schedule).toBe("managed");

      await activateVersion(extension.id, 1);
      expect(await schedule()).toMatchObject({
        scriptArgs: { hours: 24 },
        cronExpression: "30 7 * * *",
      });
      expect((await states()).schedule).toBe("managed");
    });

    test("a rollback with a content edit is replaced", async () => {
      const { extension } = await install();
      await install({ version: "2.0.0", hours: 48 });
      await activateVersion(extension.id, 2);
      await plantLegacyHashes();
      const live = await schedule();
      await updateScheduledTask(live.id, {
        cronExpression: "30 7 * * *",
        scriptArgs: { hours: 3 },
      });
      await activateExtensionVersionSnapshot(extension.id, 1);

      await upgradeExtensionAssetHashes();
      expect((await states()).schedule).toBe("replaced");
      await activateVersion(extension.id, 1);
      expect((await schedule()).scriptArgs).toEqual({ hours: 3 });
    });

    test("a failed conversion changes nothing, and the next run converts", async () => {
      await install();
      await plantLegacyHashes();
      const legacy = await rows();
      const { maintenance } = getStorage().repos;
      // The marker write fails after the rows were converted in the same transaction.
      const setState = spyOn(maintenance, "setState").mockImplementation(async () => {
        throw new Error("forced marker failure");
      });
      try {
        expect(await upgradeExtensionAssetHashes()).toBe(false);
      } finally {
        setState.mockRestore();
      }
      expect(await rows()).toEqual(legacy);
      expect(await marker()).toBeNull();

      expect(await upgradeExtensionAssetHashes()).toBe(true);
      expect(await marker()).toBe("complete");
      const converted = await rows();
      expect(converted.find((row) => row.kind === "schedule")?.seededHash).not.toBe(
        legacy.find((row) => row.kind === "schedule")?.seededHash,
      );
      expect(await states()).toEqual({
        schedule: "managed",
        script: "managed",
        workflow: "managed",
      });
    });

    test("a row whose ID no longer holds its name is left for reconcile", async () => {
      await install();
      await plantLegacyHashes();
      const before = await rows();
      await deleteScheduledTask((await schedule()).id);

      await upgradeExtensionAssetHashes();
      const after = await rows();
      expect(after.find((row) => row.kind === "schedule")).toEqual(
        before.find((row) => row.kind === "schedule"),
      );
      expect(await marker()).toBe("complete");
    });

    test("a replaced name stays the user's after the user deletes or reuses it", async () => {
      await install();
      await plantLegacyHashes();
      const live = await schedule();
      await updateScheduledTask(live.id, { scriptArgs: { hours: 1 } });
      await upgradeExtensionAssetHashes();
      expect((await states()).schedule).toBe("replaced");

      // The user deletes the copy: an upgrade does not recreate it.
      await deleteScheduledTask(live.id);
      const upgraded = await install({ version: "2.0.0", hours: 48 }, true);
      expect(upgraded.assets?.skipped).toEqual([{ kind: "schedule", name: "digest-daily" }]);
      expect(await getScheduledTaskByName("digest-daily")).toBeNull();

      // A new schedule under that name does not block the next upgrade, and stays as it is.
      const other = await createScheduledTask({
        name: "digest-daily",
        intervalMs: 60_000,
        taskTemplate: "someone else's",
      });
      await install({ version: "3.0.0", hours: 72 }, true);
      expect(await schedule()).toMatchObject({ id: other.id, taskTemplate: "someone else's" });
    });

    test("an upgrade reads an old-format row the conversion did not see", async () => {
      // A row an older image wrote after the conversion (a rollback window), or a failed
      // conversion. The operator changed the cron, so neither live hash matches the stored one.
      await install();
      await plantLegacyHashes();
      await getStorage().repos.maintenance.setState(EXTENSION_ASSET_HASH_MARKER, "complete");
      await upgradeExtensionAssetHashes();
      await updateScheduledTask((await schedule()).id, { cronExpression: "30 7 * * *" });

      const upgraded = await install({ version: "2.0.0", hours: 48, label: "Collect v2" }, true);
      expect(upgraded.assets?.skipped).toEqual([]);
      expect(await schedule()).toMatchObject({
        scriptArgs: { hours: 48 },
        cronExpression: "30 7 * * *",
      });
      expect((await workflow()).definition.nodes[0]?.label).toBe("Collect v2");
      expect(await states()).toEqual({
        schedule: "managed",
        script: "managed",
        workflow: "managed",
      });
    });

    test("the merge base is the version that wrote the row, not the active one", async () => {
      const { extension } = await install();
      await install({ version: "2.0.0", hours: 48, cron: "0 10 * * *" });
      await plantLegacyHashes();
      const live = await schedule();
      // The previous release skipped version 2 for the schedule: the cron was changed.
      await updateScheduledTask(live.id, { cronExpression: "30 7 * * *" });
      await activateExtensionVersionSnapshot(extension.id, 2);
      // The operator restores the version 1 cron, so the timing is the package's again.
      await updateScheduledTask(live.id, { cronExpression: "0 9 * * *" });

      await upgradeExtensionAssetHashes();
      expect((await states()).schedule).toBe("managed");

      await install({ version: "3.0.0", hours: 72, cron: "0 11 * * *" }, true);
      expect(await schedule()).toMatchObject({
        id: live.id,
        scriptArgs: { hours: 72 },
        cronExpression: "0 11 * * *",
      });
    });
  });
