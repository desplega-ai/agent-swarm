import { AsyncLocalStorage } from "node:async_hooks";
import {
  type DbClient,
  type DbExecutor,
  type DbParam,
  DbTransactionAbortedError,
  DbTransactionDeadlineError,
  type StatementObserver,
  type TransactionOptions,
} from "@desplega/storage";
import { POSTGRES_CONNECT_TIMEOUT_S, POSTGRES_KEEPALIVE_PARAMS } from "./boot";
import { decodeRows, type ResultColumn, type TimestampFormats } from "./codec";
import { type CheckMessages, mapPostgresError, SQLSTATE } from "./errors";
import { checkOwnerFence, mayWrite, OWNER_FENCE_KEY, type OwnerFence } from "./owner-fence";

/**
 * The Postgres engine client over `Bun.SQL` (decision D14).
 *
 * - One pool. Statements outside a transaction run on any pooled connection.
 * - A transaction pins one connection (`sql.begin`). Client calls made inside
 *   the callback join it through AsyncLocalStorage; a nested `transaction`
 *   becomes a SAVEPOINT on the same connection.
 * - Every connection defaults to SERIALIZABLE (decision D6). A transaction that
 *   fails with SQLSTATE 40001 or 40P01 runs again, whole, with a bounded
 *   jittered backoff. The hooks of a failed attempt are discarded:
 *   `onAttemptRollback` hooks run at once, `afterRollback` hooks run only when
 *   the last attempt fails, `onCommit` and `afterCommit` hooks run only after
 *   COMMIT (`onCommit` before `transaction()` resolves, `afterCommit` on a
 *   later turn). A statement outside a transaction that fails with 40001 or
 *   40P01 changed nothing and runs again, with the same backoff.
 * - `txReplay` (the `--tx-replay` e2e mode) rolls back the first attempt of
 *   every outermost transaction and runs the callback again.
 */

/** The parts of a `Bun.SQL` handle this client uses (pool, transaction or savepoint). */
type SqlHandle = {
  unsafe(text: string, params?: unknown[]): Promise<PgResult>;
};
type TxHandle = SqlHandle & {
  savepoint<T>(fn: (sp: TxHandle) => Promise<T>): Promise<T>;
};
type PoolHandle = SqlHandle & {
  begin<T>(fn: (tx: TxHandle) => Promise<T>): Promise<T>;
  begin<T>(options: string, fn: (tx: TxHandle) => Promise<T>): Promise<T>;
  reserve(): Promise<SqlHandle & { release(): void }>;
  close(opts?: { timeout?: number }): Promise<void>;
};
type PgResult = Record<string, unknown>[] & {
  count?: number | null;
  statement?: { columns?: ResultColumn[] };
};

export type PostgresRetryOptions = {
  /** Attempts in total, the first one included. */
  maxAttempts: number;
  /** Base backoff before attempt 2; doubles per attempt, with full jitter. */
  baseBackoffMs: number;
  /** Upper bound of one backoff. */
  maxBackoffMs: number;
};

export const DEFAULT_POSTGRES_RETRY: PostgresRetryOptions = {
  maxAttempts: 16,
  baseBackoffMs: 5,
  maxBackoffMs: 1000,
};

export type PostgresClientOptions = {
  /** Pool size. */
  max?: number;
  retry?: PostgresRetryOptions;
  /** Roll back the first attempt of each outermost transaction (decision D6 proof). */
  txReplay?: boolean;
  observer?: StatementObserver;
  /**
   * Text formats of timestamptz columns for the read codec (decision D8).
   * Without it every timestamp reads as ISO text with milliseconds and `Z`.
   */
  timestampFormats?: TimestampFormats;
  /**
   * Return rows as the driver gives them, with no read codec. Only for tools
   * that inspect the Postgres catalog itself (check:schema-parity).
   */
  rawValues?: boolean;
  /** SQLite's CHECK failure texts by constraint name, for error messages equal to SQLite's. */
  checkMessages?: CheckMessages;
  /** Called once per retried attempt, with the SQLSTATE that caused it (bench, diagnostics). */
  onRetry?: (sqlstate: string, attempt: number) => void;
  /**
   * Called once per outermost transaction when it ends (bench only: the caller
   * stack is captured only when this is set). `retries` holds the SQLSTATE of
   * each retried attempt; `exhausted` means the last attempt failed retryably.
   */
  onTransactionEnd?: (info: TransactionEndInfo) => void;
  /**
   * The write fence of the one-process lock (owner-fence.ts). Set by the API:
   * each read-write transaction, and each statement outside a transaction that
   * may write, first checks that this process still owns the database.
   */
  fence?: OwnerFence;
};

