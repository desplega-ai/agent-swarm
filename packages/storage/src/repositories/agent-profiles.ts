import type { SqlExecutor } from "../executor";
import { sql } from "../sql";

export type AgentProfileRow = {
  id: string;
  name: string;
  description: string;
  /** Normalized defaults and inert file contents, encoded as JSON text. */
  payload: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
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
  insert(id: string, value: AgentProfileWrite): Promise<AgentProfileRow | null> {
    return this.db.get(sql`INSERT INTO agent_profiles (
      id, name, description, payload, revision, "createdAt", "updatedAt", created_by, updated_by
    ) VALUES (${id}, ${value.name}, ${value.description}, ${value.payload}, 1,
      ${value.now}, ${value.now}, ${value.actor}, ${value.actor}) RETURNING *`);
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
  async delete(id: string): Promise<boolean> {
    return (await this.db.run(sql`DELETE FROM agent_profiles WHERE id = ${id}`)).changes > 0;
  }
  /** A profile has no enabled flag. Its exact owning installation determines availability. */
  async isAvailable(id: string): Promise<boolean> {
    if (!(await this.findById(id))) return false;
    const owners = await this.db.query<{ enabled: number }>(sql`
      SELECT e.enabled FROM extension_assets a JOIN extensions e ON e.id = a."extensionId"
      WHERE a.kind = 'agent-profile' AND a."assetId" = ${id} AND a.state = 'managed'`);
    return owners.length === 0 || (owners.length === 1 && owners[0]!.enabled === 1);
  }
}
