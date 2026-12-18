import type { DbClient } from "@desplega/storage";

/**
 * Start-time statements of the Postgres engine (the API start in
 * `src/be/db/runtime.ts` reaches them through the composition root).
 */

/** A column whose values may be sealed (encrypted JSON that starts with a prefix). */
export type PostgresSealedColumn = { table: string; column: string };

const PLAIN_IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The read codec turns a boolean into 0/1 (the SQLite value shape). */
function truthy(value: unknown): boolean {
  return value === true || value === 1;
}

function quoteIdent(name: string): string {
  if (!PLAIN_IDENT.test(name)) throw new Error(`Not a plain identifier: ${name}`);
  return `"${name}"`;
}

/** True when the current schema holds no table or view: this start creates the database. */
export async function isEmptyPostgresDatabase(client: DbClient): Promise<boolean> {
  const row = await client.get<{ present: number | boolean }>(
    `SELECT EXISTS(
       SELECT 1 FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = current_schema() AND c.relkind IN ('r', 'v', 'p', 'm')
     ) AS present`,
  );
  return !truthy(row?.present);
}

/** True when the pgvector extension is installed in this database. */
export async function hasPgvector(client: DbClient): Promise<boolean> {
  const row = await client.get<{ present: number | boolean }>(
    `SELECT EXISTS(SELECT 1 FROM pg_extension WHERE extname = 'vector') AS present`,
  );
  return truthy(row?.present);
}

/**
 * True when any secret config row, OAuth app secret, OAuth token set, or sealed
 * replay value is stored encrypted. The API then must reuse its key. The same
 * rule as the SQLite probe (`packages/storage-sqlite/src/boot/secrets-probe.ts`).
 */
export async function hasEncryptedSecretRowsPostgres(
  client: DbClient,
  sealedColumns: readonly PostgresSealedColumn[],
  sealedPrefix: string,
): Promise<boolean> {
  const arms = sealedColumns.map(
    ({ table, column }) =>
      `UNION ALL SELECT 1 FROM ${quoteIdent(table)} WHERE left(${quoteIdent(column)}, $1) = $2`,
  );
  const row = await client.get<{ present: number | boolean }>(
    `SELECT EXISTS(
       SELECT 1 FROM swarm_config WHERE "isSecret" AND encrypted
       UNION ALL
       SELECT 1 FROM oauth_apps
         WHERE "clientSecretEncrypted" AND "clientSecret" IS NOT NULL
       UNION ALL
       SELECT 1 FROM oauth_authorizations WHERE "tokensEncrypted"
       ${arms.join("\n       ")}
     ) AS present`,
    [sealedPrefix.length, sealedPrefix],
  );
  return truthy(row?.present);
}

/** Key of the session advisory lock one API process holds for its whole life (decision D16). */
export const PROCESS_LOCK_KEY = 7_365_420_302n;

/** Key of the write fence of that lock (owner-fence.ts). */
export const OWNER_FENCE_KEY = PROCESS_LOCK_KEY + 1n;

/** Delay between two tries of a new owner to take the write fence. */
const FENCE_DRAIN_POLL_MS = 25;

export type ProcessLockOptions = {
  /** How long a second process waits for the lock before it gives up. */
  waitMs: number;
  /** Delay between two attempts. */
  pollMs?: number;
  /**
   * Called once when the lock session ends while the lock is held (a
   * database restart, a dropped connection, a terminated backend). Postgres
   * releases a session lock with its session, so a second process may now
   * take it: the holder must stop writing. Without it, no watch runs.
   */
  onLost?: (reason: string) => void;
  /** How often the watch checks the lock session (default 1000 ms). */
  watchMs?: number;
  /**
   * How long one check may wait for its answer before the lock counts as lost
   * (default 10000 ms). A connection that died without a FIN or RST (the
   * database came back on another address, the network drops packets) never
   * answers, and the kernel gives up on it only after about 15 minutes.
   */
  watchTimeoutMs?: number;
};

