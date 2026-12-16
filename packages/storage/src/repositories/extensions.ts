import { forUpdate, jsonText } from "../dialect";
import type { SqlExecutor } from "../executor";
import { type SqlQuery, sql, sqlJoin, sqlList } from "../sql";

/**
 * Domain: extensions (`extensions`, `extension_files`, `extension_versions`,
 * `extension_runs`, `extension_recovery_copies`, `extension_asset_restores`).
 * Rows come back in the SQLite value shape on every engine (flags 0/1, JSON as
 * text, timestamps as the text the column stores).
 */

export type ExtensionSource = "legacy" | "builtin" | "catalog" | "inline";

export type ExtensionRow = {
  id: string;
  name: string;
  description: string;
  runtime: "api" | "worker";
  source: ExtensionSource;
  manifestJson: string;
  contentHash: string;
  version: number;
  activeVersion: number;
  enabled: number;
  priority: number;
  configJson: string;
  status: "disabled" | "enabled" | "error" | "auto-disabled";
  consecutiveFailures: number;
  lastError: string | null;
  agentId: string | null;
  createdByAgentId: string | null;
  created_by: string | null;
  updated_by: string | null;
  createdAt: string;
  updatedAt: string;
};

export type ExtensionVersionRow = {
  id: string;
  extensionId: string;
  version: number;
  manifestJson: string;
  filesJson: string;
  contentHash: string;
  changedByAgentId: string | null;
  changedAt: string;
  changeReason: string | null;
  created_by: string | null;
  updated_by: string | null;
};

export type ExtensionRunRow = {
  id: string;
  extensionId: string;
  version: number;
  event: string;
  action: "continue" | "modify" | "block" | "error" | "timeout" | "load-error";
  durationMs: number | null;
  message: string | null;
  agentId: string | null;
  subject: string | null;
  createdAt: string;
};

export type NewExtension = {
  id: string;
  name: string;
  description: string;
  runtime: string;
  source?: ExtensionSource;
  manifestJson: string;
  contentHash: string;
  priority: number;
  configJson: string;
  createdByAgentId: string | null;
  actor: string | null;
  now: string;
};

export type NewExtensionFile = {
  id: string;
  extensionId: string;
  path: string;
  content: string;
  contentHash: string;
  actor: string | null;
};

export type NewExtensionVersion = {
  id: string;
  extensionId: string;
  version: number;
  manifestJson: string;
  filesJson: string;
  contentHash: string;
  changedByAgentId: string | null;
  changedAt: string;
  changeReason: string | null;
  actor: string | null;
};

export type ExtensionContentUpdate = {
  description: string;
  runtime: string;
  manifestJson: string;
  contentHash: string;
  activeVersion: number;
  actor: string | null;
  now: string;
};

/** Columns a metadata or state update may set. `undefined` leaves a column unchanged. */
export type ExtensionColumnUpdate = {
  priority?: number;
  configJson?: string;
  description?: string;
  enabled?: boolean;
  status?: ExtensionRow["status"];
  activeVersion?: number;
  agentId?: string | null;
  consecutiveFailures?: number;
  lastError?: string | null;
};

export type ExtensionAssetRow = {
  id: string;
  extensionId: string;
  kind: "script" | "schedule" | "workflow" | "skill" | "agent-profile";
  assetId: string;
  name: string;
  seededHash: string;
  state: "managed" | "replaced";
  enabledBefore: number | null;
  created_by: string | null;
  updated_by: string | null;
  createdAt: string;
  updatedAt: string;
};

export type ExtensionAssetUpsert = {
  id: string;
  extensionId: string;
  kind: string;
  assetId: string;
  name: string;
  seededHash: string;
  state?: "managed" | "replaced";
  enabledBefore: number | null;
  actor: string | null;
  now: string;
};

export type NewExtensionRun = {
  id: string;
  extensionId: string;
  version: number;
  event: string;
  action: string;
  durationMs: number | null;
  message: string | null;
  agentId: string | null;
  subject: string | null;
  createdAt: string;
};

export type ExtensionOriginRow = { extensionId: string; version: number };
export class ConflictingAssetOwnersError extends Error {
  constructor(state: ExtensionAssetRow["state"] = "managed") {
    super(
      state === "managed"
        ? "The asset has conflicting managed owners"
        : "The asset has conflicting replacement links",
    );
  }
}

