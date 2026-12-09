import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  DbTransactionAbortedError,
  isConstraintViolation,
  type TransactionObservation,
} from "@desplega/storage";
import { acquireProcessLock, createPostgresClient, type PostgresClient } from "../src";
import { createScratchDatabase, type ScratchDatabase } from "./scratch";

// The driver seam on Postgres: pool, pinned transactions, savepoints, the
// D6 retry and hook rules, the tx-replay mode, and the typed errors.

let scratch: ScratchDatabase;
let client: PostgresClient;

beforeAll(async () => {
  scratch = await createScratchDatabase("client");
  client = createPostgresClient(scratch.url, { max: 4 });
  await client.run(
    `CREATE TABLE t (id text PRIMARY KEY, "camelCol" text NOT NULL, n integer CHECK (n >= 0))`,
  );
  await client.run(`CREATE TABLE c (id text PRIMARY KEY, "tId" text REFERENCES t(id))`);
});

afterAll(async () => {
  await client.close();
  await scratch.drop();
});

const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("postgres client", () => {
  test("run counts changed rows; get returns the first row or null", async () => {
    expect(
      (
        await client.run(`INSERT INTO t VALUES ($1, $2, $3), ($4, $5, $6)`, [
          "a",
          "A",
          1,
          "b",
          "B",
          2,
        ])
      ).changes,
    ).toBe(2);
    expect(await client.get(`SELECT "camelCol" FROM t WHERE id = $1`, ["a"])).toEqual({
      camelCol: "A",
    });
    expect(await client.get(`SELECT * FROM t WHERE id = $1`, ["zz"])).toBeNull();
    expect((await client.run(`UPDATE t SET n = n + 1`)).changes).toBe(2);
  });

  test("a transaction pins one connection; client calls inside join it", async () => {
    const pids = await client.transaction(async () => {
      const a = await client.get<{ p: number }>(`SELECT pg_backend_pid() AS p`);
      await Promise.all([client.query(`SELECT 1`), client.query(`SELECT 2`)]);
      const b = await client.get<{ p: number }>(`SELECT pg_backend_pid() AS p`);
      return [a?.p, b?.p];
    });
    expect(pids[0]).toBe(pids[1]);
  });

  test("isolation: SERIALIZABLE by default, READ COMMITTED on opt-down (D7)", async () => {
    const level = () =>
      client.transaction(async () =>
        String(
          (await client.get<{ l: string }>(`SELECT current_setting('transaction_isolation') AS l`))
            ?.l,
        ),
      );
    expect(await level()).toBe("serializable");
    expect(
      await client.transaction(
        async () =>
          String(
            (
              await client.get<{ l: string }>(
                `SELECT current_setting('transaction_isolation') AS l`,
              )
            )?.l,
          ),
        { isolation: "read committed" },
      ),
    ).toBe("read committed");
  });

  test("JIT is off on every pooled connection, whatever the server default", async () => {
    // The server default stays on (Postgres ships with jit = on): only the pool turns it off.
    const raw = new Bun.SQL({ url: scratch.url, max: 1 });
    try {
      expect((await raw.unsafe(`SELECT current_setting('jit') AS j`))[0].j).toBe("on");
    } finally {
      await raw.close();
    }
    const jit = async () =>
      String((await client.get<{ j: string }>(`SELECT current_setting('jit') AS j`))?.j);
    const settings = await Promise.all([jit(), jit(), jit(), jit(), client.transaction(jit)]);
    expect(settings).toEqual(["off", "off", "off", "off", "off"]);
  });

  test("a nested transaction is a savepoint: its failure keeps the outer one usable", async () => {
    await client.transaction(async () => {
      await client.run(`INSERT INTO t VALUES ('s1', 'x', 0)`);
      let caught: unknown;
      try {
        await client.transaction(async () => {
          await client.run(`INSERT INTO t VALUES ('s1', 'dup', 0)`);
        });
      } catch (err) {
        caught = err;
      }
      expect(isConstraintViolation(caught, "unique")).toBe(true);
      await client.run(`INSERT INTO t VALUES ('s2', 'y', 0)`);
    });
    const rows = await client.query<{ id: string }>(
      `SELECT id FROM t WHERE id IN ('s1', 's2') ORDER BY id`,
    );
    expect(rows.map((r) => r.id)).toEqual(["s1", "s2"]);
  });

  test("constraint errors carry the SQLite text and code", async () => {
    const errorOf = async (text: string) => {
      try {
        await client.run(text);
      } catch (err) {
        return err as Error & { code?: string; kind?: string };
      }
      throw new Error("no error");
    };
    const unique = await errorOf(`INSERT INTO t VALUES ('a', 'again', 0)`);
    expect(unique.message).toBe("UNIQUE constraint failed: t.id");
    expect(unique.code).toBe("SQLITE_CONSTRAINT_UNIQUE");
    const fk = await errorOf(`INSERT INTO c VALUES ('c1', 'nope')`);
    expect(fk.message).toBe("FOREIGN KEY constraint failed");
    expect(isConstraintViolation(fk, "foreignKey")).toBe(true);
    const notNull = await errorOf(`INSERT INTO t (id) VALUES ('nn')`);
    expect(notNull.message).toBe("NOT NULL constraint failed: t.camelCol");
    const check = await errorOf(`INSERT INTO t VALUES ('ck', 'x', -1)`);
    expect(isConstraintViolation(check, "check")).toBe(true);
    // A unique index on an expression: SQLite names the index, not the columns.
    await client.run(`CREATE TABLE ux (name text, owner text)`);
    await client.run(`CREATE UNIQUE INDEX ux_name_owner ON ux (name, COALESCE(owner, ''))`);
    await client.run(`INSERT INTO ux VALUES ('n', NULL)`);
    const expression = await errorOf(`INSERT INTO ux VALUES ('n', NULL)`);
    expect(expression.message).toBe("UNIQUE constraint failed: index 'ux_name_owner'");
    expect(expression.code).toBe("SQLITE_CONSTRAINT_UNIQUE");
  });

  test("afterCommit runs after COMMIT; a rolled-back transaction runs only its rollback hooks", async () => {
    const seen: string[] = [];
    await client.transaction(async () => {
      client.afterCommit(() => {
        seen.push("commit");
      });
      client.afterRollback(() => seen.push("rollback"));
      client.onAttemptRollback(() => seen.push("attempt"));
    });
    await tick();
    expect(seen).toEqual(["commit"]);

    seen.length = 0;
    await expect(
      client.transaction(async () => {
        client.afterCommit(() => {
          seen.push("commit");
        });
        client.afterRollback(() => seen.push("rollback"));
        client.onAttemptRollback(() => seen.push("attempt"));
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    await tick();
    expect(seen).toEqual(["attempt", "rollback"]);
  });

  // Research test T9: the server closes the connection (idle-in-transaction
  // timeout, network drop) while the callback awaits non-DB work.
  // `transaction()` rejects at once, but the callback keeps running. Its later
  // ambient statements and hooks must fail, not commit alone on the pool.
  test("T9: a callback that outlives its killed connection cannot write or register hooks", async () => {
    await client.run(`CREATE TABLE t9 (id integer PRIMARY KEY)`);
    let killed!: () => void;
    const afterKill = new Promise<void>((resolve) => {
      killed = resolve;
    });
    let pinned!: (pid: number) => void;
    const pidReady = new Promise<number>((resolve) => {
      pinned = resolve;
    });
    let lateWrite: unknown;
    let lateHook: unknown;
    let lateTransaction: unknown;
    const hooks: string[] = [];
    let callbackDone!: () => void;
    const callbackFinished = new Promise<void>((resolve) => {
      callbackDone = resolve;
    });

    const tx = client.transaction(async () => {
      await client.run(`INSERT INTO t9 VALUES (1)`);
      const row = await client.get<{ p: number }>(`SELECT pg_backend_pid() AS p`);
      pinned(Number(row?.p));
      // The non-DB await: the connection dies while the callback waits here.
      await afterKill;
      lateWrite = await client.run(`INSERT INTO t9 VALUES (2)`).catch((err) => err);
      try {
        client.afterCommit(() => {
          hooks.push("afterCommit");
        });
      } catch (err) {
        lateHook = err;
      }
      lateTransaction = await client
        .transaction(async () => client.run(`INSERT INTO t9 VALUES (3)`))
        .catch((err) => err);
      callbackDone();
    });
    const txOutcome = tx.then(
      () => null,
      (err) => err,
    );

    const admin = new Bun.SQL(scratch.url);
    try {
      await admin.unsafe(`SELECT pg_terminate_backend($1)`, [await pidReady]);
    } finally {
      await admin.close();
    }
    expect(await txOutcome).toBeInstanceOf(Error);
    killed();
    await callbackFinished;
    await tick();

    expect(lateWrite).toBeInstanceOf(DbTransactionAbortedError);
    expect(lateHook).toBeInstanceOf(DbTransactionAbortedError);
    expect(lateTransaction).toBeInstanceOf(DbTransactionAbortedError);
    expect(hooks).toEqual([]);
    expect(await client.query(`SELECT id FROM t9 ORDER BY id`)).toEqual([]);
  });

  test("a detached statement after COMMIT still runs on the pool", async () => {
    await client.run(`CREATE TABLE t9c (id integer PRIMARY KEY)`);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let detached!: Promise<unknown>;
    await client.transaction(async () => {
      await client.run(`INSERT INTO t9c VALUES (1)`);
      detached = gate.then(() => client.run(`INSERT INTO t9c VALUES (2)`));
    });
    release();
    await detached;
    expect(await client.query(`SELECT id FROM t9c ORDER BY id`)).toEqual([{ id: 1 }, { id: 2 }]);
  });

  // Review B1: the callback returned, so the context is closed, but COMMIT is
  // still in flight. A deferred constraint trigger holds it, then fails it. A
  // detached write and hook in that window must wait for the outcome and fail.
  test("a detached write during a COMMIT that fails never reaches the pool", async () => {
    await client.run(`CREATE TABLE b1 (id integer PRIMARY KEY)`);
    await client.run(`CREATE TABLE b1_side (id integer PRIMARY KEY)`);
    await client.run(`CREATE FUNCTION b1_fail() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_sleep(0.4); RAISE EXCEPTION 'b1 deferred failure'; END $$`);
    await client.run(`CREATE CONSTRAINT TRIGGER b1_commit AFTER INSERT ON b1
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION b1_fail()`);
    const hooks: string[] = [];
    let detached!: Promise<unknown>;
    const outcome = await client
      .transaction(async () => {
        await client.run(`INSERT INTO b1 VALUES (1)`);
        detached = Bun.sleep(100).then(async () => {
          try {
            client.afterCommit(() => {
              hooks.push("afterCommit");
            });
            client.onCommit(() => {
              hooks.push("onCommit");
            });
            return await client.run(`INSERT INTO b1_side VALUES (1)`);
          } catch (err) {
            return err;
          }
        });
      })
      .then(
        () => null,
        (err) => err,
      );
    expect(outcome).toBeInstanceOf(Error);
    expect(await detached).toBeInstanceOf(DbTransactionAbortedError);
    await tick();
    expect(hooks).toEqual([]);
    expect(await client.query(`SELECT id FROM b1_side`)).toEqual([]);
    expect(await client.query(`SELECT id FROM b1`)).toEqual([]);
  });

  test("a detached write during a COMMIT that succeeds runs after it", async () => {
    await client.run(`CREATE TABLE b1ok (id integer PRIMARY KEY)`);
    await client.run(`CREATE TABLE b1ok_side (id integer PRIMARY KEY)`);
    await client.run(`CREATE FUNCTION b1ok_slow() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_sleep(0.4); RETURN NULL; END $$`);
    await client.run(`CREATE CONSTRAINT TRIGGER b1ok_commit AFTER INSERT ON b1ok
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION b1ok_slow()`);
    const hooks: string[] = [];
    let detached!: Promise<unknown>;
    await client.transaction(async () => {
      await client.run(`INSERT INTO b1ok VALUES (1)`);
      detached = Bun.sleep(100).then(async () => {
        client.afterCommit(() => {
          hooks.push("afterCommit");
        });
        return client.run(`INSERT INTO b1ok_side VALUES (1)`);
      });
    });
    await detached;
    await tick();
    expect(hooks).toEqual(["afterCommit"]);
    expect(await client.query(`SELECT id FROM b1ok_side`)).toEqual([{ id: 1 }]);
  });

  // Review B2: the caller catches a savepoint error and the outer transaction
  // commits. A detached continuation of the rolled-back savepoint must not
  // write or register hooks; the outer transaction stays usable.
  test("a detached continuation of a rolled-back savepoint cannot write", async () => {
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
    await tick();
    expect(hooks).toEqual([]);
    expect(await client.query(`SELECT id FROM b2 ORDER BY id`)).toEqual([{ id: 1 }, { id: 3 }]);
  });

  // Third review B2: a late call on a released savepoint's context runs in its
  // still-open parent. `inTransaction()` and the rollback hooks must see that
  // same parent, or a read cache keeps uncommitted rows after the parent rolls back.
  test("a released savepoint's late call is in the open parent's transaction", async () => {
    await client.run(`CREATE TABLE b2r (id integer PRIMARY KEY, progress text)`);
    await client.run(`INSERT INTO b2r VALUES (1, 'old')`);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let late!: Promise<{ inTx: boolean; row: unknown }>;
    const rolledBack: string[] = [];
    let seen: unknown;
    const outcome = await client
      .transaction(async () => {
        await client.transaction(async () => {
          await client.run(`UPDATE b2r SET progress = 'new' WHERE id = 1`);
          late = gate.then(async () => {
            const row = await client.get(`SELECT progress FROM b2r WHERE id = 1`);
            client.afterRollback(() => rolledBack.push("afterRollback"));
            client.onAttemptRollback(() => rolledBack.push("onAttemptRollback"));
            return { inTx: client.inTransaction(), row };
          });
        });
        release();
        seen = await late;
        throw new Error("parent rolls back");
      })
      .catch((err) => err);
    expect(outcome).toEqual(new Error("parent rolls back"));
    expect(seen).toEqual({ inTx: true, row: { progress: "new" } });
    expect(rolledBack.sort()).toEqual(["afterRollback", "onAttemptRollback"]);
    expect(await client.get(`SELECT progress FROM b2r WHERE id = 1`)).toEqual({ progress: "old" });
  });

  // Re-review B2: the savepoint callback has thrown and its context is
  // closed, but ROLLBACK TO SAVEPOINT is still in flight. A detached write in
  // that window must not fall back to the open outer transaction.
  test("a detached write during a savepoint rollback is rejected", async () => {
    await client.run(`CREATE TABLE b2w (id integer PRIMARY KEY)`);
    let detached!: Promise<unknown>;
    await client.transaction(async () => {
      await client.run(`INSERT INTO b2w VALUES (1)`);
      await client
        .transaction(async () => {
          // A few microtask hops: past the callback's exit, before the
          // ROLLBACK TO SAVEPOINT round trip can finish.
          detached = (async () => {
            for (let i = 0; i < 10; i++) await null;
            try {
              return await client.run(`INSERT INTO b2w VALUES (2)`);
            } catch (err) {
              return err;
            }
          })();
          throw new Error("savepoint fails");
        })
        .catch(() => {});
      expect(await detached).toBeInstanceOf(DbTransactionAbortedError);
    });
    expect(await client.query(`SELECT id FROM b2w ORDER BY id`)).toEqual([{ id: 1 }]);
  });

  test("a detached write during an outermost rollback is rejected as aborted", async () => {
    await client.run(`CREATE TABLE b2o (id integer PRIMARY KEY)`);
    let detached!: Promise<unknown>;
    await client
      .transaction(async () => {
        await client.run(`INSERT INTO b2o VALUES (1)`);
        detached = (async () => {
          for (let i = 0; i < 10; i++) await null;
          try {
            return await client.run(`INSERT INTO b2o VALUES (2)`);
          } catch (err) {
            return err;
          }
        })();
        throw new Error("transaction fails");
      })
      .catch(() => {});
    expect(await detached).toBeInstanceOf(DbTransactionAbortedError);
    expect(await client.query(`SELECT id FROM b2o`)).toEqual([]);
  });

  // A pooled read that runs between an UPDATE and its COMMIT sees the old row.
  // A cache keyed on a write epoch must bump it again at COMMIT, before the
  // writer's caller continues: `onCommit` runs then, `afterCommit` a turn later.
  test("onCommit runs after COMMIT and before transaction() resolves; afterCommit stays deferred", async () => {
    await client.run(`INSERT INTO t VALUES ('oc', 'old', 1)`);
    const seen: string[] = [];
    let release!: () => void;
    const wrote = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Started outside the transaction: it reads on the pool.
    const concurrent = (async () => {
      await wrote;
      return client.get<{ camelCol: string }>(`SELECT "camelCol" FROM t WHERE id = 'oc'`);
    })();
    await client.transaction(async () => {
      await client.run(`UPDATE t SET "camelCol" = 'new' WHERE id = 'oc'`);
      client.onCommit(() => seen.push("onCommit"));
      client.afterCommit(() => {
        seen.push("afterCommit");
      });
      await client.transaction(async () => {
        client.onCommit(() => seen.push("released savepoint"));
      });
      await expect(
        client.transaction(async () => {
          client.onCommit(() => seen.push("rolled-back savepoint"));
          throw new Error("inner");
        }),
      ).rejects.toThrow("inner");
      release();
      expect((await concurrent)?.camelCol).toBe("old");
      expect(seen).toEqual([]);
    });
    expect(seen).toEqual(["onCommit", "released savepoint"]);
    await tick();
    expect(seen).toEqual(["onCommit", "released savepoint", "afterCommit"]);

    seen.length = 0;
    await expect(
      client.transaction(async () => {
        client.onCommit(() => seen.push("rolled-back outer"));
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    client.onCommit(() => seen.push("no transaction"));
    expect(seen).toEqual(["no transaction"]);
  });

  // A fenced autocommit write runs in its own transaction: an observer that
  // registers `onCommit` for it (the API's request memo) sees it run before
  // the write resolves.
  test("a fenced autocommit write runs the onCommit hooks its statement registered before it resolves", async () => {
    const lock = await acquireProcessLock(scratch.url, { waitMs: 0 });
    const seen: string[] = [];
    const fenced: PostgresClient = createPostgresClient(scratch.url, {
      max: 2,
      fence: { ownerPid: lock.pid, ownerBackendStart: lock.backendStart },
      observer: {
        onStatement: (sql) => {
          if (sql.startsWith("UPDATE") && fenced.inTransaction()) {
            fenced.onCommit(() => seen.push("onCommit"));
            fenced.afterCommit(() => {
              seen.push("afterCommit");
            });
          }
        },
      },
    });
    try {
      await fenced.run(`UPDATE t SET "camelCol" = 'fenced' WHERE id = 'oc'`);
      expect(seen).toEqual(["onCommit"]);
      await tick();
      expect(seen).toEqual(["onCommit", "afterCommit"]);
    } finally {
      await fenced.close();
      await lock.release();
    }
  });

  test("a serialization failure retries the whole callback; failed attempts' hooks are discarded", async () => {
    await client.run(`INSERT INTO t VALUES ('ctr', 'x', 0)`);
    const commits: number[] = [];
    const syncCommits: number[] = [];
    let attempts = 0;
    let attemptRollbacks = 0;
    const bump = (label: number) =>
      client.transaction(async () => {
        attempts++;
        client.onAttemptRollback(() => attemptRollbacks++);
        const row = await client.get<{ n: number }>(`SELECT n FROM t WHERE id = 'ctr'`);
        await Bun.sleep(30);
        await client.run(`UPDATE t SET n = $1 WHERE id = 'ctr'`, [(row?.n ?? 0) + 1]);
        client.afterCommit(() => {
          commits.push(label);
        });
        client.onCommit(() => syncCommits.push(label));
      });
    const before = client.retriedAttempts;
    await Promise.all([bump(1), bump(2), bump(3)]);
    await tick();
    expect((await client.get<{ n: number }>(`SELECT n FROM t WHERE id = 'ctr'`))?.n).toBe(3);
    expect(commits.sort()).toEqual([1, 2, 3]);
    expect(syncCommits.sort()).toEqual([1, 2, 3]);
    expect(client.retriedAttempts).toBeGreaterThan(before);
    expect(attempts).toBe(3 + (client.retriedAttempts - before));
    expect(attemptRollbacks).toBe(client.retriedAttempts - before);
  });

  test("a serialization failure the callback swallowed still retries the whole callback", async () => {
    let attempts = 0;
    const value = await client.transaction(async () => {
      attempts += 1;
      await client.run(`INSERT INTO t VALUES ($1, $2, $3)`, [`swallow-${attempts}`, "S", 1]);
      if (attempts === 1) {
        // A caller that logs and continues (the hazard): Postgres has aborted the transaction.
        try {
          await client.run(
            `DO $$ BEGIN RAISE EXCEPTION 'conflict' USING ERRCODE = '40001'; END $$`,
          );
        } catch {
          // swallowed
        }
        try {
          await client.transaction(async () => {
            await client.run(`SELECT 1`);
          });
        } catch {
          // a later statement fails too (25P02); also swallowed
        }
      }
      return attempts;
    });
    expect(value).toBe(2);
    const rows = await client.query<{ id: string }>(
      `SELECT id FROM t WHERE id LIKE 'swallow-%' ORDER BY id`,
    );
    expect(rows.map((row) => row.id)).toEqual(["swallow-2"]);
  });

  test("a serialization failure caught around a savepoint retries the whole callback", async () => {
    let attempts = 0;
    const hooks: number[] = [];
    const value = await client.transaction(async () => {
      attempts += 1;
      const attempt = attempts;
      if (attempt === 1) {
        try {
          await client.transaction(async () => {
            await client.run(
              `DO $$ BEGIN RAISE EXCEPTION 'conflict' USING ERRCODE = '40001'; END $$`,
            );
          });
        } catch {
          // The savepoint rolled back; the outer transaction stays usable.
        }
      }
      await client.run(`INSERT INTO t VALUES ($1, $2, $3)`, [`sp-swallow-${attempt}`, "S", 1]);
      client.afterCommit(() => {
        hooks.push(attempt);
      });
      return attempt;
    });
    await tick();
    expect(value).toBe(2);
    expect(hooks).toEqual([2]);
    const rows = await client.query<{ id: string }>(
      `SELECT id FROM t WHERE id LIKE 'sp-swallow-%' ORDER BY id`,
    );
    expect(rows.map((row) => row.id)).toEqual(["sp-swallow-2"]);
  });

  test("a statement outside a transaction that loses a serialization race runs again", async () => {
    await client.run(`INSERT INTO t VALUES ('solo', 'x', 0)`);
    const before = client.retriedAttempts;
    const updated = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holder = client.transaction(async () => {
      await client.run(`UPDATE t SET n = n + 1 WHERE id = 'solo'`);
      updated.resolve();
      await release.promise;
    });
    await updated.promise;
    // Its snapshot predates the holder's commit, so it fails with 40001 once the holder commits.
    const solo = client.run(`UPDATE t SET n = n + 10 WHERE id = 'solo'`);
    await tick();
    release.resolve();
    await holder;
    expect((await solo).changes).toBe(1);
    expect((await client.get<{ n: number }>(`SELECT n FROM t WHERE id = 'solo'`))?.n).toBe(11);
    expect(client.retriedAttempts).toBe(before + 1);
  });

  test("the observer sees each transaction's attempts, retried SQLSTATEs and outcome", async () => {
    const seen: TransactionObservation[] = [];
    const observed = createPostgresClient(scratch.url, {
      max: 2,
      retry: { maxAttempts: 2, baseBackoffMs: 1, maxBackoffMs: 1 },
      observer: { onTransaction: (info) => seen.push(info) },
    });
    const conflict = `DO $$ BEGIN RAISE EXCEPTION 'conflict' USING ERRCODE = '40001'; END $$`;
    try {
      let attempts = 0;
      await observed.transaction(async () => {
        attempts += 1;
        if (attempts === 1) await observed.run(conflict);
      });
      await expect(observed.transaction(async () => observed.run(conflict))).rejects.toThrow();
      await expect(
        observed.transaction(async () => {
          throw new Error("not retryable");
        }),
      ).rejects.toThrow("not retryable");
      // A savepoint is part of its outermost transaction: no observation of its own.
      await observed.transaction(async () => observed.transaction(async () => undefined));
      expect(seen).toEqual([
        { attempts: 2, retries: ["40001"], outcome: "commit" },
        { attempts: 2, retries: ["40001"], outcome: "exhausted" },
        { attempts: 1, retries: [], outcome: "rollback" },
        { attempts: 1, retries: [], outcome: "commit" },
      ]);
    } finally {
      await observed.close();
    }
  });

  test("tx-replay runs each outermost callback twice and keeps only the second run", async () => {
    const replay = createPostgresClient(scratch.url, { max: 2, txReplay: true });
    try {
      let runs = 0;
      const seen: string[] = [];
      const value = await replay.transaction(async () => {
        runs++;
        await replay.run(`INSERT INTO t VALUES ($1, 'r', 0)`, [`replay-${runs}`]);
        replay.afterCommit(() => {
          seen.push(`commit-${runs}`);
        });
        replay.onAttemptRollback(() => seen.push("attempt"));
        return runs;
      });
      await tick();
      expect(runs).toBe(2);
      expect(value).toBe(2);
      expect(seen).toEqual(["attempt", "commit-2"]);
      const rows = await replay.query<{ id: string }>(
        `SELECT id FROM t WHERE id LIKE 'replay-%' ORDER BY id`,
      );
      expect(rows.map((r) => r.id)).toEqual(["replay-2"]);
      expect(replay.replayedTransactions).toBe(1);
    } finally {
      await replay.close();
    }
  });

  test("a read-only transaction rejects writes", async () => {
    await expect(
      client.transaction(async () => client.run(`INSERT INTO t VALUES ('ro', 'x', 0)`), {
        readOnly: true,
      }),
    ).rejects.toThrow(/read-only transaction/);
  });
});
