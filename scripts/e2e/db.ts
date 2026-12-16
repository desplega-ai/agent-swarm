// Scenarios seed the running API through its public endpoints. The assertion
// connection is read-only. Historical fixtures can be prepared before boot.
//
// Scenarios write SQL with the `sql` tag, so one text runs on both engines: the tag
// renders `?` placeholders for SQLite and `$n` for Postgres. Identifiers with an
// uppercase letter are double-quoted in the scenario text (decision D8 of the
// Postgres brief), which both engines accept.
// Use the API's SQLite build when reading the WAL left by an interrupted fixture boot.
import "../test-sqlite";
import { constants, Database, type SQLQueryBindings } from "bun:sqlite";
import { resolve } from "node:path";
import { runSqliteMigrations } from "../../packages/storage-sqlite/src/boot/migrations";
import { SkipError } from "./report";

export type Engine = "sqlite" | "postgres";

const LIST = Symbol("sqlList");
const IDENT = Symbol("sqlIdent");
type SqlList = { [LIST]: readonly unknown[] };
type SqlIdent = { [IDENT]: string };
const ROWID = Symbol("insertionOrder");

/**
 * A table's insertion order in `sql` templates: SQLite's hidden `rowid`, or its
 * Postgres stand-in, the `_rowid` identity column (ledger: the `_rowid` surrogate).
 */
export const insertionOrder = { [ROWID]: true } as const;

/** A table or column name chosen by the scenario (never by input): rendered double-quoted. */
export function sqlIdent(name: string): SqlIdent {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`Not a plain identifier: ${name}`);
  return { [IDENT]: name };
}

/** Expand an array into a placeholder list inside `sql`: `IN (${sqlList(ids)})`. */
export function sqlList(values: readonly unknown[]): SqlList {
  if (values.length === 0) throw new Error("sqlList needs at least one value");
  return { [LIST]: values };
}

export class SqlQuery {
  constructor(
    readonly strings: readonly string[],
    readonly values: readonly unknown[],
  ) {}

  render(engine: Engine): { text: string; params: unknown[] } {
    const params: unknown[] = [];
    const slot = (value: unknown) => {
      params.push(value);
      return engine === "postgres" ? `$${params.length}` : "?";
    };
    const walk = (query: SqlQuery): string => {
      let text = query.strings[0] ?? "";
      query.values.forEach((value, index) => {
        if (value instanceof SqlQuery) text += walk(value);
        else if (value && typeof value === "object" && LIST in value)
          text += (value as SqlList)[LIST].map(slot).join(", ");
        else if (value && typeof value === "object" && IDENT in value)
          text += `"${(value as SqlIdent)[IDENT]}"`;
        else if (value && typeof value === "object" && ROWID in value)
          text += engine === "postgres" ? `"_rowid"` : "rowid";
        else text += slot(value);
        text += query.strings[index + 1] ?? "";
      });
      return text;
    };
    return { text: walk(this), params };
  }
}

/**
 * Portable query text: `sql\`SELECT "taskId" FROM agent_tasks WHERE id = ${id}\``.
 * A value may be another `sql` fragment (inlined), `sqlList(values)` or `sqlIdent(name)`.
 */
export function sql(strings: TemplateStringsArray, ...values: unknown[]): SqlQuery {
  return new SqlQuery([...strings], values);
}

export type ReadOnlyDb = {
  engine: Engine;
  query: <T>(query: SqlQuery | string) => T[];
  get: <T>(query: SqlQuery | string) => T | null;
  /**
   * The engine reclaims the space of deleted rows by itself: SQLite in
   * incremental auto-vacuum mode, Postgres with autovacuum on.
   */
  reclaimsFreeSpace: () => boolean;
  close: () => void;
};

const asQuery = (query: SqlQuery | string) =>
  typeof query === "string" ? new SqlQuery([query], []) : query;

export type DbTarget = { engine: "sqlite"; path: string } | { engine: "postgres"; url: string };

