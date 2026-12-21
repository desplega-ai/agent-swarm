import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  closeDb,
  createAgent,
  createChannel,
  createWorkflow,
  createWorkflowRun,
  getChannelMessages,
  getDbClient,
  getWorkflowRun,
  getWorkflowRunStepsByRunId,
  initDb,
  listWorkflows,
} from "../be/db";
import * as extensionsDb from "../be/extensions/db";
import { getExtensionById, installExtension } from "../be/extensions/db";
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
import { startRetryPoller, stopRetryPoller } from "../workflows/retry-poller";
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

  test("activation refuses a stored version, also a legacy one on a principal installation", async () => {
    const ops = await installPackage("ops");
    const lead = await createAgent({ name: "inline-script-lead", isLead: true, status: "idle" });
    const principalVersion = await storeVersion("ops", "2.0.0", [foreachBody("/x")]);
    await expect(activateVersion(ops.id, principalVersion, { agentId: lead.id })).rejects.toThrow(
      'workflow ops-flow: node "fan" runs an inline script',
    );
    // A rollback of a principal installation to a legacy version runs it as the extension too.
    const legacyVersion = await storeVersion("ops", "3.0.0", [topLevel("/x")], true);
    await expect(
      activateVersion(ops.id, legacyVersion, { agentId: lead.id }),
    ).rejects.toBeInstanceOf(ExtensionAssetsInvalidError);
    // Refused before the activation starts: no request and no disable of the running version.
    const requests = await getDbClient().get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM extension_runs WHERE extensionId = ? AND event LIKE 'lifecycle.%'",
      [ops.id],
    );
    expect(requests?.n).toBe(0);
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
      // A refused validator fails the check, so the step halts and shows why.
      ["validator", validator, `Validation failed (mustPass): ${EXTENSION_INLINE_SCRIPT_REFUSED}`],
    ] as const) {
      const path = marker(tag);
      wf = await plant(wf, [node(path)]);
      const result = await run(wf);
      expect(result.status).toBe("failed");
      expect(result.errors).toContain(error);
      expect(existsSync(path)).toBe(false);
    }
  });

  test("a refused required validator fails the run once and never reruns the step", async () => {
    await installPackage("pre");
    const channel = await createChannel(`inline-script-${process.pid}`);
    const path = marker("retry");
    const tell: Node = {
      id: "tell",
      type: "notify",
      config: { channel: "swarm", target: channel.id, template: "hello" },
      validation: {
        executor: "script",
        config: touch(path),
        mustPass: true,
        retry: { maxRetries: 2, strategy: "static", baseDelayMs: 0, maxDelayMs: 0 },
      },
    };
    const wf = await plant(await workflow("pre-flow"), [tell]);
    startRetryPoller(getExecutorRegistry(), 10);
    try {
      expect((await run(wf)).status).toBe("failed");
      await Bun.sleep(100);
    } finally {
      stopRetryPoller();
    }
    expect(await getChannelMessages(channel.id)).toHaveLength(1);
    expect(existsSync(path)).toBe(false);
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
    // New content stores a `principal` version, so the legacy installation gets the refusal.
    await expect(
      installExtensionWithAssets({ ...bundle("old", "3.0.0", [topLevel("/x")]) }),
    ).rejects.toBeInstanceOf(ExtensionAssetsInvalidError);
    expect(await getExtensionById(legacy.id)).toMatchObject({ identityMode: "legacy", version });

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

    // A person's workflow, with the node and with a script validator.
    const paths = [legacyPath, detachedPath];
    for (const [tag, node] of [
      ["person", topLevel],
      ["person-validator", validator],
    ] as const) {
      const path = marker(tag);
      paths.push(path);
      const own = await createWorkflow({
        name: `${tag}-flow`,
        definition: { nodes: [node(path)] } as Workflow["definition"],
      });
      expect(await run(own)).toMatchObject({ status: "completed" });
      expect(existsSync(path)).toBe(true);
    }
    for (const path of paths) rmSync(path, { force: true });
  });

  test("install and activation decide again inside their transaction", async () => {
    const legacy = await installPackage("old");
    await markLegacyInstallation(legacy.id);
    await getDbClient().run(
      "UPDATE extension_versions SET identityMode = 'legacy' WHERE extensionId = ?",
      [legacy.id],
    );
    const inline = [topLevel(marker("race"))];
    const inlineVersion = await storeVersion("old", "2.0.0", inline, true);
    await activateVersion(legacy.id, inlineVersion);

    // An install of other content commits after the install of the active content read the row.
    // Activated, the version would move the installation. Staged, only the version runs as it.
    const readByName = extensionsDb.getExtensionByName;
    for (const [other, activate] of [
      ["3.0.0", true],
      ["3.1.0", false],
    ] as const) {
      await activateVersion(legacy.id, inlineVersion);
      const { version: before } = (await getExtensionById(legacy.id))!;
      const byName = spyOn(extensionsDb, "getExtensionByName").mockImplementationOnce(
        async (name) => {
          const stale = await readByName(name);
          await installExtension({ ...bundle("old", other, [PASS]), activate: false });
          return stale;
        },
      );
      try {
        await expect(
          installExtensionWithAssets({ ...bundle("old", "2.0.0", inline), activate }),
        ).rejects.toBeInstanceOf(ExtensionAssetsInvalidError);
      } finally {
        byName.mockRestore();
      }
      expect(await getExtensionById(legacy.id)).toMatchObject({
        identityMode: "legacy",
        activeVersion: inlineVersion,
        version: before + 1,
      });
    }

    // An activation of a principal version commits after the activation of a legacy one read it.
    await activateVersion(legacy.id, 1);
    const principalVersion = await storeVersion("old", "4.0.0", [PASS]);
    const readById = extensionsDb.getExtensionById;
    const byId = spyOn(extensionsDb, "getExtensionById").mockImplementationOnce(async (id) => {
      const stale = await readById(id);
      await activateVersion(id, principalVersion);
      return stale;
    });
    try {
      await expect(activateVersion(legacy.id, inlineVersion)).rejects.toBeInstanceOf(
        ExtensionAssetsInvalidError,
      );
    } finally {
      byId.mockRestore();
    }
    expect(await getExtensionById(legacy.id)).toMatchObject({
      identityMode: "principal",
      activeVersion: principalVersion,
    });
  });

  test("an unreadable stored principal fails closed", async () => {
    const own = await createWorkflow({
      name: "stored-flow",
      definition: { nodes: [topLevel("/x")] } as Workflow["definition"],
    });
    const script = getExecutorRegistry().get("script");
    for (const [principal, refused] of [
      ["{not json", true],
      ["{}", true],
      [JSON.stringify({ ok: "extension" }), true],
      [JSON.stringify({ ok: false, error: "edited by another agent" }), false],
    ] as const) {
      const runId = crypto.randomUUID();
      await createWorkflowRun({ id: runId, workflowId: own.id, principal });
      const path = marker(`stored-${runId}`);
      const result = await script.run({
        config: touch(path),
        context: {},
        meta: {
          runId,
          stepId: crypto.randomUUID(),
          nodeId: "shell",
          workflowId: own.id,
          dryRun: false,
        },
      });
      expect(result.error === EXTENSION_INLINE_SCRIPT_REFUSED).toBe(refused);
      expect(existsSync(path)).toBe(!refused);
      rmSync(path, { force: true });
    }
  });
});
