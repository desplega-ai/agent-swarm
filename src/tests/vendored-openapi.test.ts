import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { closeDb, getDbClient, initDb } from "../be/db";
import { runMigrations } from "../be/migrations/runner";
import { refreshScriptConnection, upsertScriptConnection } from "../be/script-connections";
import {
  listVendoredOpenapiEntries,
  readVendoredOpenapiSpec,
  resolveVendoredOpenapiDirectory,
} from "../be/vendored-openapi";
import { resetIntegrationsCatalogCacheForTesting } from "../http/script-connections";

const TEST_DB_PATH = "./test-vendored-openapi.sqlite";
const originalFetch = globalThis.fetch;

function removeDbFiles(file: string): void {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      unlinkSync(file + suffix);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

beforeAll(async () => {
  removeDbFiles(TEST_DB_PATH);
  initDb(TEST_DB_PATH);
});

afterEach(async () => {
  globalThis.fetch = originalFetch;
  resetIntegrationsCatalogCacheForTesting();
  await getDbClient().run("DELETE FROM script_connections");
});

afterAll(() => {
  closeDb();
  removeDbFiles(TEST_DB_PATH);
});

describe("vendored OpenAPI", () => {
  test("vendored connections read from disk and refresh without network", async () => {
    globalThis.fetch = (() => {
      throw new Error("vendored refresh must not use the network");
    }) as typeof fetch;
    const connection = await upsertScriptConnection({
      slug: "blessedGithub",
      kind: "openapi",
      openapiSpecSourceKind: "vendored",
      openapiSpecSource: "github",
    });
    expect(connection.openapiSpecSourceKind).toBe("vendored");
    expect(connection.openapiSpecSource).toBe("github");
    expect(connection.baseUrl).toBe("https://api.github.com");
    expect(connection.generatedTypes).toContain("issuesCreate");
    expect(connection.generatedTypes).toMatch(/"full_name"|"html_url"/);

    const refreshed = await refreshScriptConnection(connection.id);
    expect(refreshed?.generationError).toBeNull();
    expect(refreshed?.version).toBe(connection.version + 1);

    const microsoftGraph = await upsertScriptConnection({
      slug: "microsoftGraph",
      kind: "openapi",
      openapiSpecSourceKind: "vendored",
      openapiSpecSource: "microsoft-graph",
    });
    expect(microsoftGraph.baseUrl).toBe("https://graph.microsoft.com/v1.0");
    expect(microsoftGraph.generationError).toBeNull();
    expect(microsoftGraph.generatedTypes).toContain("sendChannelMessage");
    expect(microsoftGraph.generatedTypes).toContain('"team-id"');
  });

  test("resolves vendored specs from the module location when cwd is unrelated (npm-package install)", () => {
    // Simulate the published-package case: the operator runs from an unrelated
    // cwd and there is no /app. Only the module-relative candidate
    // (../../vendored-openapi from src/be) can resolve — proving the specs are
    // found without depending on process.cwd() or the Docker /app fallback.
    const originalCwd = process.cwd();
    const savedEnv = process.env.VENDORED_OPENAPI_DIR;
    delete process.env.VENDORED_OPENAPI_DIR;
    const scratch = mkdtempSync(path.join(tmpdir(), "vendored-cwd-"));
    try {
      process.chdir(scratch);
      const directory = resolveVendoredOpenapiDirectory();
      expect(directory).not.toBeNull();
      expect(listVendoredOpenapiEntries().length).toBeGreaterThan(0);
      expect(readVendoredOpenapiSpec("github").entry.slug).toBe("github");
    } finally {
      process.chdir(originalCwd);
      if (savedEnv === undefined) delete process.env.VENDORED_OPENAPI_DIR;
      else process.env.VENDORED_OPENAPI_DIR = savedEnv;
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("migration 117 preserves rows while widening the source-kind check", () => {
    // This checks schema and row preservation within one connection.
    // Avoid disk synchronization for every migration in this isolated fixture.
    const database = new Database(":memory:");
    try {
      database.run(`
        CREATE TABLE _migrations (
          version INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          applied_at TEXT NOT NULL,
          checksum TEXT NOT NULL
        )
      `);
      const migration117 = readFileSync("src/be/migrations/117_unified_oauth.sql", "utf-8");
      database
        .prepare(
          "INSERT INTO _migrations (version, name, applied_at, checksum) VALUES (?, ?, ?, ?)",
        )
        .run(
          117,
          "117_unified_oauth",
          new Date().toISOString(),
          new Bun.CryptoHasher("sha256").update(migration117).digest("hex"),
        );
      // 213 rebuilds script_connections with post-117 columns, so it must wait for 117 too.
      const migration213 = readFileSync(
        "src/be/migrations/213_script_connections_sql.sql",
        "utf-8",
      );
      database
        .prepare(
          "INSERT INTO _migrations (version, name, applied_at, checksum) VALUES (?, ?, ?, ?)",
        )
        .run(
          213,
          "213_script_connections_sql",
          new Date().toISOString(),
          new Bun.CryptoHasher("sha256").update(migration213).digest("hex"),
        );
      // 319 indexes the oauth tables that 117 creates, so it must wait for 117 too.
      const migration319 = readFileSync("src/be/migrations/319_user_fk_indexes.sql", "utf-8");
      database
        .prepare(
          "INSERT INTO _migrations (version, name, applied_at, checksum) VALUES (?, ?, ?, ?)",
        )
        .run(
          319,
          "319_user_fk_indexes",
          new Date().toISOString(),
          new Bun.CryptoHasher("sha256").update(migration319).digest("hex"),
        );
      runMigrations(database);
      database
        .query(
          "INSERT INTO script_connections (id, slug, kind, openapi_spec_json) VALUES (?, ?, ?, ?)",
        )
        .run("legacy-row", "legacy", "openapi", "{}");
      database.run("DELETE FROM _migrations WHERE version IN (117, 213, 319)");
      runMigrations(database);
      expect(
        database.query<{ id: string }, []>("SELECT id FROM script_connections").get()?.id,
      ).toBe("legacy-row");
      database
        .query("UPDATE script_connections SET openapi_spec_source_kind = ? WHERE id = ?")
        .run("vendored", "legacy-row");
    } finally {
      database.close();
    }
  });
});
