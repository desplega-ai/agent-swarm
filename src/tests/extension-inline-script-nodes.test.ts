import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  closeDb,
  createWorkflow,
  getDbClient,
  getWorkflowRun,
  getWorkflowRunStepsByRunId,
  initDb,
  listWorkflows,
} from "../be/db";
import { getExtensionById, getExtensionByName, installExtension } from "../be/extensions/db";
import { setScriptEmbeddingProviderForTests } from "../be/scripts/embeddings";
import {
  activateVersion,
  ExtensionAssetsInvalidError,
  enableExtension,
  installExtensionWithAssets,
  stopExtensionRuntime,
} from "../extensions/lifecycle";
import { type Extension, ExtensionManifestSchema, type Workflow } from "../types";
import { startWorkflowExecution } from "../workflows/engine";
import {
  EXTENSION_INLINE_SCRIPT_REFUSED,
  inlineScriptNodeIds,
} from "../workflows/extension-inline-script";
import { getExecutorRegistry } from "../workflows/index";
import { markLegacyInstallation } from "./fixtures/extensions/load";
import { waitUntil } from "./workflow-wait";

const TEST_DB_PATH = "./test-extension-inline-script-nodes.sqlite";

type Node = Record<string, unknown> & { id: string; type: string };

/** A file the node's script creates: it exists only when a process ran. */
const marker = (tag: string) => join(tmpdir(), `extnodes-unit-${process.pid}-${tag}`);
const touch = (path: string) => ({ runtime: "bash", script: `touch ${path}` });

const PASS: Node = {
  id: "check",
  type: "property-match",
  config: { conditions: [{ field: "trigger.kind", op: "neq", value: "never" }] },
};
const topLevel = (path: string): Node => ({ id: "shell", type: "script", config: touch(path) });
const foreachBody = (path: string): Node => ({
  id: "fan",
  type: "foreach",
  config: { over: [{ id: "a" }], itemKey: "id", body: { type: "script", config: touch(path) } },
});
const validator = (path: string): Node => ({
  ...PASS,
  id: "checked",
  validation: { executor: "script", config: touch(path), mustPass: true },
});

/** A package of one workflow, `<name>-flow`, with `nodes`. No hooks. */
function bundle(name: string, version: string, nodes: Node[]) {
  return {
    manifest: ExtensionManifestSchema.parse({
      name,
      description: name,
      version,
      runtime: "api",
      assets: { workflows: [{ file: "workflows/flow.json" }] },
    }),
    files: {
      "workflows/flow.json": JSON.stringify({ name: `${name}-flow`, definition: { nodes } }),
    },
  };
}

async function installPackage(name: string, nodes: Node[] = [PASS]): Promise<Extension> {
  const { extension } = await installExtensionWithAssets({ ...bundle(name, "1.0.0", nodes) });
  return await enableExtension(extension.id);
}

/** Store a version without the asset checks, as a release before this check did. */
async function storeVersion(name: string, version: string, nodes: Node[], legacy = false) {
  const { extension } = await installExtension({
    ...bundle(name, version, nodes),
    activate: false,
  });
  if (legacy) {
    await getDbClient().run(
      "UPDATE extension_versions SET identityMode = 'legacy' WHERE extensionId = ? AND version = ?",
      [extension.id, extension.version],
    );
  }
  return extension.version;
}

async function workflow(name: string): Promise<Workflow> {
  const found = (await listWorkflows()).find((w) => w.name === name);
  if (!found) throw new Error(`no workflow ${name}`);
  return found;
}

/** Run `wf` to its end. Returns the run status and every step error. */
async function run(wf: Workflow) {
  const runId = await startWorkflowExecution(wf, { kind: "test" }, getExecutorRegistry(), {
    triggerType: "manual",
  });
  await waitUntil(
    async () => ["completed", "failed"].includes((await getWorkflowRun(runId))?.status ?? ""),
    () => `run ${runId} did not end`,
  );
  const steps = await getWorkflowRunStepsByRunId(runId);
  return {
    status: (await getWorkflowRun(runId))?.status,
    errors: steps.map((step) => step.error).filter(Boolean),
  };
}

/** Write `nodes` into the live workflow: content a version stored before this check holds. */
async function plant(wf: Workflow, nodes: Node[]): Promise<Workflow> {
  await getDbClient().run("UPDATE workflows SET definition = ? WHERE id = ?", [
    JSON.stringify({ nodes }),
    wf.id,
  ]);
  return await workflow(wf.name);
}

describe("inlineScriptNodeIds", () => {
  test("finds a script node, a foreach body and a validation executor", () => {
    const nodes = [
      PASS,
      topLevel("/x"),
      foreachBody("/x"),
      validator("/x"),
      { id: "named", type: "swarm-script", config: { scriptName: "s" } },
      { id: "tasks", type: "foreach", config: { body: { type: "agent-task", config: {} } } },
      { ...PASS, id: "judged", validation: { config: {} } },
    ];
    expect(inlineScriptNodeIds({ nodes })).toEqual(["shell", "fan", "checked"]);
    expect(inlineScriptNodeIds({ nodes: [PASS] })).toEqual([]);
  });
});