export function openReadOnlyDb(target: DbTarget | string): ReadOnlyDb {
  const resolved: DbTarget =
    typeof target === "string" ? { engine: "sqlite", path: target } : target;
  return resolved.engine === "postgres" ? openPostgres(resolved.url) : openSqlite(resolved.path);
}

/** Seed a private, offline fixture for a database maintenance command. */
export async function seedOfflineDb(target: DbTarget, queries: SqlQuery[]): Promise<void> {
  if (target.engine === "postgres") {
    const db = new Bun.SQL({ url: target.url, max: 1 });
    try {
      await db.begin(async (tx) => {
        for (const query of queries) {
          const { text, params } = query.render("postgres");
          await tx.unsafe(text, params);
        }
      });
    } finally {
      await db.close();
    }
    return;
  }
  const db = new Database(target.path);
  try {
    db.transaction(() => {
      for (const query of queries) {
        const { text, params } = query.render("sqlite");
        db.run(
          text,
          params.map((value) =>
            typeof value === "boolean" ? Number(value) : value,
          ) as SQLQueryBindings[],
        );
      }
    }).immediate();
  } finally {
    db.close();
  }
}

function openSqlite(path: string): ReadOnlyDb {
  // Opened on first use: the file only exists once the SUT booted and ran its
  // migrations.
  let database: Database | undefined;
  const handle = (): Database => {
    // Explicit URI support lets immutable checkpoint copies open on Linux and macOS.
    database ??= new Database(path, constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI);
    return database;
  };
  const prepare = (query: SqlQuery | string) => {
    const { text, params } = asQuery(query).render("sqlite");
    return { statement: handle().query(text), params: params as SQLQueryBindings[] };
  };
  return {
    engine: "sqlite",
    query: <T>(query: SqlQuery | string) => {
      const { statement, params } = prepare(query);
      return statement.all(...params) as T[];
    },
    get: <T>(query: SqlQuery | string) => {
      const { statement, params } = prepare(query);
      return (statement.get(...params) as T | null) ?? null;
    },
    reclaimsFreeSpace: () =>
      (handle().query("PRAGMA auto_vacuum").get() as { auto_vacuum: number } | null)
        ?.auto_vacuum === 2,
    close: () => {
      database?.close();
      database = undefined;
    },
  };
}

// Postgres has no synchronous driver. Scenarios call ctx.db synchronously (often inside
// a poll predicate), so a worker owns the async Bun.SQL pool and the main thread blocks
// on Atomics.wait until the worker writes the JSON result into shared memory.
const RESULT_BYTES = 64 * 1024 * 1024;
const QUERY_TIMEOUT_MS = 30_000;

function openPostgres(url: string): ReadOnlyDb {
  let worker: Worker | undefined;
  let control: Int32Array | undefined;
  let data: Uint8Array | undefined;
  const start = () => {
    if (worker) return;
    const controlBuffer = new SharedArrayBuffer(8);
    const dataBuffer = new SharedArrayBuffer(RESULT_BYTES);
    control = new Int32Array(controlBuffer);
    data = new Uint8Array(dataBuffer);
    worker = new Worker(resolve(import.meta.dir, "db-postgres-worker.ts"));
    worker.postMessage({ type: "init", url, controlBuffer, dataBuffer });
    worker.unref();
  };
  const call = (query: SqlQuery | string): unknown[] => {
    start();
    const { text, params } = asQuery(query).render("postgres");
    Atomics.store(control!, 0, 0);
    worker!.postMessage({ type: "query", text, params });
    const state = Atomics.wait(control!, 0, 0, QUERY_TIMEOUT_MS);
    if (state === "timed-out")
      throw new Error(`ctx.db query timed out after ${QUERY_TIMEOUT_MS} ms: ${text}`);
    const length = Atomics.load(control!, 1);
    const payload = JSON.parse(new TextDecoder().decode(data!.slice(0, length))) as
      | { ok: true; rows: unknown[] }
      | { ok: false; error: string };
    if (!payload.ok) throw new Error(`${payload.error}\n${text}`);
    return payload.rows;
  };
  return {
    engine: "postgres",
    query: <T>(query: SqlQuery | string) => call(query) as T[],
    get: <T>(query: SqlQuery | string) => (call(query)[0] as T | undefined) ?? null,
    reclaimsFreeSpace: () =>
      (call("SELECT current_setting('autovacuum') AS autovacuum")[0] as { autovacuum: string })
        ?.autovacuum === "on",
    close: () => {
      worker?.terminate();
      worker = undefined;
    },
  };
}

