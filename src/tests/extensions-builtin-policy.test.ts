import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDb, getDbClient, initDb } from "../be/db";
import {
  deleteExtension,
  ExtensionSourceConflictError,
  getExtensionById,
  getExtensionByName,
  installExtension,
  updateExtensionMeta,
} from "../be/extensions/db";
import {
  builtinPolicy,
  defaultPolicy,
  isRequiredBuiltinExtension,
  isReservedBuiltinName,
  parseStoredExtensionManifest,
  policyForSource,
  REQUIRED_BUILTIN_EXTENSION_NAMES,
  RESERVED_BUILTIN_EXTENSION_NAMES,
} from "../be/extensions/install-policy";
import { validateBundle } from "../be/extensions/validate";
import { detachAsset } from "../be/resources/asset-detach";
import { ResourceConflictError } from "../be/resources/errors";
import { upsertScriptByName } from "../be/scripts/db";
import { getStorage } from "../be/storage";
import { getExtensionCatalog } from "../extensions/catalog";
import {
  activateVersionWithGrants,
  disableExtension,
  enableExtension,
  uninstallExtension,
} from "../extensions/lifecycle";
import { parseStoredManifest } from "../extensions/loader";
import { parseWorkflowText } from "../extensions/manifest-format";
import {
  changeRuntimeGrants,
  RuntimeGrantError,
  replaceRuntimeGrants,
  revokeRuntimeGrants,
} from "../extensions/runtime-grants";
import type { ExtensionManifest, ExtensionSource } from "../types";

const TEST_DB_PATH = join(tmpdir(), `ext9g-builtin-policy-${process.pid}.sqlite`);

async function removeDbFiles(): Promise<void> {
  for (const suffix of ["", "-wal", "-shm"]) {
    await rm(TEST_DB_PATH + suffix, { force: true }).catch(() => {});
  }
}

const unprefixedBuiltinManifest: ExtensionManifest = {
  name: "swarm-reports",
  description: "Built-in reports",
  version: "1.0.0",
  runtime: "api",
  assets: {
    scripts: [{ name: "swarm-update-check", file: "scripts/check.ts", description: "Check" }],
    schedules: [
      {
        name: "daily-swarm-update-check",
        script: "swarm-update-check",
        cronExpression: "0 9 * * *",
        taskType: "Daily Agent-Swarm Update Check",
        tags: ["operations"],
      },
    ],
  },
};

const unprefixedBuiltinFiles = {
  "scripts/check.ts": "export default async function check() { return { ok: true }; }\n",
};

function prefixedManifestFor(name: string, version = "1.0.0"): ExtensionManifest {
  return {
    name,
    description: `External ${name}`,
    version,
    runtime: "api",
    assets: {
      scripts: [{ name: `${name}-check`, file: "scripts/check.ts", description: "Check" }],
    },
  };
}

async function seedRawExtensionRow(
  id: string,
  manifest: ExtensionManifest,
  source: ExtensionSource,
  enabled = 0,
): Promise<void> {
  const now = "2026-12-21T00:00:00.000Z";
  await getDbClient().run(
    `INSERT INTO extensions (id, name, description, runtime, manifestJson, contentHash, version, activeVersion, enabled, priority, configJson, status, consecutiveFailures, source, createdAt, updatedAt)
     VALUES (?, ?, ?, 'api', ?, 'old-hash', 1, 1, ?, 100, '{}', ?, 0, ?, ?, ?)`,
    [
      id,
      manifest.name,
      manifest.description,
      JSON.stringify(manifest),
      enabled,
      enabled ? "enabled" : "disabled",
      source,
      now,
      now,
    ],
  );
  await getDbClient().run(
    `INSERT INTO extension_versions (id, extensionId, version, manifestJson, filesJson, contentHash, changedAt, identityMode)
     VALUES (?, ?, 1, ?, ?, 'old-hash', ?, 'principal')`,
    [`${id}-v1`, id, JSON.stringify(manifest), JSON.stringify(unprefixedBuiltinFiles), now],
  );
}

