import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { closeDb, getDbClient, initDb } from "../be/db";
import {
  deleteScript,
  getScript,
  getScriptVersion,
  insertScript,
  upsertScriptByName,
} from "../be/scripts/db";
import { setScriptEmbeddingProviderForTests } from "../be/scripts/embeddings";

const TEST_DB_PATH = "./test-scripts-db.sqlite";

const noOpEmbeddingProvider = {
  name: "test/noop-script-embedding",
  dimensions: 1,
  async embed() {
    return null;
  },
  async embedBatch(texts: string[]) {
    return texts.map(() => null);
  },
};

const signatureJson = JSON.stringify({
  args: { type: "object", properties: { value: { type: "number" } } },
  result: { type: "object", properties: { doubled: { type: "number" } } },
});

async function clearDb() {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await unlink(TEST_DB_PATH + suffix);
    } catch {}
  }
}

function source(multiplier: number) {
  return `export default function run(args: { value: number }) { return { doubled: args.value * ${multiplier} }; }`;
}

describe("scripts DB helpers", () => {
  beforeAll(async () => {
    await clearDb();
    initDb(TEST_DB_PATH);
    setScriptEmbeddingProviderForTests(noOpEmbeddingProvider);
  });

  afterAll(async () => {
    setScriptEmbeddingProviderForTests(null);
    closeDb();
    await clearDb();
  });

  beforeEach(async () => {
    await getDbClient().run("DELETE FROM scripts");
  });

  test("upsertScriptByName deduplicates matching content without bumping version", async () => {
    const first = await upsertScriptByName({
      name: "same",
      scope: "global",
      source: source(2),
      description: "First description",
      intent: "First intent",
      signatureJson,
      agentId: "lead-1",
    });

    const second = await upsertScriptByName({
      name: "same",
      scope: "global",
      source: source(2),
      description: "Changed metadata should update without version bump",
      intent: "Changed intent",
      signatureJson,
      agentId: "lead-1",
    });

    expect(first.isNew).toBe(true);
    expect(second.isNew).toBe(false);
    expect(second.contentDeduped).toBe(true);
    expect(second.script.id).toBe(first.script.id);
    expect(second.script.version).toBe(1);
    expect(second.script.description).toBe("Changed metadata should update without version bump");
    expect(
      (
        await getDbClient().get<{ count: number }>(
          "SELECT COUNT(*) as count FROM script_versions WHERE scriptId = ?",
          [first.script.id],
        )
      )?.count,
    ).toBe(1);
  });

  test("upsertScriptByName bumps version and writes history on source change", async () => {
    const first = await upsertScriptByName({
      name: "mutating",
      scope: "agent",
      scopeId: "agent-1",
      source: source(2),
      description: "v1",
      intent: "Initial version",
      signatureJson,
      agentId: "agent-1",
    });

    const second = await upsertScriptByName({
      name: "mutating",
      scope: "agent",
      scopeId: "agent-1",
      source: source(3),
      description: "v2",
      intent: "Updated multiplier",
      signatureJson,
      agentId: "agent-2",
      changeReason: "Use triple",
      typeChecked: true,
    });

    expect(second.isNew).toBe(false);
    expect(second.contentDeduped).toBe(false);
    expect(second.script.id).toBe(first.script.id);
    expect(second.script.version).toBe(2);
    expect(second.script.typeChecked).toBe(true);

    const v1 = await getScriptVersion({ scriptId: first.script.id, version: 1 });
    const v2 = await getScriptVersion({ scriptId: first.script.id, version: 2 });
    expect(v1?.source).toBe(source(2));
    expect(v2?.source).toBe(source(3));
    expect(v2?.changeReason).toBe("Use triple");
    expect(
      (
        await getScriptVersion({
          scriptId: first.script.id,
          contentHash: second.script.contentHash,
        })
      )?.version,
    ).toBe(2);
  });

  test("scope uniqueness treats global null scopeId as one scope and isolates agent scopes", async () => {
    await insertScript({
      name: "shared-name",
      scope: "global",
      source: source(2),
      description: "Global",
      intent: "Global script",
      signatureJson,
    });

    await expect(
      insertScript({
        name: "shared-name",
        scope: "global",
        source: source(3),
        description: "Duplicate global",
        intent: "Should fail",
        signatureJson,
      }),
    ).rejects.toThrow();

    const agentOne = await insertScript({
      name: "shared-name",
      scope: "agent",
      scopeId: "agent-1",
      source: source(2),
      description: "Agent one",
      intent: "Agent script",
      signatureJson,
    });
    const agentTwo = await insertScript({
      name: "shared-name",
      scope: "agent",
      scopeId: "agent-2",
      source: source(2),
      description: "Agent two",
      intent: "Agent script",
      signatureJson,
    });

    expect(agentOne.id).not.toBe(agentTwo.id);
    await expect(
      insertScript({
        name: "missing-scope",
        scope: "agent",
        source: source(2),
        description: "No scopeId",
        intent: "Should fail",
        signatureJson,
      }),
    ).rejects.toThrow("scopeId is required");
  });

  test("deleteScript cascades script_versions", async () => {
    const result = await upsertScriptByName({
      name: "delete-me",
      scope: "global",
      source: source(2),
      description: "Delete me",
      intent: "Cascade check",
      signatureJson,
    });
    await upsertScriptByName({
      name: "delete-me",
      scope: "global",
      source: source(4),
      description: "Delete me v2",
      intent: "Cascade check",
      signatureJson,
    });

    expect(await deleteScript({ name: "delete-me", scope: "global" })).toBe(true);
    expect(await deleteScript({ name: "delete-me", scope: "global" })).toBe(false);
    expect(await getScript({ name: "delete-me", scope: "global" })).toBeNull();
    expect(
      (
        await getDbClient().get<{ count: number }>(
          "SELECT COUNT(*) as count FROM script_versions WHERE scriptId = ?",
          [result.script.id],
        )
      )?.count,
    ).toBe(0);
  });
});
