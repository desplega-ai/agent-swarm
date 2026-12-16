import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import type { TrustedBuiltinEntry } from "@desplega/extensions/install-policy";
import {
  closeDb,
  computeContentHash,
  createWorkflow,
  initDb,
  listWorkflows,
  updateWorkflow,
} from "../be/db";
import { getSeedState, recordSeedState } from "../be/seed/state-db";
import {
  canonicalJson,
  loadSeedWorkflows,
  loadSeedWorkflowTemplates,
  seededWorkflowState,
  type WorkflowTemplateSource,
} from "../be/seed/workflows-seeder";
import { installBuiltinExtension } from "../extensions/lifecycle";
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
      name: "autopilot",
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

function workflowEntry(sources: readonly WorkflowTemplateSource[]): TrustedBuiltinEntry {
  const templates = loadSeedWorkflowTemplates(sources);
  return {
    manifestFile: "manifest.json",
    manifest: {
      name: "swarm-github",
      description: "Workflow fixture",
      version: "1.0.0",
      runtime: "api",
      assets: { workflows: templates.map(({ workflow }) => ({ file: `${workflow.name}.json` })) },
    },
    files: Object.fromEntries(
      templates.map(({ workflow }) => [
        `${workflow.name}.json`,
        JSON.stringify({
          name: workflow.name,
          description: workflow.description,
          definition: workflow.definition,
          triggers: workflow.triggers,
          cooldown: workflow.cooldown,
          input: workflow.input,
          triggerSchema: workflow.triggerSchema,
          requires: workflow.requires,
          placeholders: workflow.requiredParams,
        }),
      ]),
    ),
    readme: null,
    builtin: {
      name: "swarm-github",
      required: false,
      retired: [],
      assets: {
        workflow: Object.fromEntries(
          templates.map(({ workflow, ...gates }) => [workflow.name, gates]),
        ),
      },
    },
  };
}

async function installWorkflows(entry: TrustedBuiltinEntry) {
  return (await installBuiltinExtension(entry, { selectedKinds: ["workflow"] })).counts.workflow;
}

async function createLegacyWorkflow(source: WorkflowTemplateSource): Promise<void> {
  const [workflow] = loadSeedWorkflows([source]);
  const created = await createWorkflow(workflow!);
  await updateWorkflow(created.id, { enabled: workflow!.enabled });
  await recordLegacySeedState(source);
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
    description: "Tuned by the operator.",
    cooldown: { hours: 22, from: "start" },
  });
  // Existing rows can retain an enabled choice while setup remains incomplete.
  await updateWorkflow(id, { enabled: true });
}

const TUNED = {
  input: { channel: "C123" },
  enabled: true,
  description: "Tuned by the operator.",
  cooldown: { hours: 22, from: "start" },
};

/** A zero-config candidate: no requires or placeholders. It is eligible for auto-enable. */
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

