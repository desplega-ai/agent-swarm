import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { unlink } from "node:fs/promises";
import {
  claimKv,
  closeDb,
  countKv,
  deleteKv,
  getDbClient,
  getKv,
  incrKv,
  initDb,
  type KvJsonFieldEquals,
  KvTypeCollisionError,
  kvPrefixUpperBound,
  listKv,
  sweepExpiredKv,
  sweepExpiredKvPrefix,
  upsertKv,
} from "../be/db";
import { runMcpOverflowSweep } from "../be/mcp-overflow-sweep";
import { getStorage } from "../be/storage";

const TEST_DB_PATH = "./test-kv-storage.sqlite";

const NS = "task:agent:test-agent";

async function clearDb() {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await unlink(TEST_DB_PATH + suffix);
    } catch {}
  }
}

describe("kv-storage helpers", () => {
  beforeAll(async () => {
    await clearDb();
    initDb(TEST_DB_PATH);
  });

  afterAll(async () => {
    closeDb();
    await clearDb();
  });

  beforeEach(async () => {
    // Tests use distinct keys per case; nothing to wipe between tests.
    await getDbClient().run(`DELETE FROM kv_entries WHERE namespace = ?`, [NS]);
  });

  test("upsertKv + getKv round-trip json values", async () => {
    const entry = await upsertKv({
      namespace: NS,
      key: "obj",
      value: { a: 1, b: ["two", 3] },
      valueType: "json",
    });
    expect(entry.value).toEqual({ a: 1, b: ["two", 3] });
    expect(entry.valueType).toBe("json");

    const read = await getKv(NS, "obj");
    expect(read?.value).toEqual({ a: 1, b: ["two", 3] });
  });

  test("upsertKv overwrites the existing row in place", async () => {
    await upsertKv({ namespace: NS, key: "k", value: "first", valueType: "string" });
    const second = await upsertKv({
      namespace: NS,
      key: "k",
      value: "second",
      valueType: "string",
    });
    expect(second.value).toBe("second");
    expect((await getKv(NS, "k"))?.value).toBe("second");
  });

  test("namespace sweep proactively removes only expired entries", async () => {
    const now = Date.now();
    await upsertKv({
      namespace: NS,
      key: "expired-spill",
      value: "old",
      valueType: "string",
      expiresAt: now - 1,
    });
    await upsertKv({
      namespace: NS,
      key: "live-spill",
      value: "new",
      valueType: "string",
      expiresAt: now + 10_000,
    });

    expect(await sweepExpiredKv(NS, now)).toBe(1);
    expect(await countKv(NS, {})).toBe(1);
    expect((await getKv(NS, "live-spill"))?.value).toBe("new");
  });

  test("the MCP overflow sweep removes expired spills of every agent", async () => {
    const now = Date.now();
    await upsertKv({
      namespace: "mcp:overflow:agent-c",
      key: "expired-c",
      value: "x",
      valueType: "string",
      expiresAt: now - 1,
    });
    await upsertKv({
      namespace: "mcp:overflow:agent-d",
      key: "live-d",
      value: "x",
      valueType: "string",
      expiresAt: now + 10_000,
    });

    expect(await runMcpOverflowSweep(now)).toBeGreaterThanOrEqual(1);
    // Raw read: getKv deletes an expired row itself.
    const expired = await getDbClient().get<{ key: string }>(
      "SELECT key FROM kv_entries WHERE namespace = ? AND key = ?",
      ["mcp:overflow:agent-c", "expired-c"],
    );
    expect(expired).toBeNull();
    expect((await getKv("mcp:overflow:agent-d", "live-d"))?.value).toBe("x");
  });

  test("batched prefix sweep deletes the same rows as one DELETE and yields between batches", async () => {
    const now = Date.now();
    const rows: Array<[string, string, number | null]> = [];
    for (let i = 0; i < 7; i++) rows.push([`mcp:overflow:agent-${i % 3}`, `exp-${i}`, now - i]);
    rows.push(["mcp:overflow", "exp-root", now]); // expires_at == now is expired
    rows.push(["mcp:overflow:agent-0", "live", now + 1]);
    rows.push(["mcp:overflow:agent-0", "no-ttl", null]);
    rows.push(["mcp:overflowX", "exp-prefix-lookalike", now - 1]);
    rows.push(["mcp:overflo_:agent-0", "exp-underscore", now - 1]);
    rows.push(["mcp:other:agent-0", "exp-other", now - 1]);
    for (const [namespace, key, expiresAt] of rows) {
      await upsertKv({ namespace, key, value: key, valueType: "string", expiresAt });
    }

    const keyOf = (r: { namespace: string; key: string }) => `${r.namespace}/${r.key}`;
    // The row set the previous single-statement DELETE removed.
    const expected = (
      await getDbClient().query<{ namespace: string; key: string }>(
        `SELECT namespace, key FROM kv_entries
            WHERE (namespace = ? OR namespace LIKE ? ESCAPE '\\')
              AND expires_at IS NOT NULL
              AND expires_at <= ?`,
        ["mcp:overflow", "mcp:overflow:%", now],
      )
    )
      .map(keyOf)
      .sort();
    expect(expected).toHaveLength(8);
    const before = (
      await getDbClient().query<{ namespace: string; key: string }>(
        "SELECT namespace, key FROM kv_entries",
      )
    ).map(keyOf);

    // Count batch yields only, not the DB client's elapsed-time slice yields.
    const clock = spyOn(performance, "now").mockReturnValue(0);
    const immediate = spyOn(globalThis, "setImmediate");
    let removed: number;
    let yields: number;
    try {
      removed = await sweepExpiredKvPrefix("mcp:overflow", now, 3);
      yields = immediate.mock.calls.length;
    } finally {
      immediate.mockRestore();
      clock.mockRestore();
    }

    const after = new Set(
      (
        await getDbClient().query<{ namespace: string; key: string }>(
          "SELECT namespace, key FROM kv_entries",
        )
      ).map(keyOf),
    );
    const deleted = before.filter((k) => !after.has(k)).sort();
    expect(removed).toBe(8);
    expect(deleted).toEqual(expected);
    // 8 rows in batches of 3: 3 + 3 + 2, a yield between each pair.
    expect(yields).toBe(2);
  });

  test.each([
    [undefined, 50],
    [500, 50],
    [-1, 1],
  ])("prefix sweep bounds each DELETE (requested: %s)", async (batchSize, expectedBatchSize) => {
    const now = Date.now();
    for (let i = 0; i < 101; i++) {
      await upsertKv({
        namespace: "mcp:overflow:batch-cap",
        key: `expired-${i}`,
        value: "expired",
        valueType: "string",
        expiresAt: now,
      });
    }
    const client = getDbClient();
    const originalRun = client.run.bind(client);
    const run = spyOn(client, "run").mockImplementation(async (sql, params) => {
      // Fail before SQLite runs an unlimited DELETE or the sweep loops forever.
      expect(params?.[3]).toBe(expectedBatchSize);
      return originalRun(sql, params);
    });
    let calls: (typeof run.mock.calls)[number][];
    try {
      expect(await sweepExpiredKvPrefix("mcp:overflow:batch-cap", now, batchSize)).toBe(101);
      calls = [...run.mock.calls];
    } finally {
      run.mockRestore();
    }
    expect(calls).toHaveLength(Math.floor(101 / expectedBatchSize) + 1);
  });

  test("deleteKv removes and returns true; second delete returns false", async () => {
    await upsertKv({ namespace: NS, key: "del", value: 1, valueType: "integer" });
    expect(await deleteKv(NS, "del")).toBe(true);
    expect(await deleteKv(NS, "del")).toBe(false);
    expect(await getKv(NS, "del")).toBeNull();
  });

  test("TTL: a read deletes an expired row but preserves a concurrent refresh", async () => {
    const kv = getStorage().repos.kv;
    const entry = { namespace: NS, key: "ttl", valueType: "string" as const };
    await upsertKv({ ...entry, value: "old", expiresAt: Date.now() - 1 });
    const expired = await kv.findEntry(NS, entry.key);
    expect(expired).not.toBeNull();
    expect(await getKv(NS, entry.key)).toBeNull();
    expect(await kv.findEntry(NS, entry.key)).toBeNull();

    for (const expiresAt of [null, Date.now() + 60_000]) {
      await upsertKv({ ...entry, value: "new", expiresAt });
      // Replay a SELECT that read the expired row just before the writer committed.
      const read = spyOn(kv, "findEntry").mockResolvedValueOnce(expired);
      try {
        expect(await getKv(NS, entry.key)).toBeNull();
      } finally {
        read.mockRestore();
      }
      expect((await getKv(NS, entry.key))?.value).toBe("new");
    }
  });

  test("listKv filters expired but does not delete them inline", async () => {
    await upsertKv({
      namespace: NS,
      key: "exp",
      value: "x",
      valueType: "string",
      expiresAt: Date.now() - 1,
    });
    await upsertKv({ namespace: NS, key: "alive", value: "x", valueType: "string" });
    const all = await listKv(NS, { limit: 100, offset: 0 });
    expect(all.map((e) => e.key)).toEqual(["alive"]);
    // The expired row should still exist on disk because listKv doesn't sweep.
    const stillThere = await getDbClient().get<{ key: string }>(
      `SELECT key FROM kv_entries WHERE namespace = ? AND key = ?`,
      [NS, "exp"],
    );
    expect(stillThere?.key).toBe("exp");
  });

  test("listKv prefix is an exact, case-sensitive range on the primary key", async () => {
    for (const key of ["m/row/1", "m/row/2", "M/row/3", "m/rowx", "m/row", "n/row/1", "m/row/é"]) {
      await upsertKv({ namespace: NS, key, value: 1, valueType: "integer" });
    }
    const rows = await listKv(NS, { prefix: "m/row/", limit: 100, offset: 0 });
    expect(rows.map((e) => e.key)).toEqual(["m/row/1", "m/row/2", "m/row/é"]);
    expect(await countKv(NS, { prefix: "m/row/" })).toBe(3);
    expect(kvPrefixUpperBound("m/row/")).toBe("m/row0");
    expect(kvPrefixUpperBound(`a${String.fromCodePoint(0x10ffff)}`)).toBe("b");
    expect(kvPrefixUpperBound(String.fromCodePoint(0xd7ff))).toBe(String.fromCodePoint(0xe000));

    const plan = await getDbClient().query<{ detail: string }>(
      `EXPLAIN QUERY PLAN SELECT key FROM kv_entries
        WHERE namespace = ? AND (expires_at IS NULL OR expires_at > ?) AND key >= ? AND key < ?`,
      [NS, 0, "m/row/", "m/row0"],
    );
    expect(plan.map((row) => row.detail).join(" ")).toContain("key>? AND key<?");
  });

  test("listKv jsonFieldEquals narrows rows in SQL and skips corrupt JSON", async () => {
    await upsertKv({
      namespace: NS,
      key: "r/1",
      value: { run: "a", ok: true, n: 2 },
      valueType: "json",
    });
    await upsertKv({
      namespace: NS,
      key: "r/2",
      value: { run: "b", ok: false, n: 2 },
      valueType: "json",
    });
    await upsertKv({
      namespace: NS,
      key: "r/3",
      value: { run: "a", ok: false, n: 3.5 },
      valueType: "json",
    });
    await getDbClient().run(
      "INSERT INTO kv_entries (namespace, key, value, value_type) VALUES (?, ?, ?, 'json')",
      [NS, "r/4", "{not json"],
    );
    const keys = async (jsonFieldEquals: KvJsonFieldEquals[]) =>
      (await listKv(NS, { prefix: "r/", limit: 100, offset: 0, jsonFieldEquals })).map(
        (e) => e.key,
      );
    expect(await keys([])).toEqual(["r/1", "r/2", "r/3", "r/4"]);
    expect(await keys([{ field: "run", value: "a" }])).toEqual(["r/1", "r/3"]);
    expect(await keys([{ field: "ok", value: true }])).toEqual(["r/1"]);
    // Non-safe-integer numbers are not prefiltered (the caller re-checks).
    expect(await keys([{ field: "n", value: 3.5 }])).toEqual(["r/1", "r/2", "r/3", "r/4"]);
    expect(
      await keys([
        { field: "run", value: "a" },
        { field: "n", value: 2 },
      ]),
    ).toEqual(["r/1"]);
    expect(await keys([{ field: "missing", value: "a" }])).toEqual([]);
  });

  test("incrKv increments existing integer", async () => {
    await incrKv(NS, "counter", 1);
    await incrKv(NS, "counter", 4);
    const entry = await incrKv(NS, "counter", -2);
    expect(entry.value).toBe(3);
  });

  test("incrKv treats expired row as missing", async () => {
    await upsertKv({
      namespace: NS,
      key: "decay",
      value: 100,
      valueType: "integer",
      expiresAt: Date.now() - 1,
    });
    const entry = await incrKv(NS, "decay", 5);
    expect(entry.value).toBe(5);
    expect(entry.expiresAt).toBeNull();
  });

  test("incrKv collides with json valueType (409 surface)", async () => {
    await upsertKv({ namespace: NS, key: "obj", value: { n: 1 }, valueType: "json" });
    let thrown: unknown;
    try {
      await incrKv(NS, "obj", 1);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(KvTypeCollisionError);
    if (thrown instanceof KvTypeCollisionError) {
      expect(thrown.existingType).toBe("json");
    }
  });

  test("claimKv: first caller wins, live entry blocks the rest", async () => {
    const key = `claim-${crypto.randomUUID()}`;
    expect(
      await claimKv({ namespace: NS, key, value: 1, valueType: "integer", expiresAt: null }),
    ).toBe(true);
    expect(
      await claimKv({ namespace: NS, key, value: 1, valueType: "integer", expiresAt: null }),
    ).toBe(false);
  });

  test("claimKv: two concurrent claims produce exactly one winner", async () => {
    // Webhook-dedup shape (markKapsoMessageSeen): a get-then-upsert pair lets
    // both concurrent deliveries win; the single conditional write must not.
    const key = `claim-race-${crypto.randomUUID()}`;
    const results = await Promise.all([
      claimKv({ namespace: NS, key, value: 1, valueType: "integer", expiresAt: null }),
      claimKv({ namespace: NS, key, value: 1, valueType: "integer", expiresAt: null }),
    ]);
    expect(results.filter(Boolean).length).toBe(1);
  });

  test("claimKv: an expired entry can be re-claimed (lazy TTL, mirrors getKv)", async () => {
    const key = `claim-ttl-${crypto.randomUUID()}`;
    expect(
      await claimKv({
        namespace: NS,
        key,
        value: 1,
        valueType: "integer",
        expiresAt: Date.now() - 1000,
      }),
    ).toBe(true);
    expect(
      await claimKv({
        namespace: NS,
        key,
        value: 1,
        valueType: "integer",
        expiresAt: Date.now() + 60_000,
      }),
    ).toBe(true);
    // Now live again — further claims lose.
    expect(
      await claimKv({ namespace: NS, key, value: 1, valueType: "integer", expiresAt: null }),
    ).toBe(false);
  });
});

describe("kv-storage namespaces are isolated", () => {
  beforeAll(async () => {
    await clearDb();
    initDb(TEST_DB_PATH);
  });

  afterAll(async () => {
    closeDb();
    await clearDb();
  });

  test("different namespaces with same key are independent", async () => {
    await upsertKv({ namespace: "task:agent:a", key: "shared", value: "A", valueType: "string" });
    await upsertKv({ namespace: "task:agent:b", key: "shared", value: "B", valueType: "string" });
    expect((await getKv("task:agent:a", "shared"))?.value).toBe("A");
    expect((await getKv("task:agent:b", "shared"))?.value).toBe("B");
  });
});
