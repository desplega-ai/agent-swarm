// Runs Wrapped SQL through `POST /api/db-query`: at most 2 at a time for the
// whole page, a 429 retried after its Retry-After, any other failure as null.

import { api } from "@/api/client";
import type { DbQueryDialect, DbQueryResponse } from "@/api/types";
import { type ParamName, rowObjects, type WrappedSql } from "./queries";
import { dbQueryErrorStatus } from "./query-error";

const MAX_CONCURRENT = 2;
const MAX_429_RETRIES = 3;
/**
 * The concurrency cap answers 429 with `Retry-After: 1` (src/http/db-query.ts).
 * `api.dbQuery` throws before the caller sees the headers, so this is that value.
 */
const RETRY_AFTER_MS = 1000;

let running = 0;
const waiting: (() => void)[] = [];

async function acquire(): Promise<void> {
  if (running < MAX_CONCURRENT) {
    running++;
    return;
  }
  // `release` hands its slot to the first waiter, so `running` stays the same.
  await new Promise<void>((resolve) => waiting.push(resolve));
}

function release(): void {
  const next = waiting.shift();
  if (next) next();
  else running--;
}

/** One db-query call in a slot. A 429 frees the slot, waits, and tries again. */
export async function runDbQuery(sql: string, params?: unknown[]): Promise<DbQueryResponse> {
  for (let attempt = 0; ; attempt++) {
    await acquire();
    try {
      return await api.dbQuery(sql, params);
    } catch (error) {
      if (attempt >= MAX_429_RETRIES || dbQueryErrorStatus(error) !== 429) throw error;
    } finally {
      release();
    }
    await new Promise((resolve) => setTimeout(resolve, RETRY_AFTER_MS));
  }
}

export type ParamValues = Partial<Record<ParamName, string | number>>;

/** Parsed rows, or null when the query fails for any reason (old schema, timeout, denied). */
export async function runWrappedSql<Row>(
  query: WrappedSql<Row>,
  dialect: DbQueryDialect,
  values: ParamValues,
): Promise<Row[] | null> {
  try {
    const res = await runDbQuery(
      query.sql[dialect],
      query.params.map((name) => values[name]),
    );
    return rowObjects(res.columns, res.rows).map(query.parse);
  } catch {
    return null;
  }
}