describe("built-in install policy, source boundaries, and write guards", () => {
  beforeAll(async () => {
    await removeDbFiles();
    initDb(TEST_DB_PATH);
  });

  afterAll(async () => {
    closeDb();
    await removeDbFiles();
  });

  beforeEach(async () => {
    await getDbClient().run("DELETE FROM extension_assets");
    await getDbClient().run("DELETE FROM extension_permissions");
    await getDbClient().run("DELETE FROM extension_runs");
    await getDbClient().run("DELETE FROM extensions");
    await getDbClient().run("DELETE FROM scripts");
  });

  test("reserved built-in names are non-empty, match plan 1b, and do not collide with the catalog", () => {
    expect([...RESERVED_BUILTIN_EXTENSION_NAMES]).toEqual([
      "swarm-core",
      "swarm-dev-workflow",
      "swarm-dreaming",
      "swarm-reports",
      "swarm-github",
      "swarm-integrations",
    ]);
    expect([...REQUIRED_BUILTIN_EXTENSION_NAMES]).toEqual(["swarm-core"]);

    const catalogNames = Object.keys(getExtensionCatalog());
    for (const reserved of RESERVED_BUILTIN_EXTENSION_NAMES) {
      expect(isReservedBuiltinName(reserved)).toBe(true);
      expect(catalogNames).not.toContain(reserved);
    }
    expect(isReservedBuiltinName("custom-swarm-tool")).toBe(false);

    expect(isRequiredBuiltinExtension({ name: "swarm-core", source: "builtin" })).toBe(true);
    expect(isRequiredBuiltinExtension({ name: "swarm-dreaming", source: "builtin" })).toBe(false);
    expect(isRequiredBuiltinExtension({ name: "swarm-core", source: "legacy" })).toBe(false);
    expect(isRequiredBuiltinExtension({ name: "swarm-core", source: "inline" })).toBe(false);
  });

  test("validateBundle enforces prefix under defaultPolicy and waives it only under builtinPolicy", async () => {
    const strict = await validateBundle(
      { manifest: unprefixedBuiltinManifest, files: unprefixedBuiltinFiles },
      defaultPolicy,
    );
    expect(strict.ok).toBe(false);

    const trusted = await validateBundle(
      { manifest: unprefixedBuiltinManifest, files: unprefixedBuiltinFiles },
      builtinPolicy,
    );
    expect(trusted.ok).toBe(true);

    const workflowYaml = `name: dreaming
definition:
  nodes:
    - id: check
      type: swarm-script
      config:
        name: dreaming-gather
`;
    expect(() =>
      parseWorkflowText("workflows/dreaming.yaml", workflowYaml, "swarm-dreaming"),
    ).toThrow('workflow name must start with "swarm-dreaming-"');
    expect(
      parseWorkflowText("workflows/dreaming.yaml", workflowYaml, "swarm-dreaming", {
        requireNamePrefix: false,
      }).name,
    ).toBe("dreaming");
  });

  test("new non-builtin install refuses every reserved built-in name without writing", async () => {
    for (const reserved of RESERVED_BUILTIN_EXTENSION_NAMES) {
      for (const incoming of ["catalog", "inline"] as const) {
        await expect(
          installExtension({
            manifest: prefixedManifestFor(reserved),
            files: unprefixedBuiltinFiles,
            source: incoming,
          }),
        ).rejects.toBeInstanceOf(ExtensionSourceConflictError);
        expect(await getExtensionByName(reserved)).toBeNull();
      }
    }
  });

  test("pre-existing non-builtin row under a reserved name keeps upgrading, patching, disabling, and uninstalling", async () => {
    const manifest = prefixedManifestFor("swarm-core");
    await seedRawExtensionRow("customer-core", manifest, "legacy", 1);

    const upgraded = await installExtension({
      manifest: prefixedManifestFor("swarm-core", "2.0.0"),
      files: unprefixedBuiltinFiles,
      source: "inline",
      activate: true,
    });
    expect(upgraded.extension.source).toBe("legacy");
    expect(upgraded.extension.version).toBe(2);

    const patched = await updateExtensionMeta("customer-core", { priority: 42 });
    expect(patched?.priority).toBe(42);

    const disabled = await disableExtension("customer-core");
    expect(disabled.enabled).toBe(false);

    await uninstallExtension("customer-core");
    expect(await getExtensionByName("swarm-core")).toBeNull();

    // Once uninstalled, a new external install under that reserved name is refused.
    await expect(
      installExtension({
        manifest,
        files: unprefixedBuiltinFiles,
        source: "inline",
      }),
    ).rejects.toBeInstanceOf(ExtensionSourceConflictError);
  });

  test("source builtin refuses to overwrite existing legacy, catalog, inline, or registry rows", async () => {
    const prefixedManifest = prefixedManifestFor("swarm-reports");
    for (const priorSource of ["catalog", "inline", "legacy", "registry"] as const) {
      await getDbClient().run("DELETE FROM extensions");
      await seedRawExtensionRow(`prior-${priorSource}`, prefixedManifest, priorSource);

      const before = await getExtensionByName("swarm-reports");
      expect(before?.source).toBe(priorSource);
      expect(policyForSource(priorSource)).toBe(defaultPolicy);

      await expect(
        installExtension({
          manifest: unprefixedBuiltinManifest,
          files: unprefixedBuiltinFiles,
          source: "builtin",
        }),
      ).rejects.toBeInstanceOf(ExtensionSourceConflictError);

      const after = await getExtensionByName("swarm-reports");
      expect(after?.source).toBe(priorSource);
      expect(after?.contentHash).toBe(before?.contentHash);
      expect(after?.version).toBe(before?.version);
    }

    // No install path may write source "registry" yet.
    await expect(
      installExtension({
        manifest: prefixedManifestFor("normal-ext"),
        files: unprefixedBuiltinFiles,
        source: "registry" as never,
      }),
    ).rejects.toThrow("Invalid extension source: registry");
  });

  test("built-in rows refuse overwrite, PATCH, uninstall, activate-version, grant writes, detach, and required disable", async () => {
    const core = await installExtension({
      manifest: { ...unprefixedBuiltinManifest, name: "swarm-core" },
      files: unprefixedBuiltinFiles,
      source: "builtin",
    });
    const optional = await installExtension({
      manifest: unprefixedBuiltinManifest,
      files: unprefixedBuiltinFiles,
      source: "builtin",
    });
    // Upgrade optional built-in via trusted builtin source so version 2 exists.
    const optionalV2 = await installExtension({
      manifest: { ...unprefixedBuiltinManifest, version: "1.1.0" },
      files: unprefixedBuiltinFiles,
      source: "builtin",
      activate: false,
    });
    expect(optionalV2.extension.version).toBe(2);
    expect(optionalV2.extension.activeVersion).toBe(1);
    expect(parseStoredManifest(optionalV2.extension).name).toBe("swarm-reports");

    for (const nonBuiltin of ["legacy", "catalog", "inline", "registry"] as const) {
      expect(policyForSource(nonBuiltin)).toBe(defaultPolicy);
      expect(() =>
        parseStoredExtensionManifest(nonBuiltin, JSON.parse(optionalV2.extension.manifestJson)),
      ).toThrow();
    }

    // External overwrites refused.
    for (const incoming of ["catalog", "inline"] as const) {
      await expect(
        installExtension({
          manifest: prefixedManifestFor("swarm-reports"),
          files: unprefixedBuiltinFiles,
          source: incoming,
        }),
      ).rejects.toBeInstanceOf(ExtensionSourceConflictError);
    }

    // PATCH metadata/config refused.
    await expect(
      updateExtensionMeta(optional.extension.id, {
        priority: 5,
        config: { x: 1 },
        description: "X",
      }),
    ).rejects.toBeInstanceOf(ExtensionSourceConflictError);
    expect((await getExtensionById(optional.extension.id))?.priority).toBe(100);

    // Manual activate-version refused.
    await expect(activateVersionWithGrants(optional.extension.id, 2)).rejects.toBeInstanceOf(
      ExtensionSourceConflictError,
    );
    expect((await getExtensionById(optional.extension.id))?.activeVersion).toBe(1);

    // Runtime grant replace, patch, and revoke refused with 409.
    for (const attempt of [
      () =>
        replaceRuntimeGrants({
          extensionId: optional.extension.id,
          version: 1,
          contentHash: optional.extension.contentHash,
          operations: ["db-query"],
          actor: null,
        }),
      () =>
        changeRuntimeGrants({
          extensionId: optional.extension.id,
          version: 1,
          contentHash: optional.extension.contentHash,
          add: ["db-query"],
          remove: [],
          actor: null,
        }),
      () => revokeRuntimeGrants(optional.extension.id),
    ]) {
      try {
        await attempt();
        throw new Error("Expected RuntimeGrantError");
      } catch (error) {
        expect(error).toBeInstanceOf(RuntimeGrantError);
        expect((error as RuntimeGrantError).status).toBe(409);
      }
    }

    // Enable works on both required and optional built-ins; disable works ONLY on optional.
    expect((await enableExtension(core.extension.id)).enabled).toBe(true);
    await expect(disableExtension(core.extension.id)).rejects.toBeInstanceOf(
      ExtensionSourceConflictError,
    );
    expect((await getExtensionById(core.extension.id))?.enabled).toBe(true);

    expect((await enableExtension(optional.extension.id)).enabled).toBe(true);
    expect((await disableExtension(optional.extension.id)).enabled).toBe(false);

    // Uninstall refused on both deleteExtension and uninstallExtension (even when disabled).
    await expect(deleteExtension(optional.extension.id)).rejects.toBeInstanceOf(
      ExtensionSourceConflictError,
    );
    await expect(uninstallExtension(optional.extension.id)).rejects.toBeInstanceOf(
      ExtensionSourceConflictError,
    );
    expect(await getExtensionById(optional.extension.id)).not.toBeNull();

    // Detach refused for assets tracked under a built-in extension.
    const { script: scriptRow } = await upsertScriptByName({
      name: "swarm-update-check",
      scope: "global",
      scopeId: null,
      source: unprefixedBuiltinFiles["scripts/check.ts"],
      description: "Check",
      intent: "Check",
      signatureJson: "{}",
      argsJsonSchema: null,
      fsMode: "none",
      agentId: null,
      isScratch: false,
      typeChecked: true,
      embeddingMode: "skip",
    });
    const now = new Date().toISOString();
    await getStorage().repos.extensions.upsertAsset({
      id: "asset-builtin-1",
      extensionId: optional.extension.id,
      kind: "script",
      assetId: scriptRow.id,
      name: scriptRow.name,
      seededHash: "seeded-hash",
      enabledBefore: null,
      state: "managed",
      actor: null,
      now,
    });
    await expect(
      detachAsset({ kind: "operator" }, "script", scriptRow.id, { userId: null, agentId: null }),
    ).rejects.toBeInstanceOf(ResourceConflictError);
    const ownerAfter = await getStorage().repos.extensions.findAssetOwner(
      "script",
      scriptRow.id,
      scriptRow.name,
    );
    expect(ownerAfter?.state).toBe("managed");
  });
});