describe("inline script nodes in a package that runs as its extension", () => {
  beforeAll(async () => {
    rmSync(TEST_DB_PATH, { force: true });
    initDb(TEST_DB_PATH);
    setScriptEmbeddingProviderForTests({
      name: "test/noop-inline-script-nodes",
      dimensions: 1,
      async embed() {
        return null;
      },
      async embedBatch(texts: string[]) {
        return texts.map(() => null);
      },
    });
  });

  afterAll(async () => {
    await stopExtensionRuntime();
    setScriptEmbeddingProviderForTests(null);
    closeDb();
    for (const suffix of ["", "-wal", "-shm"]) rmSync(TEST_DB_PATH + suffix, { force: true });
  });

  beforeEach(async () => {
    await stopExtensionRuntime();
    const client = getDbClient();
    await client.run("DELETE FROM extensions");
    await client.run("DELETE FROM workflow_run_steps");
    await client.run("DELETE FROM workflow_runs");
    await client.run("DELETE FROM workflows");
  });

  test("install and upgrade refuse it and name each node", async () => {
    const nodes = [
      { ...topLevel("/x"), next: "fan" },
      { ...foreachBody("/x"), next: "checked" },
      validator("/x"),
    ];
    const install = installExtensionWithAssets({ ...bundle("fresh", "1.0.0", nodes) });
    await expect(install).rejects.toBeInstanceOf(ExtensionAssetsInvalidError);
    await expect(install).rejects.toThrow(
      'workflow fresh-flow: node "shell", "fan", "checked" runs an inline script',
    );
    await expect(install).rejects.toThrow("run it from a swarm-script node");
    expect(await getExtensionByName("fresh")).toBeNull();

    const ops = await installPackage("ops");
    const upgrade = installExtensionWithAssets({
      ...bundle("ops", "2.0.0", [validator("/x")]),
      activate: true,
    });
    await expect(upgrade).rejects.toThrow(
      'workflow ops-flow: node "checked" runs an inline script',
    );
    expect(await getExtensionById(ops.id)).toMatchObject({ version: 1, activeVersion: 1 });
  });

  test("activation refuses a stored version, also a legacy one on a principal installation", async () => {
    const ops = await installPackage("ops");
    const principalVersion = await storeVersion("ops", "2.0.0", [foreachBody("/x")]);
    await expect(activateVersion(ops.id, principalVersion)).rejects.toThrow(
      'workflow ops-flow: node "fan" runs an inline script',
    );
    // A rollback of a principal installation to a legacy version runs it as the extension too.
    const legacyVersion = await storeVersion("ops", "3.0.0", [topLevel("/x")], true);
    await expect(activateVersion(ops.id, legacyVersion)).rejects.toBeInstanceOf(
      ExtensionAssetsInvalidError,
    );
    expect(await getExtensionById(ops.id)).toMatchObject({
      identityMode: "principal",
      activeVersion: 1,
      enabled: true,
    });
  });

  test("a run that acts as the extension fails each node and starts no process", async () => {
    await installPackage("pre");
    let wf = await workflow("pre-flow");
    for (const [tag, node, error] of [
      ["top", topLevel, EXTENSION_INLINE_SCRIPT_REFUSED],
      ["body", foreachBody, EXTENSION_INLINE_SCRIPT_REFUSED],
      // A refused validator fails the check, so the step halts.
      ["validator", validator, undefined],
    ] as const) {
      const path = marker(tag);
      wf = await plant(wf, [node(path)]);
      const result = await run(wf);
      expect(result.status).toBe("failed");
      if (error) expect(result.errors).toContain(error);
      expect(existsSync(path)).toBe(false);
    }
  });

  test("a legacy installation, a detached workflow and a person's workflow run it as before", async () => {
    // Legacy: a rollback to a legacy version, its reinstall, and its run.
    const legacy = await installPackage("old");
    await markLegacyInstallation(legacy.id);
    await getDbClient().run(
      "UPDATE extension_versions SET identityMode = 'legacy' WHERE extensionId = ?",
      [legacy.id],
    );
    const legacyPath = marker("legacy");
    const legacyNodes = [topLevel(legacyPath)];
    const version = await storeVersion("old", "2.0.0", legacyNodes, true);
    const activated = await activateVersion(legacy.id, version);
    expect(activated).toMatchObject({ identityMode: "legacy", activeVersion: version });
    await installExtensionWithAssets({ ...bundle("old", "2.0.0", legacyNodes) });
    expect(await run(await workflow("old-flow"))).toMatchObject({ status: "completed" });
    expect(existsSync(legacyPath)).toBe(true);

    // Detached: the workflow is the person's now, so its next run runs the node.
    const pre = await installPackage("pre");
    const detachedPath = marker("detached");
    const wf = await plant(await workflow("pre-flow"), [topLevel(detachedPath)]);
    await getDbClient().run(
      "UPDATE extension_assets SET state = 'replaced' WHERE extensionId = ? AND kind = 'workflow'",
      [pre.id],
    );
    expect(await run(wf)).toMatchObject({ status: "completed" });
    expect(existsSync(detachedPath)).toBe(true);

    // A person's workflow.
    const personPath = marker("person");
    const own = await createWorkflow({
      name: "person-flow",
      definition: { nodes: [topLevel(personPath)] } as Workflow["definition"],
    });
    expect(await run(own)).toMatchObject({ status: "completed" });
    expect(existsSync(personPath)).toBe(true);
    for (const path of [legacyPath, detachedPath, personPath]) rmSync(path, { force: true });
  });
});