/**
 * Server-side TCP keepalive of a session, as startup parameters (seconds).
 * When the API's side of a connection is gone without a FIN (a network cut),
 * the server ends the backend after about 25 s of silence, so its session
 * lock is released and a restarted API can take it. Without them, the server
 * keeps the backend for the operating system default (2 hours on Linux).
 */
export const POSTGRES_KEEPALIVE_PARAMS = {
  tcp_keepalives_idle: "10",
  tcp_keepalives_interval: "5",
  tcp_keepalives_count: "3",
} as const;

/** Seconds to wait for a new connection (Bun's default is 30). */
export const POSTGRES_CONNECT_TIMEOUT_S = 10;

export type ProcessLock = {
  /** Backend pid of the lock session (the write fence checks it, owner-fence.ts). */
  pid: number;
  /** `backend_start` of the lock session as text: with the pid it rules out pid reuse. */
  backendStart: string;
  release(): Promise<void>;
};

/** Thrown when another API process holds the one-process lock of this database. */
export class ProcessLockHeldError extends Error {
  constructor(waitedMs: number) {
    super(
      `[storage] another API process holds this Postgres database (session advisory lock ${PROCESS_LOCK_KEY}). ` +
        `Waited ${Math.round(waitedMs / 1000)} s. One API process per database: stop the other process first.`,
    );
    this.name = "ProcessLockHeldError";
  }
}

/**
 * The one-process guard (decision D16): a session advisory lock on a dedicated
 * connection, held until `release()` or until the process exits. A second
 * process polls for `waitMs`, then fails with `ProcessLockHeldError`.
 */
