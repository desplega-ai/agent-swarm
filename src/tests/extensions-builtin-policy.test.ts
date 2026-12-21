import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDb, getDbClient, initDb } from "../be/db";
import {
  ExtensionSourceConflictError,
  getExtensionByName,
  installExtension,
} from "../be/extensions/db";
import {
  builtinPolicy,
  defaultPolicy,
  parseStoredExtensionManifest,
  policyForSource,
} from "../be/extensions/install-policy";
import { validateBundle } from "../be/extensions/validate";
import { parseStoredManifest } from "../extensions/loader";
import { parseWorkflowText } from "../extensions/manifest-format";
import type { ExtensionManifest } from "../types";

const TEST_DB_PATH = join(tmpdir(), `ext9-builtin-policy-${process.pid}.sqlite`);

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

const prefixedManifest: ExtensionManifest = {
  name: "swarm-reports",
  description: "External reports",
  version: "1.0.0",
  runtime: "api",
  assets: {
    scripts: [{ name: "swarm-reports-check", file: "scripts/check.ts", description: "Check" }],
  },
};

describe("built-in install policy and source boundaries", () => {
  beforeAll(async () => {
    await removeDbFiles();
    initDb(TEST_DB_PATH);
  });

  afterAll(async () => {
    closeDb();
    await removeDbFiles();
  });

  beforeEach(async () => {
    await getDbClient().run("DELETE FROM extensions");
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

  test("source builtin refuses to overwrite existing legacy, catalog, inline, or registry rows", async () => {
    for (const priorSource of ["catalog", "inline", "legacy", "registry"] as const) {
      await getDbClient().run("DELETE FROM extensions");
      if (priorSource === "legacy") {
        const now = "2026-12-21T00:00:00.000Z";
        await getDbClient().run(
          `INSERT INTO extensions (id, name, description, runtime, manifestJson, contentHash, version, activeVersion, enabled, priority, configJson, status, consecutiveFailures, createdAt, updatedAt)
           VALUES ('legacy-1', 'swarm-reports', 'Legacy', 'api', ?, 'old-hash', 1, 1, 0, 100, '{}', 'disabled', 0, ?, ?)`,
          [JSON.stringify(prefixedManifest), now, now],
        );
      } else if (priorSource === "registry") {
        const now = "2026-12-21T00:00:00.000Z";
        await getDbClient().run(
          `INSERT INTO extensions (id, name, description, runtime, manifestJson, contentHash, version, activeVersion, enabled, priority, configJson, status, consecutiveFailures, source, createdAt, updatedAt)
           VALUES ('registry-1', 'swarm-reports', 'Registry', 'api', ?, 'old-hash', 1, 1, 0, 100, '{}', 'disabled', 0, 'registry', ?, ?)`,
          [JSON.stringify(prefixedManifest), now, now],
        );
      } else {
        await installExtension({
          manifest: prefixedManifest,
          files: unprefixedBuiltinFiles,
          source: priorSource,
        });
      }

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
        manifest: prefixedManifest,
        files: unprefixedBuiltinFiles,
        source: "registry" as never,
      }),
    ).rejects.toThrow("Invalid extension source: registry");
  });

  test("source builtin upgrades its own row and blocks catalog or inline overwrites", async () => {
    const first = await installExtension({
      manifest: unprefixedBuiltinManifest,
      files: unprefixedBuiltinFiles,
      source: "builtin",
    });
    expect(first.extension.source).toBe("builtin");
    expect(parseStoredManifest(first.extension).name).toBe("swarm-reports");

    // Stored unprefixed manifest fails if source is not builtin.
    for (const nonBuiltin of ["legacy", "catalog", "inline", "registry"] as const) {
      expect(policyForSource(nonBuiltin)).toBe(defaultPolicy);
      expect(() =>
        parseStoredExtensionManifest(nonBuiltin, JSON.parse(first.extension.manifestJson)),
      ).toThrow();
    }

    // Built-in upgrade succeeds and preserves source builtin.
    const second = await installExtension({
      manifest: { ...unprefixedBuiltinManifest, version: "1.1.0" },
      files: unprefixedBuiltinFiles,
      source: "builtin",
      activate: true,
    });
    expect(second.extension.source).toBe("builtin");
    expect(second.extension.version).toBe(2);
    expect(second.extension.activeVersion).toBe(2);

    // Non-builtin installs cannot overwrite the built-in row.
    for (const incoming of ["catalog", "inline"] as const) {
      await expect(
        installExtension({
          manifest: prefixedManifest,
          files: unprefixedBuiltinFiles,
          source: incoming,
        }),
      ).rejects.toBeInstanceOf(ExtensionSourceConflictError);
    }
    const finalRow = await getExtensionByName("swarm-reports");
    expect(finalRow?.source).toBe("builtin");
    expect(finalRow?.version).toBe(2);
  });
});
