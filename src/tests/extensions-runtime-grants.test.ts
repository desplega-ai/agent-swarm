/**
 * Runtime grants (extensions stack, PR 5), the parts the black-box scenario cannot reach:
 * - every grantable operation is a tool the extension SDK exposes (an in-process registry);
 * - on PostgreSQL under tx replay, where each transaction callback runs twice, a grant, an
 *   activation and a revoke write their rows and their run-log entry once, and so do the
 *   automatic grants of an install and an activation.
 * The HTTP surface is covered in scripts/e2e/scenarios/extension-runtime-grants.ts and the
 * repository in packages/storage/test/contract/extensions.ts.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EXTENSION_RUNTIME_OPERATIONS,
  EXTENSION_SCOPE_OPERATIONS,
} from "@desplega/extensions/runtime-operations";
import { closeDatabase, startPostgres } from "../be/db/runtime";
import {
  activateExtensionVersionSnapshot,
  installExtension,
  listExtensionRuns,
} from "../be/extensions/db";
import { SEED_SCRIPTS, SEEDED_MEMORY_READER_SCRIPTS } from "../be/seed-scripts";
import { getStorage } from "../be/storage";
import { activateVersionWithGrants, installExtensionWithAssets } from "../extensions/lifecycle";
import {
  activeRuntimeGrants,
  replaceRuntimeGrants,
  revokeRuntimeGrants,
} from "../extensions/runtime-grants";
import { isMcpToolAllowedForScripts } from "../scripts-runtime/sdk-allowlist";
import { loadBundleFixture } from "./fixtures/extensions/load";

const pgAdminUrl = process.env.STORAGE_TEST_POSTGRES_URL;

describe("runtime grant operations", () => {
  test("list only operations that the extension runtime exposes today", () => {
    const scopeOps = new Set<string>(EXTENSION_SCOPE_OPERATIONS);
    for (const operation of EXTENSION_RUNTIME_OPERATIONS) {
      if (scopeOps.has(operation)) {
        expect(isMcpToolAllowedForScripts(operation)).toBe(false);
        continue;
      }
      expect(isMcpToolAllowedForScripts(operation)).toBe(true);
    }
    for (const kvTool of ["kv-get", "kv-set", "kv-incr", "kv-delete"]) {
      expect(isMcpToolAllowedForScripts(kvTool)).toBe(true);
    }
  });

  test("SEEDED_MEMORY_READER_SCRIPTS lists every seeded script that references agent_memory", () => {
    const expected = SEED_SCRIPTS.filter((script) => /agent_memory/i.test(script.source))
      .map((script) => script.name)
      .sort();
    expect([...SEEDED_MEMORY_READER_SCRIPTS].sort()).toEqual(expected);
  });
});

describe.skipIf(!pgAdminUrl)("runtime grants on Postgres under tx replay", () => {
  const database = `st_ext_grants_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const saved = ["DATABASE_URL", "SWARM_DATA_DIR", "STORAGE_TX_REPLAY"].map(
    (key) => [key, process.env[key]] as const,
  );
  let dataDir = "";

  beforeAll(async () => {
    const admin = new Bun.SQL(pgAdminUrl!);
    try {
      await admin.unsafe(
        `CREATE DATABASE ${database} TEMPLATE template0 ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C'`,
      );
    } finally {
      await admin.close();
    }
    const url = new URL(pgAdminUrl!);
    url.pathname = `/${database}`;
    dataDir = mkdtempSync(join(tmpdir(), "ext-grants-pg-"));
    process.env.DATABASE_URL = url.toString();
    process.env.SWARM_DATA_DIR = dataDir;
    // Every transaction runs its callback twice: a side effect in it shows up twice.
    process.env.STORAGE_TX_REPLAY = "1";
    await startPostgres();
  });

  afterAll(async () => {
    await closeDatabase();
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dataDir, { recursive: true, force: true });
    const admin = new Bun.SQL(pgAdminUrl!);
    try {
      await admin.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
    } finally {
      await admin.close();
    }
  });

  test("grant, activation and revoke each write once", async () => {
    const bundle = await loadBundleFixture("minimal");
    const install = async (description: string) =>
      (await installExtension({ ...bundle, manifest: { ...bundle.manifest, description } }))
        .extension;
    const v1 = await install("v1");
    const grantEvents = async () =>
      (await listExtensionRuns(v1.id))
        .map((run) => run.event)
        .filter((event) => event.startsWith("lifecycle.runtime-grants."));

    const granted = await replaceRuntimeGrants({
      extensionId: v1.id,
      version: 1,
      contentHash: v1.contentHash,
      operations: ["get-config", "db-query"],
      actor: "admin-user",
    });
    expect(granted).toMatchObject({
      activeVersion: 1,
      operations: ["db-query", "get-config"],
      grantedBy: "admin-user",
    });
    expect(await grantEvents()).toEqual(["lifecycle.runtime-grants.replaced"]);

    // A staged version keeps the grants; activating it drops them inside the replayed write.
    const v2 = await install("v2");
    expect((await activeRuntimeGrants(v1)).operations).toEqual(["db-query", "get-config"]);
    await activateExtensionVersionSnapshot(v1.id, 2);
    expect(await activeRuntimeGrants({ id: v1.id, activeVersion: 2 })).toMatchObject({
      activeContentHash: v2.contentHash,
      operations: [],
    });
    await activateExtensionVersionSnapshot(v1.id, 1);
    expect((await activeRuntimeGrants(v1)).operations).toEqual([]);

    await replaceRuntimeGrants({
      extensionId: v1.id,
      version: 1,
      contentHash: v1.contentHash,
      operations: ["get-tasks"],
      actor: "admin-user",
    });
    expect(await revokeRuntimeGrants(v1.id)).toMatchObject({ operations: [], grantedBy: null });
    expect(await grantEvents()).toEqual([
      "lifecycle.runtime-grants.revoked",
      "lifecycle.runtime-grants.replaced",
      "lifecycle.runtime-grants.replaced",
    ]);
  });

  test("the automatic grants of an install and an activation each write once", async () => {
    const base = await loadBundleFixture("minimal");
    const bundle = (version: string, calls: string[]) => ({
      manifest: { ...base.manifest, name: "auto-grants", version },
      files: {
        "hooks.ts": `import type { SwarmExtension } from "swarm-extension";
const extension: SwarmExtension = (api) => {
  api.on("pre.task.create", async (_event, ctx) => {
${calls.map((call) => `    await ${call};`).join("\n")}
    return { action: "continue" };
  });
};
export default extension;
`,
      },
    });
    const installed = await installExtensionWithAssets({
      ...bundle("1.0.0", ['ctx.swarm.db_query({ sql: "SELECT 1" })']),
      grant: { consent: "admin", operations: ["db-query"], actor: "admin-user" },
    });
    expect(installed.autoGranted).toEqual(["db-query"]);
    const id = installed.extension.id;
    const rows = (version: number, hash: string) =>
      getStorage().repos.extensions.listPermissions(id, version, hash);
    expect(
      (await rows(1, installed.extension.contentHash)).map((row) => [
        row.operation,
        row.created_by,
      ]),
    ).toEqual([["db-query", "admin-user"]]);

    const staged = await installExtensionWithAssets(
      bundle("1.1.0", [
        'ctx.swarm.db_query({ sql: "SELECT 1" })',
        'ctx.swarm.config_get({ key: "X" })',
      ]),
    );
    expect(staged.extension).toMatchObject({ version: 2, activeVersion: 1 });
    const activated = await activateVersionWithGrants(id, 2, {
      by: "admin-user",
      grant: { actor: "admin-user", callerMayGrant: () => true },
    });
    expect(activated.autoGranted).toEqual(["db-query", "get-config"]);
    expect(activated.extension.activeVersion).toBe(2);
    expect((await rows(2, staged.extension.contentHash)).map((row) => row.operation)).toEqual([
      "db-query",
      "get-config",
    ]);
    expect(
      (await listExtensionRuns(id))
        .map((run) => run.event)
        .filter((event) => event.startsWith("lifecycle.runtime-grants.")),
    ).toEqual(["lifecycle.runtime-grants.consented", "lifecycle.runtime-grants.consented"]);
  });
});