export type ExtensionAssetOwner = {
  assetId: string;
  extensionId: string;
  extensionName: string;
};
export type ExtensionAssetRelationships = {
  assetId: string;
  managedBy: ExtensionAssetOwner | null;
  replaces: ExtensionAssetOwner | null;
};
export type ExtensionManagedAsset = {
  kind: ExtensionAssetRow["kind"];
  id: string;
  name: string;
  scope: "global" | "agent" | null;
  scopeId: string | null;
};
export type ExtensionRestoreAssetKind = "script" | "workflow" | "skill" | "schedule";
export type ExtensionRestoreActorKind = "user" | "agent" | "operator";

export type ExtensionRecoveryCopyRow = {
  reviewRevision: string;
  kind: ExtensionRestoreAssetKind;
  assetId: string;
  copyId: string;
  copyHash: string;
  createdAt: string;
};

export type ExtensionAssetRestoreRow = {
  reviewRevision: string;
  extensionId: string;
  kind: ExtensionRestoreAssetKind;
  assetId: string;
  version: number;
  recoveryCopyId: string;
  actorKind: ExtensionRestoreActorKind;
  actorId: string;
  approverId: string | null;
  approvalRequestId: string | null;
  createdAt: string;
};

type DependentCopy = { kind: "schedule" | "workflow"; id: string; name: string };

export interface ExtensionsRepository {
  versionOperationsStatus(
    extensionId: string,
    version: number,
    contentHash: string,
  ): Promise<"unpinned" | "matched" | "mismatched">;
  /** Move non-conflicting state entries. Preserve both namespaces when a key already exists. */
  relocateLegacyState(agentId: string, extensionId: string): Promise<number>;
  /** Convert only verified managed runtime links. Historical creators and user copies stay unchanged. */
  convertLegacyRuntimeReferences(
    extensionId: string,
    agentId: string,
    version: number,
    verifiedActiveVersion?: boolean,
  ): Promise<void>;
  listVersionOperations(
    extensionId: string,
    version: number,
    contentHash: string,
  ): Promise<string[]>;
  recordVersionOperations(
    extensionId: string,
    version: number,
    contentHash: string,
    operations: readonly string[],
    actor: string | null,
  ): Promise<void>;
  findOrigin(kind: string, entityId: string): Promise<ExtensionOriginRow | null>;
  recordOrigin(kind: string, entityId: string, origin: ExtensionOriginRow): Promise<void>;
  findById(id: string): Promise<ExtensionRow | null>;
  findByName(name: string, lock?: boolean): Promise<ExtensionRow | null>;
  /** Ordered by priority, then name. */
  list(): Promise<ExtensionRow[]>;
  insert(extension: NewExtension): Promise<ExtensionRow | null>;
  /** Same content: only priority, config and the active version change. */
  updateMetadata(
    id: string,
    update: {
      priority: number;
      configJson: string;
      activeVersion: number;
      actor: string | null;
      now: string;
    },
  ): Promise<ExtensionRow | null>;
  /** New content: bumps the stored version. */
  updateContent(
    id: string,
    update: ExtensionContentUpdate & { version: number; priority: number; configJson: string },
  ): Promise<ExtensionRow | null>;
  /** Points the extension at an older snapshot without a version bump. */
  activateSnapshot(id: string, update: ExtensionContentUpdate): Promise<ExtensionRow | null>;
  /**
   * Sets the given columns plus the audit columns. `ownerOnly` limits the write
   * to the owner's own disabled draft, inside the same statement.
   */
  updateColumns(
    id: string,
    update: ExtensionColumnUpdate,
    audit: { actor: string | null; now: string },
    ownerOnly?: string,
  ): Promise<ExtensionRow | null>;
  /** Counts one failure; disables the extension at `maxConsecutiveFailures`. */
  recordFailure(
    id: string,
    lastError: string,
    maxConsecutiveFailures: number,
    now: string,
  ): Promise<ExtensionRow | null>;
  /** Deletes the extension. `ownerOnly` limits it to the owner's own disabled draft. */
  delete(id: string, ownerOnly?: string): Promise<number>;

  /** Files ordered by path. */
  listFiles(extensionId: string): Promise<{ path: string; content: string }[]>;
  insertFile(file: NewExtensionFile): Promise<void>;
  deleteFiles(extensionId: string): Promise<void>;

  /** Newest version first. */
  listVersions(extensionId: string): Promise<ExtensionVersionRow[]>;
  getVersion(extensionId: string, version: number): Promise<ExtensionVersionRow | null>;
  insertVersion(version: NewExtensionVersion): Promise<void>;

