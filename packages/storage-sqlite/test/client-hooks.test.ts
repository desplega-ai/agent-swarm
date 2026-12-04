import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { DbTransactionAbortedError } from "@desplega/storage";
import { createBunSqliteClient } from "../src";

// `onCommit` on the SQLite client: synchronous after COMMIT, before
// `transaction()` resolves, with the savepoint and rollback rules of `afterCommit`.
test("onCommit runs before transaction() resolves; savepoint and outer rollbacks drop it", async () => {
  const db = new Database(":memory:");
  const client = createBunSqliteClient(() => db);
  const seen: string[] = [];
  await client.transaction(async () => {
    client.onCommit(() => seen.push("outer"));
    await client.transaction(async () => {
      client.onCommit(() => seen.push("released savepoint"));
    });
    await expect(
      client.transaction(async () => {
        client.onCommit(() => seen.push("rolled-back savepoint"));
        throw new Error("inner");
      }),
    ).rejects.toThrow("inner");
    expect(seen).toEqual([]);
  });
  expect(seen).toEqual(["outer", "released savepoint"]);
  await expect(
    client.transaction(async () => {
      client.onCommit(() => seen.push("rolled-back outer"));
      throw new Error("boom");
    }),
  ).rejects.toThrow("boom");
  client.onCommit(() => seen.push("no transaction"));
  expect(seen).toEqual(["outer", "released savepoint", "no transaction"]);
  db.close();
});

// The SQLite side of research test T9: a callback whose transaction rolled
// back while it still had detached work must not write outside it.
test("a detached continuation of a rolled-back transaction cannot write or register hooks", async () => {
  const db = new Database(":memory:");
  const client = createBunSqliteClient(() => db);
  await client.run(`CREATE TABLE t9 (id integer PRIMARY KEY)`);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let detached!: Promise<unknown[]>;
  const hooks: string[] = [];
  await expect(
    client.transaction(async () => {
      await client.run(`INSERT INTO t9 VALUES (1)`);
      detached = gate.then(async () => {
        const write = await client.run(`INSERT INTO t9 VALUES (2)`).catch((err) => err);
        let hook: unknown;
        try {
          client.afterCommit(() => {
            hooks.push("afterCommit");
          });
        } catch (err) {
          hook = err;
        }
        const nested = await client
          .transaction(async () => client.run(`INSERT INTO t9 VALUES (3)`))
          .catch((err) => err);
        return [write, hook, nested];
      });
      throw new Error("boom");
    }),
  ).rejects.toThrow("boom");
  release();
  const [write, hook, nested] = await detached;
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(write).toBeInstanceOf(DbTransactionAbortedError);
  expect(hook).toBeInstanceOf(DbTransactionAbortedError);
  expect(nested).toBeInstanceOf(DbTransactionAbortedError);
  expect(hooks).toEqual([]);
  expect(await client.query(`SELECT id FROM t9`)).toEqual([]);

  // A committed context keeps the fallback: its detached statement still runs.
  let releaseCommitted!: () => void;
  const committedGate = new Promise<void>((resolve) => {
    releaseCommitted = resolve;
  });
  let afterCommitWrite!: Promise<unknown>;
  await client.transaction(async () => {
    await client.run(`INSERT INTO t9 VALUES (4)`);
    afterCommitWrite = committedGate.then(() => client.run(`INSERT INTO t9 VALUES (5)`));
  });
  releaseCommitted();
  await afterCommitWrite;
  expect(await client.query(`SELECT id FROM t9 ORDER BY id`)).toEqual([{ id: 4 }, { id: 5 }]);
  db.close();
});