/**
 * `--engine postgres`: one new, empty database for each SUT boot on the server that
 * `E2E_POSTGRES_URL` names. The URL must log in as a role that may CREATE DATABASE.
 */
export async function createPostgresDatabase(stamp: string): Promise<string> {
  return createDatabaseFrom(stamp, "template0");
}

/**
 * Like `createPostgresDatabase`, but a clone of a template database that already holds
 * the full migration chain. The chain takes about 4 s on each boot; a clone takes a
 * fraction of a second. The clone has no seed rows, reader role or grants:
 * `preparePostgresQueryReader` finds the chain applied and adds the role, and the API
 * writes its boot seeds itself.
 */
export async function createMigratedPostgresDatabase(stamp: string): Promise<string> {
  return createDatabaseFrom(stamp, await migratedTemplate());
}

async function createDatabaseFrom(stamp: string, template: string): Promise<string> {
  const admin = adminUrl();
  const name = `e2e_${stamp.replace(/[^a-z0-9]/gi, "_").toLowerCase()}`;
  const client = new Bun.SQL({ url: admin, max: 1 });
  try {
    // Byte text order and ASCII-only case folding, like SQLite (ledger: C collation and ctype).
    // The default WAL_LOG strategy: FILE_COPY forces a checkpoint and is much slower.
    await client.unsafe(
      `CREATE DATABASE "${name}" TEMPLATE "${template}" ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C'`,
    );
  } finally {
    await client.close();
  }
  return databaseUrlFor(admin, name);
}

function databaseUrlFor(admin: string, name: string): string {
  const url = new URL(admin);
  url.pathname = `/${name}`;
  return url.toString();
}

// One template per runner process. The name is unique, so two runs on one server do not
// share a template. It is set before the template exists, so a failed build still drops.
let templateName: string | undefined;
let templateBuild: Promise<string> | undefined;