export type TransactionEndInfo = {
  /** `new Error().stack` at the transaction call. */
  stack: string;
  attempts: number;
  retries: string[];
  outcome: "commit" | "error" | "exhausted";
  /** The transaction was opened `read only`. */
  readOnly: boolean;
};

/**
 * The COMMIT state of one outermost attempt, shared by its savepoints. A
 * detached continuation that runs while COMMIT is in flight waits for it: its
 * statements reach the pool and its hooks run only after Postgres confirms the
 * COMMIT, and they throw `DbTransactionAbortedError` when the COMMIT fails.
 */
type CommitState = {
  phase: "open" | "committing" | "committed" | "aborted";
  settled: Promise<void>;
  settle: () => void;
};

function newCommitState(): CommitState {
  let settle!: () => void;
  const settled = new Promise<void>((resolve) => {
    settle = resolve;
  });
  return { phase: "open", settled, settle };
}

type TxContext = {
  closed: boolean;
  /**
   * Set when this attempt or savepoint rolls back. A callback that still runs
   * after that (the server closed the connection while it awaited non-DB
   * work, or the caller caught a savepoint error) must not write: its
   * statements, transactions and commit hooks throw
   * `DbTransactionAbortedError`. A context inherits the abort of every
   * ancestor. A context that committed is not aborted and keeps the pool
   * fallback.
   */
  aborted: boolean;
  /** The enclosing transaction or savepoint; undefined for the outermost attempt. */
  parent: TxContext | undefined;
  commit: CommitState;
  handle: TxHandle;
  /**
   * Shared by the outermost transaction and its savepoints: the SQLSTATE of a
   * retryable failure (40001, 40P01) that a statement hit, even when the
   * callback caught it. Postgres aborts the transaction either way, so the
   * client retries the whole callback (D6) instead of failing at COMMIT.
   */
  failure: { retryable: string | null };
  afterCommit: (() => void | Promise<void>)[];
  /** Run synchronously after COMMIT, before `transaction()` resolves. */
  onCommit: (() => void)[];
  afterRollback: (() => void)[];
  attemptRollback: (() => void)[];
};

const txContext = new AsyncLocalStorage<TxContext>();

/** Thrown inside `sql.begin` to roll back a replayed first attempt. */
/**
 * A retryable failure (40001, 40P01) that a statement hit and the callback
 * caught, for example around a savepoint. The callback returned, but the
 * transaction must not commit: it rolls back and the whole callback runs again.
 */
class SwallowedRetryableFailure extends Error {
  constructor(readonly errno: string) {
    super(
      `[pg-client] the transaction caught a retryable failure (SQLSTATE ${errno}) and cannot commit`,
    );
  }
}

class ReplayRollback extends Error {
  constructor(readonly value: unknown) {
    super("tx-replay: first attempt rolled back");
  }
}

function isAborted(ctx: TxContext): boolean {
  for (let c: TxContext | undefined = ctx; c; c = c.parent) if (c.aborted) return true;
  return false;
}

function rootOf(ctx: TxContext): TxContext {
  let c = ctx;
  while (c.parent) c = c.parent;
  return c;
}

/**
 * The nearest context that is still open: `ctx` itself, or the parent a
 * released savepoint's late call joins. Statements, hooks and
 * `inTransaction()` all use it, so they agree on where a call runs.
 */
function openAncestor(ctx: TxContext | undefined): TxContext | undefined {
  for (let c = ctx; c; c = c.parent) if (!c.closed) return c;
  return undefined;
}

/**
 * Where a client call on this async context runs. Throws in the context of a
 * rolled-back attempt or savepoint. Returns the nearest open context (a
 * released savepoint's late call joins its still-open parent), or undefined
 * for the pool. While the outermost COMMIT is in flight it waits for the
 * outcome first.
 */
function resolveContext(): TxContext | undefined | Promise<TxContext | undefined> {
  const ctx = txContext.getStore();
  if (!ctx) return undefined;
  if (isAborted(ctx)) throw new DbTransactionAbortedError();
  const open = openAncestor(ctx);
  if (open) return open;
  if (ctx.commit.phase !== "committing") return undefined;
  return ctx.commit.settled.then(() => {
    if (isAborted(ctx)) throw new DbTransactionAbortedError();
    return undefined;
  });
}