  /** Asset provenance rows, ordered by kind, then name. */
  listAssets(extensionId: string): Promise<ExtensionAssetRow[]>;
  findAssetsById(kind: string, assetId: string): Promise<ExtensionAssetRow[]>;
  findAssetOwner(kind: string, assetId: string): Promise<ExtensionAssetOwner | null>;
  listAssetOwners(kind: string, assetIds: readonly string[]): Promise<ExtensionAssetOwner[]>;
  /** Exact IDs only. Managed ownership takes precedence over replacement reservations. */
  listAssetRelationships(
    kind: string,
    assetIds: readonly string[],
  ): Promise<ExtensionAssetRelationships[]>;
  /** Live managed assets, ordered by kind and tracked name. Reject conflicting owners. */
  listManagedAssets(extensionId: string): Promise<ExtensionManagedAsset[]>;
  listDependentCopies(extensionId: string): Promise<DependentCopy[]>;
  /** Insert, or update the row with the same extension, kind and name. */
  upsertAsset(asset: ExtensionAssetUpsert): Promise<void>;
  setAssetEnabledBefore(
    id: string,
    enabledBefore: number | null,
    actor: string | null,
    now: string,
  ): Promise<void>;
  deleteAsset(id: string): Promise<void>;

  /** Recovery fork proofs for one reviewed revision, ordered by createdAt ascending, then copyId ascending. */
  listRecoveryCopies(reviewRevision: string): Promise<ExtensionRecoveryCopyRow[]>;
  /** Record one immutable recovery fork proof. Rejects duplicate (reviewRevision, copyId). */
  insertRecoveryCopy(row: ExtensionRecoveryCopyRow): Promise<void>;
  /** Find the committed restore decision for a reviewed revision, or null. */
  findAssetRestore(reviewRevision: string): Promise<ExtensionAssetRestoreRow | null>;
  /** Record one immutable restore decision. Rejects duplicate reviewRevision. */
  insertAssetRestore(row: ExtensionAssetRestoreRow): Promise<void>;

  insertRun(run: NewExtensionRun): Promise<ExtensionRunRow | null>;
  /** Keeps the newest `keep` runs of the extension. */
  pruneRuns(extensionId: string, keep: number): Promise<void>;
  /** Newest first; ties keep reverse insertion order. */
  listRuns(extensionId: string, limit: number): Promise<ExtensionRunRow[]>;
}

/** A nullable 0/1 flag bound as a JS boolean (SQLite stores 1/0, Postgres a boolean). */
function flag(value: number | null): boolean | null {
  return value === null ? null : value !== 0;
}

export abstract class BaseExtensionsRepository implements ExtensionsRepository {
  constructor(protected readonly db: SqlExecutor) {}

  async versionOperationsStatus(
    extensionId: string,
    version: number,
    contentHash: string,
  ): Promise<"unpinned" | "matched" | "mismatched"> {
    const rows = await this.db.query<{
      contentHash: string;
    }>(sql`SELECT DISTINCT "contentHash" FROM extension_permissions
      WHERE "extensionId" = ${extensionId} AND version = ${version}`);
    if (!rows.length) return "unpinned";
    return rows.length === 1 && rows[0]!.contentHash === contentHash ? "matched" : "mismatched";
  }

  async relocateLegacyState(agentId: string, extensionId: string): Promise<number> {
    const source = `task:agent:${agentId}`;
    const destination = `extension:${extensionId}`;
    // Move the original row, including its audit columns. Preserve both values on conflict.
    await this.db.run(sql`UPDATE kv_entries SET namespace = ${destination}
      WHERE namespace = ${source} AND NOT EXISTS (
        SELECT 1 FROM kv_entries AS existing
        WHERE existing.namespace = ${destination} AND existing.key = kv_entries.key
      )`);
    const remaining = await this.db.get<{ n: number }>(
      sql`SELECT COUNT(*) AS n FROM kv_entries WHERE namespace = ${source}`,
    );
    return Number(remaining?.n ?? 0);
  }

