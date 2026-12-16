import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import type { TrustedBuiltinEntry } from "@desplega/extensions/install-policy";
import {
  closeDb,
  createWorkflow,
  getScheduledTaskByName,
  getScheduledTasks,
  initDb,
  updateScheduledTask,
} from "../be/db";
import { upsertScriptByName } from "../be/scripts/db";
import {
  loadSeedSchedules,
  loadSeedScheduleTemplates,
  type ScheduleTemplateSource,
  scheduleAsset,
} from "../be/seed/schedules-seeder";
import { SEED_SCRIPTS } from "../be/seed-scripts";
import { installBuiltinExtension } from "../extensions/lifecycle";

const TEST_DB_PATH = "./test-seed-schedules.sqlite";

async function removeDbFiles(): Promise<void> {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await unlink(TEST_DB_PATH + suffix);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

function scheduleSource(cron = "0 9 * * *", description = "Seeded schedule.") {
  return {
    config: JSON.stringify({
      name: "test-seeded-schedule",
      title: "Test seeded schedule",
      description,
      placeholders: ["REPO_URL"],
      requires: ["github"],
      runAllSeedersCandidate: true,
      tags: ["fixture"],
    }),
    content: `# Test\n\n## Schedule\n\n\`\`\`json\n${JSON.stringify({
      cron,
      timezone: "UTC",
      enabled: true,
    })}\n\`\`\`\n\n## Scheduled Task\n\nRun work for {{REPO_URL}}.`,
  } satisfies ScheduleTemplateSource;
}

/** A zero-config candidate: no requires or placeholders. It is eligible for auto-enable. */
function zeroConfigScheduleSource(opts?: {
  name?: string;
  templateEnabled?: boolean;
  autoEnableCandidate?: boolean;
}) {
  const name = opts?.name ?? "test-zero-config-schedule";
  const templateEnabled = opts?.templateEnabled ?? true;
  return {
    config: JSON.stringify({
      name,
      title: "Test zero-config schedule",
      description: "Zero-config seeded schedule.",
      placeholders: [],
      requires: [],
      runAllSeedersCandidate: true,
      autoEnableCandidate: opts?.autoEnableCandidate ?? true,
      tags: ["fixture"],
    }),
    content: `# Test\n\n## Schedule\n\n\`\`\`json\n${JSON.stringify({
      cron: "0 9 * * *",
      timezone: "UTC",
      enabled: templateEnabled,
    })}\n\`\`\`\n\n## Scheduled Task\n\nRun work.`,
  } satisfies ScheduleTemplateSource;
}

/** A schedule template with an explicit target block and an optional task prompt. */
function targetScheduleSource(target: Record<string, unknown>, prompt?: string) {
  return {
    config: JSON.stringify({
      name: "test-target-schedule",
      title: "Test target schedule",
      description: "Seeded schedule with a target.",
      placeholders: [],
      requires: [],
      runAllSeedersCandidate: true,
      autoEnableCandidate: true,
    }),
    content: `# Test\n\n## Schedule\n\n\`\`\`json\n${JSON.stringify({
      cron: "0 9 * * *",
      timezone: "UTC",
      enabled: true,
      ...target,
    })}\n\`\`\`\n${prompt === undefined ? "" : `\n## Scheduled Task\n\n${prompt}`}`,
  } satisfies ScheduleTemplateSource;
}

function scheduleEntry(sources?: readonly ScheduleTemplateSource[]): TrustedBuiltinEntry {
  const templates = loadSeedScheduleTemplates(sources);
  const files: Record<string, string> = {};
  const workflows = new Set<string>();
  const scripts = new Set<string>();
  const schedules = templates.map(({ schedule }) => {
    if (schedule.targetType === "workflow") workflows.add(schedule.workflow);
    if (
      schedule.targetType === "script" &&
      SEED_SCRIPTS.some((s) => s.name === schedule.scriptName)
    )
      scripts.add(schedule.scriptName);
    return scheduleAsset(schedule, files);
  });
  for (const name of workflows) {
    files[`${name}.json`] = JSON.stringify({
      name,
      definition: { nodes: [{ id: "work", type: "agent-task", config: { template: "Fixture." } }] },
    });
  }
  for (const name of scripts) files[`${name}.ts`] = "export default async () => ({});";
  return {
    manifestFile: "manifest.json",
    manifest: {
      name: "swarm-reports",
      description: "Schedule fixture",
      version: "1.0.0",
      runtime: "api",
      assets: {
        schedules,
        ...(workflows.size
          ? { workflows: [...workflows].map((name) => ({ file: `${name}.json` })) }
          : {}),
        ...(scripts.size
          ? {
              scripts: [...scripts].map((name) => ({
                name,
                file: `${name}.ts`,
                description: "Fixture",
              })),
            }
          : {}),
      },
    },
    files,
    readme: null,
    builtin: {
      name: "swarm-reports",
      required: false,
      retired: [],
      assets: {
        schedule: Object.fromEntries(
          templates.map(({ schedule, ...gates }) => [schedule.name, gates]),
        ),
      },
    },
  };
}

async function installSchedules(entry: TrustedBuiltinEntry) {
  return (await installBuiltinExtension(entry, { selectedKinds: ["schedule"] })).counts.schedule;
}

/** Stand-in for the catalog script daily-swarm-update-check targets; boot seeds the real one first. */
async function seedUpdateCheckScript() {
  await upsertScriptByName({
    name: "swarm-update-check",
    scope: "global",
    scopeId: null,
    source: "export default async function main() { return {}; }",
    description: "test stand-in",
    intent: "seed-schedules test fixture",
    signatureJson: "{}",
    fsMode: "none",
    agentId: null,
    isScratch: false,
    typeChecked: true,
  });
}

async function makeWorkflow(name: string) {
  return createWorkflow({ name, definition: { nodes: [] } });
}

const ORIGINAL_SEED_AUTOMATIONS_ENABLED = process.env.SEED_AUTOMATIONS_ENABLED;

beforeEach(async () => {
  delete process.env.SEED_AUTOMATIONS_ENABLED;
  await removeDbFiles();
  initDb(TEST_DB_PATH);
});

afterEach(async () => {
  closeDb();
  await removeDbFiles();
  if (ORIGINAL_SEED_AUTOMATIONS_ENABLED === undefined) {
    delete process.env.SEED_AUTOMATIONS_ENABLED;
  } else {
    process.env.SEED_AUTOMATIONS_ENABLED = ORIGINAL_SEED_AUTOMATIONS_ENABLED;
  }
});

describe("built-in schedule installation", () => {
  test("SEED_AUTOMATIONS_ENABLED=false still seeds all schedules disabled", async () => {
    process.env.SEED_AUTOMATIONS_ENABLED = "false";
    // dreaming-daily targets the seeded dreaming workflow, daily-swarm-update-check a catalog script.
    await makeWorkflow("dreaming");
    await seedUpdateCheckScript();
    const result = await installSchedules(scheduleEntry());
    expect(result).toMatchObject({ created: 11, failed: 0 });
    const schedules = await getScheduledTasks();
    expect(schedules).toHaveLength(11);
    expect(schedules.every((schedule) => schedule.enabled === false)).toBe(true);
  });

  test("switch on: a zero-config candidate auto-enables via the installer", async () => {
    delete process.env.SEED_AUTOMATIONS_ENABLED;
    const entry = scheduleEntry([zeroConfigScheduleSource()]);
    await installSchedules(entry);
    const schedule = await getScheduledTaskByName("test-zero-config-schedule");
    expect(schedule).toMatchObject({ enabled: true });
    expect(schedule?.nextRunAt).toBeDefined();
  });

  test("switch on: an item with unmet requires stays disabled", async () => {
    delete process.env.SEED_AUTOMATIONS_ENABLED;
    const entry = scheduleEntry([scheduleSource()]);
    await installSchedules(entry);
    expect(await getScheduledTaskByName("test-seeded-schedule")).toMatchObject({
      enabled: false,
    });
  });

  test("switch off: a zero-config candidate stays disabled", async () => {
    process.env.SEED_AUTOMATIONS_ENABLED = "false";
    const entry = scheduleEntry([zeroConfigScheduleSource()]);
    await installSchedules(entry);
    expect(await getScheduledTaskByName("test-zero-config-schedule")).toMatchObject({
      enabled: false,
    });
  });

  test("switch on: a zero-config candidate whose template recommends staying off stays disabled", async () => {
    delete process.env.SEED_AUTOMATIONS_ENABLED;
    const entry = scheduleEntry([zeroConfigScheduleSource({ templateEnabled: false })]);
    await installSchedules(entry);
    expect(await getScheduledTaskByName("test-zero-config-schedule")).toMatchObject({
      enabled: false,
    });
  });

  test("switch on: a zero-config candidate without an explicit autoEnableCandidate opt-in stays disabled", async () => {
    delete process.env.SEED_AUTOMATIONS_ENABLED;
    const entry = scheduleEntry([zeroConfigScheduleSource({ autoEnableCandidate: false })]);
    await installSchedules(entry);
    expect(await getScheduledTaskByName("test-zero-config-schedule")).toMatchObject({
      enabled: false,
    });
  });

  test("seeds a schedule with setup metadata and re-runs as a no-op", async () => {
    const entry = scheduleEntry([scheduleSource()]);
    const first = await installSchedules(entry);
    expect(first).toMatchObject({ created: 1, failed: 0 });
    expect(await getScheduledTaskByName("test-seeded-schedule")).toMatchObject({
      targetType: "agent-task",
      cronExpression: "0 9 * * *",
      enabled: false,
      nextRunAt: undefined,
      params: {},
      requiredParams: ["REPO_URL"],
      requires: ["github"],
      tags: ["fixture"],
    });

    const second = await installSchedules(entry);
    expect(second).toMatchObject({ unchanged: 1, updated: 0, failed: 0 });
  });

  test("updates a schedule the operator switched on and keeps its on/off and cron", async () => {
    await installSchedules(scheduleEntry([scheduleSource()]));
    const seeded = await getScheduledTaskByName("test-seeded-schedule");
    const nextRunAt = "2040-01-02T03:04:05.000Z";
    await updateScheduledTask(seeded!.id, {
      enabled: true,
      cronExpression: "45 6 * * *",
      timezone: "Europe/Madrid",
      nextRunAt,
    });

    const result = await installSchedules(
      scheduleEntry([scheduleSource("30 9 * * *", "Fixed description.")]),
    );
    expect(result).toMatchObject({ updated: 1, replaced: 0, failed: 0 });
    const row = await getScheduledTaskByName("test-seeded-schedule");
    expect(row).toMatchObject({
      description: "Fixed description.",
      enabled: true,
      cronExpression: "45 6 * * *",
      timezone: "Europe/Madrid",
      nextRunAt,
    });
  });

  test("seeds a workflow target by name and re-runs as a no-op", async () => {
    const workflow = await makeWorkflow("test-target-workflow");
    const entry = scheduleEntry([
      targetScheduleSource({ targetType: "workflow", workflow: "test-target-workflow" }),
    ]);
    expect(await installSchedules(entry)).toMatchObject({ created: 1, failed: 0 });
    const row = await getScheduledTaskByName("test-target-schedule");
    expect(row).toMatchObject({ targetType: "workflow", workflowId: workflow.id });
    expect(row?.taskTemplate).toBeUndefined();
    expect(await installSchedules(entry)).toMatchObject({
      unchanged: 1,
      updated: 0,
    });
  });

  test("seeds a script target and fails on a missing script", async () => {
    const entry = scheduleEntry([
      targetScheduleSource({ targetType: "script", scriptName: "no-such-script", scriptArgs: {} }),
    ]);
    await expect(installSchedules(entry)).rejects.toThrow('script "no-such-script" is unavailable');
    expect(await getScheduledTaskByName("test-target-schedule")).toBeNull();
  });

  test("daily-swarm-update-check runs the catalog's swarm-update-check script, no agent task", async () => {
    // The built-in catalog declares the schedule target.
    expect(SEED_SCRIPTS.map((script) => script.name)).toContain("swarm-update-check");
    const updateCheck = loadSeedSchedules().filter(
      (schedule) => schedule.name === "daily-swarm-update-check",
    );
    expect(updateCheck).toHaveLength(1);

    // Control: a filtered script defers its schedule without creating an agent task.
    const entry = scheduleEntry();
    const before = await installBuiltinExtension(entry, { selectedKinds: ["schedule"] });
    expect(before.deferred).toContainEqual({ kind: "schedule", name: "daily-swarm-update-check" });
    expect(await getScheduledTaskByName("daily-swarm-update-check")).toBeNull();

    await installBuiltinExtension(entry, { selectedKinds: ["script", "schedule"] });
    const row = await getScheduledTaskByName("daily-swarm-update-check");
    expect(row).toMatchObject({
      targetType: "script",
      scriptName: "swarm-update-check",
      scriptArgs: {},
      enabled: true,
    });
    expect(row?.taskTemplate).toBeUndefined();
  });

  test("fails a workflow target whose workflow does not exist, without creating a row", async () => {
    const entry = scheduleEntry([
      targetScheduleSource({ targetType: "workflow", workflow: "missing" }),
    ]);
    delete entry.manifest.assets.workflows;
    delete entry.files["missing.json"];
    await expect(installSchedules(entry)).rejects.toThrow('workflow "missing" is not declared');
    expect(await getScheduledTaskByName("test-target-schedule")).toBeNull();

    const deferred = await installSchedules(
      scheduleEntry([targetScheduleSource({ targetType: "workflow", workflow: "missing" })]),
    );
    expect(deferred).toMatchObject({ created: 0, deferred: 1, failed: 0 });
    expect(await getScheduledTaskByName("test-target-schedule")).toBeNull();
  });

  test("migrates a pristine agent-task schedule to a workflow target and clears its prompt", async () => {
    const workflow = await makeWorkflow("test-target-workflow");
    await installSchedules(scheduleEntry([targetScheduleSource({}, "Trigger the workflow.")]));
    expect(await getScheduledTaskByName("test-target-schedule")).toMatchObject({
      targetType: "agent-task",
      taskTemplate: "Trigger the workflow.",
    });

    const result = await installSchedules(
      scheduleEntry([
        targetScheduleSource({ targetType: "workflow", workflow: "test-target-workflow" }),
      ]),
    );
    expect(result).toMatchObject({ updated: 1, failed: 0 });
    const row = await getScheduledTaskByName("test-target-schedule");
    expect(row).toMatchObject({ targetType: "workflow", workflowId: workflow.id });
    expect(row?.taskTemplate).toBeUndefined();
  });

  test("preserves an operator-edited agent-task schedule when its template moves to a workflow", async () => {
    await makeWorkflow("test-target-workflow");
    await installSchedules(scheduleEntry([targetScheduleSource({}, "Trigger the workflow.")]));
    const seeded = await getScheduledTaskByName("test-target-schedule");
    await updateScheduledTask(seeded!.id, { taskTemplate: "My own prompt." });

    const result = await installSchedules(
      scheduleEntry([
        targetScheduleSource({ targetType: "workflow", workflow: "test-target-workflow" }),
      ]),
    );
    expect(result.replaced).toBe(1);
    expect(await getScheduledTaskByName("test-target-schedule")).toMatchObject({
      targetType: "agent-task",
      taskTemplate: "My own prompt.",
    });
  });

  test("reports an invalid cron without creating a row", async () => {
    await expect(installSchedules(scheduleEntry([scheduleSource("not a cron")]))).rejects.toThrow(
      /schedule test-seeded-schedule: Invalid characters/,
    );
    expect(await getScheduledTaskByName("test-seeded-schedule")).toBeNull();
  });
});