/**
 * The context a hook registered now must join, or undefined to run it at
 * once. Throws in a rolled-back context. While COMMIT is in flight the hook
 * joins the outermost attempt: it runs after the COMMIT, or never.
 */
function hookContext(): TxContext | undefined {
  const ctx = txContext.getStore();
  if (!ctx) return undefined;
  if (isAborted(ctx)) throw new DbTransactionAbortedError();
  const open = openAncestor(ctx);
  if (open) return open;
  return ctx.commit.phase === "committing" ? rootOf(ctx) : undefined;
}

function runHooks(hooks: (() => void)[], label: string): void {
  for (const hook of hooks) {
    try {
      hook();
    } catch (err) {
      console.error(`[pg-client] ${label} hook threw:`, err);
    }
  }
}

function sqlstateOf(err: unknown): string | undefined {
  if (typeof err !== "object" || err === null) return undefined;
  const record = err as { errno?: unknown; cause?: unknown };
  if (typeof record.errno === "string") return record.errno;
  return sqlstateOf(record.cause);
}

function isRetryable(err: unknown): boolean {
  const state = sqlstateOf(err);
  return state === SQLSTATE.serializationFailure || state === SQLSTATE.deadlockDetected;
}

function bindParams(params: DbParam[] | undefined): unknown[] {
  if (!params) return [];
  // Bun.SQL binds a JS boolean as boolean and a Uint8Array as bytea. A bigint
  // stays a bigint (int8).
  return params;
}

export class PostgresClient implements DbClient {
  /** Transactions retried after 40001/40P01 (diagnostics). */
  retriedAttempts = 0;
  /** Outermost transactions replayed under `txReplay` (diagnostics). */
  replayedTransactions = 0;
  private savepointCounter = 0;
  private readonly retry: PostgresRetryOptions;

  constructor(
    readonly pool: PoolHandle,
    private readonly options: PostgresClientOptions = {},
  ) {
    this.retry = options.retry ?? DEFAULT_POSTGRES_RETRY;
  }

  private async execute(text: string, params: DbParam[] | undefined): Promise<PgResult> {
    const resolved = resolveContext();
    const ctx = resolved instanceof Promise ? await resolved : resolved;
    const inTransaction = ctx !== undefined;
    const handle: SqlHandle = ctx ? ctx.handle : this.pool;
    if (!inTransaction && this.options.fence && mayWrite(text)) {
      return this.transaction(() => this.execute(text, params));
    }
    for (let attempt = 1; ; attempt++) {
      const started = performance.now();
      try {
        return await handle.unsafe(text, bindParams(params));
      } catch (err) {
        // A statement outside a transaction is its own transaction (D6): one
        // that loses a serialization race changed nothing, so it runs again,
        // with the same bounded backoff. Inside a transaction the whole
        // callback retries instead, even when the callback catches the error.
        if (!inTransaction && isRetryable(err) && attempt < this.retry.maxAttempts) {
          this.retriedAttempts += 1;
          this.options.onRetry?.(sqlstateOf(err) ?? "", attempt);
          await Bun.sleep(this.backoffMs(attempt));
          continue;
        }
        if (inTransaction && isRetryable(err)) ctx.failure.retryable ??= sqlstateOf(err) ?? "";
        throw mapPostgresError(err, this.options.checkMessages);
      } finally {
        this.options.observer?.onStatement?.(text, performance.now() - started);
      }
    }
  }

  async query<T>(text: string, params?: DbParam[]): Promise<T[]> {
    const rows = await this.execute(text, params);
    return this.decode(rows) as T[];
  }

  async get<T>(text: string, params?: DbParam[]): Promise<T | null> {
    const rows = await this.execute(text, params);
    if (rows.length === 0) return null;
    return (this.decode(rows.slice(0, 1) as PgResult, rows.statement?.columns)[0] ??
      null) as T | null;
  }

  private decode(rows: PgResult, columns = rows.statement?.columns): Record<string, unknown>[] {
    if (this.options.rawValues === true) return [...rows] as Record<string, unknown>[];
    return decodeRows(rows, columns, this.options.timestampFormats ?? null);
  }

  async run(text: string, params?: DbParam[]): Promise<{ changes: number }> {
    const rows = await this.execute(text, params);
    return { changes: Number(rows.count ?? 0) };
  }

  async runTimed(
    text: string,
    params?: DbParam[],
  ): Promise<{ changes: number; executionMs: number }> {
    const started = performance.now();
    const { changes } = await this.run(text, params);
    return { changes, executionMs: performance.now() - started };
  }

