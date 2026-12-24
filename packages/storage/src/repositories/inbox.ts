import type { SqlExecutor } from "../executor";
import { sql, sqlJoin, sqlList } from "../sql";
import { hiddenRootSql } from "./tasks";

/** A thing that sessions worked on, with the kind and ref of `links`. */
export type InboxObject = { kind: string; ref: string };

export type SessionObjectRow = InboxObject & {
  rootId: string;
  url: string | null;
  linkedAt: string;
};

export type ObjectSessionCountRow = InboxObject & { sessions: number };

export type NewestEventRow = InboxObject & {
  verb: string;
  occurredAt: string;
  data: string | null;
};

/** Newest objects that one session returns per kind. */
const OBJECTS_PER_KIND = 5;
/** Ids per statement. */
const BATCH_IDS = 200;

function batches<T>(ids: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let start = 0; start < ids.length; start += BATCH_IDS) {
    out.push(ids.slice(start, start + BATCH_IDS));
  }
  return out;
}

const asked = (objects: readonly InboxObject[]) =>
  sql`asked(kind, ref) AS (VALUES ${sqlJoin(
    objects.map(({ kind, ref }) => sql`(${kind}, ${ref})`),
    sql`, `,
  )})`;

/** What the inbox reads about the things its sessions worked on. */
export class InboxRepository {
  constructor(private readonly db: SqlExecutor) {}

  /** What each session links to with one of the `relations`: the newest objects of each kind. */
  async listSessionObjects(
    rootIds: readonly string[],
    relations: readonly string[],
  ): Promise<SessionObjectRow[]> {
    const rows = await Promise.all(
      batches(rootIds).map((ids) =>
        this.db.query<SessionObjectRow>(sql`
          SELECT "rootId", kind, ref, url, "linkedAt" FROM (
            SELECT o.*, ROW_NUMBER() OVER (
              PARTITION BY o."rootId", o.kind ORDER BY o."linkedAt" DESC, o.ref) AS place
            FROM (
              SELECT m."rootId", l."toKind" AS kind, l."toRef" AS ref, MAX(l."toUrl") AS url,
                MAX(l."createdAt") AS "linkedAt"
              FROM session_members m
              JOIN links l ON l."fromKind" = 'task' AND l."fromRef" = m."taskId"
              WHERE m."rootId" IN (${sqlList(ids)}) AND l.relation IN (${sqlList(relations)})
              GROUP BY m."rootId", l."toKind", l."toRef"
            ) o
          ) ranked
          WHERE place <= ${OBJECTS_PER_KIND}
          ORDER BY "linkedAt" DESC, ref`),
      ),
    );
    return rows.flat();
  }

  /**
   * How many sessions that `userId` can read link to each object. It stops counting at `limit`.
   * A session of somebody else must not change what this person sees, so it does not count.
   */
  async countObjectSessions(
    objects: readonly InboxObject[],
    relations: readonly string[],
    userId: string,
    limit: number,
  ): Promise<ObjectSessionCountRow[]> {
    const rows = await Promise.all(
      batches(objects).map((some) =>
        this.db.query<ObjectSessionCountRow>(sql`
          WITH ${asked(some)}
          SELECT asked.kind, asked.ref, (SELECT COUNT(*) FROM (
            SELECT DISTINCT r.id FROM links l
            JOIN session_members m ON m."taskId" = l."fromRef"
            JOIN agent_tasks r ON r.id = m."rootId"
            WHERE l."toKind" = asked.kind AND l."toRef" = asked.ref AND l."fromKind" = 'task'
              AND l.relation IN (${sqlList(relations)}) AND NOT (${hiddenRootSql(userId)})
            LIMIT ${limit}) seen) AS sessions
          FROM asked`),
      ),
    );
    return rows.flat().map((row) => ({ ...row, sessions: Number(row.sessions) }));
  }

  /** The newest event with one of the `verbs` of each object that has one. */
  async listNewestEvents(
    objects: readonly InboxObject[],
    verbs: readonly string[],
  ): Promise<NewestEventRow[]> {
    const rows = await Promise.all(
      batches(objects).map((some) =>
        this.db.query<NewestEventRow>(sql`
          WITH ${asked(some)}
          SELECT e.kind, e.ref, e.verb, e."occurredAt", e.data FROM asked
          JOIN object_events e ON e.id = (
            SELECT n.id FROM object_events n
            WHERE n.kind = asked.kind AND n.ref = asked.ref AND n.verb IN (${sqlList(verbs)})
            ORDER BY n."occurredAt" DESC, n."createdAt" DESC, n.id DESC LIMIT 1)`),
      ),
    );
    return rows.flat();
  }
}
