import type { SqlExecutor } from "../executor";
import { sql, sqlIdent, sqlJoin } from "../sql";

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

export type NewLink = Omit<LinkRow, "created_by" | "updated_by"> & {
  /** The person a link by hand was made for; null for a rule. */
  created_by?: string | null;
};

export type LinkEdge = Pick<LinkRow, "fromKind" | "fromRef" | "relation" | "toKind" | "toRef">;

/** 11 parameters per row keep a statement under SQLite's 999. */
const LINK_BATCH_ROWS = 90;

/**
 * A Postgres index row holds about 2,700 bytes. Both engines skip an edge with longer refs, or
 * a SQLite database that stored one could not be copied to Postgres.
 */
const MAX_REF_BYTES = 2_000;

const fitsIndex = (link: NewLink) =>
  Buffer.byteLength(link.fromRef) + Buffer.byteLength(link.toRef) <= MAX_REF_BYTES;

const RECORD_TABLES: Record<string, string> = {
  agent: "agents",
  app: "apps",
  approval: "approval_requests",
  memory: "agent_memory",
  metric: "metrics",
  page: "pages",
  repo: "swarm_repos",
  schedule: "scheduled_tasks",
  script: "scripts",
  "script-run": "script_runs",
  skill: "skills",
  task: "agent_tasks",
  user: "users",
  workflow: "workflows",
  "workflow-run": "workflow_runs",
};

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
              ${link.toRef}, ${link.toUrl}, ${link.writer}, ${link.createdAt},
              ${link.created_by ?? null}, ${link.created_by ?? null})`,
      );
      const result = await this.db.run(sql`
        INSERT INTO links (
          id, "fromKind", "fromRef", relation, "toKind", "toRef", "toUrl", writer, "createdAt",
          created_by, updated_by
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

  findLink(id: string): Promise<LinkRow | null> {
    return this.db.get<LinkRow>(sql`SELECT * FROM links WHERE id = ${id}`);
  }

  findEdge(edge: LinkEdge): Promise<LinkRow | null> {
    return this.db.get<LinkRow>(sql`
      SELECT * FROM links WHERE "fromKind" = ${edge.fromKind} AND "fromRef" = ${edge.fromRef}
        AND relation = ${edge.relation} AND "toKind" = ${edge.toKind} AND "toRef" = ${edge.toRef}`);
  }

  async deleteLink(id: string): Promise<boolean> {
    return (await this.db.run(sql`DELETE FROM links WHERE id = ${id}`)).changes > 0;
  }

  /** Edges from or to the object that the agent may see, newest first: none to a private memory of another agent. */
  listLinksOf(
    agentId: string,
    kind: string,
    ref: string,
    relation: string | undefined,
    limit: number,
  ): Promise<LinkRow[]> {
    const readable = (end: "from" | "to") => sql`(${sqlIdent(`${end}Kind`)} <> 'memory' OR EXISTS (
        SELECT 1 FROM agent_memory m WHERE m.id = ${sqlIdent(`${end}Ref`)}
          AND (m.scope = 'swarm' OR m."agentId" = ${agentId})))`;
    const only = sql`${relation ? sql`AND relation = ${relation}` : sql``}
        AND ${readable("from")} AND ${readable("to")}`;
    return this.db.query<LinkRow>(sql`
      SELECT * FROM links WHERE "fromKind" = ${kind} AND "fromRef" = ${ref} ${only}
      UNION
      SELECT * FROM links WHERE "toKind" = ${kind} AND "toRef" = ${ref} ${only}
      ORDER BY "createdAt" DESC, id LIMIT ${limit}`);
  }

  /** Whether the swarm stores a record of this kind under the id. False for a kind it does not store. */
  async recordExists(kind: string, id: string): Promise<boolean> {
    const table = Object.hasOwn(RECORD_TABLES, kind) ? RECORD_TABLES[kind] : undefined;
    if (!table) return false;
    const row = await this.db.get(sql`SELECT id FROM ${sqlIdent(table)} WHERE id = ${id}`);
    return row !== null;
  }

  /** Whether any link, in either direction, names the object. */
  async isLinked(kind: string, ref: string): Promise<boolean> {
    const row = await this.db.get(sql`
      SELECT id FROM links WHERE "toKind" = ${kind} AND "toRef" = ${ref}
      UNION ALL
      SELECT id FROM links WHERE "fromKind" = ${kind} AND "fromRef" = ${ref}
      LIMIT 1`);
    return row !== null;
  }

  /** Whether a link stored at or after `since` points at an object whose ref starts with `prefix`. */
  async hasLinksSince(kind: string, prefix: string, since: string): Promise<boolean> {
    const row = await this.db.get(sql`
      SELECT id FROM links WHERE "toKind" = ${kind} AND "createdAt" >= ${since}
        AND substr("toRef", 1, ${prefix.length}) = ${prefix} LIMIT 1`);
    return row !== null;
  }

  /** Whether the swarm itself linked a task to the object. */
  async hasTaskLinkTo(kind: string, ref: string): Promise<boolean> {
    const row = await this.db.get(sql`
      SELECT id FROM links WHERE "toKind" = ${kind} AND "toRef" = ${ref} AND "fromKind" = 'task'
        AND writer NOT LIKE 'agent:%' LIMIT 1`);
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
