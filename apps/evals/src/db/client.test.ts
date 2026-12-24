import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import {
  existsSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as libsql from "@libsql/client";
import { getDb, initDb, resetDbForTests } from "./client.ts";

const ENV_KEYS = [
  "EVALS_DB_SYNC_URL",
  "EVALS_DB_AUTH_TOKEN",
  "EVALS_DB_PATH",
  "EVALS_DB_REPLICA_PATH",
] as const;

// Snapshot the real env (evals/.env is auto-loaded by Bun) so tests can
// freely mutate and we always restore. Values are never logged or asserted.
const saved: Record<string, string | undefined> = {};
for (const k of ENV_KEYS) saved[k] = process.env[k];

function clearDbEnv(): void {
  for (const k of ENV_KEYS) delete process.env[k];
}

function restoreDbEnv(): void {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
}

beforeEach(() => {
  resetDbForTests();
  clearDbEnv();
});

afterEach(() => {
  resetDbForTests();
  restoreDbEnv();
});

afterAll(() => {
  resetDbForTests();
  restoreDbEnv();
});

describe("getDb env resolution", () => {
  test("no env → clear error naming all config vars (never a silent default DB)", () => {
    expect(() => getDb()).toThrow(/EVALS_DB_SYNC_URL/);
    expect(() => getDb()).toThrow(/EVALS_DB_AUTH_TOKEN/);
    expect(() => getDb()).toThrow(/EVALS_DB_PATH/);
  });

  test("EVALS_DB_SYNC_URL without EVALS_DB_AUTH_TOKEN → fail fast", () => {
    process.env.EVALS_DB_SYNC_URL = "libsql://example.invalid";
    expect(() => getDb()).toThrow("EVALS_DB_SYNC_URL is set but EVALS_DB_AUTH_TOKEN is missing");
  });

  test("sync URL takes precedence over EVALS_DB_PATH (missing token still fails)", () => {
    process.env.EVALS_DB_SYNC_URL = "libsql://example.invalid";
    process.env.EVALS_DB_PATH = ":memory:";
    expect(() => getDb()).toThrow(/EVALS_DB_AUTH_TOKEN is missing/);
  });

  test("EVALS_DB_PATH escape hatch opens a plain local client", async () => {
    process.env.EVALS_DB_PATH = ":memory:";
    const db = getDb();
    const res = await db.execute("SELECT 1 AS one");
    expect(res.rows[0]?.one).toBe(1);
  });

  test("replica mode opens evals-replica.db, never the frozen evals.db backup", () => {
    process.env.EVALS_DB_SYNC_URL = "libsql://example.invalid";
    process.env.EVALS_DB_AUTH_TOKEN = "token";
    // Stub createClient so no file is opened and no sync is attempted.
    const create = spyOn(libsql, "createClient").mockReturnValue({ close() {} } as libsql.Client);
    try {
      getDb();
      const url = create.mock.calls[0]?.[0].url ?? "";
      expect(url).toEndWith("/evals/evals-replica.db");
      expect(url).not.toContain("evals.db");
    } finally {
      create.mockRestore();
    }
  });

  test("EVALS_DB_REPLICA_PATH moves the replica and creates its directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "evals-replica-"));
    process.env.EVALS_DB_SYNC_URL = "libsql://example.invalid";
    process.env.EVALS_DB_AUTH_TOKEN = "token";
    process.env.EVALS_DB_REPLICA_PATH = join(dir, "data", "replica.db");
    const create = spyOn(libsql, "createClient").mockReturnValue({ close() {} } as libsql.Client);
    try {
      getDb();
      expect(create.mock.calls[0]?.[0].url).toBe(`file:${dir}/data/replica.db`);
      expect(existsSync(join(dir, "data"))).toBe(true);
    } finally {
      create.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// Real client against a fake primary, so a client upgrade that rewords the
// errors initDb matches on fails here.
describe("initDb with an existing replica", () => {
  let primary: Worker;
  let primaryUrl: string;
  let dir: string;
  let path: string;

  const reply = () =>
    new Promise<unknown>((resolve) => {
      primary.onmessage = (event) => resolve(event.data);
    });
  const failWith = (failure: { path?: string; status?: number }) => {
    const ready = reply();
    primary.postMessage(failure);
    return ready;
  };
  const inode = () => statSync(path).ino;

  beforeAll(async () => {
    primary = new Worker(new URL("./fake-turso-primary.ts", import.meta.url).href);
    primaryUrl = `http://127.0.0.1:${await reply()}`;
  });
  afterAll(() => primary.terminate());

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "evals-replica-"));
    path = join(dir, "replica.db");
    process.env.EVALS_DB_SYNC_URL = primaryUrl;
    process.env.EVALS_DB_AUTH_TOKEN = "token";
    process.env.EVALS_DB_REPLICA_PATH = path;
    await failWith({});
    await initDb();
    resetDbForTests();
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  async function expectRebuilt(): Promise<void> {
    const before = inode();
    linkSync(path, `${path}.before`); // keeps the old inode from being reused
    const db = await initDb();
    expect(inode()).not.toBe(before);
    expect((await db.execute("SELECT x FROM marker")).rows[0]?.x).toBe("from-primary");
  }

  test("a healthy replica is reused", async () => {
    const before = inode();
    await initDb();
    expect(inode()).toBe(before);
  });

  test.each<[string, () => void]>([
    ["metadata missing (killed during the first download)", () => rmSync(`${path}-info`)],
    ["metadata unreadable", () => writeFileSync(`${path}-info`, "")],
    [
      "metadata hash mismatch",
      () => {
        const info = JSON.parse(readFileSync(`${path}-info`, "utf8"));
        writeFileSync(`${path}-info`, JSON.stringify({ ...info, hash: 1 }));
      },
    ],
    [
      "database unreadable",
      () => {
        rmSync(`${path}-wal`);
        rmSync(`${path}-shm`);
        writeFileSync(path, "x".repeat(8192));
      },
    ],
  ])("damaged replica is downloaded again: %s", async (_name, damage) => {
    damage();
    await expectRebuilt();
  });

  test("a WAL conflict during sync downloads the replica again", async () => {
    const create = spyOn(libsql, "createClient").mockReturnValueOnce({
      sync: () => Promise.reject(new Error("WalConflict")),
      close() {},
    } as unknown as libsql.Client);
    try {
      await expectRebuilt();
      expect(create).toHaveBeenCalledTimes(2);
    } finally {
      create.mockRestore();
    }
  });

  test.each([
    ["401 on open", { path: "/info", status: 401 }],
    // The client answers these two with "please delete the database".
    ["403 on open", { path: "/info", status: 403 }],
    ["503 on open", { path: "/info", status: 503 }],
    ["500 on sync", { path: "/sync/", status: 500 }],
    ["403 on sync", { path: "/sync/", status: 403 }],
  ])("the replica survives a remote failure: %s", async (_name, failure) => {
    const before = inode();
    await failWith(failure);
    await expect(initDb()).rejects.toThrow();
    expect(inode()).toBe(before);
    expect(existsSync(`${path}-info`)).toBe(true);
  });

  test("the replica survives an unreachable primary", async () => {
    const before = inode();
    process.env.EVALS_DB_SYNC_URL = "http://127.0.0.1:1";
    await expect(initDb()).rejects.toThrow();
    expect(inode()).toBe(before);
    expect(existsSync(`${path}-info`)).toBe(true);
  });
});

describe("initDb on a local client", () => {
  test("a damaged EVALS_DB_PATH file is an error, not a reason to delete files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "evals-local-"));
    const files = [join(dir, "evals.db"), join(dir, "replica.db")] as const;
    for (const file of files) writeFileSync(file, "x".repeat(8192));
    [process.env.EVALS_DB_PATH, process.env.EVALS_DB_REPLICA_PATH] = files;
    try {
      await expect(initDb()).rejects.toThrow();
      for (const file of files) expect(existsSync(file)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("applies schema + column migrations idempotently", async () => {
    process.env.EVALS_DB_PATH = ":memory:";
    const db = await initDb();
    // Schema tables exist.
    await db.execute(
      "INSERT INTO eval_runs (id, scenario_ids, config_ids) VALUES ('r1', '[]', '[]')",
    );
    // Migrated column (judge_model) exists.
    await db.execute("UPDATE eval_runs SET judge_model = 'x' WHERE id = 'r1'");
    const row = (await db.execute("SELECT judge_model FROM eval_runs WHERE id = 'r1'")).rows[0];
    expect(row?.judge_model).toBe("x");
    // v8.0 OutcomeSpec v2 columns (judgments.dimension/weight) exist + round-trip.
    await db.execute(
      `INSERT INTO attempts (id, run_id, scenario_id, config_id, attempt_index)
       VALUES ('a1', 'r1', 's1', 'c1', 0)`,
    );
    await db.execute(
      `INSERT INTO judgments (id, attempt_id, kind, name, pass, dimension, weight)
       VALUES ('j-dim', 'a1', 'llm', 'correctness', 1, 'correctness', 2.5)`,
    );
    const dimRow = (await db.execute("SELECT dimension, weight FROM judgments WHERE id = 'j-dim'"))
      .rows[0];
    expect(dimRow?.dimension).toBe("correctness");
    expect(dimRow?.weight).toBe(2.5);
    // Gate / pre-v2 row shape: omitting both columns reads back NULL on both.
    await db.execute(
      "INSERT INTO judgments (id, attempt_id, kind, name, pass) VALUES ('j-gate', 'a1', 'deterministic', 'tasks-completed', 1)",
    );
    const gateRow = (
      await db.execute("SELECT dimension, weight FROM judgments WHERE id = 'j-gate'")
    ).rows[0];
    expect(gateRow?.dimension).toBeNull();
    expect(gateRow?.weight).toBeNull();
    // Second init is a no-op (CREATE IF NOT EXISTS + tolerated ALTERs).
    await initDb();
    const count = (await db.execute("SELECT COUNT(*) AS n FROM eval_runs")).rows[0];
    expect(count?.n).toBe(1);
    // Columns remain usable after the second init (idempotent ALTERs).
    const stillThere = (
      await db.execute("SELECT dimension, weight FROM judgments WHERE id = 'j-dim'")
    ).rows[0];
    expect(stillThere?.dimension).toBe("correctness");
    expect(stillThere?.weight).toBe(2.5);
  });
});

// Real Turso embedded-replica connectivity. Network + real credentials, so it
// is opt-in (EVALS_DB_REPLICA_TEST=1) on top of the env being present — plain
// `bun test src/` stays hermetic even with evals/.env auto-loaded.
const replicaEnvReady =
  process.env.EVALS_DB_REPLICA_TEST === "1" &&
  !!saved.EVALS_DB_SYNC_URL &&
  !!saved.EVALS_DB_AUTH_TOKEN;

describe.skipIf(!replicaEnvReady)("embedded replica (opt-in, real Turso)", () => {
  test(
    "initDb syncs, asserts WAL, and sees historical data",
    async () => {
      restoreDbEnv();
      delete process.env.EVALS_DB_PATH;
      resetDbForTests();
      const db = await initDb();
      const mode = (await db.execute("PRAGMA journal_mode")).rows[0];
      expect(String(mode?.journal_mode)).toBe("wal");
      const attempts = (await db.execute("SELECT COUNT(*) AS n FROM attempts")).rows[0];
      expect(Number(attempts?.n)).toBeGreaterThanOrEqual(102);
    },
    // First bootstrap pulls the full remote DB (transcript artifacts are
    // multi-MB) — well beyond bun's 5 s default.
    { timeout: 180_000 },
  );
});
