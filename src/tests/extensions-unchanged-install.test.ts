import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scriptHash } from "@desplega/extensions/hashes";
import {
  closeDb,
  deleteScheduledTask,
  getAllAgents,
  getDbClient,
  getScheduledTaskByName,
  initDb,
} from "../be/db";
import { listAssetRows, liveScriptSpec } from "../be/extensions/assets";
import {
  ExtensionSourceConflictError,
  getExtensionByName,
  setExtensionState,
} from "../be/extensions/db";
import type { BuiltinAssetMetadata } from "../be/extensions/install-policy";
import { deleteScript, getScript, upsertScriptByName } from "../be/scripts/db";
import { setScriptEmbeddingProviderForTests } from "../be/scripts/embeddings";
import * as typecheck from "../be/scripts/typecheck";
import { listRegistered } from "../extensions/dispatcher";
import {
  enableExtension,
  installExtensionWithAssets,
  loadEnabledExtensions,
  reloadExtension,
  stopExtensionRuntime,
} from "../extensions/lifecycle";
import { grantedRuntimeOperations } from "../extensions/runtime-grants";
import type { ExtensionManifest } from "../types";

const TEST_DB_PATH = join(tmpdir(), `extensions-unchanged-install-${process.pid}.sqlite`);
const HOOKS = `import type { SwarmExtension } from "swarm-extension";
const extension: SwarmExtension = () => {};
export default extension;
`;
const COLLECT = "export default async function collect() {\n  return { ok: true };\n}\n";
const REPORT = `import { z } from "zod";
export const argsSchema = z.object({ hours: z.number() });
export default async function report(args: { hours: number }) {
  return { hours: args.hours };
}
`;
const EDITED = "export default async function collect() {\n  return { edited: true };\n}\n";
const SKILL = "---\nname: digest-guide\ndescription: How to read the digest\n---\n\n# Guide\n";

type Args = Parameters<typeof installExtensionWithAssets>[0];

function bundle(version = "1.0.0"): Pick<Args, "manifest" | "files"> {
  const manifest: ExtensionManifest = {
    name: "digest",
    description: "Digest",
    version,
    runtime: "api",
    assets: {
      hooks: "hooks.ts",
      scripts: [
        { name: "digest-collect", file: "scripts/collect.ts", description: "Collect" },
        { name: "digest-report", file: "scripts/report.ts", description: "Report" },
      ],
      schedules: [{ name: "digest-daily", script: "digest-collect", cronExpression: "0 9 * * *" }],
      skills: [{ dir: "skills/digest-guide" }],
    },
  };
  return {
    manifest,
    files: {
      "hooks.ts": HOOKS,
      "scripts/collect.ts": COLLECT,
      "scripts/report.ts": REPORT,
      "skills/digest-guide/SKILL.md": SKILL,
    },
  };
}

/** The bundle without hooks: a built-in ships none. */
function builtin(version = "1.0.0", builtinMeta: BuiltinAssetMetadata = {}): Args {
  const { manifest, files } = bundle(version);
  const { hooks: _hooks, ...assets } = manifest.assets;
  const { "hooks.ts": _file, ...rest } = files;
  return { manifest: { ...manifest, assets }, files: rest, source: "builtin", builtinMeta };
}

async function changes(): Promise<number> {
  return (await getDbClient().get<{ n: number }>("SELECT total_changes() AS n"))!.n;
}

const typecheckScript = spyOn(typecheck, "typecheckScript");

/** Run `operation`; how many rows it wrote and how many scripts it typechecked. */
async function measured<T>(operation: () => Promise<T>) {
  typecheckScript.mockClear();
  const before = await changes();
  const result = await operation();
  return {
    result,
    writes: (await changes()) - before,
    typechecks: typecheckScript.mock.calls.length,
  };
}

async function enabledInstall() {
  const { extension } = await installExtensionWithAssets(bundle());
  return await enableExtension(extension.id);
}

/** A repeated install of an enabled extension, as the install route runs it. */
async function reinstall(args: Partial<Args> = {}) {
  const installed = await installExtensionWithAssets({ ...bundle(), activate: true, ...args });
  return { ...installed, extension: await reloadExtension(installed.extension.id) };
}

