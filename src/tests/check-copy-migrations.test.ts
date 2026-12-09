import { describe, expect, test } from "bun:test";
import {
  type CopyMigrationsInput,
  checkCopyMigrations,
  rowChanges,
  splitStatements,
} from "../../scripts/storage-checks/check-copy-migrations";

const changes = (sql: string) =>
  splitStatements(sql)
    .flatMap(rowChanges)
    .map((change) => `${change.verb}:${change.table}${change.plainSeed ? ":seed" : ""}`);

describe("splitStatements", () => {
  test("splits at top-level semicolons only", () => {
    const statements = splitStatements(`
      -- UPDATE in a comment; not a statement
      /* DELETE FROM a; /* nested; */ still a comment; */
      CREATE TABLE "odd;name" (id text DEFAULT 'a;b', note text DEFAULT E'it\\'s; one');
      CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS $body$
      BEGIN UPDATE t SET a = 1; RETURN NEW; END $body$;
      INSERT INTO t (a) VALUES ('x; UPDATE t SET a = 2');
    `);
    expect(statements).toHaveLength(3);
    expect(statements[0]).toStartWith('CREATE TABLE "odd;name"');
    expect(statements[1]).toBe("CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS $$$$");
    expect(statements[2]).toBe("INSERT INTO t (a) VALUES ('')");
  });
});

describe("rowChanges", () => {
  test("names the verb and the table of each write", () => {
    expect(
      changes(`
        INSERT INTO "channels" ("id", "name") VALUES ('1', 'general');
        INSERT INTO t DEFAULT VALUES;
        INSERT INTO t (a) OVERRIDING SYSTEM VALUE VALUES (1) ON CONFLICT (a) DO UPDATE SET a = 2;
        INSERT INTO t (a) SELECT a FROM u;
        INSERT INTO public.t (a) VALUES (1);
        INSERT INTO "public"."Mixed" (a) VALUES (1);
        INSERT INTO Mixed (a) VALUES (1);
        UPDATE metrics SET definition = '{}' WHERE slug = 'x';
        UPDATE ONLY "agent_tasks" SET "status" = 'failed';
        DELETE FROM t WHERE a IS NULL;
        MERGE INTO t USING u ON t.a = u.a WHEN MATCHED THEN DELETE;
        TRUNCATE TABLE t;
        COPY t (a) FROM STDIN;
        ALTER TABLE t ALTER COLUMN a TYPE bigint USING (a::bigint * 1000);
      `),
    ).toEqual([
      "insert:channels:seed",
      "insert:t:seed",
      "insert:t:seed",
      "insert:t",
      "insert:t:seed",
      "insert:Mixed:seed",
      "insert:mixed:seed",
      "update:metrics",
      "update:agent_tasks",
      "delete:t",
      "merge:t",
      "truncate:t",
      "copy:t",
      "alter-using:t",
    ]);
  });

  test("a statement the check cannot read is a row change", () => {
    expect(
      changes(`
        DO $$ BEGIN UPDATE t SET a = 1; END $$;
        CALL backfill();
        SELECT backfill();
        REFRESH MATERIALIZED VIEW m;
      `),
    ).toEqual(["do:-", "call:-", "select:-", "refresh:-"]);
  });
});

describe("checkCopyMigrations", () => {
  const SEED = `CREATE TABLE "seeded" (id text);\nINSERT INTO "seeded" (id) VALUES ('a');`;
  const input = (over: Partial<CopyMigrationsInput>): CopyMigrationsInput => ({
    migrations: [{ name: "001_base", sql: SEED }],
    reapply: [],
    seededTables: new Set(["seeded"]),
    seedExceptions: new Set(),
    allowlist: new Map(),
    ...over,
  });
  const REWRITE = { name: "002_port", sql: `UPDATE "seeded" SET id = 'postgres form';` };

  test("a plain seed that db-copy replaces passes", () => {
    expect(checkCopyMigrations(input({}))).toEqual({
      problems: [],
      seeds: 1,
      rerun: 0,
      explained: 0,
    });
  });

  test("a row rewrite fails until it is rerun after the copy or explained", () => {
    const migrations = [{ name: "001_base", sql: SEED }, REWRITE];
    const failed = checkCopyMigrations(input({ migrations }));
    expect(failed.problems).toHaveLength(1);
    expect(failed.problems[0]).toStartWith("002_port:update:seeded: db-copy undoes this statement");

    expect(checkCopyMigrations(input({ migrations, reapply: ["002_port"] }))).toMatchObject({
      problems: [],
      rerun: 1,
    });
    expect(
      checkCopyMigrations(
        input({
          migrations,
          allowlist: new Map([["002_port:update:seeded", "the SQLite file makes the same change"]]),
        }),
      ),
    ).toMatchObject({ problems: [], explained: 1 });
  });
});