  async convertLegacyRuntimeReferences(
    extensionId: string,
    agentId: string,
    version: number,
    verifiedActiveVersion = false,
  ): Promise<void> {
    for (const row of await this.listAssets(extensionId)) {
      if (row.state !== "managed") continue;
      if (row.kind === "schedule") {
        const caller = await this.db.get<{ createdByAgentId: string | null }>(
          sql`SELECT "createdByAgentId" FROM scheduled_tasks WHERE id = ${row.assetId}`,
        );
        if (caller?.createdByAgentId === agentId)
          await this.recordOrigin("extension-caller-review:schedule", row.assetId, {
            extensionId,
            version,
          });
        await this.db.run(sql`UPDATE scheduled_tasks SET "createdByAgentId" = NULL
          WHERE id = ${row.assetId} AND name = ${row.name} AND "createdByAgentId" = ${agentId}`);
      } else if (row.kind === "workflow") {
        const caller = await this.db.get<{ createdByAgentId: string | null }>(
          sql`SELECT "createdByAgentId" FROM workflows WHERE id = ${row.assetId}`,
        );
        if (caller?.createdByAgentId === agentId)
          await this.recordOrigin("extension-caller-review:workflow", row.assetId, {
            extensionId,
            version,
          });
        await this.db.run(sql`UPDATE workflows SET
          "createdByAgentId" = CASE WHEN "createdByAgentId" = ${agentId} THEN NULL ELSE "createdByAgentId" END,
          "updatedByAgentId" = CASE WHEN "updatedByAgentId" = ${agentId} THEN NULL ELSE "updatedByAgentId" END
          WHERE id = ${row.assetId} AND name = ${row.name}`);
      } else if (row.kind === "skill") {
        await this.db.run(sql`UPDATE skills SET "ownerAgentId" = NULL
          WHERE id = ${row.assetId} AND name = ${row.name} AND scope = 'global' AND "ownerAgentId" = ${agentId}`);
      }
    }
    // A creator proves the installation, but it does not prove which version was active.
    // Preserve the installation even when snapshots cannot prove its historical version.
    const versions = await this.listVersions(extensionId);
    const events = await this.db.query<{ kind: string; id: string; createdAt: string }>(sql`
      SELECT 'task' AS kind, id, CAST("createdAt" AS TEXT) AS "createdAt" FROM agent_tasks WHERE "creatorAgentId" = ${agentId}
      UNION ALL
      SELECT 'steering' AS kind, id, CAST(created_at AS TEXT) AS "createdAt" FROM task_steering_messages WHERE created_by_agent_id = ${agentId}`);
    for (const event of events) {
      const createdAt = Date.parse(event.createdAt);
      const candidates = versions.filter((snapshot) => Date.parse(snapshot.changedAt) <= createdAt);
      // Zero records an unknown historical version. It grants no execution identity.
      const historicalVersion =
        verifiedActiveVersion &&
        Number.isFinite(createdAt) &&
        candidates.length === 1 &&
        candidates[0]!.version === version
          ? version
          : 0;
      await this.recordOrigin(event.kind, event.id, { extensionId, version: historicalVersion });
    }
  }

  findById(id: string): Promise<ExtensionRow | null> {
    return this.db.get<ExtensionRow>(sql`SELECT * FROM extensions WHERE id = ${id}`);
  }

  findByName(name: string, lock = false): Promise<ExtensionRow | null> {
    return this.db.get<ExtensionRow>(
      sql`SELECT * FROM extensions WHERE name = ${name}${lock ? forUpdate : sql``}`,
    );
  }

  list(): Promise<ExtensionRow[]> {
    return this.db.query<ExtensionRow>(
      sql`SELECT * FROM extensions ORDER BY priority ASC, name ASC`,
    );
  }

  insert(e: NewExtension): Promise<ExtensionRow | null> {
    return this.db.get<ExtensionRow>(sql`
      INSERT INTO extensions (
        id, name, description, runtime, source, "manifestJson", "contentHash", version,
        "activeVersion", enabled, priority, "configJson", status,
        "consecutiveFailures", "lastError", "agentId", "createdByAgentId",
        created_by, updated_by, "createdAt", "updatedAt"
      ) VALUES (
        ${e.id}, ${e.name}, ${e.description}, ${e.runtime}, ${e.source ?? "legacy"}, ${jsonText(e.manifestJson)}, ${e.contentHash}, 1,
        1, ${false}, ${e.priority}, ${e.configJson}, 'disabled',
        0, NULL, NULL, ${e.createdByAgentId},
        ${e.actor}, ${e.actor}, ${e.now}, ${e.now}
      )
      RETURNING *`);
  }

  updateMetadata(
    id: string,
    u: {
      priority: number;
      configJson: string;
      activeVersion: number;
      actor: string | null;
      now: string;
    },
  ): Promise<ExtensionRow | null> {
    return this.db.get<ExtensionRow>(sql`
      UPDATE extensions SET
        priority = ${u.priority}, "configJson" = ${u.configJson}, "activeVersion" = ${u.activeVersion},
        updated_by = ${u.actor}, "updatedAt" = ${u.now}
      WHERE id = ${id}
      RETURNING *`);
  }