async function getWorkflow(name = "autopilot") {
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

describe("built-in workflow installation", () => {
  test("switch on: a zero-config candidate auto-enables through the installer", async () => {
    delete process.env.SEED_AUTOMATIONS_ENABLED;
    const entry = workflowEntry([zeroConfigWorkflowSource()]);
    await installWorkflows(entry);
    expect(await getWorkflow("test-zero-config-workflow")).toMatchObject({ enabled: true });
  });

  test("switch on: an item with unmet requires stays disabled", async () => {
    delete process.env.SEED_AUTOMATIONS_ENABLED;
    const entry = workflowEntry([workflowSource()]);
    await installWorkflows(entry);
    expect(await getWorkflow()).toMatchObject({ enabled: false });
  });

  test("switch off: a zero-config candidate stays disabled", async () => {
    process.env.SEED_AUTOMATIONS_ENABLED = "false";
    const entry = workflowEntry([zeroConfigWorkflowSource()]);
    await installWorkflows(entry);
    expect(await getWorkflow("test-zero-config-workflow")).toMatchObject({ enabled: false });
  });

  test("switch on: a zero-config candidate whose template recommends staying off stays disabled", async () => {
    delete process.env.SEED_AUTOMATIONS_ENABLED;
    const entry = workflowEntry([zeroConfigWorkflowSource({ templateEnabled: false })]);
    await installWorkflows(entry);
    expect(await getWorkflow("test-zero-config-workflow")).toMatchObject({ enabled: false });
  });

  test("switch on: a zero-config candidate without an explicit autoEnableCandidate opt-in stays disabled", async () => {
    delete process.env.SEED_AUTOMATIONS_ENABLED;
    const entry = workflowEntry([zeroConfigWorkflowSource({ autoEnableCandidate: false })]);
    await installWorkflows(entry);
    expect(await getWorkflow("test-zero-config-workflow")).toMatchObject({ enabled: false });
  });

  test("installs a workflow and repeats without changes", async () => {
    const entry = workflowEntry([workflowSource()]);
    const first = await installWorkflows(entry);
    expect(first).toMatchObject({ created: 1, failed: 0 });
    expect(await getWorkflow()).toMatchObject({
      name: "autopilot",
      enabled: false,
      params: {},
      requiredParams: ["REPO_URL"],
      requires: ["github"],
    });

    const second = await installWorkflows(entry);
    expect(second).toMatchObject({ unchanged: 1, updated: 0, failed: 0 });
  });

  test("an input-only edit still gets the template update and keeps the live input", async () => {
    await installWorkflows(workflowEntry([workflowSource()]));
    const seeded = await getWorkflow();
    await snapshotAndUpdateWorkflow(seeded!.id, { input: { channel: "C123" } });

    const update = workflowEntry([workflowSource("Source update.")]);
    const result = await installWorkflows(update);
    expect(result).toMatchObject({ updated: 1, replaced: 0, failed: 0 });
    const live = await getWorkflow();
    expect(live?.definition.nodes[0]?.config.template).toBe("Source update.");
    expect(live?.input).toEqual({ channel: "C123" });
    expect(await getSeedState("workflow", live!.name)).toBeNull();
    expect(await seededWorkflowState(live!)).toBe("pristine");
  });

  test("a template update keeps every operator setting", async () => {
    await installWorkflows(workflowEntry([workflowSource()]));
    await tuneSettings((await getWorkflow())!.id);

    const result = await installWorkflows(
      workflowEntry([workflowSource("Source update.", "New template description.")]),
    );
    expect(result).toMatchObject({ updated: 1, failed: 0 });
    const live = await getWorkflow();
    expect(live).toMatchObject(TUNED);
    expect(live?.definition.nodes[0]?.config.template).toBe("Source update.");
    expect(await seededWorkflowState(live!)).toBe("pristine");
  });

  test("a template update adds new input keys without touching live values", async () => {
    await installWorkflows(workflowEntry([workflowSource()]));
    await snapshotAndUpdateWorkflow((await getWorkflow())!.id, { input: { channel: "C123" } });

    await installWorkflows(
      workflowEntry([
        workflowSource("Source update.", undefined, { channel: "", newKey: "default" }),
      ]),
    );
    expect((await getWorkflow())?.input).toEqual({ channel: "C123", newKey: "default" });
  });

  test("preserves a node edit made together with operator settings", async () => {
    await installWorkflows(workflowEntry([workflowSource()]));
    const seeded = await getWorkflow();
    await tuneSettings(seeded!.id);
    await expect(snapshotAndUpdateWorkflow(seeded!.id, { definition: NODE_EDIT })).rejects.toThrow(
      "manages this asset",
    );
    // Direct database drift must preserve the live row during reconciliation.
    await updateWorkflow(seeded!.id, { definition: NODE_EDIT });

    const result = await installWorkflows(workflowEntry([workflowSource("Source update.")]));
    expect(result).toMatchObject({ updated: 0, replaced: 1, failed: 0 });
    const live = await getWorkflow();
    expect(live?.definition.nodes[0]?.id).toBe("ui-edit");
    expect(await seededWorkflowState(live!)).toBe("edited");
  });

  describe("legacy whole-workflow seed state", () => {
    test("an input-only edit with a seeded snapshot gets the update and retains legacy evidence", async () => {
      await createLegacyWorkflow(workflowSource());
      await tuneSettings((await getWorkflow())!.id);
      // Before the update the workflow still reads pristine (the scheduler's view).
      expect(await seededWorkflowState((await getWorkflow())!)).toBe("pristine");

      const update = workflowEntry([workflowSource("Source update.")]);
      const result = await installWorkflows(update);
      expect(result).toMatchObject({ updated: 1, replaced: 0, failed: 0 });
      const live = await getWorkflow();
      expect(live).toMatchObject(TUNED);
      expect(live?.definition.nodes[0]?.config.template).toBe("Source update.");
      expect((await getSeedState("workflow", live!.name))?.seededHash).toBe(
        computeContentHash(canonicalJson(loadSeedWorkflows([workflowSource()])[0])),
      );
      expect(await seededWorkflowState(live!)).toBe("pristine");
    });

    test("a node edit is preserved", async () => {
      await createLegacyWorkflow(workflowSource());
      const seeded = await getWorkflow();
      await snapshotAndUpdateWorkflow(seeded!.id, {
        input: { channel: "C123" },
        definition: NODE_EDIT,
      });

      const result = await installWorkflows(workflowEntry([workflowSource("Source update.")]));
      expect(result).toMatchObject({ updated: 0, replaced: 1, failed: 0 });
      expect((await getWorkflow())?.definition.nodes[0]?.id).toBe("ui-edit");
    });

    test("a settings edit with no seeded snapshot is preserved", async () => {
      await createLegacyWorkflow(workflowSource());
      await updateWorkflow((await getWorkflow())!.id, { input: { channel: "C123" } });

      const result = await installWorkflows(workflowEntry([workflowSource("Source update.")]));
      expect(result).toMatchObject({ updated: 0, replaced: 1, failed: 0 });
      expect(await seededWorkflowState((await getWorkflow())!)).toBe("edited");
    });

    test("a workflow already matching the template adopts without rewriting legacy evidence", async () => {
      const entry = workflowEntry([workflowSource()]);
      await createLegacyWorkflow(workflowSource());

      const result = await installWorkflows(entry);
      expect(result).toMatchObject({ unchanged: 1, updated: 0, failed: 0 });
      expect((await getSeedState("workflow", "autopilot"))?.seededHash).toBe(
        computeContentHash(canonicalJson(loadSeedWorkflows([workflowSource()])[0])),
      );
    });
  });

  test("updates a pristine workflow when its template changes", async () => {
    await installWorkflows(workflowEntry([workflowSource()]));
    const result = await installWorkflows(workflowEntry([workflowSource("Source update.")]));
    expect(result).toMatchObject({ updated: 1, failed: 0 });
    expect((await getWorkflow())?.definition.nodes[0]?.config.template).toBe("Source update.");
  });
});