describe("a repeated install of unchanged content", () => {
  beforeAll(async () => {
    initDb(TEST_DB_PATH);
    setScriptEmbeddingProviderForTests({
      name: "test/noop-extensions-unchanged-install",
      dimensions: 1,
      embed: async () => null,
      embedBatch: async (texts: string[]) => texts.map(() => null),
    });
  });

  afterAll(async () => {
    typecheckScript.mockRestore();
    await stopExtensionRuntime();
    setScriptEmbeddingProviderForTests(null);
    closeDb();
    for (const suffix of ["", "-wal", "-shm"]) await rm(TEST_DB_PATH + suffix, { force: true });
  });

  beforeEach(async () => {
    await stopExtensionRuntime();
    for (const table of ["extensions", "scheduled_tasks", "scripts", "skills", "agents"]) {
      await getDbClient().run(`DELETE FROM ${table}`);
    }
  });

  test("typechecks nothing and writes nothing, and neither does a boot", async () => {
    const first = await measured(() => installExtensionWithAssets(bundle()));
    expect(first).toMatchObject({ typechecks: 2 });
    expect(first.writes).toBeGreaterThan(0);

    const disabled = await measured(() => installExtensionWithAssets(bundle()));
    expect(disabled).toMatchObject({ writes: 0, typechecks: 0 });
    expect(disabled.result).toMatchObject({
      isNew: false,
      contentDeduped: true,
      autoGranted: [],
      assets: { created: [], updated: [], skipped: [], deleted: [], detached: [] },
    });

    const enabled = await enableExtension(first.result.extension.id);
    const again = await measured(() => reinstall());
    expect(again).toMatchObject({ writes: 0, typechecks: 0 });
    expect(again.result.extension).toEqual(enabled);
    expect(listRegistered()).toHaveLength(1);

    await stopExtensionRuntime();
    expect(await measured(loadEnabledExtensions)).toMatchObject({ writes: 0, typechecks: 0 });
    expect(listRegistered()).toHaveLength(1);
  });

  test("a real difference checks every script, also the ones that did not change", async () => {
    await enabledInstall();
    const upgraded = await measured(() => reinstall(bundle("1.1.0")));
    expect(upgraded.typechecks).toBe(2);
    expect(upgraded.result.extension).toMatchObject({ version: 2, activeVersion: 2 });

    // New settings are written, with the same content.
    const settings = await measured(() =>
      reinstall({ ...bundle("1.1.0"), priority: 7, config: { a: 1 } }),
    );
    expect(settings.typechecks).toBe(0);
    expect(settings.result.extension).toMatchObject({ priority: 7, configJson: '{"a":1}' });
  });

  test("creates a deleted asset again, checked, and turns it on", async () => {
    await enabledInstall();
    await deleteScript({ name: "digest-collect", scope: "global" });
    await deleteScheduledTask((await getScheduledTaskByName("digest-daily"))!.id);

    const repaired = await measured(() => reinstall());
    expect(repaired.typechecks).toBe(1);
    expect(repaired.result.assets?.created).toEqual([
      { kind: "script", name: "digest-collect" },
      { kind: "schedule", name: "digest-daily" },
    ]);
    expect((await getScript({ name: "digest-collect", scope: "global" }))?.source).toBe(COLLECT);
    expect(await getScheduledTaskByName("digest-daily")).toMatchObject({ enabled: true });
    expect(await measured(() => reinstall())).toMatchObject({ writes: 0, typechecks: 0 });
  });

  test("an edited script becomes the operator's, stays, and is then not checked", async () => {
    const { id } = await enabledInstall();
    await upsertScriptByName({
      name: "digest-collect",
      scope: "global",
      source: EDITED,
      description: "Collect",
      intent: "Collect",
      signatureJson: "{}",
      typeChecked: true,
    });
    const stateOf = async () =>
      (await listAssetRows(id)).find((row) => row.name === "digest-collect")?.state;

    const first = await measured(() => reinstall());
    expect(first.typechecks).toBe(1);
    expect(first.result.assets?.skipped).toEqual([{ kind: "script", name: "digest-collect" }]);
    expect(await stateOf()).toBe("replaced");

    const second = await measured(() => reinstall());
    expect(second).toMatchObject({ writes: 0, typechecks: 0 });
    expect(second.result.assets?.skipped).toEqual([{ kind: "script", name: "digest-collect" }]);
    expect((await getScript({ name: "digest-collect", scope: "global" }))?.source).toBe(EDITED);

    // Deleted after that, it stays deleted: the operator's choice.
    await deleteScript({ name: "digest-collect", scope: "global" });
    expect(await measured(() => reinstall())).toMatchObject({ writes: 0, typechecks: 0 });
    expect(await getScript({ name: "digest-collect", scope: "global" })).toBeNull();
  });

  test("extracts an args schema again that the install could not extract", async () => {
    const { id } = await enabledInstall();
    const report = (await getScript({ name: "digest-report", scope: "global" }))!;
    expect(report.argsJsonSchema).toContain("hours");
    const db = getDbClient();
    await db.run(`UPDATE scripts SET "argsJsonSchema" = NULL WHERE id = ?`, [report.id]);
    await db.run(`UPDATE extension_assets SET "seededHash" = ? WHERE "assetId" = ?`, [
      scriptHash(liveScriptSpec({ ...report, argsJsonSchema: null })),
      report.id,
    ]);

    const { assets } = await reinstall();
    expect(assets?.updated).toEqual([{ kind: "script", name: "digest-report" }]);
    expect((await getScript({ name: "digest-report", scope: "global" }))?.argsJsonSchema).toBe(
      report.argsJsonSchema,
    );
    expect((await getExtensionByName("digest"))?.id).toBe(id);
  });

  test("activates a staged version and recovers a failed activation", async () => {
    await enabledInstall();
    await installExtensionWithAssets({ ...bundle("1.1.0"), activate: false });
    expect(await getExtensionByName("digest")).toMatchObject({ version: 2, activeVersion: 1 });
    const { extension } = await reinstall(bundle("1.1.0"));
    expect(extension).toMatchObject({ version: 2, activeVersion: 2 });

    await setExtensionState(extension.id, {
      status: "error",
      consecutiveFailures: 3,
      lastError: "load failed",
    });
    await stopExtensionRuntime();
    expect((await reinstall(bundle("1.1.0"))).extension).toMatchObject({
      status: "enabled",
      consecutiveFailures: 0,
      lastError: null,
    });
    expect(listRegistered()).toHaveLength(1);
  });

  test("writes a grant that is still missing", async () => {
    const { id, contentHash } = await enabledInstall();
    const grant: Args["grant"] = {
      consent: "admin",
      operations: ["send-task"],
      actor: null,
      agentId: undefined,
    };
    expect((await reinstall({ grant })).autoGranted).toEqual(["send-task"]);
    expect(await grantedRuntimeOperations(id, 1, contentHash)).toEqual(["send-task"]);
    expect(await measured(() => reinstall({ grant }))).toMatchObject({ writes: 0 });
  });

  test("a legacy installation gets its extension agent back, a principal one gets none", async () => {
    const { id } = await enabledInstall();
    const extensionAgents = async () =>
      (await getAllAgents({ includeExtensions: true })).filter((a) => a.name === "ext:digest");
    await reinstall();
    expect(await extensionAgents()).toEqual([]);

    const db = getDbClient();
    await db.run(`UPDATE extensions SET "identityMode" = 'legacy' WHERE id = ?`, [id]);
    await db.run(`UPDATE extension_versions SET "identityMode" = 'legacy'`);
    const { extension } = await reinstall();
    expect(extension.identityMode).toBe("legacy");
    expect(extension.agentId).toBe((await extensionAgents())[0]!.id);
  });

  test("a built-in ignores a new release label only, and never takes over another source", async () => {
    const { extension } = await installExtensionWithAssets(builtin());
    await enableExtension(extension.id);
    const release = await measured(() =>
      installExtensionWithAssets({ ...builtin("2.0.0"), activate: true }),
    );
    expect(release).toMatchObject({ writes: 0, typechecks: 0 });
    expect(release.result.extension).toMatchObject({ version: 1, activeVersion: 1 });

    // Trusted metadata is outside the content hash: a change of it still reaches the asset.
    const skills = { "digest-guide": { systemDefault: true, userInvocable: false } };
    const visibility = await measured(() =>
      installExtensionWithAssets(builtin("2.0.0", { skills })),
    );
    expect(visibility.typechecks).toBe(0);
    expect(visibility.result.assets?.updated).toEqual([{ kind: "skill", name: "digest-guide" }]);

    // Other content with the new label is a new version.
    const next = builtin("2.0.0");
    next.files["scripts/collect.ts"] = EDITED;
    const upgraded = await installExtensionWithAssets({ ...next, activate: true });
    expect(upgraded.extension).toMatchObject({ version: 2, activeVersion: 2 });
    expect(JSON.parse(upgraded.extension.manifestJson).version).toBe("2.0.0");

    await expect(installExtensionWithAssets({ ...next, source: "inline" })).rejects.toBeInstanceOf(
      ExtensionSourceConflictError,
    );
  });
});