  updateContent(
    id: string,
    u: ExtensionContentUpdate & { version: number; priority: number; configJson: string },
  ): Promise<ExtensionRow | null> {
    return this.db.get<ExtensionRow>(sql`
      UPDATE extensions SET
        description = ${u.description}, runtime = ${u.runtime}, "manifestJson" = ${jsonText(u.manifestJson)},
        "contentHash" = ${u.contentHash}, version = ${u.version}, "activeVersion" = ${u.activeVersion},
        priority = ${u.priority}, "configJson" = ${u.configJson}, updated_by = ${u.actor},
        "updatedAt" = ${u.now}
      WHERE id = ${id}
      RETURNING *`);
  }

  activateSnapshot(id: string, u: ExtensionContentUpdate): Promise<ExtensionRow | null> {
    return this.db.get<ExtensionRow>(sql`
      UPDATE extensions SET
        description = ${u.description}, runtime = ${u.runtime}, "manifestJson" = ${jsonText(u.manifestJson)},
        "contentHash" = ${u.contentHash}, "activeVersion" = ${u.activeVersion},
        updated_by = ${u.actor}, "updatedAt" = ${u.now}
      WHERE id = ${id}
      RETURNING *`);
  }

  updateColumns(
    id: string,
    u: ExtensionColumnUpdate,
    audit: { actor: string | null; now: string },
    ownerOnly?: string,
  ): Promise<ExtensionRow | null> {
    const sets: SqlQuery[] = [];
    if (u.priority !== undefined) sets.push(sql`priority = ${u.priority}`);
    if (u.configJson !== undefined) sets.push(sql`"configJson" = ${u.configJson}`);
    if (u.description !== undefined) sets.push(sql`description = ${u.description}`);
    if (u.enabled !== undefined) sets.push(sql`enabled = ${u.enabled}`);
    if (u.status !== undefined) sets.push(sql`status = ${u.status}`);
    if (u.activeVersion !== undefined) sets.push(sql`"activeVersion" = ${u.activeVersion}`);
    if (u.agentId !== undefined) sets.push(sql`"agentId" = ${u.agentId}`);
    if (u.consecutiveFailures !== undefined)
      sets.push(sql`"consecutiveFailures" = ${u.consecutiveFailures}`);
    if (u.lastError !== undefined) sets.push(sql`"lastError" = ${u.lastError}`);
    sets.push(sql`updated_by = ${audit.actor}`, sql`"updatedAt" = ${audit.now}`);
    // The enabled check is part of the write: a lead may enable the draft after
    // the HTTP handler authorized it but before this UPDATE executes.
    const owner =
      ownerOnly === undefined
        ? sql``
        : sql` AND "createdByAgentId" = ${ownerOnly} AND enabled = ${false}`;
    return this.db.get<ExtensionRow>(
      sql`UPDATE extensions SET ${sqlJoin(sets, sql`, `)} WHERE id = ${id}${owner} RETURNING *`,
    );
  }

  recordFailure(
    id: string,
    lastError: string,
    maxConsecutiveFailures: number,
    now: string,
  ): Promise<ExtensionRow | null> {
    return this.db.get<ExtensionRow>(sql`
      UPDATE extensions SET
        "consecutiveFailures" = "consecutiveFailures" + 1,
        "lastError" = ${lastError},
        enabled = CASE WHEN "consecutiveFailures" + 1 >= ${maxConsecutiveFailures} THEN ${false} ELSE enabled END,
        status = CASE
          WHEN "consecutiveFailures" + 1 >= ${maxConsecutiveFailures} THEN 'auto-disabled'
          ELSE status
        END,
        "updatedAt" = ${now}
      WHERE id = ${id}
      RETURNING *`);
  }

  async delete(id: string, ownerOnly?: string): Promise<number> {
    const owner =
      ownerOnly === undefined
        ? sql``
        : sql` AND "createdByAgentId" = ${ownerOnly} AND enabled = ${false}`;
    const result = await this.db.run(sql`DELETE FROM extensions WHERE id = ${id}${owner}`);
    return result.changes;
  }

  listFiles(extensionId: string): Promise<{ path: string; content: string }[]> {
    return this.db.query<{ path: string; content: string }>(
      sql`SELECT path, content FROM extension_files WHERE "extensionId" = ${extensionId} ORDER BY path`,
    );
  }

  async insertFile(f: NewExtensionFile): Promise<void> {
    await this.db.run(sql`
      INSERT INTO extension_files (
        id, "extensionId", path, content, "contentHash", created_by, updated_by
      ) VALUES (${f.id}, ${f.extensionId}, ${f.path}, ${f.content}, ${f.contentHash}, ${f.actor}, ${f.actor})`);
  }

