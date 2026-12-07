import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import {
  closeDb,
  createWorkflow,
  getScheduledTaskByName,
  getScheduledTasks,
  initDb,
  updateScheduledTask,
} from "../be/db";
import { upsertScriptByName } from "../be/scripts/db";
import { runSeeder } from "../be/seed";
import {
  createSchedulesSeeder,
  loadSeedSchedules,
  type ScheduleTemplateSource,
} from "../be/seed/schedules-seeder";
import { createWorkflowsSeeder } from "../be/seed/workflows-seeder";
import { SEED_SCRIPTS } from "../be/seed-scripts";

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

/** A zero-config candidate: no requires, no placeholders — eligible for auto-enable. */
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

describe("schedules seeder", () => {
  test("SEED_AUTOMATIONS_ENABLED=false still seeds all schedules disabled", async () => {
    process.env.SEED_AUTOMATIONS_ENABLED = "false";
    // dreaming-daily targets the seeded dreaming workflow, daily-swarm-update-check a catalog script.
    await runSeeder(createWorkflowsSeeder(), { quiet: true });
    await seedUpdateCheckScript();
    const result = await runSeeder(createSchedulesSeeder(), { quiet: true });
    expect(result).toMatchObject({ created: 11, failed: [] });
    const schedules = await getScheduledTasks();
    expect(schedules).toHaveLength(11);
    expect(schedules.every((schedule) => schedule.enabled === false)).toBe(true);
  });

  test("switch on: a zero-config candidate auto-enables via createSchedulesSeeder/apply", async () => {
    delete process.env.SEED_AUTOMATIONS_ENABLED;
    const seeder = createSchedulesSeeder([zeroConfigScheduleSource()]);
    await runSeeder(seeder, { quiet: true });
    expect(await getScheduledTaskByName("test-zero-config-schedule")).toMatchObject({
      enabled: true,
    });
  });

  test("switch on: an item with unmet requires stays disabled", async () => {
    delete process.env.SEED_AUTOMATIONS_ENABLED;
    const seeder = createSchedulesSeeder([scheduleSource()]);
    await runSeeder(seeder, { quiet: true });
    expect(await getScheduledTaskByName("test-seeded-schedule")).toMatchObject({
      enabled: false,
    });
  });

  test("switch off: a zero-config candidate stays disabled", async () => {
    process.env.SEED_AUTOMATIONS_ENABLED = "false";
    const seeder = createSchedulesSeeder([zeroConfigScheduleSource()]);
    await runSeeder(seeder, { quiet: true });
    expect(await getScheduledTaskByName("test-zero-config-schedule")).toMatchObject({
      enabled: false,
    });
  });

  test("switch on: a zero-config candidate whose template recommends staying off stays disabled", async () => {
    delete process.env.SEED_AUTOMATIONS_ENABLED;
    const seeder = createSchedulesSeeder([zeroConfigScheduleSource({ templateEnabled: false })]);
    await runSeeder(seeder, { quiet: true });
    expect(await getScheduledTaskByName("test-zero-config-schedule")).toMatchObject({
      enabled: false,
    });
  });

  test("switch on: a zero-config candidate without an explicit autoEnableCandidate opt-in stays disabled", async () => {
    delete process.env.SEED_AUTOMATIONS_ENABLED;
    const seeder = createSchedulesSeeder([
      zeroConfigScheduleSource({ autoEnableCandidate: false }),
    ]);
    await runSeeder(seeder, { quiet: true });
    expect(await getScheduledTaskByName("test-zero-config-schedule")).toMatchObject({
      enabled: false,
    });
  });

  test("seeds a schedule with setup metadata and re-runs as a no-op", async () => {
    const seeder = createSchedulesSeeder([scheduleSource()]);
    const first = await runSeeder(seeder, { quiet: true });
    expect(first).toMatchObject({ created: 1, failed: [] });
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

    const second = await runSeeder(seeder, { quiet: true });
    expect(second).toMatchObject({ skippedUnchanged: 1, updated: 0, failed: [] });
  });

  test("updates a schedule the operator switched on and keeps its on/off and cron", async () => {
    await runSeeder(createSchedulesSeeder([scheduleSource()]), { quiet: true });
    const seeded = await getScheduledTaskByName("test-seeded-schedule");
    await updateScheduledTask(seeded!.id, { enabled: true, cronExpression: "45 6 * * *" });

    const result = await runSeeder(
      createSchedulesSeeder([scheduleSource("30 9 * * *", "Fixed description.")]),
      { quiet: true },
    );
    expect(result).toMatchObject({ updated: 1, skippedUserModified: 0, failed: [] });
    const row = await getScheduledTaskByName("test-seeded-schedule");
    expect(row).toMatchObject({
      description: "Fixed description.",
      enabled: true,
      cronExpression: "45 6 * * *",
    });
    expect(row?.nextRunAt).toBeDefined();
  });

  test("seeds a workflow target by name and re-runs as a no-op", async () => {
    const workflow = await makeWorkflow("test-target-workflow");
    const seeder = createSchedulesSeeder([
      targetScheduleSource({ targetType: "workflow", workflow: "test-target-workflow" }),
    ]);
    expect(await runSeeder(seeder, { quiet: true })).toMatchObject({ created: 1, failed: [] });
    const row = await getScheduledTaskByName("test-target-schedule");
    expect(row).toMatchObject({ targetType: "workflow", workflowId: workflow.id });
    expect(row?.taskTemplate).toBeUndefined();
    expect(await runSeeder(seeder, { quiet: true })).toMatchObject({
      skippedUnchanged: 1,
      updated: 0,
    });
  });

  test("seeds a script target and fails on a missing script", async () => {
    const seeder = createSchedulesSeeder([
      targetScheduleSource({ targetType: "script", scriptName: "no-such-script", scriptArgs: {} }),
    ]);
    const result = await runSeeder(seeder, { quiet: true });
    expect(result.created).toBe(0);
    expect(result.failed[0]?.error).toContain('Global script "no-such-script" not found');
  });

  test("daily-swarm-update-check runs the catalog's swarm-update-check script, no agent task", async () => {
    // The scripts catalog ships the target, so boot's script seeder creates it first.
    expect(SEED_SCRIPTS.map((script) => script.name)).toContain("swarm-update-check");
    const updateCheck = loadSeedSchedules().filter(
      (schedule) => schedule.name === "daily-swarm-update-check",
    );
    expect(updateCheck).toHaveLength(1);

    // Control: without the script the item fails instead of seeding an agent task.
    const seeder = createSchedulesSeeder();
    const before = await runSeeder(seeder, { quiet: true });
    expect(before.failed.map((failure) => failure.key)).toContain("daily-swarm-update-check");
    expect(await getScheduledTaskByName("daily-swarm-update-check")).toBeNull();

    await seedUpdateCheckScript();
    await runSeeder(seeder, { quiet: true });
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
    const result = await runSeeder(
      createSchedulesSeeder([
        targetScheduleSource({ targetType: "workflow", workflow: "missing" }),
      ]),
      { quiet: true },
    );
    expect(result.created).toBe(0);
    expect(result.failed[0]?.error).toContain('Workflow "missing" not found');
    expect(await getScheduledTaskByName("test-target-schedule")).toBeNull();
  });

  test("migrates a pristine agent-task schedule to a workflow target and clears its prompt", async () => {
    const workflow = await makeWorkflow("test-target-workflow");
    await runSeeder(createSchedulesSeeder([targetScheduleSource({}, "Trigger the workflow.")]), {
      quiet: true,
    });
    expect(await getScheduledTaskByName("test-target-schedule")).toMatchObject({
      targetType: "agent-task",
      taskTemplate: "Trigger the workflow.",
    });

    const result = await runSeeder(
      createSchedulesSeeder([
        targetScheduleSource({ targetType: "workflow", workflow: "test-target-workflow" }),
      ]),
      { quiet: true },
    );
    expect(result).toMatchObject({ updated: 1, failed: [] });
    const row = await getScheduledTaskByName("test-target-schedule");
    expect(row).toMatchObject({ targetType: "workflow", workflowId: workflow.id });
    expect(row?.taskTemplate).toBeUndefined();
  });

  test("preserves an operator-edited agent-task schedule when its template moves to a workflow", async () => {
    await makeWorkflow("test-target-workflow");
    await runSeeder(createSchedulesSeeder([targetScheduleSource({}, "Trigger the workflow.")]), {
      quiet: true,
    });
    const seeded = await getScheduledTaskByName("test-target-schedule");
    await updateScheduledTask(seeded!.id, { taskTemplate: "My own prompt." });

    const result = await runSeeder(
      createSchedulesSeeder([
        targetScheduleSource({ targetType: "workflow", workflow: "test-target-workflow" }),
      ]),
      { quiet: true },
    );
    expect(result.skippedUserModified).toBe(1);
    expect(await getScheduledTaskByName("test-target-schedule")).toMatchObject({
      targetType: "agent-task",
      taskTemplate: "My own prompt.",
    });
  });

  test("reports an invalid cron without creating a row", async () => {
    const result = await runSeeder(createSchedulesSeeder([scheduleSource("not a cron")]), {
      quiet: true,
    });
    expect(result.created).toBe(0);
    expect(result.failed[0]).toMatchObject({ key: "test-seeded-schedule" });
    expect(await getScheduledTaskByName("test-seeded-schedule")).toBeNull();
  });
});
