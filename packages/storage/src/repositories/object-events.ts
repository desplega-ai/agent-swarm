import type { SqlExecutor } from "../executor";
import { sql, sqlJoin } from "../sql";

/** One row of `object_events`. The kinds and refs are those of `links`. */
export type ObjectEventRow = {
  id: string;
  kind: string;
  ref: string;
  verb: string;
  actor: string | null;
  occurredAt: string;
  source: string;
  data: string | null;
  dedupKey: string;
  createdAt: string;
};

/** Under the 2,700 bytes of a Postgres index row, also with the rest of the key. */
const MAX_REF_BYTES = 2_000;

export class ObjectEventsRepository {
  constructor(private readonly db: SqlExecutor) {}

  /** Stores the events with a new `dedupKey` and returns how many there were. */
  async insertEvents(rows: readonly ObjectEventRow[]): Promise<number> {
    const events = rows.filter((row) => Buffer.byteLength(row.ref) <= MAX_REF_BYTES);
    if (events.length === 0) return 0;
    const values = events.map(
      (row) =>
        sql`(${row.id}, ${row.kind}, ${row.ref}, ${row.verb}, ${row.actor}, ${row.occurredAt},
            ${row.source}, ${row.data}, ${row.dedupKey}, ${row.createdAt})`,
    );
    const result = await this.db.run(sql`
      INSERT INTO object_events (
        id, kind, ref, verb, actor, "occurredAt", source, data, "dedupKey", "createdAt"
      ) VALUES ${sqlJoin(values, sql`, `)}
      ON CONFLICT DO NOTHING`);
    return result.changes;
  }

  /** Every event of the object, oldest first. */
  listEventsOf(kind: string, ref: string): Promise<ObjectEventRow[]> {
    return this.db.query<ObjectEventRow>(sql`
      SELECT id, kind, ref, verb, actor, "occurredAt", source, data, "dedupKey", "createdAt"
      FROM object_events WHERE kind = ${kind} AND ref = ${ref}
      ORDER BY "occurredAt", "createdAt", id`);
  }

  async hasEvent(dedupKey: string): Promise<boolean> {
    const row = await this.db.get(sql`SELECT id FROM object_events WHERE "dedupKey" = ${dedupKey}`);
    return row !== null;
  }

  /** The PRs with a check result from a webhook stored at or after `since`. */
  async listWebhookCheckRefs(since: string): Promise<string[]> {
    const rows = await this.db.query<{ ref: string }>(sql`
      SELECT DISTINCT ref FROM object_events
      WHERE "createdAt" >= ${since} AND kind = 'pull-request' AND source = 'webhook'
        AND verb IN ('checks-passed', 'checks-failed')`);
    return rows.map((row) => row.ref);
  }

  /**
   * The PRs that a task works on since `since` and that no event says are merged or closed, newest
   * first. A PR that `exceptWriter` linked is left out, also when a child task has it from there.
   */
  async listOpenLinkedPulls(
    since: string,
    exceptWriter: string,
  ): Promise<{ ref: string; url: string; linkedAt: string; hasEvents: boolean }[]> {
    const rows = await this.db.query<{
      ref: string;
      url: string;
      linkedAt: string;
      events: number;
    }>(sql`
      SELECT p.ref, p.url, p."linkedAt",
        (SELECT COUNT(*) FROM object_events e WHERE e.kind = 'pull-request' AND e.ref = p.ref) AS events
      FROM (
        SELECT "toRef" AS ref, MIN("toUrl") AS url, MIN("createdAt") AS "linkedAt" FROM links
        WHERE "toKind" = 'pull-request' AND relation IN ('works-on', 'made')
          AND "createdAt" >= ${since} AND "toUrl" IS NOT NULL
        GROUP BY "toRef"
      ) p
      WHERE NOT EXISTS (
        SELECT 1 FROM object_events e WHERE e.kind = 'pull-request' AND e.ref = p.ref
          AND e.verb IN ('merged', 'closed'))
        AND NOT EXISTS (
          SELECT 1 FROM links l WHERE l."toKind" = 'pull-request' AND l."toRef" = p.ref
            AND l.writer = ${exceptWriter})
      ORDER BY p."linkedAt" DESC, p.ref`);
    return rows.map(({ ref, url, linkedAt, events }) => ({
      ref,
      url,
      linkedAt,
      hasEvents: Number(events) > 0,
    }));
  }

  /**
   * Deletes at most `limit` events stored in `[from, before)` whose object has no link. `from`
   * keeps each sweep short: it does not read the linked rows of all time again.
   */
  async deleteUnlinkedEvents(from: string, before: string, limit: number): Promise<number> {
    const result = await this.db.run(sql`
      DELETE FROM object_events WHERE id IN (
        SELECT e.id FROM object_events e
        WHERE e."createdAt" >= ${from} AND e."createdAt" < ${before}
          AND NOT EXISTS (SELECT 1 FROM links l WHERE l."toKind" = e.kind AND l."toRef" = e.ref)
          AND NOT EXISTS (SELECT 1 FROM links l WHERE l."fromKind" = e.kind AND l."fromRef" = e.ref)
        LIMIT ${limit})`);
    return result.changes;
  }
}
