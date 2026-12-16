import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { resolve } from "node:path";
import { selectedBuiltinKinds } from "@desplega/extensions/install-policy";
import {
  closeDb,
  createWorkflow,
  getDb,
  getScheduledTaskByName,
  getScheduledTasks,
  initDb,
  listWorkflows,
  upsertSwarmConfig,
} from "../be/db";
import { runBuiltinExtensionsAtBoot } from "../be/extensions/builtin-install";
import { getScript, upsertScriptByName } from "../be/scripts/db";
import { loadSeedSchedules } from "../be/seed/schedules-seeder";
import { loadSeedWorkflows } from "../be/seed/workflows-seeder";
import { CHILD_PROCESS_TEST_BUDGET_MS, expectChildOk, runChild } from "./test-proc";

const TEST_DB_PATH = "./test-seed-registry.sqlite";

const SEED_TOGGLE_KEYS = [
  "SEED_SCRIPTS_ENABLED",
  "SEED_SKILLS_ENABLED",
  "SEED_WORKFLOWS_ENABLED",
  "SEED_SCHEDULES_ENABLED",
] as const;

async function seedUpdateCheckTarget(): Promise<void> {
  await upsertScriptByName({
    name: "swarm-update-check",
    scope: "global",
    scopeId: null,
    source: "export default async function main() { return {}; }",
    description: "external stand-in",
    intent: "seed registry target fixture",
    signatureJson: "{}",
    fsMode: "none",
    agentId: null,
    isScratch: false,
    typeChecked: true,
  });
}

