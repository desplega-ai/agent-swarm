import type { SqlExecutor } from "../executor";
import { type SqlQuery, sql } from "../sql";

/** One `agent_profiles` row: a reusable worker profile. No method creates or changes a worker. */
export type AgentProfileRow = {
  id: string;
  name: string;
  description: string;
  /** AgentProfilePayloadSchema (packages/extensions) as JSON text. */
  payload: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
  created_by: string | null;
  updated_by: string | null;
};

/**
 * A profile with the extension that manages it: the `extension_assets` row of kind
 * `agent-profile` in state `managed` whose asset ID and name match the profile. All three
 * owner fields are null for a profile that no extension manages.
 */
export type AgentProfileOwnedRow = AgentProfileRow & {
  ownerExtensionId: string | null;
  ownerExtensionName: string | null;
  /** 1 when the owning extension is enabled, else 0. */
  ownerEnabled: number | null;
};

export type AgentProfileContent = {
  name: string;
  description: string;
  payload: string;
};

export type AgentProfileWrite = AgentProfileContent & { actor: string | null; now: string };

export class AgentProfilesRepository {
  constructor(private readonly db: SqlExecutor) {}

  findById(id: string): Promise<AgentProfileRow | null> {
    return this.db.get<AgentProfileRow>(sql`SELECT * FROM agent_profiles WHERE id = ${id}`);
  }

  findByName(name: string): Promise<AgentProfileRow | null> {
    return this.db.get<AgentProfileRow>(sql`SELECT * FROM agent_profiles WHERE name = ${name}`);
  }

  async findOwnedById(id: string): Promise<AgentProfileOwnedRow | null> {
    const rows = await this.owned(sql`WHERE p.id = ${id}`);
    return rows[0] ?? null;
  }

  /** Every profile, by name. */
  listOwned(): Promise<AgentProfileOwnedRow[]> {
    return this.owned(sql``);
  }

  private async owned(where: SqlQuery): Promise<AgentProfileOwnedRow[]> {
    const rows = await this.db.query<AgentProfileOwnedRow>(sql`
      SELECT p.*, a."extensionId" AS "ownerExtensionId", e.name AS "ownerExtensionName",
        CASE WHEN e.id IS NULL THEN NULL WHEN e.enabled THEN 1 ELSE 0 END AS "ownerEnabled"
      FROM agent_profiles p
      LEFT JOIN extension_assets a
        ON a.kind = 'agent-profile' AND a."assetId" = p.id AND a.name = p.name
        AND a.state = 'managed'
      LEFT JOIN extensions e ON e.id = a."extensionId"
      ${where}
      ORDER BY p.name, a."extensionId"`);
    const seen = new Set<string>();
    for (const row of rows) {
      // The installer refuses a second owner, so this is a corrupt database, not a race.
      if (seen.has(row.id)) throw new Error(`Agent profile ${row.id} has more than one owner`);
      seen.add(row.id);
    }
    return rows;
  }

  insertProfile(id: string, value: AgentProfileWrite): Promise<AgentProfileRow | null> {
    return this.db.get<AgentProfileRow>(sql`
      INSERT INTO agent_profiles (
        id, name, description, payload, revision, "createdAt", "updatedAt", created_by, updated_by
      ) VALUES (
        ${id}, ${value.name}, ${value.description}, ${value.payload}, 1,
        ${value.now}, ${value.now}, ${value.actor}, ${value.actor}
      ) RETURNING *`);
  }

  /**
   * Write new content. The revision grows by one only when the content changes. Identical
   * content leaves the row, its revision and its timestamps as they are. Null for an unknown ID.
   */
  async updateProfileContent(
    id: string,
    value: AgentProfileWrite,
  ): Promise<AgentProfileRow | null> {
    const updated = await this.db.get<AgentProfileRow>(sql`
      UPDATE agent_profiles SET
        name = ${value.name}, description = ${value.description}, payload = ${value.payload},
        revision = revision + 1, "updatedAt" = ${value.now}, updated_by = ${value.actor}
      WHERE id = ${id}
        AND (name <> ${value.name} OR description <> ${value.description}
          OR payload <> ${value.payload})
      RETURNING *`);
    return updated ?? (await this.findById(id));
  }

  async deleteProfile(id: string): Promise<boolean> {
    return (await this.db.run(sql`DELETE FROM agent_profiles WHERE id = ${id}`)).changes > 0;
  }
}
