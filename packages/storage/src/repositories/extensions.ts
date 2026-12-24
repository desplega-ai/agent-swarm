import { forUpdate, jsonText } from "../dialect";
import type { SqlExecutor } from "../executor";
import { type SqlQuery, sql, sqlJoin, sqlList } from "../sql";

/** Asset IDs per `listAssetOwners` statement: under the bind limit of both engines. */
const ASSET_OWNER_BATCH = 500;

/**
 * Domain: extensions (`extensions`, `extension_files`, `extension_versions`,
 * `extension_runs`, `extension_permissions`). Rows come back in the SQLite value
 * shape on every engine (flags 0/1, JSON as text, timestamps as the text the column stores).
 */

/**
 * How an installation acts at run time. `legacy`: through its `ext:<name>` agent, as before
 * migration 463. Rows that existed then keep it. `principal`: as the extension itself, with the
 * runtime grants of its active version. New installs start here, and a legacy row moves here
 * when a version stored from migration 463 on becomes active. It never moves back.
 */
export const EXTENSION_IDENTITY_MODES = ["legacy", "principal"] as const;
export type ExtensionIdentityMode = (typeof EXTENSION_IDENTITY_MODES)[number];

/**
 * Provenance of an extension installation.
 * - `legacy`: installed before migration 467, with no proven source.
 * - `catalog`: installed from the image's predefined extension catalog.
 * - `inline`: installed from an inline bundle (manifest and files).
 * - `builtin`: installed at boot by the trusted built-in installer only.
 * - `registry`: installed by an admin from the remote extension registry.
 */
export const EXTENSION_SOURCES = ["legacy", "builtin", "catalog", "inline", "registry"] as const;
export type ExtensionSource = (typeof EXTENSION_SOURCES)[number];