async function removeDbFiles(): Promise<void> {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await unlink(TEST_DB_PATH + suffix);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

const ORIGINAL_TOGGLES = Object.fromEntries(
  SEED_TOGGLE_KEYS.map((key) => [key, process.env[key]]),
) as Record<(typeof SEED_TOGGLE_KEYS)[number], string | undefined>;

beforeEach(async () => {
  for (const key of SEED_TOGGLE_KEYS) delete process.env[key];
  await removeDbFiles();
  initDb(TEST_DB_PATH);
});

afterEach(async () => {
  closeDb();
  await removeDbFiles();
  for (const key of SEED_TOGGLE_KEYS) {
    const original = ORIGINAL_TOGGLES[key];
    if (original === undefined) delete process.env[key];
    else process.env[key] = original;
  }
});

describe("built-in installation", () => {
  test("the bundled catalogs include every workflow and schedule template", async () => {
    for (const [kind, templates] of [
      ["workflows", loadSeedWorkflows()],
      ["schedules", loadSeedSchedules()],
    ] as const) {
      const catalogNames: string[] = [];
      const catalogDir = `${import.meta.dir}/../../templates/${kind}`;
      for await (const path of new Bun.Glob("*/config.json").scan(catalogDir)) {
        const config = await Bun.file(`${catalogDir}/${path}`).json();
        catalogNames.push(config.name);
      }
      expect(templates.map((item) => item.name).sort()).toEqual(catalogNames.sort());
    }
  });

  test("seeds all 22 automation templates on a fresh database and re-runs as a no-op", async () => {
    expect(await listWorkflows()).toHaveLength(0);
    expect(await getScheduledTasks()).toHaveLength(0);

    expect(await getScript({ name: "swarm-update-check", scope: "global" })).toBeNull();
    expect(await runBuiltinExtensionsAtBoot()).toBe(true);
    expect(await getScheduledTaskByName("daily-swarm-update-check")).toMatchObject({
      targetType: "script",
      scriptName: "swarm-update-check",
    });
    const workflows = await listWorkflows();
    const schedules = await getScheduledTasks();
    expect(workflows.map((item) => item.name).sort()).toEqual(
      loadSeedWorkflows()
        .map((item) => item.name)
        .sort(),
    );
    expect(schedules.map((item) => item.name).sort()).toEqual(
      loadSeedSchedules()
        .map((item) => item.name)
        .sort(),
    );
    expect(await runBuiltinExtensionsAtBoot()).toBe(true);
    expect(await listWorkflows()).toEqual(workflows);
    expect(await getScheduledTasks()).toEqual(schedules);
  }, 60_000);

  test.each([
    ["SEED_SCRIPTS_ENABLED", "script"],
    ["SEED_SCHEDULES_ENABLED", "schedule"],
    ["SEED_WORKFLOWS_ENABLED", "workflow"],
    ["SEED_SKILLS_ENABLED", "skill"],
  ] as const)("%s=false excludes only %s", (key, kind) => {
    const kinds = selectedBuiltinKinds({ env: { [key]: "false" } });
    expect(kinds).not.toContain(kind);
    expect(kinds).toHaveLength(3);
  });

  test.each([undefined, "true"])(
    "the seed CLI honors dashboard opt-outs over deployment flags (%s)",
    async (deploymentValue) => {
      for (const key of SEED_TOGGLE_KEYS) {
        await upsertSwarmConfig({ scope: "global", key, value: "false" });
      }
      // The preload serves test DBs from an in-memory template; the real CLI
      // needs the same saved configuration in a file-backed database.
      await Bun.write(TEST_DB_PATH, getDb().serialize());
      closeDb();
      const result = await runChild(
        [process.execPath, "--no-env-file", "scripts/seed-scripts.ts"],
        {
          env: {
            PATH: process.env.PATH,
            NODE_ENV: "test",
            DESPLEGA_TELEMETRY_ENV: "test",
            SECRETS_ENCRYPTION_KEY: process.env.SECRETS_ENCRYPTION_KEY,
            DATABASE_PATH: resolve(TEST_DB_PATH),
            ...Object.fromEntries(SEED_TOGGLE_KEYS.map((key) => [key, deploymentValue])),
          },
        },
      );
      const seededKinds = result.stdout.match(/^\[seed:[^\]]+\]/gm) ?? [];
      expect(seededKinds).toEqual(["[seed:agent-fs-provision]"]);
      expectChildOk(result, "seed CLI with dashboard opt-outs");
      const persisted = new Database(TEST_DB_PATH, { readonly: true });
      try {
        for (const table of ["extensions", "scripts", "skills", "workflows", "scheduled_tasks"]) {
          expect(persisted.query(`SELECT COUNT(*) AS count FROM ${table}`).get()).toEqual({
            count: 0,
          });
        }
      } finally {
        persisted.close();
      }
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );

  test.each([
    { disabledKeys: ["SEED_SCRIPTS_ENABLED"] },
    { disabledKeys: ["SEED_WORKFLOWS_ENABLED"] },
  ])("defers only missing opted-out schedule targets: %j", async ({ disabledKeys }) => {
    const scriptsOff = disabledKeys.includes("SEED_SCRIPTS_ENABLED");
    const workflowsOff = disabledKeys.includes("SEED_WORKFLOWS_ENABLED");
    for (const key of disabledKeys) process.env[key] = "false";
    expect(await runBuiltinExtensionsAtBoot()).toBe(true);
    expect(await getScheduledTasks()).toHaveLength(11 - disabledKeys.length);
    expect(await getScheduledTaskByName("daily-status-report")).not.toBeNull();
    if (scriptsOff) expect(await getScheduledTaskByName("daily-swarm-update-check")).toBeNull();
    if (workflowsOff) expect(await getScheduledTaskByName("dreaming-daily")).toBeNull();

    // The next boot can resolve an external target even with its own kind disabled.
    if (scriptsOff) await seedUpdateCheckTarget();
    if (workflowsOff) await createWorkflow({ name: "dreaming", definition: { nodes: [] } });
    expect(await runBuiltinExtensionsAtBoot()).toBe(true);
    expect(await getScheduledTasks()).toHaveLength(11);
    // Name resolution permits the link. A caller-owned target cannot inherit a timer.
    const name = scriptsOff ? "daily-swarm-update-check" : "dreaming-daily";
    expect(await getScheduledTaskByName(name)).toMatchObject({ enabled: false });
    expect((await getScheduledTaskByName(name))?.nextRunAt).toBeFalsy();
  }, 60000);
});