  async deleteFiles(extensionId: string): Promise<void> {
    await this.db.run(sql`DELETE FROM extension_files WHERE "extensionId" = ${extensionId}`);
  }

  listVersions(extensionId: string): Promise<ExtensionVersionRow[]> {
    return this.db.query<ExtensionVersionRow>(
      sql`SELECT * FROM extension_versions WHERE "extensionId" = ${extensionId} ORDER BY version DESC`,
    );
  }

  getVersion(extensionId: string, version: number): Promise<ExtensionVersionRow | null> {
    return this.db.get<ExtensionVersionRow>(
      sql`SELECT * FROM extension_versions WHERE "extensionId" = ${extensionId} AND version = ${version}`,
    );
  }

  async insertVersion(v: NewExtensionVersion): Promise<void> {
    await this.db.run(sql`
      INSERT INTO extension_versions (
        id, "extensionId", version, "manifestJson", "filesJson", "contentHash",
        "changedByAgentId", "changedAt", "changeReason", created_by, updated_by
      ) VALUES (
        ${v.id}, ${v.extensionId}, ${v.version}, ${jsonText(v.manifestJson)}, ${jsonText(v.filesJson)}, ${v.contentHash},
        ${v.changedByAgentId}, ${v.changedAt}, ${v.changeReason}, ${v.actor}, ${v.actor}
      )`);
  }

  async listVersionOperations(
    extensionId: string,
    version: number,
    contentHash: string,
  ): Promise<string[]> {
    const rows = await this.db.query<{ operation: string }>(
      sql`SELECT operation FROM extension_permissions WHERE "extensionId" = ${extensionId} AND version = ${version} AND "contentHash" = ${contentHash} ORDER BY operation`,
    );
    return rows.map((row) => row.operation);
  }
  async recordVersionOperations(
    extensionId: string,
    version: number,
    contentHash: string,
    operations: readonly string[],
    actor: string | null,
  ): Promise<void> {
    const pinned = await this.db.get(sql`SELECT 1 AS pinned FROM extension_permissions
      WHERE "extensionId" = ${extensionId} AND version = ${version} LIMIT 1`);
    if (pinned) return;
    for (const operation of operations)
      await this.db.run(
        sql`INSERT INTO extension_permissions ("extensionId", version, operation, "contentHash", created_by, updated_by) VALUES (${extensionId}, ${version}, ${operation}, ${contentHash}, ${actor}, ${actor}) ON CONFLICT ("extensionId", version, operation) DO NOTHING`,
      );
  }

  findOrigin(kind: string, entityId: string): Promise<ExtensionOriginRow | null> {
    return this.db.get(
      sql`SELECT "extensionId", version FROM extension_origins WHERE kind = ${kind} AND "entityId" = ${entityId}`,
    );
  }
  async recordOrigin(kind: string, entityId: string, origin: ExtensionOriginRow): Promise<void> {
    await this.db.run(sql`INSERT INTO extension_origins (kind, "entityId", "extensionId", version, "createdAt")
      VALUES (${kind}, ${entityId}, ${origin.extensionId}, ${origin.version}, ${new Date().toISOString()}) ON CONFLICT (kind, "entityId") DO NOTHING`);
  }

  findAssetsById(kind: string, assetId: string): Promise<ExtensionAssetRow[]> {
    return this.db.query<ExtensionAssetRow>(
      sql`SELECT * FROM extension_assets WHERE kind = ${kind} AND "assetId" = ${assetId} AND state = 'managed'`,
    );
  }

  async findAssetOwner(kind: string, assetId: string): Promise<ExtensionAssetOwner | null> {
    return (await this.listAssetOwners(kind, [assetId]))[0] ?? null;
  }

  async listAssetOwners(kind: string, assetIds: readonly string[]): Promise<ExtensionAssetOwner[]> {
    return (await this.listAssetRelationships(kind, assetIds)).flatMap((row) =>
      row.managedBy ? [row.managedBy] : [],
    );
  }

