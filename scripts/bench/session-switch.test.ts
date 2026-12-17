import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CHILD_PROCESS_TEST_BUDGET_MS, runChild } from "../../src/tests/test-proc";
import { redactCommand, redactConnectionStrings } from "./session-switch";
import {
  assertSafeToSeedFixtures,
  type ExistingDbState,
  isDatabaseEmpty,
  isVerifiedBenchDatabase,
} from "./session-switch-seed";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const BENCH_SCRIPT = resolve(import.meta.dir, "session-switch.ts");
const SEED_SCRIPT = resolve(import.meta.dir, "session-switch-seed.ts");
const INERT_PG_URL = "postgres://appuser:supersecret@db.example.invalid:5432/appdb?sslmode=require";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(dir, { recursive: true });
  tempDirs.push(dir);
  return dir;
}

function writeExecutable(path: string, content: string): void {
  writeFileSync(path, content, { mode: 0o755 });
  chmodSync(path, 0o755);
}

/**
 * Create PATH stubs for `initdb`, `pg_ctl`, `createdb`, and `bun` (seed child).
 * The `bun` stub records argv + selected env vars to `recordPath`, prints a
 * failure line (including any passed URLs so we verify redaction), and exits 1.
 */
function createStubBinDir(recordPath: string): string {
  const binDir = makeTempDir("bench-stubs");
  writeExecutable(
    join(binDir, "initdb"),
    `#!/bin/sh
data_dir=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-D" ]; then
    data_dir="$2"
    shift 2
  else
    shift
  fi
done
mkdir -p "$data_dir"
touch "$data_dir/postgresql.conf"
exit 0
`,
  );
  writeExecutable(join(binDir, "pg_ctl"), "#!/bin/sh\nexit 0\n");
  writeExecutable(join(binDir, "createdb"), "#!/bin/sh\nexit 0\n");
  writeExecutable(
    join(binDir, "bun"),
    `#!/bin/sh
{
  printf 'ARGS=%s\n' "$*"
  printf 'DATABASE_URL=%s\n' "\${DATABASE_URL-__UNSET__}"
  printf 'DATABASE_PATH=%s\n' "\${DATABASE_PATH-__UNSET__}"
  printf 'BENCH_POSTGRES_URL=%s\n' "\${BENCH_POSTGRES_URL-__UNSET__}"
} > "${recordPath}"
echo "stub seed failure url=\${BENCH_POSTGRES_URL:-} args=$*" >&2
exit 1
`,
  );
  return binDir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("scripts/bench/session-switch safety (B7)", () => {
  test(
    "default --backend postgres ignores DATABASE_URL and selects a disposable ephemeral Postgres target",
    async () => {
      const workDir = makeTempDir("bench-pg-default");
      const recordPath = join(workDir, "seed-record.txt");
      const binDir = createStubBinDir(recordPath);
      const env: Record<string, string | undefined> = {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        DATABASE_URL: INERT_PG_URL,
      };

      const res = await runChild([process.execPath, BENCH_SCRIPT, "--backend", "postgres"], {
        cwd: REPO_ROOT,
        env,
      });

      expect(res.exitCode).not.toBe(0);
      expect(existsSync(recordPath)).toBe(true);
      const recorded = readFileSync(recordPath, "utf8");
      // Never select or forward the ambient DATABASE_URL.
      expect(recorded).not.toContain("db.example.invalid");
      expect(recorded).not.toContain("supersecret");
      expect(recorded).toContain("DATABASE_URL=__UNSET__");
      // Must target the disposable ephemeral 127.0.0.1 Postgres instance.
      expect(recorded).toMatch(/postgres:\/\/postgres@127\.0\.0\.1:\d+\/bench/);

      const combined = `${res.stdout}\n${res.stderr}`;
      expect(combined).not.toContain("db.example.invalid");
      expect(combined).not.toContain("supersecret");
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );

  test(
    "explicit --postgres targets that URL but redacts connection strings on seed failure",
    async () => {
      const workDir = makeTempDir("bench-pg-explicit");
      const recordPath = join(workDir, "seed-record.txt");
      const binDir = createStubBinDir(recordPath);
      const env: Record<string, string | undefined> = {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        DATABASE_URL: "postgres://ambient:ambientpass@ambient.example.invalid:5432/ambient",
      };

      const res = await runChild(
        [process.execPath, BENCH_SCRIPT, "--backend", "postgres", "--postgres", INERT_PG_URL],
        { cwd: REPO_ROOT, env },
      );

      expect(res.exitCode).not.toBe(0);
      expect(existsSync(recordPath)).toBe(true);
      const recorded = readFileSync(recordPath, "utf8");
      // Seed child received the explicit URL (not ambient DATABASE_URL).
      expect(recorded).toContain(INERT_PG_URL);
      expect(recorded).not.toContain("ambient.example.invalid");
      expect(recorded).toContain("DATABASE_URL=__UNSET__");

      // Failure diagnostics must NEVER echo the connection string or credentials.
      const combined = `${res.stdout}\n${res.stderr}`;
      expect(combined).not.toContain(INERT_PG_URL);
      expect(combined).not.toContain("supersecret");
      expect(combined).not.toContain("appuser:supersecret");
      expect(combined).not.toContain("db.example.invalid");
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );

  test(
    "default --backend sqlite ignores DATABASE_PATH and DATABASE_URL and uses a disposable temp file",
    async () => {
      const workDir = makeTempDir("bench-sqlite-default");
      const recordPath = join(workDir, "seed-record.txt");
      const binDir = createStubBinDir(recordPath);
      const fakeAppDb = join(workDir, "real-app.sqlite");
      const env: Record<string, string | undefined> = {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        DATABASE_PATH: fakeAppDb,
        DATABASE_URL: INERT_PG_URL,
      };

      const res = await runChild([process.execPath, BENCH_SCRIPT, "--backend", "sqlite"], {
        cwd: REPO_ROOT,
        env,
      });

      expect(res.exitCode).not.toBe(0);
      expect(existsSync(recordPath)).toBe(true);
      const recorded = readFileSync(recordPath, "utf8");
      expect(recorded).not.toContain("real-app.sqlite");
      expect(recorded).not.toContain("db.example.invalid");
      expect(recorded).toContain("DATABASE_URL=__UNSET__");
      expect(recorded).toContain("DATABASE_PATH=__UNSET__");
      expect(recorded).toMatch(/--sqlite \/tmp\/bench-session-switch-sqlite-[^ ]+\/bench\.sqlite/);
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );

  test(
    "session-switch-seed refuses to write fixtures into a nonempty non-bench database (with or without --force)",
    async () => {
      const workDir = makeTempDir("bench-nonempty-sqlite");
      const dbPath = join(workDir, "app.sqlite");
      const manifestPath = join(workDir, "manifest.json");

      // Initialize a real schema and insert one non-bench user + task (fewer than --roots).
      const initRes = await runChild(
        [
          process.execPath,
          "-e",
          `
            import { initDb, getDbClient, closeDatabase } from "${REPO_ROOT}/src/be/db/runtime.ts";
            initDb(${JSON.stringify(dbPath)});
            const db = getDbClient();
            const now = new Date().toISOString();
            await db.run(
              'INSERT INTO users (id, name, email, role, status, "createdAt", "lastUpdatedAt") VALUES (?, ?, ?, ?, ?, ?, ?)',
              ["real-user-1", "Alice", "alice@real.example", "admin", "active", now, now],
            );
            await db.run(
              'INSERT INTO agent_tasks (id, "key", task, title, status, source, "requestedByUserId", "requestedByUserIdInherited", "createdAt", "lastUpdatedAt") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
              ["real-task-1", "shared/task:real-task-1/", "Real production ask", "Real Task", "completed", "ui", "real-user-1", 0, now, now],
            );
            await closeDatabase();
          `,
        ],
        {
          cwd: REPO_ROOT,
          env: { ...process.env, DATABASE_URL: undefined, DATABASE_PATH: undefined },
        },
      );
      expect(initRes.exitCode).toBe(0);

      for (const extraArgs of [[], ["--force"]]) {
        for (const ambientDbUrl of [undefined, INERT_PG_URL]) {
          const seedRes = await runChild(
            [
              process.execPath,
              SEED_SCRIPT,
              "--sqlite",
              dbPath,
              "--roots",
              "24",
              "--manifest",
              manifestPath,
              ...extraArgs,
            ],
            {
              cwd: REPO_ROOT,
              env: { ...process.env, DATABASE_URL: ambientDbUrl, DATABASE_PATH: undefined },
            },
          );
          expect(seedRes.exitCode).not.toBe(0);
          expect(seedRes.stderr).toMatch(/nonempty|non-bench|refus/i);
          expect(existsSync(manifestPath)).toBe(false);
        }
      }

      // Confirm zero benchmark rows were written into the non-bench DB.
      const db = new Database(dbPath, { readonly: true });
      try {
        const users = db.query<{ cnt: number }, []>("SELECT COUNT(*) AS cnt FROM users").get();
        const tasks = db
          .query<{ cnt: number }, []>("SELECT COUNT(*) AS cnt FROM agent_tasks")
          .get();
        const cfg = db.query<{ cnt: number }, []>("SELECT COUNT(*) AS cnt FROM swarm_config").get();
        expect(users?.cnt).toBe(1);
        expect(tasks?.cnt).toBe(1);
        expect(cfg?.cnt).toBe(0);
      } finally {
        db.close();
      }
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );

  test(
    "session-switch-seed seeds an empty disposable SQLite DB with bench marker and reuses it read-only on rerun",
    async () => {
      const workDir = makeTempDir("bench-empty-sqlite");
      const dbPath = join(workDir, "bench.sqlite");
      const manifestPath = join(workDir, "manifest.json");
      const cleanEnv = { ...process.env, DATABASE_URL: INERT_PG_URL, DATABASE_PATH: undefined };

      const first = await runChild(
        [
          process.execPath,
          SEED_SCRIPT,
          "--sqlite",
          dbPath,
          "--roots",
          "24",
          "--manifest",
          manifestPath,
        ],
        { cwd: REPO_ROOT, env: cleanEnv },
      );
      expect(first.exitCode).toBe(0);
      const firstManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      expect(firstManifest.backend).toBe("sqlite");
      expect(firstManifest.counts.sessions).toBe(24);
      expect(firstManifest.reused).toBeUndefined();

      const second = await runChild(
        [
          process.execPath,
          SEED_SCRIPT,
          "--sqlite",
          dbPath,
          "--roots",
          "24",
          "--manifest",
          manifestPath,
        ],
        { cwd: REPO_ROOT, env: cleanEnv },
      );
      expect(second.exitCode).toBe(0);
      const secondManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      expect(secondManifest.reused).toBe(true);
      expect(secondManifest.counts.sessions).toBe(24);
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );

  test("nonempty non-bench DB guard applies identically to both sqlite and postgres backends", () => {
    const empty: ExistingDbState = {
      tasks: 0,
      sessions: 0,
      users: 0,
      agents: 0,
      config: 0,
      workflows: 0,
      schedules: 0,
      hasBenchMarker: false,
      hasBenchOrgName: false,
      benchTargetTasks: 0,
      nonBenchUsers: 0,
      nonBenchAgents: 0,
    };
    expect(isDatabaseEmpty(empty)).toBe(true);
    expect(() => assertSafeToSeedFixtures(empty, "sqlite")).not.toThrow();
    expect(() => assertSafeToSeedFixtures(empty, "postgres")).not.toThrow();

    const verifiedBench: ExistingDbState = {
      ...empty,
      tasks: 100,
      sessions: 24,
      users: 15,
      agents: 5,
      config: 2,
      hasBenchMarker: true,
      hasBenchOrgName: true,
      benchTargetTasks: 24,
    };
    expect(isVerifiedBenchDatabase(verifiedBench)).toBe(true);
    expect(() => assertSafeToSeedFixtures(verifiedBench, "sqlite")).not.toThrow();
    expect(() => assertSafeToSeedFixtures(verifiedBench, "postgres")).not.toThrow();

    const nonBenchVariants: ExistingDbState[] = [
      { ...empty, tasks: 1 },
      { ...empty, users: 1, nonBenchUsers: 1 },
      { ...empty, agents: 1, nonBenchAgents: 1 },
      { ...empty, config: 1 },
      { ...empty, workflows: 1 },
      { ...empty, schedules: 1 },
      { ...verifiedBench, hasBenchMarker: false, nonBenchUsers: 1 },
    ];
    for (const state of nonBenchVariants) {
      expect(() => assertSafeToSeedFixtures(state, "sqlite")).toThrow(/nonempty non-bench sqlite/i);
      expect(() => assertSafeToSeedFixtures(state, "postgres")).toThrow(
        /nonempty non-bench postgres/i,
      );
    }
  });

  test("redaction helpers scrub postgres URLs, --postgres flags, and key=value secrets", () => {
    expect(redactCommand(["bun", "seed.ts", "--postgres", INERT_PG_URL, "--roots", "10000"])).toBe(
      "bun seed.ts --postgres <redacted-postgres-url> --roots 10000",
    );
    expect(redactCommand(["bun", "seed.ts", `--postgres=${INERT_PG_URL}`])).toBe(
      "bun seed.ts --postgres=<redacted-postgres-url>",
    );
    expect(
      redactConnectionStrings(
        `connect failed: ${INERT_PG_URL} postgresql://u:p@h:5432/d password=topsecret`,
      ),
    ).toBe("connect failed: <redacted-postgres-url> <redacted-postgres-url> password=<redacted>");
  });

  test(
    "rejects conflicting backend/target flags and implicit manifest DB targets",
    async () => {
      const workDir = makeTempDir("bench-flags");
      const manifestPath = join(workDir, "manifest.json");
      writeFileSync(manifestPath, JSON.stringify({ backend: "postgres" }));

      const cases: string[][] = [
        ["--backend", "sqlite", "--postgres", INERT_PG_URL],
        ["--backend", "postgres", "--sqlite", join(workDir, "a.sqlite")],
        ["--manifest", manifestPath],
      ];
      for (const argv of cases) {
        const res = await runChild([process.execPath, BENCH_SCRIPT, ...argv], {
          cwd: REPO_ROOT,
          env: { ...process.env, DATABASE_URL: INERT_PG_URL },
        });
        expect(res.exitCode).not.toBe(0);
        expect(`${res.stdout}\n${res.stderr}`).not.toContain("supersecret");
      }
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );

  test(
    "SQLite mode spawned API ignores DATABASE_URL in repoDir/.env (Bun auto-load)",
    async () => {
      const workDir = makeTempDir("bench-sqlite-dotenv");
      const fakeRepo = join(workDir, "repo");
      mkdirSync(join(fakeRepo, "src"), { recursive: true });
      const dbPath = join(workDir, "bench.sqlite");
      const manifestPath = join(workDir, "manifest.json");
      const recordPath = join(workDir, "api-env.json");
      const dotenvPgUrl = "postgres://dotenvuser:dotenvsecret@dotenv.example.invalid:5432/dotenvdb";

      writeFileSync(join(fakeRepo, ".env"), `DATABASE_URL=${dotenvPgUrl}\n`);
      writeFileSync(
        join(fakeRepo, "src/http.ts"),
        `import { writeFileSync } from "node:fs";
import { selectStorageEngine } from ${JSON.stringify(join(REPO_ROOT, "src/be/storage-root.ts"))};
writeFileSync(
  ${JSON.stringify(recordPath)},
  JSON.stringify({
    databaseUrl: process.env.DATABASE_URL ?? null,
    databasePath: process.env.DATABASE_PATH ?? null,
    engine: selectStorageEngine(),
  }),
);
process.exit(1);
`,
      );
      writeFileSync(
        manifestPath,
        JSON.stringify({
          backend: "sqlite",
          counts: { sessions: 24, tasks: 24 },
          targets: [],
        }),
      );

      const env: Record<string, string | undefined> = { ...process.env };
      delete env.DATABASE_URL;
      delete env.DATABASE_PATH;

      const res = await runChild(
        [
          process.execPath,
          BENCH_SCRIPT,
          "--backend",
          "sqlite",
          "--repo-dir",
          fakeRepo,
          "--sqlite",
          dbPath,
          "--manifest",
          manifestPath,
          "--ui-url",
          "http://127.0.0.1:1",
        ],
        { cwd: REPO_ROOT, env },
      );

      expect(res.exitCode).not.toBe(0);
      expect(existsSync(recordPath)).toBe(true);
      const recorded = JSON.parse(readFileSync(recordPath, "utf8")) as {
        databaseUrl: string | null;
        databasePath: string | null;
        engine: string;
      };
      expect(recorded.engine).toBe("sqlite");
      expect(recorded.databasePath).toBe(dbPath);
      expect(recorded.databaseUrl ?? "").not.toContain("dotenv.example.invalid");
      expect(recorded.databaseUrl ?? "").not.toContain("dotenvsecret");
      expect(`${res.stdout}\n${res.stderr}`).not.toContain("dotenvsecret");
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );

  test(
    "session-switch-seed refuses a populated unrelated SQLite file and leaves it untouched (with or without --force)",
    async () => {
      const workDir = makeTempDir("bench-unrelated-sqlite");
      const dbPath = join(workDir, "notes.sqlite");
      const textFilePath = join(workDir, "plain.sqlite");
      const manifestPath = join(workDir, "manifest.json");

      // Populate an unrelated SQLite DB (no agent-swarm schema tables at all).
      const initDbFile = new Database(dbPath, { create: true });
      initDbFile.run("CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)");
      initDbFile.run("INSERT INTO notes (id, body) VALUES (1, 'keep me'), (2, 'unrelated data')");
      initDbFile.close();

      writeFileSync(textFilePath, "not a sqlite database\n");

      for (const extraArgs of [[], ["--force"]]) {
        const res = await runChild(
          [
            process.execPath,
            SEED_SCRIPT,
            "--sqlite",
            dbPath,
            "--roots",
            "24",
            "--manifest",
            manifestPath,
            ...extraArgs,
          ],
          {
            cwd: REPO_ROOT,
            env: { ...process.env, DATABASE_URL: undefined, DATABASE_PATH: undefined },
          },
        );
        expect(res.exitCode).not.toBe(0);
        expect(res.stderr).toMatch(/unrelated|non-bench|refus/i);
        expect(existsSync(manifestPath)).toBe(false);
      }

      // Confirm ZERO agent-swarm migrations or benchmark rows touched the unrelated file.
      const ro = new Database(dbPath, { readonly: true });
      try {
        const tables = ro
          .query<{ name: string }, []>(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
          )
          .all()
          .map((t) => t.name);
        expect(tables).toEqual(["notes"]);
        const notes = ro
          .query<{ id: number; body: string }, []>("SELECT id, body FROM notes ORDER BY id")
          .all();
        expect(notes).toEqual([
          { id: 1, body: "keep me" },
          { id: 2, body: "unrelated data" },
        ]);
      } finally {
        ro.close();
      }

      // Also refuse a non-SQLite file without modifying its bytes.
      const textRes = await runChild(
        [
          process.execPath,
          SEED_SCRIPT,
          "--sqlite",
          textFilePath,
          "--roots",
          "24",
          "--manifest",
          manifestPath,
        ],
        {
          cwd: REPO_ROOT,
          env: { ...process.env, DATABASE_URL: undefined, DATABASE_PATH: undefined },
        },
      );
      expect(textRes.exitCode).not.toBe(0);
      expect(readFileSync(textFilePath, "utf8")).toBe("not a sqlite database\n");
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );
});