export async function acquireProcessLock(
  url: string,
  options: ProcessLockOptions,
): Promise<ProcessLock> {
  const pollMs = options.pollMs ?? 500;
  // A dedicated one-connection pool: the lock lives as long as this session.
  const conn = new Bun.SQL({
    url,
    max: 1,
    idleTimeout: 0,
    maxLifetime: 0,
    connectionTimeout: POSTGRES_CONNECT_TIMEOUT_S,
    connection: POSTGRES_KEEPALIVE_PARAMS,
  });
  const started = Date.now();
  let lockPid = 0;
  let lockBackendStart = "";
  try {
    for (;;) {
      const rows = (await conn.unsafe(
        `SELECT pg_try_advisory_lock($1) AS locked, pg_backend_pid() AS pid,
                (SELECT backend_start::text FROM pg_stat_activity WHERE pid = pg_backend_pid()) AS backend_start`,
        [PROCESS_LOCK_KEY],
      )) as { locked: boolean; pid: number; backend_start: string | null }[];
      if (rows[0]?.locked === true) {
        lockPid = Number(rows[0].pid);
        lockBackendStart = String(rows[0].backend_start ?? "");
        // A backend ended or restarted under a statement of this session fails
        // the statement itself (the pool reconnects only for the next one):
        // the lock is gone, the same outcome as a poll on a new session.
        const sessionLost = (err: unknown): never => {
          throw new Error(
            `[storage] the lock session ended while waiting for the write fence (backend ${lockPid}): ${err instanceof Error ? err.message : String(err)}: not starting without the one-process lock`,
            { cause: err },
          );
        };
        // Drain the write fence (owner-fence.ts): wait for every write
        // transaction and in-flight CONCURRENTLY index statement a previous
        // owner started, then let the fence go. A transaction it starts from
        // now on sees that it lost the lock. Tried, never waited on: a
        // waiting statement holds a snapshot, and CREATE INDEX CONCURRENTLY
        // waits for older snapshots while its session holds the fence, so a
        // blocking wait here would deadlock with the build.
        for (let waiting = false; ; waiting = true) {
          const [fence] = await conn
            .unsafe("SELECT pg_try_advisory_lock($1) AS locked", [OWNER_FENCE_KEY])
            .catch(sessionLost);
          if (fence?.locked === true) break;
          if (!waiting) {
            console.log(
              "[storage] waiting for the previous API process's in-flight writes and index builds to finish",
            );
          }
          await Bun.sleep(FENCE_DRAIN_POLL_MS);
        }
        // The pool reconnects by itself: a poll can run on a new session that
        // never held the process lock. Release the fence and check, in one
        // statement, that this is still the session that took the lock.
        const [owner] = (await conn
          .unsafe(
            `SELECT pg_advisory_unlock($1) AS unlocked, pg_backend_pid() AS pid, EXISTS (
             SELECT 1 FROM pg_locks
              WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND granted
                AND ((classid::bigint << 32) | objid::bigint) = $2) AS held`,
            [OWNER_FENCE_KEY, PROCESS_LOCK_KEY],
          )
          .catch(sessionLost)) as { pid: number; held: boolean }[];
        if (Number(owner?.pid) !== lockPid || owner?.held !== true) {
          throw new Error(
            `[storage] the lock session ended while waiting for the write fence (backend ${lockPid}, now ${owner?.pid}): not starting without the one-process lock`,
          );
        }
        break;
      }
      const waited = Date.now() - started;
      if (waited >= options.waitMs) throw new ProcessLockHeldError(waited);
      await Bun.sleep(Math.min(pollMs, options.waitMs - waited));
    }
  } catch (err) {
    await conn.close({ timeout: 1 }).catch(() => {});
    throw err;
  }
  let released = false;
  let watch: ReturnType<typeof setInterval> | undefined;
  const onLost = options.onLost;
  if (onLost) {
    // The pool reconnects by itself after a restart, on a new session that
    // holds no lock: check the backend pid and the granted lock, not only
    // that a query succeeds.
    let checking = false;
    const watchTimeoutMs = options.watchTimeoutMs ?? 10_000;
    const lost = (reason: string) => {
      if (released || watch === undefined) return;
      clearInterval(watch);
      watch = undefined;
      onLost(reason);
    };
    watch = setInterval(() => {
      if (checking || released) return;
      checking = true;
      // A dead connection never answers: the lock counts as lost after the
      // deadline. After an event-loop stall the timer can run before the
      // answer that waits in the socket is read, so the deadline gives I/O
      // one more turn (500 ms) before it decides.
      let settled = false;
      const deadline = setTimeout(() => {
        const confirm = setTimeout(() => {
          if (!settled) lost(`the lock session did not answer within ${watchTimeoutMs} ms`);
        }, 500);
        confirm.unref?.();
      }, watchTimeoutMs);
      deadline.unref?.();
      (
        conn.unsafe(
          `SELECT pg_backend_pid() AS pid, EXISTS (
             SELECT 1 FROM pg_locks
              WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND granted
                AND ((classid::bigint << 32) | objid::bigint) = $1) AS held`,
          [PROCESS_LOCK_KEY],
        ) as Promise<{ pid: number; held: boolean }[]>
      )
        .then((rows) => {
          const row = rows[0];
          if (!row || Number(row.pid) !== lockPid) lost("the lock session ended (new backend)");
          else if (row.held !== true) lost("the lock session no longer holds the lock");
        })
        .catch((err: unknown) =>
          lost(`the lock session failed: ${err instanceof Error ? err.message : String(err)}`),
        )
        .finally(() => {
          settled = true;
          clearTimeout(deadline);
          checking = false;
        });
    }, options.watchMs ?? 1000);
    watch.unref?.();
  }
  return {
    pid: lockPid,
    backendStart: lockBackendStart,
    async release() {
      if (released) return;
      released = true;
      if (watch) clearInterval(watch);
      // Bounded: on a dead connection the unlock never answers. Closing the
      // session releases the lock anyway.
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        conn.unsafe("SELECT pg_advisory_unlock($1)", [PROCESS_LOCK_KEY]).catch(() => {}),
        new Promise((done) => {
          timer = setTimeout(done, 2_000);
        }),
      ]);
      clearTimeout(timer);
      await conn.close({ timeout: 1 }).catch(() => {});
    },
  };
}