  async listAssetRelationships(
    kind: string,
    assetIds: readonly string[],
  ): Promise<ExtensionAssetRelationships[]> {
    const ids = [...new Set(assetIds)];
    const relationships = new Map<string, ExtensionAssetRelationships>();
    const seededKind = ["script", "schedule", "workflow", "skill"].includes(kind);
    for (let start = 0; start < ids.length; start += 500) {
      const rows = await this.db.query<
        ExtensionAssetOwner & { state: ExtensionAssetRow["state"] }
      >(sql`
        SELECT a."assetId", e.id AS "extensionId", e.name AS "extensionName", a.state
        FROM extension_assets a JOIN extensions e ON e.id = a."extensionId"
        WHERE a.kind = ${kind} AND (a.state = 'managed' OR (${seededKind} AND a.state = 'replaced'))
          AND a."assetId" IN (${sqlList(ids.slice(start, start + 500))})`);
      for (const row of rows) {
        const relationship = relationships.get(row.assetId) ?? {
          assetId: row.assetId,
          managedBy: null,
          replaces: null,
        };
        const field = row.state === "managed" ? "managedBy" : "replaces";
        // Historical names of the same copy can refer to one installation.
        if (field === "replaces" && relationship.replaces?.extensionId === row.extensionId)
          continue;
        if (relationship[field]) throw new ConflictingAssetOwnersError(row.state);
        relationship[field] = {
          assetId: row.assetId,
          extensionId: row.extensionId,
          extensionName: row.extensionName,
        };
        relationships.set(row.assetId, relationship);
      }
    }
    return [...relationships.values()].map((row) => ({
      ...row,
      replaces: row.managedBy ? null : row.replaces,
    }));
  }

  async listManagedAssets(extensionId: string): Promise<ExtensionManagedAsset[]> {
    const rows = await this.db.query<ExtensionManagedAsset>(sql`
      SELECT a.kind, a."assetId" AS id,
        COALESCE(s.name, t.name, w.name, k.name, p.name) AS name,
        s.scope, s."scopeId"
      FROM extension_assets a
      JOIN extension_assets owner ON owner.kind = a.kind AND owner."assetId" = a."assetId"
        AND owner.state = 'managed'
      LEFT JOIN scripts s ON a.kind = 'script' AND s.id = a."assetId"
      LEFT JOIN scheduled_tasks t ON a.kind = 'schedule' AND t.id = a."assetId"
      LEFT JOIN workflows w ON a.kind = 'workflow' AND w.id = a."assetId"
      LEFT JOIN skills k ON a.kind = 'skill' AND k.id = a."assetId"
      LEFT JOIN agent_profiles p ON a.kind = 'agent-profile' AND p.id = a."assetId"
      WHERE a."extensionId" = ${extensionId} AND a.state = 'managed'
        AND COALESCE(s.id, t.id, w.id, k.id, p.id) IS NOT NULL
      ORDER BY a.kind, a.name`);
    const seen = new Set<string>();
    for (const row of rows) {
      const key = `${row.kind}:${row.id}`;
      if (seen.has(key)) throw new ConflictingAssetOwnersError();
      seen.add(key);
    }
    return rows;
  }

  /** Show a copy once, even when several nodes use the same package target. */
  listDependentCopies(extensionId: string): Promise<DependentCopy[]> {
    return this.db.query<DependentCopy>(sql`
      SELECT DISTINCT d.kind AS kind, d."assetId" AS id, COALESCE(t.name, w.name) AS name
      FROM extension_assets a
      JOIN asset_fork_dependencies d ON d."targetKind" = a.kind AND d."targetId" = a."assetId"
        AND d."extensionId" = a."extensionId"
      LEFT JOIN scripts s ON a.kind = 'script' AND s.id = a."assetId"
      LEFT JOIN workflows target ON a.kind = 'workflow' AND target.id = a."assetId"
      LEFT JOIN scheduled_tasks t ON d.kind = 'schedule' AND t.id = d."assetId"
      LEFT JOIN workflows w ON d.kind = 'workflow' AND w.id = d."assetId"
      WHERE a."extensionId" = ${extensionId} AND a.state = 'managed'
        AND COALESCE(t.id, w.id) IS NOT NULL AND COALESCE(s.id, target.id) IS NOT NULL
      ORDER BY kind, name, id`);
  }

  listAssets(extensionId: string): Promise<ExtensionAssetRow[]> {
    return this.db.query<ExtensionAssetRow>(
      sql`SELECT * FROM extension_assets WHERE "extensionId" = ${extensionId} ORDER BY kind, name`,
    );
  }

