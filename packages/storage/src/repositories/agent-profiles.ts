import type { SqlExecutor } from "../executor";
import { sql, sqlList } from "../sql";

export type AgentProfileRow = {
  id: string;
  name: string;
  description: string;
  /** Normalized defaults and inert file contents, encoded as JSON text. */
  payload: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
  createdByAgentId: string | null;
  created_by: string | null;
  updated_by: string | null;
};

export type AgentProfileWrite = {
  name: string;
  description: string;
  payload: string;
  actor: string | null;
  now: string;
};

/** Portable storage for reusable worker templates. No method creates a worker. */
export class AgentProfilesRepository {
  constructor(private readonly db: SqlExecutor) {}

  findById(id: string): Promise<AgentProfileRow | null> {
    return this.db.get(sql`SELECT * FROM agent_profiles WHERE id = ${id}`);
  }
  findByName(name: string): Promise<AgentProfileRow | null> {
    return this.db.get(sql`SELECT * FROM agent_profiles WHERE name = ${name}`);
  }
  list(): Promise<AgentProfileRow[]> {
    return this.db.query(sql`SELECT * FROM agent_profiles ORDER BY name`);
  }
  insert(
    id: string,
    value: AgentProfileWrite & { createdByAgentId?: string },
  ): Promise<AgentProfileRow | null> {
    return this.db.get(sql`INSERT INTO agent_profiles (
      id, name, description, payload, revision, "createdAt", "updatedAt", "createdByAgentId", created_by, updated_by
    ) VALUES (${id}, ${value.name}, ${value.description}, ${value.payload}, 1,
      ${value.now}, ${value.now}, ${value.createdByAgentId ?? null}, ${value.actor}, ${value.actor}) RETURNING *`);
  }
  /** The reviewed revision guards edits. Identical content preserves revision and timestamps. */
  async update(
    id: string,
    revision: number,
    value: AgentProfileWrite,
  ): Promise<AgentProfileRow | null> {
    const updated = await this.db.get<AgentProfileRow>(sql`UPDATE agent_profiles SET
      name = ${value.name}, description = ${value.description}, payload = ${value.payload},
      revision = revision + 1, "updatedAt" = ${value.now}, updated_by = ${value.actor}
      WHERE id = ${id} AND revision = ${revision}
        AND (name <> ${value.name} OR description <> ${value.description} OR payload <> ${value.payload})
      RETURNING *`);
    if (updated) return updated;
    const live = await this.findById(id);
    return live?.revision === revision ? live : null;
  }
  async delete(id: string, revision?: number): Promise<boolean> {
    const query =
      revision === undefined
        ? sql`DELETE FROM agent_profiles WHERE id = ${id}`
        : sql`DELETE FROM agent_profiles WHERE id = ${id} AND revision = ${revision}`;
    return (await this.db.run(query)).changes > 0;
  }
  /** A profile has no enabled flag. Its exact owning installation determines availability. */
  async isAvailable(id: string): Promise<boolean> {
    return (await this.listAvailability([id])).get(id) ?? false;
  }
  async listAvailability(ids: readonly string[]): Promise<Map<string, boolean>> {
    const result = new Map<string, boolean>();
    const uniqueIds = [...new Set(ids)];
    for (let offset = 0; offset < uniqueIds.length; offset += 500) {
      const rows = await this.db.query<{
        id: string;
        ownerId: string | null;
        enabled: number | null;
      }>(sql`
        SELECT p.id, a."extensionId" AS "ownerId", e.enabled
        FROM agent_profiles p LEFT JOIN extension_assets a
          ON a.kind = 'agent-profile' AND a."assetId" = p.id AND a.state = 'managed'
        LEFT JOIN extensions e ON e.id = a."extensionId"
        WHERE p.id IN (${sqlList(uniqueIds.slice(offset, offset + 500))})`);
      for (const row of rows) {
        if (result.has(row.id)) throw new Error("An agent profile has conflicting managed owners");
        result.set(row.id, row.ownerId === null || row.enabled === 1);
      }
    }
    return result;
  }
}
