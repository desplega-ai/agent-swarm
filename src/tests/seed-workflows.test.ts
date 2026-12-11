import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import goalAskConfig from "../../templates/workflows/goal-ask/config.json" with { type: "text" };
import goalAskContent from "../../templates/workflows/goal-ask/content.md" with { type: "text" };
import goalDriverConfig from "../../templates/workflows/goal-driver/config.json" with {
  type: "text",
};
import goalDriverContent from "../../templates/workflows/goal-driver/content.md" with {
  type: "text",
};
import {
  closeDb,
  computeContentHash,
  createWorkflow,
  initDb,
  listWorkflows,
  updateWorkflow,
} from "../be/db";
import { getSeedState, runSeeder } from "../be/seed";
import { loadSeedSchedules } from "../be/seed/schedules-seeder";
import { recordSeedState } from "../be/seed/state-db";
import {
  canonicalJson,
  createWorkflowsSeeder,
  loadSeedWorkflows,
  seededWorkflowState,
  type WorkflowTemplateSource,
} from "../be/seed/workflows-seeder";
import { SEED_SCRIPTS } from "../be/seed-scripts";
import goalActions from "../be/seed-scripts/catalog/goal-actions";
import goalOracle from "../be/seed-scripts/catalog/goal-oracle";
import goalTick from "../be/seed-scripts/catalog/goal-tick";
import { validateDefinition } from "../workflows/definition";
import { snapshotAndUpdateWorkflow } from "../workflows/version";

const TEST_DB_PATH = "./test-seed-workflows.sqlite";