  async transaction<T>(
    fn: (tx: DbExecutor) => Promise<T>,
    opts: TransactionOptions = {},
  ): Promise<T> {
    const resolved = resolveContext();
    const outer = resolved instanceof Promise ? await resolved : resolved;
    if (outer) return this.savepoint(outer, fn);

    let replayPending = this.options.txReplay === true;
    // The caller stack is captured only for the bench sink: it is not free.
    const stack = this.options.onTransactionEnd ? (new Error().stack ?? "") : "";
    const retries: string[] = [];
    const end = (attempts: number, outcome: TransactionEndInfo["outcome"]) => {
      this.options.onTransactionEnd?.({
        stack,
        retries,
        attempts,
        outcome,
        readOnly: opts.readOnly === true,
      });
      this.options.observer?.onTransaction?.({
        attempts,
        retries,
        outcome: outcome === "error" ? "rollback" : outcome,
      });
    };
    for (let attempt = 1; ; attempt++) {
      if (opts.deadlineAt !== undefined && Date.now() > opts.deadlineAt) {
        throw new DbTransactionDeadlineError();
      }
      const replaying = replayPending;
      replayPending = false;
      let ctx: TxContext | undefined;
      try {
        const value = await this.pool.begin(
          (opts.isolation === "read committed" ? "isolation level read committed " : "") +
            (opts.readOnly ? "read only" : "read write"),
          async (handle) => {
            ctx = {
              closed: false,
              aborted: false,
              parent: undefined,
              commit: newCommitState(),
              handle,
              failure: { retryable: null },
              afterCommit: [],
              onCommit: [],
              afterRollback: [],
              attemptRollback: [],
            };
            const active = ctx;
            if (this.options.fence && !opts.readOnly) {
              await checkOwnerFence(handle, this.options.fence);
            }
            let result: T;
            try {
              result = await txContext.run(active, () => fn(this.boundExecutor(active)));
            } catch (err) {
              // Marked before ROLLBACK starts, as for a savepoint: a detached
              // call during the rollback gets the typed abort error.
              active.aborted = true;
              throw err;
            }
            // A serialization failure inside a savepoint that the callback caught
            // leaves the outer transaction usable, but its reads are no longer
            // serializable: roll back and run the whole callback again.
            if (active.failure.retryable !== null) {
              throw new SwallowedRetryableFailure(active.failure.retryable);
            }
            if (replaying) throw new ReplayRollback(result);
            if (opts.deadlineAt !== undefined && Date.now() > opts.deadlineAt) {
              throw new DbTransactionDeadlineError();
            }
            active.closed = true;
            active.commit.phase = "committing";
            return result;
          },
        );
        // Committed.
        const committed = ctx as TxContext | undefined;
        if (committed) {
          committed.closed = true;
          committed.commit.phase = "committed";
          runHooks(committed.onCommit, "onCommit");
          for (const hook of committed.afterCommit) this.scheduleHook(hook);
          // After the hooks: a late registration from now on runs at once.
          committed.commit.settle();
        }
        end(attempt, "commit");
        return value;
      } catch (rawErr) {
        const failed = ctx as TxContext | undefined;
        if (failed) {
          failed.closed = true;
          failed.aborted = true;
          failed.commit.phase = "aborted";
          failed.commit.settle();
        }
        if (rawErr instanceof ReplayRollback) {
          this.replayedTransactions += 1;
          if (failed) runHooks(failed.attemptRollback, "onAttemptRollback");
          attempt -= 1; // the replayed attempt does not count against retries
          continue;
        }
        const err = mapPostgresError(rawErr, this.options.checkMessages);
        if (failed) runHooks(failed.attemptRollback, "onAttemptRollback");
        // A retryable failure the callback swallowed still aborted the transaction.
        const retryState = isRetryable(rawErr)
          ? (sqlstateOf(rawErr) ?? "")
          : (failed?.failure.retryable ?? null);
        if (retryState !== null && attempt < this.retry.maxAttempts) {
          this.retriedAttempts += 1;
          this.options.onRetry?.(retryState, attempt);
          retries.push(retryState);
          await Bun.sleep(this.backoffMs(attempt));
          continue;
        }
        if (failed) runHooks(failed.afterRollback, "afterRollback");
        end(attempt, retryState !== null ? "exhausted" : "error");
        throw err;
      }
    }
  }

  private backoffMs(attempt: number): number {
    const cap = Math.min(this.retry.maxBackoffMs, this.retry.baseBackoffMs * 2 ** (attempt - 1));
    return Math.random() * cap;
  }