// Review B2, SQLite side: the caller catches a savepoint error and the outer
// transaction commits. A detached continuation of the rolled-back savepoint
// must not write into the outer transaction or register hooks.
test("a detached continuation of a rolled-back savepoint cannot write", async () => {
  const db = new Database(":memory:");
  const client = createBunSqliteClient(() => db);
  await client.run(`CREATE TABLE b2 (id integer PRIMARY KEY)`);
  const hooks: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let detached!: Promise<unknown>;
  await client.transaction(async () => {
    await client.run(`INSERT INTO b2 VALUES (1)`);
    await client
      .transaction(async () => {
        detached = gate.then(async () => {
          try {
            client.afterCommit(() => {
              hooks.push("afterCommit");
            });
            return await client.run(`INSERT INTO b2 VALUES (2)`);
          } catch (err) {
            return err;
          }
        });
        throw new Error("savepoint fails");
      })
      .catch(() => {});
    release();
    expect(await detached).toBeInstanceOf(DbTransactionAbortedError);
    // The outer transaction is still usable.
    await client.run(`INSERT INTO b2 VALUES (3)`);
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(hooks).toEqual([]);
  expect(await client.query(`SELECT id FROM b2 ORDER BY id`)).toEqual([{ id: 1 }, { id: 3 }]);
  db.close();
});

// Review B3: `INSERT OR ROLLBACK` rolls the whole transaction back inside the
// engine and leaves SQLite in autocommit mode. A caller that catches the
// conflict must not commit its next statement alone; the transaction fails
// with the conflict as its cause.
test("statements after an engine rollback throw instead of autocommitting", async () => {
  const db = new Database(":memory:");
  const client = createBunSqliteClient(() => db);
  await client.run(`CREATE TABLE b3 (id integer PRIMARY KEY)`);
  await client.run(`INSERT INTO b3 VALUES (1)`);
  let conflict: unknown;
  let later: unknown;
  const outcome = await client
    .transaction(async () => {
      await client.run(`INSERT INTO b3 VALUES (2)`);
      conflict = await client.run(`INSERT OR ROLLBACK INTO b3 VALUES (1)`).catch((err) => err);
      later = await client.run(`INSERT INTO b3 VALUES (3)`).catch((err) => err);
    })
    .then(
      () => null,
      (err) => err,
    );
  expect(conflict).toBeInstanceOf(Error);
  expect(later).toBeInstanceOf(DbTransactionAbortedError);
  expect((later as Error).cause).toBe(conflict);
  expect(outcome).toBe(conflict);
  expect(await client.query(`SELECT id FROM b3 ORDER BY id`)).toEqual([{ id: 1 }]);

  // The bound executor sees the same engine rollback.
  const boundOutcome = await client
    .transaction(async (tx) => {
      await tx.run(`INSERT OR ROLLBACK INTO b3 VALUES (1)`).catch(() => {});
      return tx.run(`INSERT INTO b3 VALUES (4)`);
    })
    .then(
      () => null,
      (err) => err,
    );
  expect(boundOutcome).toBeInstanceOf(DbTransactionAbortedError);
  expect(await client.query(`SELECT id FROM b3 ORDER BY id`)).toEqual([{ id: 1 }]);
  db.close();
});

// Review B1 (second round): the callback returns while a detached insert is
// two microtask hops away. COMMIT succeeds before that insert runs, so the
// context must already be closed: the insert takes the lock-serialized
// fallback, and the committed context stays usable for later inserts.
test("a detached insert that runs right after COMMIT takes the fallback", async () => {
  const db = new Database(":memory:");
  const client = createBunSqliteClient(() => db);
  await client.run(`CREATE TABLE b1 (id integer PRIMARY KEY)`);
  let detached!: Promise<unknown>;
  let later!: () => Promise<unknown>;
  await client.transaction(async () => {
    await client.run(`INSERT INTO b1 VALUES (1)`);
    detached = (async () => {
      await null;
      await null;
      return client.run(`INSERT INTO b1 VALUES (2)`);
    })().catch((err) => err);
    later = () => client.run(`INSERT INTO b1 VALUES (3)`).catch((err) => err);
  });
  expect(await detached).toEqual({ changes: 1 });
  expect(await later()).toEqual({ changes: 1 });
  expect(await client.query(`SELECT id FROM b1 ORDER BY id`)).toEqual([
    { id: 1 },
    { id: 2 },
    { id: 3 },
  ]);
  db.close();
});