async function removeDbFiles(): Promise<void> {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await unlink(TEST_DB_PATH + suffix);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

function workflowSource(
  template = "Do the work.",
  description = "Seeded workflow.",
  input: Record<string, string> = { channel: "" },
) {
  return {
    config: JSON.stringify({
      name: "test-seeded-workflow",
      description,
      placeholders: ["REPO_URL"],
      requires: ["github"],
      runAllSeedersCandidate: true,
    }),
    content: `# Test\n\n\`\`\`json\n${JSON.stringify({
      nodes: [{ id: "work", type: "agent-task", config: { template } }],
      input,
    })}\n\`\`\``,
  } satisfies WorkflowTemplateSource;
}

/**
 * Overwrite the recorded seed state with the hash older releases stored: the
 * whole template workflow, operator settings included.
 */
async function recordLegacySeedState(source: WorkflowTemplateSource): Promise<void> {
  const [workflow] = loadSeedWorkflows([source]);
  await recordSeedState("workflow", workflow!.name, computeContentHash(canonicalJson(workflow)));
}

/** A real node edit on top of operator settings. */
const NODE_EDIT = {
  nodes: [{ id: "ui-edit", type: "agent-task", config: { template: "Edited." } }],
  onNodeFailure: "fail",
} as const;

/** Operator settings, made the way the update-workflow tool makes them. */
async function tuneSettings(id: string): Promise<void> {
  await snapshotAndUpdateWorkflow(id, {
    input: { channel: "C123" },
    enabled: true,
    description: "Tuned by the operator.",
    cooldown: { hours: 22, from: "start" },
  });
}

const TUNED = {
  input: { channel: "C123" },
  enabled: true,
  description: "Tuned by the operator.",
  cooldown: { hours: 22, from: "start" },
};

/** A zero-config candidate: no requires, no placeholders — eligible for auto-enable. */
function zeroConfigWorkflowSource(opts?: {
  name?: string;
  templateEnabled?: boolean;
  autoEnableCandidate?: boolean;
}) {
  const name = opts?.name ?? "test-zero-config-workflow";
  const payloadEnabled = opts?.templateEnabled === false ? { enabled: false } : {};
  return {
    config: JSON.stringify({
      name,
      description: "Zero-config seeded workflow.",
      placeholders: [],
      requires: [],
      runAllSeedersCandidate: true,
      autoEnableCandidate: opts?.autoEnableCandidate ?? true,
    }),
    content: `# Test\n\n\`\`\`json\n${JSON.stringify({
      nodes: [{ id: "work", type: "agent-task", config: { template: "Do the work." } }],
      ...payloadEnabled,
    })}\n\`\`\``,
  } satisfies WorkflowTemplateSource;
}

async function getWorkflow(name = "test-seeded-workflow") {
  return (await listWorkflows()).find((workflow) => workflow.name === name) ?? null;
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

describe("workflows seeder", () => {
  test("switch on: a zero-config candidate auto-enables via createWorkflowsSeeder/apply", async () => {
    delete process.env.SEED_AUTOMATIONS_ENABLED;
    const seeder = createWorkflowsSeeder([zeroConfigWorkflowSource()]);
    await runSeeder(seeder, { quiet: true });
    expect(await getWorkflow("test-zero-config-workflow")).toMatchObject({ enabled: true });
  });

  test("switch on: an item with unmet requires stays disabled", async () => {
    delete process.env.SEED_AUTOMATIONS_ENABLED;
    const seeder = createWorkflowsSeeder([workflowSource()]);
    await runSeeder(seeder, { quiet: true });
    expect(await getWorkflow()).toMatchObject({ enabled: false });
  });

  test("switch off: a zero-config candidate stays disabled", async () => {
    process.env.SEED_AUTOMATIONS_ENABLED = "false";
    const seeder = createWorkflowsSeeder([zeroConfigWorkflowSource()]);
    await runSeeder(seeder, { quiet: true });
    expect(await getWorkflow("test-zero-config-workflow")).toMatchObject({ enabled: false });
  });

  test("switch on: a zero-config candidate whose template recommends staying off stays disabled", async () => {
    delete process.env.SEED_AUTOMATIONS_ENABLED;
    const seeder = createWorkflowsSeeder([zeroConfigWorkflowSource({ templateEnabled: false })]);
    await runSeeder(seeder, { quiet: true });
    expect(await getWorkflow("test-zero-config-workflow")).toMatchObject({ enabled: false });
  });

  test("switch on: a zero-config candidate without an explicit autoEnableCandidate opt-in stays disabled", async () => {
    delete process.env.SEED_AUTOMATIONS_ENABLED;
    const seeder = createWorkflowsSeeder([
      zeroConfigWorkflowSource({ autoEnableCandidate: false }),
    ]);
    await runSeeder(seeder, { quiet: true });
    expect(await getWorkflow("test-zero-config-workflow")).toMatchObject({ enabled: false });
  });

  test("seeds a workflow and re-runs as a no-op", async () => {
    const seeder = createWorkflowsSeeder([workflowSource()]);
    const first = await runSeeder(seeder, { quiet: true });
    expect(first).toMatchObject({ created: 1, failed: [] });
    expect(await getWorkflow()).toMatchObject({
      name: "test-seeded-workflow",
      enabled: false,
      params: {},
      requiredParams: ["REPO_URL"],
      requires: ["github"],
    });

    const second = await runSeeder(seeder, { quiet: true });
    expect(second).toMatchObject({ skippedUnchanged: 1, updated: 0, failed: [] });
  });

  test("an input-only edit still gets the template update and keeps the live input", async () => {
    await runSeeder(createWorkflowsSeeder([workflowSource()]), { quiet: true });
    const seeded = await getWorkflow();
    await snapshotAndUpdateWorkflow(seeded!.id, { input: { channel: "C123" } });

    const update = createWorkflowsSeeder([workflowSource("Source update.")]);
    const result = await runSeeder(update, { quiet: true });
    expect(result).toMatchObject({ updated: 1, skippedUserModified: 0, failed: [] });
    const live = await getWorkflow();
    expect(live?.definition.nodes[0]?.config.template).toBe("Source update.");
    expect(live?.input).toEqual({ channel: "C123" });
    expect((await getSeedState("workflow", live!.name))?.seededHash).toBe(
      update.items()[0]!.contentHash,
    );
    expect(await seededWorkflowState(live!)).toBe("pristine");
  });

  test("a template update keeps every operator setting", async () => {
    await runSeeder(createWorkflowsSeeder([workflowSource()]), { quiet: true });
    await tuneSettings((await getWorkflow())!.id);

    const result = await runSeeder(
      createWorkflowsSeeder([workflowSource("Source update.", "New template description.")]),
      { quiet: true },
    );
    expect(result).toMatchObject({ updated: 1, failed: [] });
    const live = await getWorkflow();
    expect(live).toMatchObject(TUNED);
    expect(live?.definition.nodes[0]?.config.template).toBe("Source update.");
    expect(await seededWorkflowState(live!)).toBe("pristine");
  });

  test("a template update adds new input keys without touching live values", async () => {
    await runSeeder(createWorkflowsSeeder([workflowSource()]), { quiet: true });
    await snapshotAndUpdateWorkflow((await getWorkflow())!.id, { input: { channel: "C123" } });

    await runSeeder(
      createWorkflowsSeeder([
        workflowSource("Source update.", undefined, { channel: "", newKey: "default" }),
      ]),
      { quiet: true },
    );
    expect((await getWorkflow())?.input).toEqual({ channel: "C123", newKey: "default" });
  });

  test("preserves a node edit made together with operator settings", async () => {
    await runSeeder(createWorkflowsSeeder([workflowSource()]), { quiet: true });
    const seeded = await getWorkflow();
    await tuneSettings(seeded!.id);
    await snapshotAndUpdateWorkflow(seeded!.id, { definition: NODE_EDIT });

    const result = await runSeeder(createWorkflowsSeeder([workflowSource("Source update.")]), {
      quiet: true,
    });
    expect(result).toMatchObject({ updated: 0, skippedUserModified: 1, failed: [] });
    const live = await getWorkflow();
    expect(live?.definition.nodes[0]?.id).toBe("ui-edit");
    expect(await seededWorkflowState(live!)).toBe("edited");
  });

  describe("legacy whole-workflow seed state", () => {
    test("an input-only edit with a seeded snapshot gets the update and the state migrates", async () => {
      await runSeeder(createWorkflowsSeeder([workflowSource()]), { quiet: true });
      await recordLegacySeedState(workflowSource());
      await tuneSettings((await getWorkflow())!.id);
      // Before the update the workflow still reads pristine (the scheduler's view).
      expect(await seededWorkflowState((await getWorkflow())!)).toBe("pristine");

      const update = createWorkflowsSeeder([workflowSource("Source update.")]);
      const result = await runSeeder(update, { quiet: true });
      expect(result).toMatchObject({ updated: 1, skippedUserModified: 0, failed: [] });
      const live = await getWorkflow();
      expect(live).toMatchObject(TUNED);
      expect(live?.definition.nodes[0]?.config.template).toBe("Source update.");
      expect((await getSeedState("workflow", live!.name))?.seededHash).toBe(
        update.items()[0]!.contentHash,
      );
      expect(await seededWorkflowState(live!)).toBe("pristine");
    });

    test("a node edit is preserved", async () => {
      await runSeeder(createWorkflowsSeeder([workflowSource()]), { quiet: true });
      await recordLegacySeedState(workflowSource());
      const seeded = await getWorkflow();
      await snapshotAndUpdateWorkflow(seeded!.id, {
        input: { channel: "C123" },
        definition: NODE_EDIT,
      });

      const result = await runSeeder(createWorkflowsSeeder([workflowSource("Source update.")]), {
        quiet: true,
      });
      expect(result).toMatchObject({ updated: 0, skippedUserModified: 1, failed: [] });
      expect((await getWorkflow())?.definition.nodes[0]?.id).toBe("ui-edit");
    });

    test("a settings edit with no seeded snapshot is preserved", async () => {
      await runSeeder(createWorkflowsSeeder([workflowSource()]), { quiet: true });
      await recordLegacySeedState(workflowSource());
      await updateWorkflow((await getWorkflow())!.id, { input: { channel: "C123" } });

      const result = await runSeeder(createWorkflowsSeeder([workflowSource("Source update.")]), {
        quiet: true,
      });
      expect(result).toMatchObject({ updated: 0, skippedUserModified: 1, failed: [] });
      expect(await seededWorkflowState((await getWorkflow())!)).toBe("edited");
    });

    test("a workflow already matching the template re-baselines to the new hash", async () => {
      const seeder = createWorkflowsSeeder([workflowSource()]);
      await runSeeder(seeder, { quiet: true });
      await recordLegacySeedState(workflowSource());

      const result = await runSeeder(seeder, { quiet: true });
      expect(result).toMatchObject({ skippedUnchanged: 1, updated: 0, failed: [] });
      expect((await getSeedState("workflow", "test-seeded-workflow"))?.seededHash).toBe(
        seeder.items()[0]!.contentHash,
      );
    });
  });

  test("updates a pristine workflow when its template changes", async () => {
    await runSeeder(createWorkflowsSeeder([workflowSource()]), { quiet: true });
    const result = await runSeeder(createWorkflowsSeeder([workflowSource("Source update.")]), {
      quiet: true,
    });
    expect(result).toMatchObject({ updated: 1, failed: [] });
    expect((await getWorkflow())?.definition.nodes[0]?.config.template).toBe("Source update.");
  });
});

describe("goals lane templates", () => {
  const GOAL_SOURCES: WorkflowTemplateSource[] = [
    { config: goalAskConfig as unknown as string, content: goalAskContent as unknown as string },
    {
      config: goalDriverConfig as unknown as string,
      content: goalDriverContent as unknown as string,
    },
  ];

  test("goal-driver and goal-ask load, validate, and call seeded global scripts", () => {
    const byName = new Map(loadSeedWorkflows().map((workflow) => [workflow.name, workflow]));
    const seeded = new Set(SEED_SCRIPTS.map((script) => script.name));
    for (const name of ["goal-driver", "goal-ask"]) {
      const workflow = byName.get(name);
      expect(workflow).toBeDefined();
      expect(validateDefinition(workflow!.definition)).toMatchObject({ valid: true });
    }
    const tick = byName.get("goal-driver")!.definition.nodes[0]!;
    expect(tick.config).toMatchObject({ scriptName: "goal-tick", scope: "global" });
    expect(tick.config.args).toMatchObject({
      dryRun: "{{input.dryRun}}",
      lane: { appId: "{{input.appId}}", dmUserId: "{{input.dmUserId}}" },
    });
    for (const script of ["goal-tick", "goal-actions", "goal-oracle"]) {
      expect(seeded.has(script)).toBe(true);
    }
    expect(loadSeedSchedules().find((s) => s.name === "goal-driver-10min")).toMatchObject({
      enabled: false,
      targetType: "workflow",
      workflow: "goal-driver",
    });
  });

  test("seeds disabled by default, even with the auto-enable switch on", async () => {
    delete process.env.SEED_AUTOMATIONS_ENABLED;
    const result = await runSeeder(createWorkflowsSeeder(GOAL_SOURCES), { quiet: true });
    expect(result).toMatchObject({ created: 2, failed: [] });
    expect(await getWorkflow("goal-driver")).toMatchObject({
      enabled: false,
      input: { appId: "", dmUserId: "", personUserId: "", dryRun: "off" },
    });
    expect(await getWorkflow("goal-ask")).toMatchObject({ enabled: false });
  });

  test("an existing goal-driver the seeder never wrote is preserved", async () => {
    const definition = {
      nodes: [
        {
          id: "tick",
          type: "swarm-script",
          config: { scriptName: "goal-tick", scope: "agent", args: {} },
        },
      ],
      onNodeFailure: "fail" as const,
    };
    await createWorkflow({ name: "goal-driver", definition });
    const result = await runSeeder(createWorkflowsSeeder(GOAL_SOURCES), { quiet: true });
    expect(result).toMatchObject({ created: 1, skippedUserModified: 1, failed: [] });
    expect((await getWorkflow("goal-driver"))?.definition).toEqual(definition);
  });

  test("the goals scripts refuse to run without lane.appId and touch nothing", async () => {
    const ctx = { swarm: {} } as never;
    for (const run of [
      () => goalTick({}, ctx),
      () => goalActions({ op: "pause", goalId: null }, ctx),
      () => goalOracle({ action: "validate" }, ctx),
    ]) {
      expect(await run()).toMatchObject({
        ok: false,
        error: expect.stringContaining("lane.appId"),
      });
    }
  });
});