function migratedTemplate(): Promise<string> {
  templateBuild ??= (async () => {
    const name = `e2e_tpl_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
    templateName = name;
    const url = await createDatabaseFrom(name.slice("e2e_".length), "template0");
    await applyPostgresMigrations(url);
    // Postgres refuses to clone a database that has other sessions. The migration
    // client above is closed; nothing else connects to the template.
    return name;
  })();
  return templateBuild;
}

/** Drop this process's migrated template, if one was made. Safe to call more than once. */
export async function dropPostgresTemplate(): Promise<void> {
  const name = templateName;
  if (!name) return;
  templateName = undefined;
  templateBuild = undefined;
  const client = new Bun.SQL({ url: adminUrl(), max: 1 });
  try {
    await client.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  } finally {
    await client.close();
  }
}

async function applyPostgresMigrations(databaseUrl: string): Promise<void> {
  const { createPostgresClient, runPostgresMigrations } = await import(
    "../../packages/storage-postgres/src/index"
  );
  const setup = createPostgresClient(databaseUrl, { max: 1 });
  try {
    await runPostgresMigrations(setup, {
      migrationsDir: resolve(import.meta.dir, "../../src/be/migrations/postgres"),
    });
  } finally {
    await setup.close();
  }
}

/** The db-query reader role of a per-run database (decision D10). */
function readerRoleName(databaseUrl: string): string {
  return `${decodeURIComponent(new URL(databaseUrl).pathname.slice(1))}_reader`;
}

/**
 * Give a per-run database its db-query reader (decision D10), the way the
 * runbook tells an operator to: apply the migration chain first, then create a
 * LOGIN role with SELECT on every table except the denied ones. Returns the
 * `DATABASE_QUERY_URL`. The SUT then finds the chain applied and probes the role.
 */
export async function preparePostgresQueryReader(
  databaseUrl: string,
  seedFile = process.env.E2E_POSTGRES_SEED_SQL,
): Promise<string> {
  const { DB_QUERY_DENIED_TABLES } = await import("../../packages/storage/src/index");
  // A clone of the migrated template carries the `_migrations` ledger, so this finds
  // every migration applied. Roles are cluster-wide, so the role is made per database.
  await applyPostgresMigrations(databaseUrl);
  const role = readerRoleName(databaseUrl);
  const database = decodeURIComponent(new URL(databaseUrl).pathname.slice(1));
  const sql = new Bun.SQL({ url: databaseUrl, max: 1 });
  try {
    // A fixture or benchmark may seed this isolated database before the API boots.
    if (seedFile) await sql.unsafe(await Bun.file(seedFile).text());
    await sql.unsafe(`CREATE ROLE "${role}" LOGIN PASSWORD '${role}'`);
    await sql.unsafe(`GRANT CONNECT ON DATABASE "${database}" TO "${role}"`);
    await sql.unsafe(`GRANT USAGE ON SCHEMA public TO "${role}"`);
    await sql.unsafe(`GRANT SELECT ON ALL TABLES IN SCHEMA public TO "${role}"`);
    const denied = [...DB_QUERY_DENIED_TABLES].map((t) => `"${t}"`).join(", ");
    await sql.unsafe(`REVOKE SELECT ON ${denied} FROM "${role}"`);
  } finally {
    await sql.close();
  }
  const url = new URL(databaseUrl);
  url.username = role;
  // A password, not trust: CI's Postgres image requires scram over TCP.
  url.password = role;
  return url.toString();
}

export async function dropPostgresDatabase(databaseUrl: string): Promise<void> {
  const name = decodeURIComponent(new URL(databaseUrl).pathname.slice(1));
  const client = new Bun.SQL({ url: adminUrl(), max: 1 });
  try {
    await client.unsafe(`DROP DATABASE IF EXISTS "${name.replaceAll('"', '""')}" WITH (FORCE)`);
    await client.unsafe(
      `DROP ROLE IF EXISTS "${readerRoleName(databaseUrl).replaceAll('"', '""')}"`,
    );
  } finally {
    await client.close();
  }
}

function adminUrl(): string {
  const url = process.env.E2E_POSTGRES_URL;
  if (!url)
    throw new SkipError(
      "--engine postgres needs E2E_POSTGRES_URL (a role that may CREATE DATABASE)",
    );
  if (!/^postgres(ql)?:\/\//.test(url))
    throw new Error("E2E_POSTGRES_URL must start with postgres:// or postgresql://");
  return url;
}

export type DbFixture = {
  name: string;
  file: Uint8Array;
  meta: Record<string, unknown>;
  /** A dump made on the historical PostgreSQL implementation, before candidate startup. */
  postgres?: { dump: Uint8Array; meta: Record<string, unknown> };
};

/** A database fixture under scripts/e2e/fixtures: `<name>.sqlite.gz` + `<name>.json`. */
export async function loadDbFixture(name: string): Promise<DbFixture> {
  const dir = resolve(import.meta.dir, "fixtures");
  const gz = new Uint8Array(await Bun.file(`${dir}/${name}.sqlite.gz`).arrayBuffer());
  const native = Bun.file(`${dir}/${name}.postgres.sql.gz`);
  return {
    name,
    file: Bun.gunzipSync(gz),
    meta: (await Bun.file(`${dir}/${name}.json`).json()) as Record<string, unknown>,
    ...((await native.exists())
      ? {
          postgres: {
            dump: Bun.gunzipSync(new Uint8Array(await native.arrayBuffer())),
            meta: await Bun.file(`${dir}/${name}.postgres.json`).json(),
          },
        }
      : {}),
  };
}

/** Restore an old native dump into an empty disposable database. Do not boot another engine first. */
export async function restorePostgresFixture(url: string, dump: Uint8Array): Promise<void> {
  const child = Bun.spawn(
    ["psql", "-X", "--set", "ON_ERROR_STOP=1", "--single-transaction", "--file", "-"],
    {
      env: postgresCliEnv(url),
      stdin: dump,
      stdout: "ignore",
      stderr: "pipe",
    },
  );
  const [error, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
  if (code !== 0)
    throw new Error(
      `Native fixture restore failed (${code}): ${error.replaceAll(url, "<database>").slice(-2000)}`,
    );
}

/** Capture a genuine PostgreSQL fixture without ownership or cluster-specific grants. */
export async function dumpPostgresFixture(url: string): Promise<Uint8Array> {
  const child = Bun.spawn(["pg_dump", "--no-owner", "--no-acl", "--format=plain"], {
    env: postgresCliEnv(url),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [dump, error, code] = await Promise.all([
    new Response(child.stdout).arrayBuffer(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0)
    throw new Error(
      `Native fixture dump failed (${code}): ${error.replaceAll(url, "<database>").slice(-2000)}`,
    );
  return new Uint8Array(dump);
}

function postgresCliEnv(databaseUrl: string): Record<string, string> {
  const url = new URL(databaseUrl);
  return {
    PATH: process.env.PATH ?? "",
    PGHOST: url.hostname,
    PGPORT: url.port || "5432",
    PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password),
    PGDATABASE: decodeURIComponent(url.pathname.slice(1)),
  };
}

/** Fold the WAL into the fixture before saving the single SQLite file. */
export function checkpointSqliteFixture(path: string): void {
  const db = new Database(path);
  try {
    db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    db.run("PRAGMA journal_mode=DELETE");
    db.run("VACUUM");
  } finally {
    db.close();
  }
}

/** Put a fixture's SQLite file in place before the SUT boots on it. */
export async function restoreSqliteFixture(path: string, fixture: DbFixture): Promise<void> {
  await Bun.write(path, fixture.file);
}

/**
 * Turn one stored secret into a pre-encryption legacy row on a stopped SQLite SUT,
 * and drop every other encrypted row. The legacy-secret scenario boots on this state.
 */
export function makeSqliteSecretLegacy(path: string, key: string, plaintext: string): void {
  const db = new Database(path);
  try {
    db.run("DELETE FROM swarm_config WHERE encrypted = 1 AND key <> ?", [key]);
    db.run("UPDATE swarm_config SET value = ?, encrypted = 0 WHERE key = ?", [plaintext, key]);
  } finally {
    db.close();
  }
}

/**
 * A superuser LOGIN role with `password` on the E2E Postgres server, for a scenario
 * that checks how the API reads a password. Drop it with `dropPostgresRole`.
 */
export async function createPostgresRole(role: string, password: string): Promise<void> {
  const client = new Bun.SQL({ url: adminUrl(), max: 1 });
  try {
    await client.unsafe(
      `CREATE ROLE "${role.replaceAll('"', '""')}" LOGIN SUPERUSER PASSWORD '${password.replaceAll("'", "''")}'`,
    );
  } finally {
    await client.close();
  }
}

export async function dropPostgresRole(role: string): Promise<void> {
  const client = new Bun.SQL({ url: adminUrl(), max: 1 });
  try {
    await client.unsafe(`DROP ROLE IF EXISTS "${role.replaceAll('"', '""')}"`);
  } finally {
    await client.close();
  }
}

/** Raw SQL on a private fixture copy before boot (SQLite text, `?` placeholders). */
export type FixtureEditor = {
  get: <T>(text: string, params?: SQLQueryBindings[]) => T | null;
  run: (text: string, params?: SQLQueryBindings[]) => number;
};

/**
 * Edit a private copy of a fixture before the SUT boots on it. `edit` gets a
 * read-write handle; the result is the edited fixture under `name` plus what `edit` returned.
 * Use `migrate` when the setup needs columns newer than the archived fixture.
 */
export function editDbFixture<T>(
  fixture: DbFixture,
  name: string,
  edit: (db: FixtureEditor) => T,
  options?: { migrate?: boolean },
): { fixture: DbFixture; result: T } {
  const db = Database.deserialize(fixture.file);
  try {
    if (options?.migrate) {
      runSqliteMigrations(db, {
        migrationsDir: resolve(import.meta.dir, "../../src/be/migrations"),
      });
    }
    const result = edit({
      get: <R>(text: string, params: SQLQueryBindings[] = []) =>
        db.query(text).get(...params) as R | null,
      run: (text, params = []) => db.run(text, params).changes,
    });
    return { fixture: { ...fixture, name, file: db.serialize() }, result };
  } finally {
    db.close();
  }
}

/** Prepare historical tasks in a private copy of the base fixture before either API starts. */
export async function loadMetricRangeFixture(
  agentId: string,
  firstDay: string,
  previousDay: string,
): Promise<DbFixture> {
  const fixture = await loadDbFixture("base-db");
  const db = Database.deserialize(fixture.file);
  try {
    db.run(
      `INSERT INTO agents (id, name, status, createdAt, lastUpdatedAt)
       VALUES (?, 'metrics boundary', 'offline', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
      [agentId],
    );
    const insert = db.prepare(
      `INSERT INTO agent_tasks (id, agentId, task, status, createdAt, lastUpdatedAt)
       VALUES (?, ?, 'metrics boundary', ?, ?, ?)`,
    );
    for (const { status, time } of [
      { status: "completed", time: `${firstDay} 00:00:01` },
      { status: "failed", time: `${firstDay}T00:00:02.000Z` },
      { status: "cancelled", time: `${previousDay} 23:59:59` },
      { status: "cancelled", time: `${previousDay}T23:59:59.000Z` },
    ]) {
      insert.run(crypto.randomUUID(), agentId, status, time, time);
    }
    return { ...fixture, name: "metrics-range", file: db.serialize() };
  } finally {
    db.close();
  }
}

/**
 * Put tasks of one agent in a private copy of the base fixture before the API starts.
 * The status and source are stored as given, so a row can hold a value that no
 * current build writes.
 */
export async function loadHistoricalTaskFixture(
  agentId: string,
  tasks: readonly { id: string; status: string; source: string }[],
): Promise<DbFixture> {
  const fixture = await loadDbFixture("base-db");
  const db = Database.deserialize(fixture.file);
  try {
    db.run(
      `INSERT INTO agents (id, name, status, createdAt, lastUpdatedAt)
       VALUES (?, 'historical tasks', 'offline', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
      [agentId],
    );
    const insert = db.prepare(
      `INSERT INTO agent_tasks (id, agentId, task, status, source, createdAt, lastUpdatedAt)
       VALUES (?, ?, 'historical task', ?, ?, ?, ?)`,
    );
    const now = new Date().toISOString();
    for (const task of tasks) insert.run(task.id, agentId, task.status, task.source, now, now);
    return { ...fixture, name: "historical-tasks", file: db.serialize() };
  } finally {
    db.close();
  }
}

export type RefusedRowTasks = { orphan: string; nul: string; surrogate: string };

/**
 * Leaves a stopped SQLite file as a long-lived deployment does (scenario
 * data-copy-refused-rows): the two tables Litestream adds to a replicated database, a task
 * whose requesting user is gone, a NUL byte in a task output, and tags that hold half of an
 * emoji escape. The API never writes these; a file gets them over months of use.
 */
export function plantRefusedRows(path: string, tasks: RefusedRowTasks): void {
  const db = new Database(path);
  try {
    db.run("PRAGMA foreign_keys = OFF");
    db.run("CREATE TABLE _litestream_seq (id INTEGER PRIMARY KEY, seq INTEGER)");
    db.run("CREATE TABLE _litestream_lock (id INTEGER)");
    db.run("INSERT INTO _litestream_seq (id, seq) VALUES (1, 42)");
    db.run(`UPDATE agent_tasks SET "requestedByUserId" = 'user-that-was-deleted' WHERE id = ?`, [
      tasks.orphan,
    ]);
    db.run("UPDATE agent_tasks SET output = ? WHERE id = ?", ["a\u0000b", tasks.nul]);
    db.run("UPDATE agent_tasks SET tags = ? WHERE id = ?", ['["cut \\ud83d"]', tasks.surrogate]);
  } finally {
    db.close();
  }
}
