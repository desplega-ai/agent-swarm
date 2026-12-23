import type { SqlExecutor } from "../executor";
import { sql, sqlJoin } from "../sql";

/** One edge of `links`. The kinds, relations and ref formats are defined in src/links/refs.ts. */
export type LinkRow = {
  id: string;
  fromKind: string;
  fromRef: string;
  relation: string;
  toKind: string;
  toRef: string;
  toUrl: string | null;
  writer: string;
  createdAt: string;
  created_by: string | null;
  updated_by: string | null;
};

export type NewLink = Omit<LinkRow, "created_by" | "updated_by">;

/** 9 parameters per row keep a statement under SQLite's 999. */
const LINK_BATCH_ROWS = 100;

/**
 * A Postgres index row holds about 2,700 bytes. Both engines skip an edge with longer refs, or
 * a SQLite database that stored one could not be copied to Postgres.
 */
const MAX_REF_BYTES = 2_000;

const fitsIndex = (link: NewLink) =>
  Buffer.byteLength(link.fromRef) + Buffer.byteLength(link.toRef) <= MAX_REF_BYTES;

export class LinksRepository {
  constructor(private readonly db: SqlExecutor) {}

  /** Stores the edges that do not exist yet and returns how many were new. */
  async insertLinks(edges: readonly NewLink[]): Promise<number> {
    const links = edges.filter(fitsIndex);
    let inserted = 0;
    for (let start = 0; start < links.length; start += LINK_BATCH_ROWS) {
      const values = links.slice(start, start + LINK_BATCH_ROWS).map(
        (link) =>
          sql`(${link.id}, ${link.fromKind}, ${link.fromRef}, ${link.relation}, ${link.toKind},
              ${link.toRef}, ${link.toUrl}, ${link.writer}, ${link.createdAt})`,
      );
      const result = await this.db.run(sql`
        INSERT INTO links (
          id, "fromKind", "fromRef", relation, "toKind", "toRef", "toUrl", writer, "createdAt"
        ) VALUES ${sqlJoin(values, sql`, `)}
        ON CONFLICT DO NOTHING`);
      inserted += result.changes;
    }
    return inserted;
  }

  /** Every edge that points at the object, oldest first. */
  listLinksTo(kind: string, ref: string): Promise<LinkRow[]> {
    return this.db.query<LinkRow>(sql`
      SELECT * FROM links WHERE "toKind" = ${kind} AND "toRef" = ${ref} ORDER BY "createdAt", id`);
  }

  async hasLinkTo(kind: string, ref: string): Promise<boolean> {
    const row = await this.db.get(sql`
      SELECT id FROM links WHERE "toKind" = ${kind} AND "toRef" = ${ref} LIMIT 1`);
    return row !== null;
  }

  /** Removes what a rule wrote about the task's sources, and nothing that was added by hand. */
  async deleteTaskCitationLinks(taskId: string): Promise<void> {
    await this.db.run(sql`
      DELETE FROM links WHERE "fromKind" = 'task' AND "fromRef" = ${taskId} AND relation = 'cites'
        AND writer IN ('rule:citation', 'batch:backfill')`);
  }

  /** Every edge that starts at the object, oldest first. */
  listLinksFrom(kind: string, ref: string): Promise<LinkRow[]> {
    return this.db.query<LinkRow>(sql`
      SELECT * FROM links WHERE "fromKind" = ${kind} AND "fromRef" = ${ref} ORDER BY "createdAt", id`);
  }
}