  private async savepoint<T>(outer: TxContext, fn: (tx: DbExecutor) => Promise<T>): Promise<T> {
    this.savepointCounter += 1;
    // afterCommit hooks wait in their own list until the savepoint is
    // released: a savepoint that rolls back drops its writes, so it drops
    // their hooks too. The other hook lists are the outermost transaction's.
    const savepointHooks: (() => void | Promise<void>)[] = [];
    const savepointCommitHooks: (() => void)[] = [];
    let result: T;
    let inner: TxContext | undefined;
    try {
      result = await outer.handle.savepoint(async (sp) => {
        inner = {
          closed: false,
          aborted: false,
          parent: outer,
          commit: outer.commit,
          handle: sp,
          failure: outer.failure,
          afterCommit: savepointHooks,
          onCommit: savepointCommitHooks,
          afterRollback: outer.afterRollback,
          attemptRollback: outer.attemptRollback,
        };
        const active = inner;
        try {
          return await txContext.run(active, () => fn(this.boundExecutor(active)));
        } catch (err) {
          // Marked before ROLLBACK TO SAVEPOINT starts: once `closed` is set, a
          // detached call that saw no abort would fall back to the open parent.
          active.aborted = true;
          throw err;
        } finally {
          active.closed = true;
        }
      });
    } catch (err) {
      // ROLLBACK TO SAVEPOINT dropped its writes: a detached continuation of
      // the savepoint callback must not write into the outer transaction.
      // Also covers a failed RELEASE, after the callback returned.
      if (inner) inner.aborted = true;
      if (isRetryable(err)) outer.failure.retryable ??= sqlstateOf(err) ?? "";
      throw mapPostgresError(err, this.options.checkMessages);
    }
    outer.afterCommit.push(...savepointHooks);
    outer.onCommit.push(...savepointCommitHooks);
    return result;
  }

  /**
   * The executor a transaction callback receives: bound to that attempt (or
   * savepoint), it runs on the attempt's connection even outside its async
   * context, and it throws once the attempt ends. A retained handle can then
   * never write through the pool after a rollback.
   */
  private boundExecutor(ctx: TxContext): DbExecutor {
    const guard = <R>(call: () => Promise<R>): Promise<R> => {
      if (ctx.closed) {
        return Promise.reject(
          new Error("[pg-client] transaction handle used after its transaction ended"),
        );
      }
      return txContext.run(ctx, call);
    };
    return {
      query: <T>(text: string, params?: DbParam[]) => guard(() => this.query<T>(text, params)),
      get: <T>(text: string, params?: DbParam[]) => guard(() => this.get<T>(text, params)),
      run: (text: string, params?: DbParam[]) => guard(() => this.run(text, params)),
    };
  }

  afterCommit(fn: () => void | Promise<void>): void {
    const ctx = hookContext();
    if (ctx) {
      ctx.afterCommit.push(fn);
      return;
    }
    this.scheduleHook(fn);
  }

  onCommit(fn: () => void): void {
    const ctx = hookContext();
    if (ctx) ctx.onCommit.push(fn);
    else runHooks([fn], "onCommit");
  }

  afterRollback(fn: () => void): void {
    openAncestor(txContext.getStore())?.afterRollback.push(fn);
  }

  onAttemptRollback(fn: () => void): void {
    openAncestor(txContext.getStore())?.attemptRollback.push(fn);
  }

  /** True when a statement made now would run inside a transaction (see `resolveContext`). */
  inTransaction(): boolean {
    return openAncestor(txContext.getStore()) !== undefined;
  }

  private scheduleHook(fn: () => void | Promise<void>): void {
    // Next turn, outside any transaction context, so the hook's own client
    // calls run on the pool.
    setTimeout(() => {
      txContext.exit(() => {
        try {
          const result = fn();
          if (result && typeof result.then === "function") {
            result.then(undefined, (err) =>
              console.error("[pg-client] afterCommit hook rejected:", err),
            );
          }
        } catch (err) {
          console.error("[pg-client] afterCommit hook threw:", err);
        }
      });
    }, 0);
  }

