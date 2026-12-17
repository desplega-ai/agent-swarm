import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CHILD_PROCESS_TEST_BUDGET_MS, runChild } from "../../src/tests/test-proc";
import {
  findPostgresBinDir,
  redactCommand,
  redactConnectionStrings,
  startEphemeralPostgres,
} from "./session-switch";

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
    "rejects every flag that would point the bench at an existing database, before seeding",
    async () => {
      const workDir = makeTempDir("bench-reuse-flags");
      const recordPath = join(workDir, "seed-record.txt");
      const binDir = createStubBinDir(recordPath);
      const existing = join(workDir, "existing.sqlite");
      writeFileSync(existing, "existing bytes\n");
      const manifestPath = join(workDir, "manifest.json");
      writeFileSync(manifestPath, JSON.stringify({ backend: "sqlite" }));

      const cases: string[][] = [
        ["--backend", "sqlite", "--sqlite", existing],
        ["--backend", "postgres", "--postgres", INERT_PG_URL],
        ["--manifest", manifestPath],
        ["--api-url", "http://127.0.0.1:1"],
      ];
      for (const argv of cases) {
        const res = await runChild([process.execPath, BENCH_SCRIPT, ...argv], {
          cwd: REPO_ROOT,
          env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` },
        });
        expect(res.exitCode).not.toBe(0);
        expect(`${res.stdout}\n${res.stderr}`).not.toContain("supersecret");
      }
      // No seed child ever started, and the existing file kept its bytes.
      expect(existsSync(recordPath)).toBe(false);
      expect(readFileSync(existing, "utf8")).toBe("existing bytes\n");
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
    "session-switch-seed refuses to write fixtures into a nonempty agent-swarm database",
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
          ],
          {
            cwd: REPO_ROOT,
            env: { ...process.env, DATABASE_URL: ambientDbUrl, DATABASE_PATH: undefined },
          },
        );
        expect(seedRes.exitCode).not.toBe(0);
        expect(seedRes.stderr).toMatch(/refusing to seed .*not empty/i);
        expect(existsSync(manifestPath)).toBe(false);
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
    "session-switch-seed seeds a new SQLite file once and refuses to reuse or migrate it on rerun",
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
      rmSync(manifestPath);
      const snapshot = () => {
        const db = new Database(dbPath, { readonly: true });
        try {
          return db
            .query<{ migrations: number; sessions: number }, []>(
              "SELECT (SELECT COUNT(*) FROM _migrations) AS migrations, (SELECT COUNT(*) FROM session_summaries) AS sessions",
            )
            .get();
        } finally {
          db.close();
        }
      };
      const before = snapshot();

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
      expect(second.exitCode).not.toBe(0);
      expect(second.stderr).toMatch(/refusing to seed .*not empty/i);
      expect(existsSync(manifestPath)).toBe(false);
      expect(snapshot()).toEqual(before);
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );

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
    "SQLite mode spawned API ignores DATABASE_URL in repoDir/.env (Bun auto-load)",
    async () => {
      const workDir = makeTempDir("bench-sqlite-dotenv");
      const fakeRepo = join(workDir, "repo");
      mkdirSync(join(fakeRepo, "src"), { recursive: true });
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
          "--roots",
          "24",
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
      expect(recorded.databasePath).toMatch(
        /^\/tmp\/bench-session-switch-sqlite-[^/]+\/bench\.sqlite$/,
      );
      expect(recorded.databaseUrl ?? "").not.toContain("dotenv.example.invalid");
      expect(recorded.databaseUrl ?? "").not.toContain("dotenvsecret");
      expect(`${res.stdout}\n${res.stderr}`).not.toContain("dotenvsecret");
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );

  test(
    "session-switch-seed refuses a populated unrelated SQLite file and leaves it untouched",
    async () => {
      const workDir = makeTempDir("bench-unrelated-sqlite");
      const dbPath = join(workDir, "notes.sqlite");
      const textFilePath = join(workDir, "plain.sqlite");
      const manifestPath = join(workDir, "manifest.json");

      // Populate an unrelated SQLite DB (no agent-swarm schema tables at all).
      const initDbFile = new Database(dbPath, { create: true });
      initDbFile.run("CREATE TABLE SQLiteNotes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)");
      initDbFile.run(
        "INSERT INTO SQLiteNotes (id, body) VALUES (1, 'keep me'), (2, 'unrelated data')",
      );
      initDbFile.close();

      writeFileSync(textFilePath, "not a sqlite database\n");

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
        ],
        {
          cwd: REPO_ROOT,
          env: { ...process.env, DATABASE_URL: undefined, DATABASE_PATH: undefined },
        },
      );
      expect(res.exitCode).not.toBe(0);
      expect(res.stderr).toMatch(/refusing to seed .*not empty/i);
      expect(existsSync(manifestPath)).toBe(false);

      // Confirm ZERO agent-swarm migrations or benchmark rows touched the unrelated file.
      const ro = new Database(dbPath, { readonly: true });
      try {
        const tables = ro
          .query<{ name: string }, []>(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB 'sqlite_*' ORDER BY name",
          )
          .all()
          .map((t) => t.name);
        expect(tables).toEqual(["SQLiteNotes"]);
        const notes = ro
          .query<{ id: number; body: string }, []>("SELECT id, body FROM SQLiteNotes ORDER BY id")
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

  test.skipIf(!findPostgresBinDir())(
    "session-switch-seed refuses a Postgres database that already has a table, before migrating it",
    async () => {
      const workDir = makeTempDir("bench-nonempty-pg");
      const pg = await startEphemeralPostgres(workDir);
      const psql = join(findPostgresBinDir()!, "psql");
      const tables = async () => {
        const res = await runChild(
          [
            psql,
            pg.url,
            "-At",
            "-c",
            "SELECT string_agg(table_name, ',' ORDER BY table_name) FROM information_schema.tables WHERE table_schema = 'public'",
          ],
          { cwd: REPO_ROOT },
        );
        return res.stdout.trim();
      };
      try {
        await runChild([psql, pg.url, "-c", "CREATE TABLE notes (id int)"], { cwd: REPO_ROOT });
        expect(await tables()).toBe("notes");
        const manifestPath = join(workDir, "manifest.json");
        const res = await runChild(
          [
            process.execPath,
            SEED_SCRIPT,
            "--postgres-env",
            "--roots",
            "24",
            "--manifest",
            manifestPath,
          ],
          {
            cwd: REPO_ROOT,
            env: { ...process.env, DATABASE_URL: undefined, BENCH_POSTGRES_URL: pg.url },
          },
        );
        expect(res.exitCode).not.toBe(0);
        expect(res.stderr).toMatch(/refusing to seed the postgres target/i);
        expect(existsSync(manifestPath)).toBe(false);
        expect(await tables()).toBe("notes");
      } finally {
        await pg.stop();
      }
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );

  test.skipIf(!findPostgresBinDir())(
    "session-switch-seed refuses Postgres targets with a materialized view, role-hidden table, or sequence, and lets an empty DB pass the guard (B8)",
    async () => {
      const workDir = makeTempDir("bench-pg-catalog-guard");
      const pg = await startEphemeralPostgres(workDir);
      const psql = join(findPostgresBinDir()!, "psql");
      const pgUrl = (dbName: string, user = "postgres") => {
        const u = new URL(pg.url);
        u.username = user;
        u.pathname = `/${dbName}`;
        return u.toString();
      };
      const execSql = async (url: string, query: string) => {
        const res = await runChild([psql, url, "-v", "ON_ERROR_STOP=1", "-At", "-c", query], {
          cwd: REPO_ROOT,
        });
        expect(res.exitCode).toBe(0);
        return res.stdout.trim();
      };
      const userRelations = (url: string) =>
        execSql(
          url,
          "SELECT COALESCE(string_agg(c.relname || ':' || c.relkind::text, ',' ORDER BY c.relname), '') " +
            "FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace " +
            "WHERE c.relkind IN ('r','p','v','m','f','S') " +
            "AND n.nspname NOT IN ('pg_catalog','information_schema') " +
            "AND n.nspname !~ '^pg_(toast|temp)'",
        );

      try {
        // 1. Materialized-view-only DB (invisible in information_schema.tables).
        await execSql(pg.url, "CREATE DATABASE matview_db");
        const matviewUrl = pgUrl("matview_db");
        await execSql(matviewUrl, "CREATE MATERIALIZED VIEW notes AS SELECT 1");

        // 2. Table hidden from a non-superuser role (invisible in information_schema.tables to that role).
        await execSql(pg.url, "CREATE ROLE limited LOGIN");
        await execSql(pg.url, "CREATE DATABASE hidden_db");
        const hiddenAdminUrl = pgUrl("hidden_db");
        await execSql(
          hiddenAdminUrl,
          "CREATE TABLE secret_notes (id int); REVOKE ALL ON TABLE secret_notes FROM PUBLIC; GRANT CREATE ON SCHEMA public TO limited",
        );
        const hiddenLimitedUrl = pgUrl("hidden_db", "limited");

        // 3. Sequence-only DB (relkind = 'S', invisible in information_schema.tables).
        await execSql(pg.url, "CREATE DATABASE seq_db");
        const seqUrl = pgUrl("seq_db");
        await execSql(seqUrl, "CREATE SEQUENCE counter_seq");

        const cases = [
          { name: "matview", seedUrl: matviewUrl, adminUrl: matviewUrl, expected: "notes:m" },
          {
            name: "hidden-table",
            seedUrl: hiddenLimitedUrl,
            adminUrl: hiddenAdminUrl,
            expected: "secret_notes:r",
          },
          { name: "sequence", seedUrl: seqUrl, adminUrl: seqUrl, expected: "counter_seq:S" },
        ];

        for (const c of cases) {
          const manifestPath = join(workDir, `manifest-${c.name}.json`);
          const res = await runChild(
            [
              process.execPath,
              SEED_SCRIPT,
              "--postgres-env",
              "--roots",
              "24",
              "--manifest",
              manifestPath,
            ],
            {
              cwd: REPO_ROOT,
              env: { ...process.env, DATABASE_URL: undefined, BENCH_POSTGRES_URL: c.seedUrl },
            },
          );
          expect(res.exitCode).not.toBe(0);
          expect(res.stderr).toMatch(/refusing to seed the postgres target/i);
          expect(existsSync(manifestPath)).toBe(false);
          expect(await userRelations(c.adminUrl)).toBe(c.expected);
        }

        // 4. An actually empty Postgres DB still passes the guard.
        // Full migration + seed requires pgvector (367_baseline.sql runs CREATE EXTENSION vector);
        // on runners whose local Postgres lacks pgvector (e.g. ubuntu-latest in Run Tests),
        // assert the guard passed and execution entered migrations before hitting missing pgvector.
        const hasPgvector =
          (await execSql(
            pg.url,
            "SELECT COUNT(*) FROM pg_available_extensions WHERE name = 'vector'",
          )) === "1";
        const emptyManifestPath = join(workDir, "manifest-empty.json");
        const emptyRes = await runChild(
          [
            process.execPath,
            SEED_SCRIPT,
            "--postgres-env",
            "--roots",
            "24",
            "--manifest",
            emptyManifestPath,
          ],
          {
            cwd: REPO_ROOT,
            env: {
              ...process.env,
              DATABASE_URL: undefined,
              DATABASE_PATH: undefined,
              SWARM_DATA_DIR: workDir,
              BENCH_POSTGRES_URL: pg.url,
            },
          },
        );
        if (hasPgvector) {
          if (emptyRes.exitCode !== 0) {
            throw new Error(
              `session-switch-seed failed on empty Postgres (exit ${emptyRes.exitCode}):\n${emptyRes.stderr}`,
            );
          }
          const manifest = JSON.parse(readFileSync(emptyManifestPath, "utf8"));
          expect(manifest.backend).toBe("postgres");
          expect(manifest.counts.sessions).toBe(24);
        } else {
          expect(emptyRes.exitCode).not.toBe(0);
          expect(emptyRes.stderr).not.toMatch(/refusing to seed the postgres target/i);
          expect(emptyRes.stderr).toMatch(/extension "vector" is not available/i);
          expect(await userRelations(pg.url)).toContain("_migrations:r");
        }
      } finally {
        await pg.stop();
      }
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );
});
