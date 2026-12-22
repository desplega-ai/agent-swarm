import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  closeDb,
  computeContentHash,
  createAgent,
  createSkill,
  getAllAgents,
  getDbClient,
  getScheduledTaskByName,
  getSkillById,
  getWorkflow,
  initDb,
  listWorkflows,
  updateScheduledTask,
} from "../be/db";
import {
  ExtensionAssetConflictError,
  listAssetRows,
  preflightAssets,
} from "../be/extensions/assets";
import {
  deleteExtension,
  ExtensionSourceConflictError,
  getExtensionById,
  getExtensionByName,
  installExtension,
  updateExtensionMeta,
} from "../be/extensions/db";
import {
  type BuiltinAssetMetadata,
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
import { getScript, upsertScriptByName } from "../be/scripts/db";
import { setScriptEmbeddingProviderForTests } from "../be/scripts/embeddings";
import { getStorage } from "../be/storage";
import { getExtensionCatalog } from "../extensions/catalog";
import {
  activateVersionWithGrants,
  disableExtension,
  ExtensionAssetsInvalidError,
  enableExtension,
  installExtensionWithAssets,
  stopExtensionRuntime,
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

const DREAMING_WORKFLOW = `name: dreaming
description: Daily dreaming pass
definition:
  nodes:
    - id: gather
      type: swarm-script
      config:
        scriptName: dreaming-gather
        scope: global
`;

const INLINE_SCRIPT_WORKFLOW = `name: competitor-radar
description: Built-in workflow with inline script node
definition:
  nodes:
    - id: pull
      type: script
      config:
        runtime: bash
        script: echo ok
`;

const DIALECT_PROMPT = `Run the daily status report.
<!-- dialect:sqlite -->
SELECT datetime('now');
<!-- /dialect -->
<!-- dialect:postgres -->
SELECT NOW();
<!-- /dialect -->
Done.
`;

const DIALECT_SKILL = `---
name: shared-guide
description: Built-in swarm guide
---

Guide body.
<!-- dialect:sqlite -->
SQLite hint.
<!-- /dialect -->
<!-- dialect:postgres -->
Postgres hint.
<!-- /dialect -->
`;

async function clearTables(): Promise<void> {
  const db = getDbClient();
  for (const table of [
    "extension_assets",
    "extension_permissions",
    "extension_files",
    "extension_versions",
    "extension_runs",
    "extensions",
    "scheduled_tasks",
    "workflows",
    "skill_files",
    "skills",
    "script_versions",
    "scripts",
    "agents",
  ]) {
    await db.run(`DELETE FROM ${table}`);
  }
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
    await stopExtensionRuntime();
    setScriptEmbeddingProviderForTests(null);
    closeDb();
    await removeDbFiles();
  });

  beforeEach(async () => {
    await stopExtensionRuntime();
    setScriptEmbeddingProviderForTests(null);
    await clearTables();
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

    expect(() =>
      parseWorkflowText("workflows/dreaming.yaml", DREAMING_WORKFLOW, "swarm-dreaming"),
    ).toThrow('workflow name must start with "swarm-dreaming-"');
    expect(
      parseWorkflowText("workflows/dreaming.yaml", DREAMING_WORKFLOW, "swarm-dreaming", {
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
      await clearTables();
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

    // Only the migration writes "legacy".
    await expect(
      installExtension({
        manifest: prefixedManifestFor("normal-ext"),
        files: unprefixedBuiltinFiles,
        source: "legacy" as never,
      }),
    ).rejects.toThrow("Invalid extension source: legacy");
  });

  test("registry content and content of another source never share a row", async () => {
    const manifest = prefixedManifestFor("team-reports");
    const install = (source: "catalog" | "inline" | "registry") =>
      installExtension({ manifest, files: unprefixedBuiltinFiles, source });
    for (const [first, second] of [
      ["registry", "inline"],
      ["registry", "catalog"],
      ["inline", "registry"],
      ["catalog", "registry"],
    ] as const) {
      await getDbClient().run("DELETE FROM extensions");
      await install(first);
      await expect(install(second)).rejects.toBeInstanceOf(ExtensionSourceConflictError);
      expect((await getExtensionByName(manifest.name))?.source).toBe(first);
    }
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

    // Also refused when the content is unchanged, which otherwise writes nothing and succeeds.
    for (const incoming of ["catalog", "inline"] as const) {
      await expect(
        installExtensionWithAssets({
          manifest: { ...unprefixedBuiltinManifest, version: "1.1.0" },
          files: unprefixedBuiltinFiles,
          source: incoming,
        }),
      ).rejects.toThrow();
      await expect(
        installExtension({
          manifest: { ...unprefixedBuiltinManifest, version: "1.1.0" },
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

    // Trusted boot code (`builtinMeta`) activates a version of an enabled required built-in.
    await installExtension({
      manifest: { ...unprefixedBuiltinManifest, name: "swarm-core", version: "1.1.0" },
      files: unprefixedBuiltinFiles,
      source: "builtin",
      activate: false,
    });
    await expect(activateVersionWithGrants(core.extension.id, 2)).rejects.toBeInstanceOf(
      ExtensionSourceConflictError,
    );
    const upgradedCore = await activateVersionWithGrants(core.extension.id, 2, { builtinMeta: {} });
    expect(upgradedCore.extension.activeVersion).toBe(2);
    expect(upgradedCore.extension.enabled).toBe(true);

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

  test("builtin activation accepts workflow dreaming, inline script nodes, and Daily Status Report while defaultPolicy stays strict", async () => {
    const manifest: ExtensionManifest = {
      name: "swarm-dreaming",
      description: "Built-in dreaming and reports",
      version: "1.0.0",
      runtime: "api",
      assets: {
        scripts: [
          { name: "dreaming-gather", file: "scripts/gather.ts", description: "Gather signals" },
        ],
        workflows: [{ file: "workflows/dreaming.yaml" }, { file: "workflows/radar.yaml" }],
        schedules: [
          {
            name: "dreaming-daily",
            workflow: "dreaming",
            cronExpression: "5 2 * * *",
            taskType: "Dreaming Daily Trigger",
            tags: ["memory", "self-improvement"],
          },
          {
            name: "daily-status-report",
            task: "prompts/status.md",
            taskType: "Daily Status Report",
            tags: ["operations", "status"],
            cronExpression: "0 8 * * *",
          },
        ],
      },
    };
    const files: Record<string, string> = {
      "scripts/gather.ts": "export default async function gather() { return { ok: true }; }\n",
      "workflows/dreaming.yaml": DREAMING_WORKFLOW,
      "workflows/radar.yaml": INLINE_SCRIPT_WORKFLOW,
      "prompts/status.md": DIALECT_PROMPT,
    };

    // External defaultPolicy refuses unprefixed workflow, inline script node, and title taskType.
    const strictPreflight = await preflightAssets(manifest, files, {
      runsAsExtension: true,
      policy: defaultPolicy,
    });
    expect(strictPreflight.ok).toBe(false);
    if (!strictPreflight.ok) {
      expect(
        strictPreflight.diagnostics.some((d) => d.includes('start with "swarm-dreaming-"')),
      ).toBe(true);
      expect(
        strictPreflight.diagnostics.some((d) =>
          d.includes('task type "Daily Status Report" is not one that an extension may declare'),
        ),
      ).toBe(true);
    }

    // Even prefixed external installs reject inline script nodes and non-allowlist taskType.
    const strictExternalManifest: ExtensionManifest = {
      name: "ext-strict",
      description: "External strict check",
      version: "1.0.0",
      runtime: "api",
      assets: {
        workflows: [{ file: "workflows/radar.yaml" }],
        schedules: [
          {
            name: "ext-strict-status",
            task: "prompts/status.md",
            taskType: "Daily Status Report",
            cronExpression: "0 8 * * *",
          },
        ],
      },
    };
    await expect(
      installExtensionWithAssets({
        manifest: strictExternalManifest,
        files: {
          "workflows/radar.yaml": INLINE_SCRIPT_WORKFLOW.replace(
            "name: competitor-radar",
            "name: ext-strict-radar",
          ),
          "prompts/status.md": "Plain prompt.\n",
        },
        source: "inline",
      }),
    ).rejects.toBeInstanceOf(ExtensionAssetsInvalidError);

    // Reserved taskType is still rejected even under builtinPolicy.
    const reservedCheck = await preflightAssets(
      {
        ...manifest,
        assets: {
          schedules: [
            {
              name: "daily-reserved",
              task: "prompts/status.md",
              taskType: "deferred",
              cronExpression: "0 8 * * *",
            },
          ],
        },
      },
      { "prompts/status.md": "Plain prompt.\n" },
      { runsAsExtension: true, policy: builtinPolicy },
    );
    expect(reservedCheck.ok).toBe(false);
    if (!reservedCheck.ok) {
      expect(reservedCheck.diagnostics[0]).toContain('task type "deferred" is reserved');
    }

    // Stage v1, then activate v2 as source builtin through activateVersionWithGrants.
    const v1 = await installExtensionWithAssets({
      manifest,
      files,
      source: "builtin",
      activate: false,
      builtinMeta: {
        schedules: {
          "daily-status-report": { autoEnableCandidate: true, templateRecommendsEnabled: true },
          "dreaming-daily": { autoEnableCandidate: true, templateRecommendsEnabled: true },
        },
      },
    });
    expect(v1.extension.source).toBe("builtin");
    expect(v1.assets).not.toBeNull();

    const v2Manifest: ExtensionManifest = {
      ...manifest,
      version: "1.1.0",
      description: "Updated built-in dreaming and reports",
    };
    const stagedV2 = await installExtension({
      manifest: v2Manifest,
      files: {
        ...files,
        "prompts/status.md": `${DIALECT_PROMPT}Updated line.\n`,
      },
      source: "builtin",
      activate: false,
    });
    expect(stagedV2.extension.version).toBe(2);
    expect(stagedV2.extension.activeVersion).toBe(1);

    const activated = await activateVersionWithGrants(stagedV2.extension.id, 2, {
      builtinMeta: {},
    });
    expect(activated.extension.activeVersion).toBe(2);
    expect(activated.extension.agentId).toBeNull();

    // No synthetic ext: agent created.
    expect((await getAllAgents()).filter((a) => a.name.startsWith("ext:"))).toHaveLength(0);

    // Both workflows and both schedules are live with rendered SQLite prompt and initial metadata.
    const workflows = await listWorkflows();
    expect(workflows.map((w) => w.name).sort()).toEqual(["competitor-radar", "dreaming"]);
    const statusSchedule = await getScheduledTaskByName("daily-status-report");
    expect(statusSchedule?.taskType).toBe("Daily Status Report");
    expect(statusSchedule?.tags).toEqual(["operations", "status"]);
    expect(statusSchedule?.taskTemplate).toContain("SELECT datetime('now');");
    expect(statusSchedule?.taskTemplate).not.toContain("SELECT NOW();");
    expect(statusSchedule?.taskTemplate).not.toContain("<!-- dialect:");
    expect(statusSchedule?.taskTemplate).toContain("Updated line.");

    const dreamingDaily = await getScheduledTaskByName("dreaming-daily");
    expect(dreamingDaily?.targetType).toBe("workflow");
    expect(dreamingDaily?.taskType).toBe("Dreaming Daily Trigger");
    expect(dreamingDaily?.tags).toEqual(["memory", "self-improvement"]);
    const dreamingWorkflow = dreamingDaily?.workflowId
      ? await getWorkflow(dreamingDaily.workflowId)
      : null;
    expect(dreamingWorkflow?.name).toBe("dreaming");

    // Re-running reconcile on identical content produces zero updates and zero skips (pristine).
    const repeat = await installExtensionWithAssets({
      manifest: { ...v2Manifest, version: "1.1.1" },
      files: {
        ...files,
        "prompts/status.md": `${DIALECT_PROMPT}Updated line.\n`,
      },
      source: "builtin",
      activate: true,
    });
    expect(repeat.assets?.updated).toEqual([]);
    expect(repeat.assets?.skipped).toEqual([]);
  });

  test("dialect rendering varies by target dialect and keeps built-in schedules pristine across upgrades", async () => {
    const manifest: ExtensionManifest = {
      name: "swarm-dialect",
      description: "Dialect rendering probe",
      version: "1.0.0",
      runtime: "api",
      assets: {
        skills: [{ dir: "skills/shared-guide" }],
        schedules: [
          {
            name: "daily-dialect-check",
            task: "prompts/dialect.md",
            taskType: "Daily Dialect Check",
            cronExpression: "0 6 * * *",
          },
        ],
      },
    };
    const files = {
      "skills/shared-guide/SKILL.md": DIALECT_SKILL,
      "prompts/dialect.md": DIALECT_PROMPT,
    };

    const pgPreflight = await preflightAssets(manifest, files, {
      runsAsExtension: true,
      policy: builtinPolicy,
      builtinMeta: { dialect: "postgres" },
    });
    expect(pgPreflight.ok).toBe(true);
    if (pgPreflight.ok) {
      expect(pgPreflight.plan.skills[0]?.spec.content).toContain("Postgres hint.");
      expect(pgPreflight.plan.skills[0]?.spec.content).not.toContain("SQLite hint.");
      expect(pgPreflight.plan.schedules[0]?.spec.taskTemplate).toContain("SELECT NOW();");
      expect(pgPreflight.plan.schedules[0]?.spec.taskTemplate).not.toContain("datetime('now')");
    }

    // Under defaultPolicy, dialect markers are not rendered.
    const defaultPreflight = await preflightAssets(
      {
        name: "ext-dialect",
        description: "Default dialect probe",
        version: "1.0.0",
        runtime: "api",
        assets: {
          schedules: [
            {
              name: "ext-dialect-check",
              task: "prompts/dialect.md",
              taskType: "check",
              cronExpression: "0 6 * * *",
            },
          ],
        },
      },
      { "prompts/dialect.md": DIALECT_PROMPT },
      { runsAsExtension: true, policy: defaultPolicy },
    );
    expect(defaultPreflight.ok).toBe(true);
    if (defaultPreflight.ok) {
      expect(defaultPreflight.plan.schedules[0]?.spec.taskTemplate).toContain(
        "<!-- dialect:sqlite -->",
      );
    }

    // Install with sqlite dialect, change operator cron, upgrade prompt, confirm operator cron stays.
    const installed = await installExtensionWithAssets({
      manifest,
      files,
      source: "builtin",
      builtinMeta: { dialect: "sqlite" },
    });
    const liveSched = await getScheduledTaskByName("daily-dialect-check");
    expect(liveSched?.taskTemplate).toContain("SELECT datetime('now');");
    await updateScheduledTask(liveSched!.id, { cronExpression: "30 7 * * *" });

    const upgraded = await installExtensionWithAssets({
      manifest: { ...manifest, version: "1.1.0" },
      files: {
        ...files,
        "prompts/dialect.md": `${DIALECT_PROMPT}Second line.\n`,
      },
      source: "builtin",
      activate: true,
      builtinMeta: { dialect: "sqlite" },
    });
    expect(upgraded.assets?.updated).toEqual([{ kind: "schedule", name: "daily-dialect-check" }]);
    const afterUpgrade = await getScheduledTaskByName("daily-dialect-check");
    expect(afterUpgrade?.cronExpression).toBe("30 7 * * *");
    expect(afterUpgrade?.taskTemplate).toContain("Second line.");
    expect(afterUpgrade?.taskTemplate).toContain("SELECT datetime('now');");
    const rows = await listAssetRows(installed.extension.id);
    expect(rows.find((r) => r.name === "daily-dialect-check")?.state).toBe("managed");
  });

  test("built-in swarm skills are ownerless, honor metadata visibility, and ignore personal agent skills of the same name", async () => {
    const worker = await createAgent({ name: "personal-owner", isLead: false, status: "idle" });
    const personal = await createSkill({
      name: "shared-guide",
      description: "Worker personal copy",
      content: "---\nname: shared-guide\ndescription: Worker personal copy\n---\nPersonal.\n",
      type: "personal",
      scope: "agent",
      ownerAgentId: worker.id,
      isEnabled: true,
    });

    const builtinMeta: BuiltinAssetMetadata = {
      skills: {
        "shared-guide": { systemDefault: true, userInvocable: false },
      },
    };
    const installed = await installExtensionWithAssets({
      manifest: {
        name: "swarm-core",
        description: "Core built-in",
        version: "1.0.0",
        runtime: "api",
        assets: { skills: [{ dir: "skills/shared-guide" }] },
      },
      files: { "skills/shared-guide/SKILL.md": DIALECT_SKILL },
      source: "builtin",
      builtinMeta,
    });
    expect(installed.assets?.created).toEqual([{ kind: "skill", name: "shared-guide" }]);

    const swarmSkillId = await getStorage().repos.skills.findOwnerlessSkillId(
      "shared-guide",
      "swarm",
    );
    expect(swarmSkillId).not.toBeNull();
    expect(swarmSkillId).not.toBe(personal.id);

    const swarmSkill = await getSkillById(swarmSkillId!);
    expect(swarmSkill?.scope).toBe("swarm");
    expect(swarmSkill?.ownerAgentId).toBeNull();
    expect(swarmSkill?.systemDefault).toBe(true);
    expect(swarmSkill?.userInvocable).toBe(false);
    expect(swarmSkill?.isEnabled).toBe(false);

    await enableExtension(installed.extension.id);
    expect((await getSkillById(swarmSkillId!))?.isEnabled).toBe(true);
    // Personal skill remains completely untouched.
    expect((await getSkillById(personal.id))?.content).toContain("Personal.");

    // External defaultPolicy still rejects colliding with a personal skill name.
    const extPersonal = await createSkill({
      name: "ext-one-guide",
      description: "Existing personal",
      content: "---\nname: ext-one-guide\ndescription: Existing personal\n---\nBody.\n",
      type: "personal",
      scope: "agent",
      ownerAgentId: worker.id,
      isEnabled: true,
    });
    expect(extPersonal.id).toBeTruthy();
    await expect(
      installExtensionWithAssets({
        manifest: {
          name: "ext-one",
          description: "External skill",
          version: "1.0.0",
          runtime: "api",
          assets: { skills: [{ dir: "skills/ext-one-guide" }] },
        },
        files: {
          "skills/ext-one-guide/SKILL.md":
            "---\nname: ext-one-guide\ndescription: External\n---\nBody.\n",
        },
        source: "inline",
      }),
    ).rejects.toBeInstanceOf(ExtensionAssetConflictError);
  });

  test("four-gate initial enablement governs built-in workflows and schedules", async () => {
    const wf = (wfName: string, extra = "") => `name: ${wfName}
description: Gate test
${extra}definition:
  nodes:
    - id: step
      type: script
      config:
        runtime: bash
        script: echo hi
`;
    const manifest: ExtensionManifest = {
      name: "swarm-gates",
      description: "Four-gate probe",
      version: "1.0.0",
      runtime: "api",
      assets: {
        workflows: [{ file: "workflows/eligible.yaml" }, { file: "workflows/no-optin.yaml" }],
        schedules: [
          {
            name: "sched-eligible",
            task: "prompts/ok.md",
            taskType: "Eligible Check",
            cronExpression: "0 9 * * *",
          },
          {
            name: "sched-rec-off",
            task: "prompts/ok.md",
            taskType: "Recommended Off",
            cronExpression: "0 9 * * *",
          },
          {
            name: "sched-needs-setup",
            task: "prompts/ok.md",
            taskType: "Needs Setup",
            placeholders: ["REPO_URL"],
            cronExpression: "0 9 * * *",
          },
        ],
      },
    };
    const files = {
      "workflows/eligible.yaml": wf("wf-eligible"),
      "workflows/no-optin.yaml": wf("wf-no-optin"),
      "prompts/ok.md": "Check status.\n",
    };
    const builtinMeta: BuiltinAssetMetadata = {
      workflows: {
        "wf-eligible": { autoEnableCandidate: true, templateRecommendsEnabled: true },
        "wf-no-optin": { autoEnableCandidate: false, templateRecommendsEnabled: true },
      },
      schedules: {
        "sched-eligible": { autoEnableCandidate: true, templateRecommendsEnabled: true },
        "sched-rec-off": { autoEnableCandidate: true, templateRecommendsEnabled: false },
        "sched-needs-setup": { autoEnableCandidate: true, templateRecommendsEnabled: true },
      },
    };

    const previousEnv = process.env.SEED_AUTOMATIONS_ENABLED;
    try {
      process.env.SEED_AUTOMATIONS_ENABLED = "true";
      const installed = await installExtensionWithAssets({
        manifest,
        files,
        source: "builtin",
        builtinMeta,
      });
      await enableExtension(installed.extension.id);

      const workflows = new Map((await listWorkflows()).map((w) => [w.name, w.enabled]));
      expect(workflows.get("wf-eligible")).toBe(true);
      expect(workflows.get("wf-no-optin")).toBe(false);
      expect((await getScheduledTaskByName("sched-eligible"))?.enabled).toBe(true);
      expect((await getScheduledTaskByName("sched-rec-off"))?.enabled).toBe(false);
      expect((await getScheduledTaskByName("sched-needs-setup"))?.enabled).toBe(false);

      // Gate 1 off: even zero-config opted-in items stay disabled.
      await clearTables();
      process.env.SEED_AUTOMATIONS_ENABLED = "false";
      const gatedOff = await installExtensionWithAssets({
        manifest,
        files,
        source: "builtin",
        builtinMeta,
      });
      await enableExtension(gatedOff.extension.id);
      const workflowsOff = new Map((await listWorkflows()).map((w) => [w.name, w.enabled]));
      expect(workflowsOff.get("wf-eligible")).toBe(false);
      expect((await getScheduledTaskByName("sched-eligible"))?.enabled).toBe(false);
    } finally {
      if (previousEnv === undefined) delete process.env.SEED_AUTOMATIONS_ENABLED;
      else process.env.SEED_AUTOMATIONS_ENABLED = previousEnv;
    }
  });

  test("disabled timezone placeholder is permitted only for declared placeholders under builtinPolicy", async () => {
    const manifest: ExtensionManifest = {
      name: "swarm-github",
      description: "Dependabot triage",
      version: "1.0.0",
      runtime: "api",
      assets: {
        schedules: [
          {
            name: "weekly-dependabot-triage",
            task: "prompts/triage.md",
            taskType: "Weekly Dependabot Triage",
            placeholders: ["REPO_URL", "TIMEZONE"],
            cronExpression: "0 9 * * 1",
            timezone: "{{TIMEZONE}}",
          },
        ],
      },
    };
    const files = { "prompts/triage.md": "Triage {{REPO_URL}} in {{TIMEZONE}}.\n" };

    // defaultPolicy rejects placeholder timezone.
    const defaultCheck = await preflightAssets(
      {
        ...manifest,
        assets: {
          schedules: [
            {
              ...manifest.assets.schedules![0]!,
              name: "swarm-github-triage",
              taskType: "triage",
            },
          ],
        },
      },
      files,
      { runsAsExtension: true, policy: defaultPolicy },
    );
    expect(defaultCheck.ok).toBe(false);

    // builtinPolicy rejects undeclared placeholder timezone and invalid cron expression.
    const undeclaredTz = await preflightAssets(
      {
        ...manifest,
        assets: {
          schedules: [
            {
              ...manifest.assets.schedules![0]!,
              placeholders: ["REPO_URL"],
            },
          ],
        },
      },
      files,
      { runsAsExtension: true, policy: builtinPolicy },
    );
    expect(undeclaredTz.ok).toBe(false);

    const badCron = await preflightAssets(
      {
        ...manifest,
        assets: {
          schedules: [
            {
              ...manifest.assets.schedules![0]!,
              cronExpression: "not a cron",
            },
          ],
        },
      },
      files,
      { runsAsExtension: true, policy: builtinPolicy },
    );
    expect(badCron.ok).toBe(false);

    // Valid built-in install keeps placeholder timezone and stays disabled after extension enable.
    const installed = await installExtensionWithAssets({
      manifest,
      files,
      source: "builtin",
      builtinMeta: {
        schedules: {
          "weekly-dependabot-triage": {
            autoEnableCandidate: true,
            templateRecommendsEnabled: true,
          },
        },
      },
    });
    await enableExtension(installed.extension.id);
    const live = await getScheduledTaskByName("weekly-dependabot-triage");
    expect(live?.timezone).toBe("{{TIMEZONE}}");
    expect(live?.enabled).toBe(false);
    expect(live?.nextRunAt).toBeUndefined();

    // Upgrading an already-enabled built-in schedule to add a timezone placeholder disables it
    // cleanly without failing nextRunAt calculation during update.
    const upgradeBaseManifest: ExtensionManifest = {
      name: "swarm-tz-upgrade",
      description: "Timezone upgrade probe",
      version: "1.0.0",
      runtime: "api",
      assets: {
        schedules: [
          {
            name: "tz-upgrade-sched",
            task: "prompts/triage.md",
            taskType: "Timezone Upgrade",
            cronExpression: "0 9 * * 1",
            timezone: "UTC",
          },
        ],
      },
    };
    const up = await installExtensionWithAssets({
      manifest: upgradeBaseManifest,
      files: { "prompts/triage.md": "Plain prompt.\n" },
      source: "builtin",
      builtinMeta: {
        schedules: {
          "tz-upgrade-sched": { autoEnableCandidate: true, templateRecommendsEnabled: true },
        },
      },
    });
    await enableExtension(up.extension.id);
    expect((await getScheduledTaskByName("tz-upgrade-sched"))?.enabled).toBe(true);

    await installExtensionWithAssets({
      manifest: {
        ...upgradeBaseManifest,
        version: "2.0.0",
        assets: {
          schedules: [
            {
              name: "tz-upgrade-sched",
              task: "prompts/triage.md",
              taskType: "Timezone Upgrade",
              placeholders: ["TIMEZONE"],
              cronExpression: "0 9 * * 1",
              timezone: "{{TIMEZONE}}",
            },
          ],
        },
      },
      files: { "prompts/triage.md": "Updated prompt in {{TIMEZONE}}.\n" },
      source: "builtin",
      activate: true,
    });
    const afterTzUpgrade = await getScheduledTaskByName("tz-upgrade-sched");
    expect(afterTzUpgrade?.timezone).toBe("{{TIMEZONE}}");
    expect(afterTzUpgrade?.enabled).toBe(false);
    expect(afterTzUpgrade?.nextRunAt).toBeUndefined();
  });

  test("new name collisions under builtinPolicy preserve unowned rows as replaced, adopt matching adoptHashes scripts, and still reject another extension's managed asset", async () => {
    const userSource = "export default async function mine() { return { user: true }; }\n";
    const legacyProtoSource = "export default async function mine() { return { legacy: true }; }\n";
    const newBuiltinSource = "export default async function mine() { return { v2: true }; }\n";
    const legacyHash = computeContentHash(legacyProtoSource);

    // 1. Unowned live script + unowned live swarm skill + adoptable legacy script + rw-mismatched script.
    const userScript = (
      await upsertScriptByName({
        name: "user-script",
        scope: "global",
        scopeId: null,
        source: userSource,
        description: "User script",
        intent: "User script",
        signatureJson: "{}",
        fsMode: "none",
        isScratch: false,
        typeChecked: true,
        embeddingMode: "skip",
      })
    ).script;
    const userSkill = await createSkill({
      name: "user-skill",
      description: "User swarm skill",
      content: "---\nname: user-skill\ndescription: User swarm skill\n---\nUser edit.\n",
      type: "personal",
      scope: "swarm",
      isEnabled: true,
    });
    const adoptable = (
      await upsertScriptByName({
        name: "procmem-mine",
        scope: "global",
        scopeId: null,
        source: legacyProtoSource,
        description: "Old proto",
        intent: "Old proto",
        signatureJson: "{}",
        fsMode: "none",
        isScratch: false,
        typeChecked: true,
        embeddingMode: "skip",
      })
    ).script;
    const rwMismatch = (
      await upsertScriptByName({
        name: "rw-script",
        scope: "global",
        scopeId: null,
        source: legacyProtoSource,
        description: "Workspace rw copy",
        intent: "Workspace rw copy",
        signatureJson: "{}",
        fsMode: "workspace-rw",
        isScratch: false,
        typeChecked: true,
        embeddingMode: "skip",
      })
    ).script;

    const installed = await installExtensionWithAssets({
      manifest: {
        name: "swarm-collide",
        description: "Collision probe",
        version: "1.0.0",
        runtime: "api",
        assets: {
          scripts: [
            { name: "user-script", file: "scripts/user.ts", description: "Built-in user" },
            { name: "procmem-mine", file: "scripts/procmem.ts", description: "Built-in procmem" },
            { name: "rw-script", file: "scripts/rw.ts", description: "Built-in rw" },
          ],
          skills: [{ dir: "skills/user-skill" }],
        },
      },
      files: {
        "scripts/user.ts": newBuiltinSource,
        "scripts/procmem.ts": newBuiltinSource,
        "scripts/rw.ts": newBuiltinSource,
        "skills/user-skill/SKILL.md":
          "---\nname: user-skill\ndescription: Built-in copy\n---\nBuilt-in.\n",
      },
      source: "builtin",
      builtinMeta: {
        scripts: {
          "procmem-mine": { adoptHashes: [legacyHash] },
          "rw-script": { adoptHashes: [legacyHash] },
        },
      },
    });

    expect(installed.assets?.updated).toEqual([{ kind: "script", name: "procmem-mine" }]);
    expect(installed.assets?.skipped).toEqual([
      { kind: "script", name: "user-script" },
      { kind: "script", name: "rw-script" },
      { kind: "skill", name: "user-skill" },
    ]);

    // Unowned collisions were preserved untouched.
    expect((await getScript({ name: "user-script", scope: "global" }))?.source).toBe(userSource);
    expect((await getScript({ name: "rw-script", scope: "global" }))?.source).toBe(
      legacyProtoSource,
    );
    expect((await getScript({ name: "rw-script", scope: "global" }))?.id).toBe(rwMismatch.id);
    expect((await getSkillById(userSkill.id))?.content).toContain("User edit.");

    // Matching adoptHashes script was adopted in place and updated.
    const adopted = await getScript({ name: "procmem-mine", scope: "global" });
    expect(adopted?.id).toBe(adoptable.id);
    expect(adopted?.source).toBe(newBuiltinSource);

    const rows = new Map(
      (await listAssetRows(installed.extension.id)).map((r) => [`${r.kind}:${r.name}`, r]),
    );
    expect(rows.get("script:procmem-mine")?.state).toBe("managed");
    expect(rows.get("script:user-script")?.state).toBe("replaced");
    expect(rows.get("script:user-script")?.assetId).toBe(userScript.id);
    expect(rows.get("script:rw-script")?.state).toBe("replaced");
    expect(rows.get("skill:user-skill")?.state).toBe("replaced");
    expect(rows.get("skill:user-skill")?.enabledBefore).toBeNull();

    // Enabling and disabling the built-in skips the replaced user skill.
    await enableExtension(installed.extension.id);
    await disableExtension(installed.extension.id);
    expect((await getSkillById(userSkill.id))?.isEnabled).toBe(true);

    // 2. Colliding with an asset managed by ANOTHER extension still throws conflict.
    await installExtensionWithAssets({
      manifest: {
        name: "other-ext",
        description: "Other owner",
        version: "1.0.0",
        runtime: "api",
        assets: {
          scripts: [
            { name: "other-ext-shared", file: "scripts/shared.ts", description: "Other script" },
          ],
        },
      },
      files: { "scripts/shared.ts": userSource },
      source: "inline",
    });

    await expect(
      installExtensionWithAssets({
        manifest: {
          name: "swarm-steal",
          description: "Must not steal",
          version: "1.0.0",
          runtime: "api",
          assets: {
            scripts: [
              {
                name: "other-ext-shared",
                file: "scripts/shared.ts",
                description: "Builtin attempt",
              },
            ],
          },
        },
        files: { "scripts/shared.ts": newBuiltinSource },
        source: "builtin",
      }),
    ).rejects.toBeInstanceOf(ExtensionAssetConflictError);
  });

  test("missing catalog assets detach unless explicitly retired and proven pristine", async () => {
    const src = "export default async function run() { return { ok: true }; }\n";
    const editedSrc = "export default async function run() { return { edited: true }; }\n";
    const v1Manifest: ExtensionManifest = {
      name: "swarm-retire",
      description: "Retirement probe",
      version: "1.0.0",
      runtime: "api",
      assets: {
        scripts: [
          { name: "keep-script", file: "scripts/keep.ts", description: "Keep" },
          { name: "drop-unretired", file: "scripts/drop.ts", description: "Drop unretired" },
          { name: "retire-pristine", file: "scripts/rp.ts", description: "Retire pristine" },
          { name: "retire-edited", file: "scripts/re.ts", description: "Retire edited" },
        ],
        schedules: [
          {
            name: "retire-setting-edited",
            task: "prompts/s.md",
            taskType: "Retire Setting",
            cronExpression: "0 9 * * *",
          },
        ],
      },
    };
    const v1Files = {
      "scripts/keep.ts": src,
      "scripts/drop.ts": src,
      "scripts/rp.ts": src,
      "scripts/re.ts": src,
      "prompts/s.md": "Setting check.\n",
    };
    await installExtensionWithAssets({ manifest: v1Manifest, files: v1Files, source: "builtin" });

    // User edits content of retire-edited and operator cron of retire-setting-edited.
    await upsertScriptByName({
      name: "retire-edited",
      scope: "global",
      scopeId: null,
      source: editedSrc,
      description: "Retire edited",
      intent: "Retire edited",
      signatureJson: "{}",
      fsMode: "none",
      isScratch: false,
      typeChecked: true,
      embeddingMode: "skip",
    });
    const sched = await getScheduledTaskByName("retire-setting-edited");
    await updateScheduledTask(sched!.id, { cronExpression: "15 10 * * *" });

    const v2 = await installExtensionWithAssets({
      manifest: {
        ...v1Manifest,
        version: "2.0.0",
        assets: {
          scripts: [{ name: "keep-script", file: "scripts/keep.ts", description: "Keep" }],
        },
      },
      files: { "scripts/keep.ts": src },
      source: "builtin",
      activate: true,
      builtinMeta: {
        retired: {
          script: ["retire-pristine", "retire-edited"],
          schedule: ["retire-setting-edited"],
        },
      },
    });

    expect(v2.assets?.deleted).toEqual([{ kind: "script", name: "retire-pristine" }]);
    expect(v2.assets?.detached).toEqual([
      { kind: "schedule", name: "retire-setting-edited" },
      { kind: "script", name: "drop-unretired" },
      { kind: "script", name: "retire-edited" },
    ]);

    expect(await getScript({ name: "retire-pristine", scope: "global" })).toBeNull();
    expect(await getScript({ name: "drop-unretired", scope: "global" })).not.toBeNull();
    expect((await getScript({ name: "retire-edited", scope: "global" }))?.source).toBe(editedSrc);
    expect(await getScheduledTaskByName("retire-setting-edited")).not.toBeNull();
  });

  test("disabled kinds filter writes without detaching prior tracking and built-in scripts skip inline embeddings", async () => {
    let embedCalls = 0;
    setScriptEmbeddingProviderForTests({
      name: "test-embed",
      dimensions: 4,
      async embed() {
        embedCalls += 1;
        return new Float32Array(4);
      },
      async embedBatch(texts) {
        embedCalls += texts.length;
        return texts.map(() => new Float32Array(4));
      },
    });

    const manifest: ExtensionManifest = {
      name: "swarm-filter",
      description: "Kind filter probe",
      version: "1.0.0",
      runtime: "api",
      assets: {
        scripts: [{ name: "filter-script", file: "scripts/s.ts", description: "Script" }],
        skills: [{ dir: "skills/filter-skill" }],
        workflows: [{ file: "workflows/dreaming.yaml" }],
        schedules: [
          {
            name: "filter-daily",
            workflow: "dreaming",
            cronExpression: "0 9 * * *",
          },
        ],
      },
    };
    const v1Files = {
      "scripts/s.ts": "export default async function s() { return 1; }\n",
      "skills/filter-skill/SKILL.md":
        "---\nname: filter-skill\ndescription: Filter skill\n---\nV1.\n",
      "workflows/dreaming.yaml": DREAMING_WORKFLOW,
    };

    const v1 = await installExtensionWithAssets({
      manifest,
      files: v1Files,
      source: "builtin",
    });
    expect(embedCalls).toBe(0);
    expect(await listAssetRows(v1.extension.id)).toHaveLength(4);

    // Reconcile v2 with workflow disabled and schedule enabled: schedule keeps binding to
    // previously tracked dreaming workflow and workflow tracking stays intact.
    const v2Sched = await installExtensionWithAssets({
      manifest: {
        ...manifest,
        version: "2.0.0-sched",
        assets: {
          ...manifest.assets,
          schedules: [
            {
              name: "filter-daily",
              description: "Updated schedule while workflow kind is off",
              workflow: "dreaming",
              cronExpression: "0 9 * * *",
            },
          ],
        },
      },
      files: v1Files,
      source: "builtin",
      activate: true,
      builtinMeta: { enabledKinds: new Set(["schedule"]) },
    });
    expect(v2Sched.assets?.updated).toEqual([{ kind: "schedule", name: "filter-daily" }]);
    expect(v2Sched.assets?.deleted).toEqual([]);
    expect(v2Sched.assets?.detached).toEqual([]);
    expect(await listAssetRows(v1.extension.id)).toHaveLength(4);

    // Reconcile v2 with only "script" enabled: script updates, other kinds stay tracked and untouched.
    const v2Files = {
      ...v1Files,
      "scripts/s.ts": "export default async function s() { return 2; }\n",
      "skills/filter-skill/SKILL.md":
        "---\nname: filter-skill\ndescription: Filter skill\n---\nV2.\n",
    };
    const v2 = await installExtensionWithAssets({
      manifest: { ...manifest, version: "2.0.0" },
      files: v2Files,
      source: "builtin",
      activate: true,
      builtinMeta: { enabledKinds: new Set(["script"]) },
    });
    expect(v2.assets?.updated).toEqual([{ kind: "script", name: "filter-script" }]);
    expect(v2.assets?.deleted).toEqual([]);
    expect(v2.assets?.detached).toEqual([]);
    expect(embedCalls).toBe(0);

    // All 4 tracking rows remain; skill still has V1 content.
    const rowsAfterFiltered = await listAssetRows(v1.extension.id);
    expect(rowsAfterFiltered).toHaveLength(4);
    const skillId = await getStorage().repos.skills.findOwnerlessSkillId("filter-skill", "swarm");
    expect((await getSkillById(skillId!))?.content).toContain("V1.");

    // Re-enabling all kinds reconciles the skill to V2 and restores filter-daily's description.
    const v3 = await installExtensionWithAssets({
      manifest: { ...manifest, version: "2.0.1" },
      files: v2Files,
      source: "builtin",
      activate: true,
    });
    expect(v3.assets?.updated).toEqual([
      { kind: "schedule", name: "filter-daily" },
      { kind: "skill", name: "filter-skill" },
    ]);
    expect((await getSkillById(skillId!))?.content).toContain("V2.");

    // Control: an ordinary inline script queues after-commit embedding.
    await installExtensionWithAssets({
      manifest: {
        name: "ext-embed",
        description: "Embed control",
        version: "1.0.0",
        runtime: "api",
        assets: {
          scripts: [{ name: "ext-embed-run", file: "scripts/run.ts", description: "Run" }],
        },
      },
      files: { "scripts/run.ts": "export default async function run() { return 1; }\n" },
      source: "inline",
    });
    await Bun.sleep(20);
    expect(embedCalls).toBeGreaterThanOrEqual(1);
  });
});
