import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { closeDb, initDb } from "../be/db";
import { invalidateScriptConnectionCatalog } from "../be/script-connection-catalog";
import {
  getScriptApiConnectionDescriptors,
  getScriptMcpConnectionDescriptors,
  loadScriptConnectionCatalog,
  setScriptConnectionEnabled,
  upsertScriptConnection,
} from "../be/script-connections";
import { getStorage } from "../be/storage";

const TEST_DB_PATH = "./test-script-connection-catalog-cache.sqlite";

async function removeDbFiles() {
  for (const suffix of ["", "-wal", "-shm"]) {
    await unlink(`${TEST_DB_PATH}${suffix}`).catch(() => {});
  }
}

beforeAll(async () => {
  await removeDbFiles();
  closeDb();
  initDb(TEST_DB_PATH);
});

afterAll(async () => {
  closeDb();
  await removeDbFiles();
});

test("the cached catalog keeps compact JSON and isolates scopes and mutations per run", async () => {
  const operation = {
    name: "create",
    method: "POST",
    path: "/objects",
    hasBody: true,
    parameters: [{ name: "name", in: "header", required: true }],
  };
  const row = {
    slug: "scoped",
    kind: "openapi",
    scope: "agent",
    scope_id: "owner",
    enabled: 1,
    generated_runtime_json: JSON.stringify({
      slug: "scoped",
      baseUrl: "https://catalog.vendor.test",
      credential: null,
      operations: [{ ...operation, responseSchema: { type: "object" } }],
    }),
  };
  let schemaReads = 0;
  const list = spyOn(getStorage().repos.scripts, "listConnectionCatalog").mockResolvedValue([
    {
      ...row,
      get generated_runtime_json() {
        schemaReads++;
        return row.generated_runtime_json;
      },
    },
    { ...row, slug: "broken", generated_runtime_json: "{" },
    { ...row, slug: "disabled", enabled: 0 },
  ]);
  invalidateScriptConnectionCatalog();
  try {
    const catalog = await loadScriptConnectionCatalog();
    expect(await getScriptApiConnectionDescriptors({ agentId: "other" })).toEqual([]);
    await getScriptMcpConnectionDescriptors({ agentId: "owner" });
    expect(schemaReads).toBe(0);
    const [first] = await getScriptApiConnectionDescriptors({ agentId: "owner" });
    if (!first || !("operations" in first)) throw new Error("Missing OpenAPI descriptor");
    expect(JSON.parse(catalog[0]!.generatedRuntimeJson!).operations).toEqual([operation]);
    first.operations[0]!.parameters[0]!.name = "changed";
    const again = await getScriptApiConnectionDescriptors({ agentId: "owner" });
    expect(again).toEqual([expect.objectContaining({ operations: [operation] })]);
    expect(schemaReads).toBe(1);
    expect(list).toHaveBeenCalledTimes(1);
  } finally {
    list.mockRestore();
    invalidateScriptConnectionCatalog();
  }
});

test("script runs share one cached connection catalog until a connection write", async () => {
  const connection = await upsertScriptConnection({
    slug: "catalogCache",
    kind: "graphql",
    baseUrl: "https://catalog.vendor.test/graphql",
    allowedHosts: ["catalog.vendor.test"],
  });
  // The run endpoints load the catalog once and pass it to both loaders.
  const loadForRun = async () => {
    const catalog = await loadScriptConnectionCatalog();
    const api = await getScriptApiConnectionDescriptors({}, catalog);
    await getScriptMcpConnectionDescriptors({}, catalog);
    return api.map((descriptor) => descriptor.slug);
  };
  const listConnections = spyOn(getStorage().repos.scripts, "listConnectionCatalog");
  try {
    const [first, second] = await Promise.all([loadForRun(), loadForRun()]);
    expect(await loadForRun()).toEqual(first);
    expect(first).toContain("catalogCache");
    expect(second).toEqual(first);
    // The upsert above dropped the cache, so this one query is the positive control.
    expect(listConnections).toHaveBeenCalledTimes(1);

    await setScriptConnectionEnabled(connection.id, false);
    expect(await loadForRun()).not.toContain("catalogCache");
    expect(listConnections).toHaveBeenCalledTimes(2);
  } finally {
    listConnections.mockRestore();
  }
});
