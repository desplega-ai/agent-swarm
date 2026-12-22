import type { DbParam } from "../client";
import { likeAsciiCi } from "../dialect";
import type { SqlExecutor } from "../executor";
import { type SqlQuery, sql, sqlIdent, sqlJoin } from "../sql";

/**
 * Domain: maintenance sweeps that walk rows of other domains by key (the boot
 * scrub sweep), and their progress rows in `seed_state` (kind `maintenance`).
 * Table and column names come from code, never from input.
 */

/** One table of a keyed text sweep. */
export type KeyedTextTable = {
  table: string;
  /** Unique TEXT row key. Returned as `id`. */
  idColumn: string;
  /** Only rows where this column equals this value. */
  whereEquals?: { column: string; value: string };
};

export interface MaintenanceRepository {
  /**
   * Whether the database belongs to a swarm that already started: it holds an agent, a task, a
   * script, a skill, a workflow, a schedule, an extension, or a record of a content seeder.
   */
  hasSwarmContent(): Promise<boolean>;
  /** `seededHash` of the `('maintenance', key)` row, or null. */
  getState(key: string): Promise<string | null>;
  /** Upsert `('maintenance', key)` with `value`, stamped with the engine time (`YYYY-MM-DD HH:MM:SS`). */
  setState(key: string, value: string): Promise<void>;
  /** Delete the maintenance rows whose key matches a LIKE pattern that escapes with `!`. */
  deleteStatesLike(pattern: string): Promise<void>;
  /** Delete the `boot-scrub-skipped-v<N>` rows with N <= `version`. */
  deleteSkippedBootScrubVersions(version: number): Promise<void>;
  /**
   * The next `limit` rows with key > `after`, in key order (unique, so total).
   * Each row has `id` plus the named columns.
   */
  scanKeyedBatch(
    target: KeyedTextTable,
    columns: readonly string[],
    after: string,
    limit: number,
  ): Promise<Record<string, string | null>[]>;
  /**
   * Compare-and-set one row: write `set` only while every `expect` column still
   * holds its value and every `expectNull` column is NULL. Returns true when it wrote.
   */
  compareAndSetRow(
    target: KeyedTextTable,
    id: string,
    set: Readonly<Record<string, DbParam>>,
    expect: Readonly<Record<string, DbParam>>,
    expectNull: readonly string[],
  ): Promise<boolean>;
}

export abstract class BaseMaintenanceRepository implements MaintenanceRepository {
  constructor(protected readonly db: SqlExecutor) {}

  async hasSwarmContent(): Promise<boolean> {
    const row = await this.db.get(sql`
      SELECT 1 AS present
      WHERE EXISTS (SELECT 1 FROM seed_state WHERE kind IN ('script', 'skill', 'workflow', 'schedule'))
        OR EXISTS (SELECT 1 FROM agents)
        OR EXISTS (SELECT 1 FROM agent_tasks)
        OR EXISTS (SELECT 1 FROM scripts)
        OR EXISTS (SELECT 1 FROM skills)
        OR EXISTS (SELECT 1 FROM workflows)
        OR EXISTS (SELECT 1 FROM scheduled_tasks)
        OR EXISTS (SELECT 1 FROM extensions)`);
    return row !== null;
  }

  async getState(key: string): Promise<string | null> {
    const row = await this.db.get<{ seededHash: string }>(
      sql`SELECT "seededHash" FROM seed_state WHERE kind = 'maintenance' AND key = ${key}`,
    );
    return row?.seededHash ?? null;
  }

  /**
   * `seededAt` is a TEXT column on every engine: the engine time rendered as
   * `YYYY-MM-DD HH:MM:SS` text differs per engine.
   */
  abstract setState(key: string, value: string): Promise<void>;

  async deleteStatesLike(pattern: string): Promise<void> {
    await this.db.run(
      sql`DELETE FROM seed_state WHERE kind = 'maintenance' AND ${likeAsciiCi(sql`key`, sql`${pattern}`, "!")}`,
    );
  }

  abstract deleteSkippedBootScrubVersions(version: number): Promise<void>;

  scanKeyedBatch(
    target: KeyedTextTable,
    columns: readonly string[],
    after: string,
    limit: number,
  ): Promise<Record<string, string | null>[]> {
    const id = sqlIdent(target.idColumn);
    const selected = sqlJoin(
      [sql`${id} AS id`, ...columns.map((column) => sql`${sqlIdent(column)}`)],
      sql`, `,
    );
    return this.db.query<Record<string, string | null>>(sql`
      SELECT ${selected} FROM ${sqlIdent(target.table)}
      WHERE ${this.filter(target)}${id} > ${after} ORDER BY ${id} ASC LIMIT ${limit}`);
  }

  async compareAndSetRow(
    target: KeyedTextTable,
    id: string,
    set: Readonly<Record<string, DbParam>>,
    expect: Readonly<Record<string, DbParam>>,
    expectNull: readonly string[],
  ): Promise<boolean> {
    const result = await this.db.run(
      this.compareAndSetStatement(target, id, set, expect, expectNull),
    );
    return result.changes > 0;
  }

  /** The UPDATE of `compareAndSetRow`, with no RETURNING clause. */
  protected compareAndSetStatement(
    target: KeyedTextTable,
    id: string,
    set: Readonly<Record<string, DbParam>>,
    expect: Readonly<Record<string, DbParam>>,
    expectNull: readonly string[],
  ): SqlQuery {
    const sets = sqlJoin(
      Object.entries(set).map(([column, value]) => sql`${sqlIdent(column)} = ${value}`),
      sql`, `,
    );
    const guards = [
      ...Object.entries(expect).map(
        ([column, value]) => sql`${sqlIdent(column)} IS NOT DISTINCT FROM ${value}`,
      ),
      ...expectNull.map((column) => sql`${sqlIdent(column)} IS NULL`),
    ];
    const guard = guards.length === 0 ? sql`` : sql` AND ${sqlJoin(guards, sql` AND `)}`;
    return sql`
      UPDATE ${sqlIdent(target.table)} SET ${sets}
      WHERE ${this.filter(target)}${sqlIdent(target.idColumn)} = ${id}${guard}`;
  }

  private filter(target: KeyedTextTable): SqlQuery {
    return target.whereEquals
      ? sql`${sqlIdent(target.whereEquals.column)} = ${target.whereEquals.value} AND `
      : sql``;
  }
}