export type ExtensionRow = {
  id: string;
  name: string;
  description: string;
  runtime: "api" | "worker";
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
  identityMode: ExtensionIdentityMode;
  source: ExtensionSource;
  /** The one-time setup task of this installation. Null until the server creates it. */
  setupTaskId: string | null;
  /** The state of the one-time setup script (JSON). Null until a run starts. */
  setupScript: string | null;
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
  /**
   * The mode this version runs in. `legacy` for a version stored before migration 463, or by a
   * legacy installation before it could move to principal mode. Activating a `principal`
   * version moves a legacy installation to principal mode.
   */
  identityMode: ExtensionIdentityMode;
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
  manifestJson: string;
  contentHash: string;
  priority: number;
  configJson: string;
  createdByAgentId: string | null;
  /** Defaults to `legacy` when a low-level caller omits provenance. */
  source?: ExtensionSource;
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
  /** The mode this version runs in (`ExtensionVersionRow.identityMode`). */
  identityMode: ExtensionIdentityMode;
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

/**
 * `managed`: the live asset differs from its package only in operator settings, so a
 * package update may write it. `replaced`: a user edited its package content. The package
 * never writes or deletes it again.
 */
export const EXTENSION_ASSET_STATES = ["managed", "replaced"] as const;
export type ExtensionAssetState = (typeof EXTENSION_ASSET_STATES)[number];

export type ExtensionAssetRow = {
  id: string;
  extensionId: string;
  kind: "script" | "schedule" | "workflow" | "skill" | "agent-profile" | "app" | "page";
  assetId: string;
  name: string;
  seededHash: string;
  state: ExtensionAssetState;
  enabledBefore: number | null;
  created_by: string | null;
  updated_by: string | null;
  createdAt: string;
  updatedAt: string;
};

/** A tracking row with the name of its extension. */
export type ExtensionAssetOwnerRow = ExtensionAssetRow & { extensionName: string };

export type ExtensionAssetUpsert = {
  id: string;
  extensionId: string;
  kind: string;
  assetId: string;
  name: string;
  seededHash: string;
  state: ExtensionAssetState;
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

/** One administrator runtime grant: `operation` for one version and its content hash. */
export type ExtensionPermissionRow = {
  extensionId: string;
  version: number;
  operation: string;
  contentHash: string;
  created_by: string | null;
  updated_by: string | null;
  createdAt: string;
};

export type ExtensionPermissionsReplace = {
  extensionId: string;
  version: number;
  contentHash: string;
  operations: readonly string[];
  actor: string | null;
  now: string;
};

/** Operations to add to and remove from the grants of one version and content hash. */
export type ExtensionPermissionsChange = {
  extensionId: string;
  version: number;
  contentHash: string;
  add: readonly string[];
  remove: readonly string[];
  actor: string | null;
  now: string;
};

/**
 * A run credential of the extension principal: the sha256 of an `aseext_` bearer, bound to one
 * installation, version and content hash until `expiresAt` (migration 464).
 */
export type ExtensionRunCredentialRow = {
  id: string;
  tokenHash: string;
  extensionId: string;
  version: number;
  contentHash: string;
  /** The workflow step of the run, for the rows its calls create. */
  sourceStepId: string | null;
  /** The schedule's script run, for the rows its calls create. */
  sourceScriptRunId: string | null;
  /** JSON array: the origin chain of the workflow run. */
  objectChain: string | null;
  expiresAt: string;
  createdAt: string;
};

export interface ExtensionsRepository {
  findById(id: string): Promise<ExtensionRow | null>;
  findByName(name: string): Promise<ExtensionRow | null>;
  /**
   * Take the one-time setup task of an enabled installation. True for one caller only. Call it
   * in the transaction that creates the task and calls `setSetupTaskId`. `replaces` is the
   * setup task the row holds now: null for the first one.
   */
  claimSetupTask(id: string, replaces: string | null): Promise<boolean>;
  setSetupTaskId(id: string, taskId: string): Promise<void>;
  /** Compare-and-set of the setup script state. True for one caller only. */
  swapSetupScript(id: string, from: string | null, to: string | null): Promise<boolean>;
  /** Ordered by priority, then name. */
  list(): Promise<ExtensionRow[]>;
  insert(extension: NewExtension): Promise<ExtensionRow | null>;
  /**
   * Same content: only priority, config and the active version change.
   *
   * Every write that changes `activeVersion` (this one, `updateContent`, `activateSnapshot`
   * and `updateColumns`) also, in the same transaction:
   * - deletes the runtime grants and the run credentials of every other version, so an upgrade
   *   or a rollback never brings an old grant back, and a run of the old version stops acting.
   *   Grants prepared for the version that becomes active stay;
   * - moves a `legacy` row to `principal` when the version that becomes active was stored from
   *   migration 463 on (`extension_versions.identityMode`). A rollback to an older version keeps
   *   a legacy row legacy. Insert the version row first: a version that is not stored yet
   *   moves nothing.
   * A write that keeps the active version changes none of these.
   */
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
  /**
   * Counts one failure of version `activeVersion`; disables the extension at
   * `maxConsecutiveFailures`. Changes nothing and returns null when another version is active:
   * the failure of a stale version never counts against the version that runs now.
   */
  recordFailure(
    id: string,
    activeVersion: number,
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
  /** The provenance row that tracks the live asset `assetId` of `kind`, if any. */
  findAssetByAssetId(kind: string, assetId: string): Promise<ExtensionAssetRow | null>;
  /** Insert, or update the row with the same extension, kind and name. */
  upsertAsset(asset: ExtensionAssetUpsert): Promise<void>;
  setAssetEnabledBefore(
    id: string,
    enabledBefore: number | null,
    actor: string | null,
    now: string,
  ): Promise<void>;
  deleteAsset(id: string): Promise<void>;
  /**
   * The tracking row of a live asset: kind, asset ID and name all match, so a row whose asset
   * was renamed does not match. A `managed` row wins over a `replaced` one.
   */
  findAssetOwner(
    kind: ExtensionAssetRow["kind"],
    assetId: string,
    name: string,
  ): Promise<ExtensionAssetOwnerRow | null>;
  /** The tracking rows of assets of one kind, by asset ID only. The caller matches the names. */
  listAssetOwners(
    kind: ExtensionAssetRow["kind"],
    assetIds: readonly string[],
  ): Promise<ExtensionAssetOwnerRow[]>;

  insertRun(run: NewExtensionRun): Promise<ExtensionRunRow | null>;
  /** Keeps the newest `keep` runs of the extension. */
  pruneRuns(extensionId: string, keep: number): Promise<void>;
  /** Newest first; ties keep reverse insertion order. */
  listRuns(extensionId: string, limit: number): Promise<ExtensionRunRow[]>;

  /** Runtime grants of one version and content hash, ordered by operation. */
  listPermissions(
    extensionId: string,
    version: number,
    contentHash: string,
  ): Promise<ExtensionPermissionRow[]>;
  /**
   * Replaces the runtime grants of one version of the installation with `operations` for that
   * version and content hash, in one transaction: the active version, or any other stored
   * version, before it becomes active (an upgrade or a rollback). Locks the extension row first,
   * and writes nothing (returns false) when the extension is missing.
   */
  replacePermissions(grant: ExtensionPermissionsReplace): Promise<boolean>;
  /**
   * Adds `operations` to the runtime grants of one version and content hash, in one
   * transaction. Locks the extension row first. A grant that already exists keeps its row as it
   * is (its `created_by` and `createdAt`). Returns the operations it inserted, sorted, or null
   * when the extension is missing (then it writes nothing).
   */
  addPermissions(grant: ExtensionPermissionsReplace): Promise<string[] | null>;
  /**
   * Adds `add` to and removes `remove` from the runtime grants of one version and content hash,
   * in one transaction. Locks the extension row first. A grant that it adds and that exists
   * keeps its row. A grant that it does not name stays as it is, also one written since the
   * caller read the grants. Returns the operations granted to that version and content hash
   * after the change, and the rows it inserted (`added`) and deleted (`removed`), each sorted.
   * Null when the extension is missing (then it writes nothing).
   */
  changePermissions(
    change: ExtensionPermissionsChange,
  ): Promise<{ operations: string[]; added: string[]; removed: string[] } | null>;
  /** Deletes every runtime grant of the installation. */
  deletePermissions(extensionId: string): Promise<void>;
  /** Deletes one runtime operation across every stored version of the installation. */
  deletePermissionOperation(extensionId: string, operation: string): Promise<number>;

  insertRunCredential(credential: ExtensionRunCredentialRow): Promise<void>;
  /** The credential with this token hash that has not expired at `now`, if any. */
  findRunCredential(tokenHash: string, now: string): Promise<ExtensionRunCredentialRow | null>;
  deleteRunCredential(id: string): Promise<void>;
  /** Deletes every run credential of the installation. */
  deleteRunCredentials(extensionId: string): Promise<void>;
  /** Deletes the credentials that expired at `now`. Returns how many. */
  purgeExpiredRunCredentials(now: string): Promise<number>;
}

/** A nullable 0/1 flag bound as a JS boolean (SQLite stores 1/0, Postgres a boolean). */
function flag(value: number | null): boolean | null {
  return value === null ? null : value !== 0;
}

export abstract class BaseExtensionsRepository implements ExtensionsRepository {
  constructor(protected readonly db: SqlExecutor) {}

  findById(id: string): Promise<ExtensionRow | null> {
    return this.db.get<ExtensionRow>(sql`SELECT * FROM extensions WHERE id = ${id}`);
  }

  findByName(name: string): Promise<ExtensionRow | null> {
    return this.db.get<ExtensionRow>(sql`SELECT * FROM extensions WHERE name = ${name}`);
  }

  async claimSetupTask(id: string, replaces: string | null): Promise<boolean> {
    const row = await this.db.get<{ id: string }>(sql`
      UPDATE extensions SET "setupTaskId" = ''
      WHERE id = ${id} AND enabled = ${true}
        AND ${replaces === null ? sql`"setupTaskId" IS NULL` : sql`"setupTaskId" = ${replaces}`}
      RETURNING id`);
    return row !== null;
  }

  async setSetupTaskId(id: string, taskId: string): Promise<void> {
    await this.db.run(sql`UPDATE extensions SET "setupTaskId" = ${taskId} WHERE id = ${id}`);
  }

  async swapSetupScript(id: string, from: string | null, to: string | null): Promise<boolean> {
    const row = await this.db.get<{ id: string }>(sql`
      UPDATE extensions SET "setupScript" = ${to}
      WHERE id = ${id} AND "setupScript" IS NOT DISTINCT FROM ${from}
      RETURNING id`);
    return row !== null;
  }

  list(): Promise<ExtensionRow[]> {
    return this.db.query<ExtensionRow>(
      sql`SELECT * FROM extensions ORDER BY priority ASC, name ASC`,
    );
  }

  insert(e: NewExtension): Promise<ExtensionRow | null> {
    const source: ExtensionSource = e.source ?? "legacy";
    return this.db.get<ExtensionRow>(sql`
      INSERT INTO extensions (
        id, name, description, runtime, "manifestJson", "contentHash", version,
        "activeVersion", enabled, priority, "configJson", status,
        "consecutiveFailures", "lastError", "agentId", "createdByAgentId", "identityMode", source,
        created_by, updated_by, "createdAt", "updatedAt"
      ) VALUES (
        ${e.id}, ${e.name}, ${e.description}, ${e.runtime}, ${jsonText(e.manifestJson)}, ${e.contentHash}, 1,
        1, ${false}, ${e.priority}, ${e.configJson}, 'disabled',
        0, NULL, NULL, ${e.createdByAgentId}, 'principal', ${source},
        ${e.actor}, ${e.actor}, ${e.now}, ${e.now}
      )
      RETURNING *`);
  }

  /**
   * Grants bind to the version they name. Run a write that may set the active version. When the
   * active version changed, drop the grants and the run credentials of every other version, and
   * move a `legacy` row to `principal` when the newly active version was stored from migration
   * 463 on, atomically. Grants prepared for the newly active version stay.
   */
  private setActiveVersion(id: string, update: SqlQuery): Promise<ExtensionRow | null> {
    return this.db.transaction(async () => {
      const before = await this.db.get<{ activeVersion: number }>(
        sql`SELECT "activeVersion" FROM extensions WHERE id = ${id}${forUpdate}`,
      );
      const row = await this.db.get<ExtensionRow>(update);
      if (!row || !before || Number(before.activeVersion) === Number(row.activeVersion)) {
        return row;
      }
      await this.db.run(
        sql`DELETE FROM extension_permissions WHERE "extensionId" = ${row.id} AND version <> ${row.activeVersion}`,
      );
      await this.db.run(
        sql`DELETE FROM extension_run_credentials WHERE "extensionId" = ${row.id} AND version <> ${row.activeVersion}`,
      );
      if (row.identityMode !== "legacy") return row;
      const activated = await this.db.get<{ identityMode: ExtensionIdentityMode }>(
        sql`SELECT "identityMode" FROM extension_versions WHERE "extensionId" = ${row.id} AND version = ${row.activeVersion}`,
      );
      if (activated?.identityMode !== "principal") return row;
      return await this.db.get<ExtensionRow>(
        sql`UPDATE extensions SET "identityMode" = 'principal' WHERE id = ${row.id} RETURNING *`,
      );
    });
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
    return this.setActiveVersion(
      id,
      sql`
      UPDATE extensions SET
        priority = ${u.priority}, "configJson" = ${u.configJson}, "activeVersion" = ${u.activeVersion},
        updated_by = ${u.actor}, "updatedAt" = ${u.now}
      WHERE id = ${id}
      RETURNING *`,
    );
  }

  updateContent(
    id: string,
    u: ExtensionContentUpdate & { version: number; priority: number; configJson: string },
  ): Promise<ExtensionRow | null> {
    return this.setActiveVersion(
      id,
      sql`
      UPDATE extensions SET
        description = ${u.description}, runtime = ${u.runtime}, "manifestJson" = ${jsonText(u.manifestJson)},
        "contentHash" = ${u.contentHash}, version = ${u.version}, "activeVersion" = ${u.activeVersion},
        priority = ${u.priority}, "configJson" = ${u.configJson}, updated_by = ${u.actor},
        "updatedAt" = ${u.now}
      WHERE id = ${id}
      RETURNING *`,
    );
  }

  activateSnapshot(id: string, u: ExtensionContentUpdate): Promise<ExtensionRow | null> {
    return this.setActiveVersion(
      id,
      sql`
      UPDATE extensions SET
        description = ${u.description}, runtime = ${u.runtime}, "manifestJson" = ${jsonText(u.manifestJson)},
        "contentHash" = ${u.contentHash}, "activeVersion" = ${u.activeVersion},
        updated_by = ${u.actor}, "updatedAt" = ${u.now}
      WHERE id = ${id}
      RETURNING *`,
    );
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
    const update = sql`UPDATE extensions SET ${sqlJoin(sets, sql`, `)} WHERE id = ${id}${owner} RETURNING *`;
    return u.activeVersion === undefined
      ? this.db.get<ExtensionRow>(update)
      : this.setActiveVersion(id, update);
  }

  recordFailure(
    id: string,
    activeVersion: number,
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
      WHERE id = ${id} AND "activeVersion" = ${activeVersion}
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
        "changedByAgentId", "changedAt", "changeReason", "identityMode", created_by, updated_by
      ) VALUES (
        ${v.id}, ${v.extensionId}, ${v.version}, ${jsonText(v.manifestJson)}, ${jsonText(v.filesJson)}, ${v.contentHash},
        ${v.changedByAgentId}, ${v.changedAt}, ${v.changeReason}, ${v.identityMode}, ${v.actor}, ${v.actor}
      )`);
  }

  listAssets(extensionId: string): Promise<ExtensionAssetRow[]> {
    return this.db.query<ExtensionAssetRow>(
      sql`SELECT * FROM extension_assets WHERE "extensionId" = ${extensionId} ORDER BY kind, name`,
    );
  }

  findAssetByAssetId(kind: string, assetId: string): Promise<ExtensionAssetRow | null> {
    return this.db.get<ExtensionAssetRow>(
      sql`SELECT * FROM extension_assets WHERE kind = ${kind} AND "assetId" = ${assetId}`,
    );
  }

  async upsertAsset(a: ExtensionAssetUpsert): Promise<void> {
    await this.db.run(sql`
      INSERT INTO extension_assets (
        id, "extensionId", kind, "assetId", name, "seededHash", state, "enabledBefore",
        created_by, updated_by, "createdAt", "updatedAt"
      ) VALUES (
        ${a.id}, ${a.extensionId}, ${a.kind}, ${a.assetId}, ${a.name}, ${a.seededHash}, ${a.state}, ${flag(a.enabledBefore)},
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

  findAssetOwner(
    kind: ExtensionAssetRow["kind"],
    assetId: string,
    name: string,
  ): Promise<ExtensionAssetOwnerRow | null> {
    return this.db.get<ExtensionAssetOwnerRow>(sql`
      SELECT a.*, e.name AS "extensionName"
      FROM extension_assets a JOIN extensions e ON e.id = a."extensionId"
      WHERE a.kind = ${kind} AND a."assetId" = ${assetId} AND a.name = ${name}
      ORDER BY CASE WHEN a.state = 'managed' THEN 0 ELSE 1 END, a.id
      LIMIT 1`);
  }

  async listAssetOwners(
    kind: ExtensionAssetRow["kind"],
    assetIds: readonly string[],
  ): Promise<ExtensionAssetOwnerRow[]> {
    const ids = [...new Set(assetIds)];
    const rows: ExtensionAssetOwnerRow[] = [];
    for (let start = 0; start < ids.length; start += ASSET_OWNER_BATCH) {
      rows.push(
        ...(await this.db.query<ExtensionAssetOwnerRow>(sql`
          SELECT a.*, e.name AS "extensionName"
          FROM extension_assets a JOIN extensions e ON e.id = a."extensionId"
          WHERE a.kind = ${kind} AND a."assetId" IN (${sqlList(ids.slice(start, start + ASSET_OWNER_BATCH))})
          ORDER BY CASE WHEN a.state = 'managed' THEN 0 ELSE 1 END, a.id`)),
      );
    }
    return rows;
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

  listPermissions(
    extensionId: string,
    version: number,
    contentHash: string,
  ): Promise<ExtensionPermissionRow[]> {
    return this.db.query<ExtensionPermissionRow>(sql`
      SELECT "extensionId", version, operation, "contentHash", created_by, updated_by, "createdAt"
      FROM extension_permissions
      WHERE "extensionId" = ${extensionId} AND version = ${version} AND "contentHash" = ${contentHash}
      ORDER BY operation`);
  }

  replacePermissions(g: ExtensionPermissionsReplace): Promise<boolean> {
    return this.db.transaction(async () => {
      // The row lock orders this write against a concurrent activation: either the activation
      // waits and then drops the grants it must drop, or this write runs after it.
      const locked = await this.db.get<{ activeVersion: number }>(
        sql`SELECT "activeVersion" FROM extensions WHERE id = ${g.extensionId}${forUpdate}`,
      );
      if (!locked) return false;
      await this.db.run(
        sql`DELETE FROM extension_permissions WHERE "extensionId" = ${g.extensionId} AND version = ${g.version}`,
      );
      for (const operation of new Set(g.operations)) {
        await this.db.run(sql`
          INSERT INTO extension_permissions (
            "extensionId", version, operation, "contentHash", created_by, updated_by, "createdAt"
          ) VALUES (
            ${g.extensionId}, ${g.version}, ${operation}, ${g.contentHash}, ${g.actor}, ${g.actor}, ${g.now}
          )`);
      }
      return true;
    });
  }

  addPermissions(g: ExtensionPermissionsReplace): Promise<string[] | null> {
    return this.db.transaction(async () => {
      // The same row lock as replacePermissions: an activation or a replace runs before or after.
      const locked = await this.db.get<{ activeVersion: number }>(
        sql`SELECT "activeVersion" FROM extensions WHERE id = ${g.extensionId}${forUpdate}`,
      );
      if (!locked) return null;
      const inserted: string[] = [];
      for (const operation of new Set(g.operations)) {
        const row = await this.db.get<{ operation: string }>(sql`
          INSERT INTO extension_permissions (
            "extensionId", version, operation, "contentHash", created_by, updated_by, "createdAt"
          ) VALUES (
            ${g.extensionId}, ${g.version}, ${operation}, ${g.contentHash}, ${g.actor}, ${g.actor}, ${g.now}
          )
          ON CONFLICT ("extensionId", version, operation) DO NOTHING
          RETURNING operation`);
        if (row) inserted.push(row.operation);
      }
      return inserted.sort();
    });
  }

  changePermissions(
    c: ExtensionPermissionsChange,
  ): Promise<{ operations: string[]; added: string[]; removed: string[] } | null> {
    return this.db.transaction(async () => {
      // The same row lock as replacePermissions: an activation or another change runs before or after.
      const locked = await this.db.get<{ activeVersion: number }>(
        sql`SELECT "activeVersion" FROM extensions WHERE id = ${c.extensionId}${forUpdate}`,
      );
      if (!locked) return null;
      const removed: string[] = [];
      for (const operation of new Set(c.remove)) {
        const { changes } = await this.db.run(
          sql`DELETE FROM extension_permissions WHERE "extensionId" = ${c.extensionId} AND version = ${c.version} AND operation = ${operation}`,
        );
        if (changes > 0) removed.push(operation);
      }
      const added: string[] = [];
      for (const operation of new Set(c.add)) {
        const row = await this.db.get<{ operation: string }>(sql`
          INSERT INTO extension_permissions (
            "extensionId", version, operation, "contentHash", created_by, updated_by, "createdAt"
          ) VALUES (
            ${c.extensionId}, ${c.version}, ${operation}, ${c.contentHash}, ${c.actor}, ${c.actor}, ${c.now}
          )
          ON CONFLICT ("extensionId", version, operation) DO NOTHING
          RETURNING operation`);
        if (row) added.push(row.operation);
      }
      const rows = await this.listPermissions(c.extensionId, c.version, c.contentHash);
      return {
        operations: rows.map((row) => row.operation).sort(),
        added: added.sort(),
        removed: removed.sort(),
      };
    });
  }

  async deletePermissions(extensionId: string): Promise<void> {
    await this.db.run(sql`DELETE FROM extension_permissions WHERE "extensionId" = ${extensionId}`);
  }

  async deletePermissionOperation(extensionId: string, operation: string): Promise<number> {
    const result = await this.db.run(
      sql`DELETE FROM extension_permissions WHERE "extensionId" = ${extensionId} AND operation = ${operation}`,
    );
    return result.changes;
  }

  async insertRunCredential(c: ExtensionRunCredentialRow): Promise<void> {
    await this.db.run(sql`
      INSERT INTO extension_run_credentials (
        id, "tokenHash", "extensionId", version, "contentHash", "sourceStepId",
        "sourceScriptRunId", "objectChain", "expiresAt", "createdAt"
      ) VALUES (
        ${c.id}, ${c.tokenHash}, ${c.extensionId}, ${c.version}, ${c.contentHash}, ${c.sourceStepId},
        ${c.sourceScriptRunId}, ${c.objectChain}, ${c.expiresAt}, ${c.createdAt}
      )`);
  }

  findRunCredential(tokenHash: string, now: string): Promise<ExtensionRunCredentialRow | null> {
    return this.db.get<ExtensionRunCredentialRow>(sql`
      SELECT id, "tokenHash", "extensionId", version, "contentHash", "sourceStepId",
        "sourceScriptRunId", "objectChain", "expiresAt", "createdAt"
      FROM extension_run_credentials
      WHERE "tokenHash" = ${tokenHash} AND "expiresAt" > ${now}`);
  }

  async deleteRunCredential(id: string): Promise<void> {
    await this.db.run(sql`DELETE FROM extension_run_credentials WHERE id = ${id}`);
  }

  async deleteRunCredentials(extensionId: string): Promise<void> {
    await this.db.run(
      sql`DELETE FROM extension_run_credentials WHERE "extensionId" = ${extensionId}`,
    );
  }

  async purgeExpiredRunCredentials(now: string): Promise<number> {
    const { changes } = await this.db.run(
      sql`DELETE FROM extension_run_credentials WHERE "expiresAt" <= ${now}`,
    );
    return changes;
  }
}