  /**
   * Statements that Postgres refuses inside a transaction (CREATE or DROP
   * INDEX CONCURRENTLY), each autocommitted on one reserved connection. A
   * fenced client's plain statement runs in a write transaction (`execute`),
   * where they fail with SQLSTATE 25001. Ownership is kept: with a fence, each
   * `run` first checks on that connection, in a short transaction, that this
   * process still owns the database, and throws `OwnershipLostError` if not.
   * `unfenced` skips the check: only for a statement that writes nothing, such
   * as releasing a session lock the callback took.
   *
   * With a fence, the session also holds the write fence (owner-fence.ts) in
   * shared mode from before the first statement until the callback ends: a
   * transaction-level hold would end at each check's COMMIT, before the
   * statement it guards. So a new owner's drain waits for a statement that
   * is still running here (a CONCURRENTLY build takes minutes), and the next
   * `run` after the takeover fails its check: a stale builder stops.
   */
  async autocommit<T>(
    fn: (
      run: (text: string) => Promise<Record<string, unknown>[]>,
      unfenced: (text: string) => Promise<Record<string, unknown>[]>,
    ) => Promise<T>,
  ): Promise<T> {
    if (this.inTransaction()) {
      throw new Error("[pg-client] autocommit() was called inside a transaction");
    }
    const conn = await this.pool.reserve();
    const fence = this.options.fence;
    const unfenced = async (text: string) => [...(await conn.unsafe(text))];
    let fencePid: number | null = null;
    try {
      if (fence) {
        const [held] = await conn.unsafe(
          "SELECT pg_advisory_lock_shared($1), pg_backend_pid() AS pid",
          [OWNER_FENCE_KEY],
        );
        fencePid = Number(held?.pid);
      }
      return await fn(async (text) => {
        if (fence) {
          await conn.unsafe("BEGIN");
          try {
            await checkOwnerFence(conn, fence);
            await conn.unsafe("COMMIT");
          } catch (err) {
            await conn.unsafe("ROLLBACK").catch(() => {});
            throw err;
          }
        }
        return unfenced(text);
      }, unfenced);
    } finally {
      if (fencePid !== null) {
        const released = await conn
          .unsafe("SELECT pg_advisory_unlock_shared($1) AS released", [OWNER_FENCE_KEY])
          .then(
            (rows) => rows[0]?.released === true,
            () => false,
          );
        // A pooled session that kept the fence would block every later
        // takeover: end that session instead of handing it back.
        if (!released) {
          await this.pool.unsafe("SELECT pg_terminate_backend($1)", [fencePid]).catch(() => {});
        }
      }
      conn.release();
    }
  }

  async close(): Promise<void> {
    await this.pool.close({ timeout: 5 });
  }
}

export type PostgresConnectionOptions = {
  url: string;
  max?: number;
};

/**
 * Seconds a pooled connection may stay idle before the pool closes it. Shorter
 * than the idle timeouts of common NAT gateways and load balancers (4 minutes
 * and more), which drop an idle connection without a FIN: a request on such a
 * connection would hang until the kernel gives up on it.
 */
export const POSTGRES_POOL_IDLE_TIMEOUT_S = 60;

/**
 * Open the pool with the session defaults of decision D6 (SERIALIZABLE, UTC)
 * and JIT off.
 *
 * JIT: the API runs short statements. The planner prices some of them above
 * `jit_above_cost` (the session tree summary, the user-scoped task list), and
 * LLVM then spends 0.2-3.6 s compiling a statement that runs in 50-150 ms.
 * Measured on a copy of production data: the session tree statement took
 * 3.8 s with JIT and 0.15 s without.
 */
export function openPostgresPool(options: PostgresConnectionOptions): PoolHandle {
  return new Bun.SQL({
    url: options.url,
    max: options.max ?? 10,
    idleTimeout: POSTGRES_POOL_IDLE_TIMEOUT_S,
    connectionTimeout: POSTGRES_CONNECT_TIMEOUT_S,
    connection: {
      default_transaction_isolation: "serializable",
      TimeZone: "UTC",
      jit: "off",
      // pgvector's HNSW scan (memory search): a wider candidate list for recall,
      // and an iterative scan that keeps going until the filtered LIMIT fills.
      // Custom settings: harmless on a server without pgvector.
      "hnsw.ef_search": "100",
      "hnsw.iterative_scan": "relaxed_order",
      ...POSTGRES_KEEPALIVE_PARAMS,
    },
  }) as unknown as PoolHandle;
}

export function createPostgresClient(
  url: string,
  options: PostgresClientOptions = {},
): PostgresClient {
  return new PostgresClient(openPostgresPool({ url, max: options.max }), options);
}

export function isInPostgresTransaction(): boolean {
  const ctx = txContext.getStore();
  return ctx !== undefined && !ctx.closed;
}