  async upsertAsset(a: ExtensionAssetUpsert): Promise<void> {
    if ((a.state ?? "managed") === "managed") {
      const owners = await this.findAssetsById(a.kind, a.assetId);
      if (owners.some((owner) => owner.extensionId !== a.extensionId || owner.name !== a.name))
        throw new ConflictingAssetOwnersError();
    }
    await this.db.run(sql`
      INSERT INTO extension_assets (
        id, "extensionId", kind, "assetId", name, "seededHash", state, "enabledBefore",
        created_by, updated_by, "createdAt", "updatedAt"
      ) VALUES (
        ${a.id}, ${a.extensionId}, ${a.kind}, ${a.assetId}, ${a.name}, ${a.seededHash}, ${a.state ?? "managed"}, ${flag(a.enabledBefore)},
        ${a.actor}, ${a.actor}, ${a.now}, ${a.now}
      )
      ON CONFLICT ("extensionId", kind, name) DO UPDATE SET
        "assetId" = excluded."assetId", "seededHash" = excluded."seededHash", state = excluded.state,
        "enabledBefore" = excluded."enabledBefore", updated_by = excluded.updated_by,
        "updatedAt" = excluded."updatedAt"`);
  }

  async setAssetEnabledBefore(
    id: string,
    enabledBefore: number | null,
    actor: string | null,
    now: string,
  ): Promise<void> {
    await this.db.run(sql`
      UPDATE extension_assets SET "enabledBefore" = ${flag(enabledBefore)}, updated_by = ${actor}, "updatedAt" = ${now}
      WHERE id = ${id}`);
  }

  async deleteAsset(id: string): Promise<void> {
    await this.db.run(sql`DELETE FROM extension_assets WHERE id = ${id}`);
  }

  listRecoveryCopies(reviewRevision: string): Promise<ExtensionRecoveryCopyRow[]> {
    return this.db.query<ExtensionRecoveryCopyRow>(sql`
      SELECT "reviewRevision", kind, "assetId", "copyId", "copyHash", "createdAt"
      FROM extension_recovery_copies
      WHERE "reviewRevision" = ${reviewRevision}
      ORDER BY "createdAt" ASC, "copyId" ASC`);
  }

  async insertRecoveryCopy(r: ExtensionRecoveryCopyRow): Promise<void> {
    await this.db.run(sql`
      INSERT INTO extension_recovery_copies (
        "reviewRevision", kind, "assetId", "copyId", "copyHash", "createdAt",
        created_by, updated_by
      ) VALUES (
        ${r.reviewRevision}, ${r.kind}, ${r.assetId}, ${r.copyId}, ${r.copyHash}, ${r.createdAt},
        NULL, NULL
      )`);
  }

  findAssetRestore(reviewRevision: string): Promise<ExtensionAssetRestoreRow | null> {
    return this.db.get<ExtensionAssetRestoreRow>(sql`
      SELECT "reviewRevision", "extensionId", kind, "assetId", version, "recoveryCopyId",
        "actorKind", "actorId", "approverId", "approvalRequestId", "createdAt"
      FROM extension_asset_restores
      WHERE "reviewRevision" = ${reviewRevision}`);
  }

  async insertAssetRestore(r: ExtensionAssetRestoreRow): Promise<void> {
    // Only record a verified human user identifier in audit columns, never an agent ID or bare operator marker.
    const candidate = r.actorKind === "user" ? r.actorId : r.approverId;
    const auditUser = candidate && candidate !== "operator" ? candidate : null;
    await this.db.run(sql`
      INSERT INTO extension_asset_restores (
        "reviewRevision", "extensionId", kind, "assetId", version, "recoveryCopyId",
        "actorKind", "actorId", "approverId", "approvalRequestId", "createdAt",
        created_by, updated_by
      ) VALUES (
        ${r.reviewRevision}, ${r.extensionId}, ${r.kind}, ${r.assetId}, ${r.version}, ${r.recoveryCopyId},
        ${r.actorKind}, ${r.actorId}, ${r.approverId}, ${r.approvalRequestId}, ${r.createdAt},
        ${auditUser}, ${auditUser}
      )`);
  }

  insertRun(r: NewExtensionRun): Promise<ExtensionRunRow | null> {
    return this.db.get<ExtensionRunRow>(sql`
      INSERT INTO extension_runs (
        id, "extensionId", version, event, action, "durationMs", message, "agentId", subject, "createdAt"
      ) VALUES (
        ${r.id}, ${r.extensionId}, ${r.version}, ${r.event}, ${r.action}, ${r.durationMs},
        ${r.message}, ${r.agentId}, ${r.subject}, ${r.createdAt}
      ) RETURNING *`);
  }

  /** Insertion-order tiebreak differs per engine (SQLite `rowid`). */
  abstract pruneRuns(extensionId: string, keep: number): Promise<void>;
  /** Insertion-order tiebreak differs per engine (SQLite `rowid`). */
  abstract listRuns(extensionId: string, limit: number): Promise<ExtensionRunRow[]>;
}
