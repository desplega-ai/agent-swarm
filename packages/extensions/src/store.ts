import type { Capabilities, ExtensionRow, ExtensionsRepository, Storage } from "@desplega/storage";
import { BUILTIN_GROUPS } from "./builtin-groups";
import { canonicalBundleJson } from "./canonical";
import type { ExtensionCatalogEntry } from "./catalog";
import { sha256 } from "./hashes";
import {
  effectiveBuiltinBundle,
  isBuiltinExtensionName,
  type TrustedBuiltinEntry,
} from "./install-policy";
import { parseExtensionManifest } from "./manifest-format";
import {
  type Extension,
  type ExtensionManifest,
  type ExtensionRun,
  ExtensionSourceSchema,
  type ExtensionVersion,
} from "./schemas";

export { canonicalBundleJson } from "./canonical";

export type ExtensionsStoreStorage = Pick<Storage, "transaction"> & {
  readonly capabilities: Pick<Capabilities, "dbQueryDialect">;
  readonly repos: {
    readonly extensions: ExtensionsRepository;
  };
};

export type ExtensionCatalogLookup = (name: string) => ExtensionCatalogEntry | null | undefined;

export type ExtensionInstallationIdentity = Pick<Extension, "id" | "source" | "name">;

export type InstallExtensionArgs = {
  source?: "catalog" | "inline";
  manifest: ExtensionManifest;
  files: Record<string, string>;
  priority?: number;
  config?: Record<string, unknown>;
  agentId?: string | null;
  createdBy?: string | null;
  activate?: boolean;
  changeReason?: string | null;
  /** HTTP worker upserts must not claim another creator's name. */
  ownerOnly?: string;
};

export class ExtensionOwnershipError extends Error {}
export class ExtensionSourceConflict extends Error {}

export type InstallExtensionResult = {
  extension: Extension;
  isNew: boolean;
  contentDeduped: boolean;
};

export type UpdateExtensionMetaArgs = {
  priority?: number;
  config?: Record<string, unknown>;
  description?: string;
  updatedBy?: string | null;
  ownerOnly?: string;
};

export type SetExtensionStateArgs = {
  enabled?: boolean;
  status?: Extension["status"];
  activeVersion?: number;
  agentId?: string | null;
  consecutiveFailures?: number;
  lastError?: string | null;
  updatedBy?: string | null;
};

export type InsertExtensionRunArgs = {
  extensionId: string;
  version: number;
  event: string;
  action: ExtensionRun["action"];
  durationMs?: number | null;
  message?: string | null;
  agentId?: string | null;
  subject?: string | null;
};

export interface ExtensionsStore {
  verifiedExtensionSnapshot(
    snapshot: ExtensionVersion,
    record?: ExtensionInstallationIdentity,
  ): boolean;
  installExtension(args: InstallExtensionArgs): Promise<InstallExtensionResult>;
  installBuiltinSnapshot(entry: TrustedBuiltinEntry): Promise<InstallExtensionResult>;
  getExtensionFiles(extensionId: string): Promise<Record<string, string>>;
  getExtensionById(id: string): Promise<Extension | null>;
  getExtensionByName(name: string, lock?: boolean): Promise<Extension | null>;
  listExtensions(): Promise<Extension[]>;
  listExtensionVersions(extensionId: string): Promise<ExtensionVersion[]>;
  getExtensionVersion(extensionId: string, version: number): Promise<ExtensionVersion | null>;
  activateExtensionVersionSnapshot(
    extensionId: string,
    version: number,
    updatedBy?: string | null,
  ): Promise<Extension | null>;
  updateExtensionMeta(id: string, args: UpdateExtensionMetaArgs): Promise<Extension | null>;
  setExtensionState(id: string, args: SetExtensionStateArgs): Promise<Extension | null>;
  recordExtensionFailure(
    id: string,
    lastError: string,
    maxConsecutiveFailures: number,
  ): Promise<Extension | null>;
  deleteExtension(id: string, ownerOnly?: string): Promise<boolean>;
  insertExtensionRun(args: InsertExtensionRunArgs): Promise<ExtensionRun>;
  pruneExtensionRuns(extensionId: string, keep?: number): Promise<void>;
  listExtensionRuns(extensionId: string, limit?: number): Promise<ExtensionRun[]>;
}

function canonicalFiles(files: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(files).sort(([a], [b]) => a.localeCompare(b)));
}

function legacyBundleContentHash(
  manifest: ExtensionManifest,
  files: Record<string, string>,
): string {
  return sha256(JSON.stringify({ manifest, files: canonicalFiles(files) }));
}

export function isRequiredBuiltinExtension(source: string, name: string): boolean {
  return (
    source === "builtin" && BUILTIN_GROUPS.some((group) => group.name === name && group.required)
  );
}

export function rowToExtension(row: ExtensionRow): Extension {
  const source = ExtensionSourceSchema.parse(row.source);
  return {
    ...row,
    source,
    required: isRequiredBuiltinExtension(source, row.name),
    enabled: row.enabled === 1,
    lastError: row.lastError ?? null,
    agentId: row.agentId ?? null,
    createdByAgentId: row.createdByAgentId ?? null,
    createdBy: row.created_by ?? null,
  };
}

export function bundleContentHash(
  manifest: ExtensionManifest,
  files: Record<string, string>,
): string {
  return sha256(canonicalBundleJson({ manifest, files }));
}

export function parseStoredManifest(
  record: ExtensionInstallationIdentity,
  manifestJson: string,
): ExtensionManifest {
  return parseExtensionManifest(JSON.parse(manifestJson), record);
}

/** PostgreSQL JSON storage can reorder keys. Accept only digests from a known original serialization. */
export function verifyExtensionSnapshot(
  snapshot: ExtensionVersion,
  record?: ExtensionInstallationIdentity,
  getCatalogEntry?: ExtensionCatalogLookup,
): boolean {
  try {
    const original = JSON.parse(snapshot.manifestJson);
    if (record && snapshot.extensionId !== record.id) return false;
    const manifest = parseExtensionManifest(original, record);
    const files = JSON.parse(snapshot.filesJson) as Record<string, string>;
    if (bundleContentHash(original, files) === snapshot.contentHash) return true;
    if (record?.source === "builtin") return false;
    if (
      legacyBundleContentHash(original, files) === snapshot.contentHash ||
      legacyBundleContentHash(manifest, files) === snapshot.contentHash
    )
      return true;
    const catalog = getCatalogEntry?.(manifest.name);
    return (
      !!catalog &&
      canonicalBundleJson(manifest) === canonicalBundleJson(catalog.manifest) &&
      canonicalBundleJson(files) === canonicalBundleJson(catalog.files) &&
      legacyBundleContentHash(catalog.manifest, catalog.files) === snapshot.contentHash
    );
  } catch {
    return false;
  }
}

function assertInstallSource(
  name: string,
  existing: Extension | null,
  builtin?: TrustedBuiltinEntry,
): void {
  if (builtin) {
    if (
      !isBuiltinExtensionName(name) ||
      builtin.builtin.name !== name ||
      builtin.manifest.name !== name ||
      (existing && existing.source !== "builtin")
    ) {
      throw new ExtensionSourceConflict("The built-in name conflicts with another installation");
    }
  } else if (isBuiltinExtensionName(name) || existing?.source === "builtin") {
    throw new ExtensionSourceConflict("This extension name is reserved for a built-in package");
  }
}

function resolveInstallSource(
  source: InstallExtensionArgs["source"],
  builtin?: TrustedBuiltinEntry,
): "builtin" | "catalog" | "inline" {
  return builtin ? "builtin" : source === "catalog" ? "catalog" : "inline";
}

async function insertExtensionFiles(
  extensions: ExtensionsRepository,
  extensionId: string,
  files: Record<string, string>,
  actor: string | null,
): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    await extensions.insertFile({
      id: crypto.randomUUID(),
      extensionId,
      path,
      content,
      contentHash: sha256(content),
      actor,
    });
  }
}

export function createExtensionsStore(
  getStorage: () => ExtensionsStoreStorage,
  getCatalogEntry?: ExtensionCatalogLookup,
): ExtensionsStore {
  const repo = () => getStorage().repos.extensions;

  function verifiedExtensionSnapshot(
    snapshot: ExtensionVersion,
    record?: ExtensionInstallationIdentity,
  ): boolean {
    return verifyExtensionSnapshot(snapshot, record, getCatalogEntry);
  }

  async function persistInstallation(
    args: InstallExtensionArgs,
    builtin?: TrustedBuiltinEntry,
    storage: ExtensionsStoreStorage = getStorage(),
  ): Promise<InstallExtensionResult> {
    const files = canonicalFiles(args.files);
    const manifestJson = JSON.stringify(args.manifest);
    const filesJson = JSON.stringify(files);
    const contentHash = bundleContentHash(args.manifest, files);
    const actor = args.createdBy ?? null;
    const extensions = storage.repos.extensions;

    return await storage.transaction(async () => {
      const existingRow = await extensions.findByName(args.manifest.name, true);
      const existing = existingRow ? rowToExtension(existingRow) : null;
      assertInstallSource(args.manifest.name, existing, builtin);

      if (existing && args.ownerOnly && existing.createdByAgentId !== args.ownerOnly) {
        throw new ExtensionOwnershipError("Forbidden: extension belongs to another owner");
      }
      if (
        existing?.enabled &&
        args.ownerOnly &&
        ((args.config !== undefined && JSON.stringify(args.config) !== existing.configJson) ||
          (args.priority !== undefined && args.priority !== existing.priority))
      ) {
        throw new ExtensionOwnershipError(
          "Forbidden: only a lead or operator may change live extension configuration",
        );
      }
      const now = new Date().toISOString();

      if (!existing) {
        const id = crypto.randomUUID();
        const row = await extensions.insert({
          id,
          name: args.manifest.name,
          source: resolveInstallSource(args.source, builtin),
          description: args.manifest.description,
          runtime: args.manifest.runtime,
          manifestJson,
          contentHash,
          priority: args.priority ?? 100,
          configJson: JSON.stringify(args.config ?? {}),
          createdByAgentId: args.agentId ?? null,
          actor,
          now,
        });
        if (!row) throw new Error("Failed to insert extension");

        await insertExtensionFiles(extensions, id, files, actor);
        await extensions.insertVersion({
          id: crypto.randomUUID(),
          extensionId: id,
          version: 1,
          manifestJson,
          filesJson,
          contentHash,
          changedByAgentId: args.agentId ?? null,
          changedAt: now,
          changeReason: args.changeReason ?? "Initial installation",
          actor,
        });

        return { extension: rowToExtension(row), isNew: true, contentDeduped: false };
      }

      // A rollback restores the active files and digest but keeps the highest version number.
      // A staged upload instead leaves the latest snapshot's files on the installation.
      const active =
        existing.activeVersion === existing.version
          ? null
          : await extensions.getVersion(existing.id, existing.activeVersion);
      const previousSnapshot =
        active?.contentHash === existing.contentHash
          ? active
          : await extensions.getVersion(existing.id, existing.version);
      // Re-uploading an unverifiable legacy snapshot must create a newly verifiable version.
      if (
        previousSnapshot &&
        previousSnapshot.contentHash === existing.contentHash &&
        verifiedExtensionSnapshot(previousSnapshot, existing) &&
        (existing.contentHash === contentHash ||
          (canonicalBundleJson(JSON.parse(previousSnapshot.manifestJson)) ===
            canonicalBundleJson(args.manifest) &&
            canonicalBundleJson(JSON.parse(previousSnapshot.filesJson)) ===
              canonicalBundleJson(files)))
      ) {
        const row = await extensions.updateMetadata(existing.id, {
          priority: args.priority ?? existing.priority,
          configJson: args.config === undefined ? existing.configJson : JSON.stringify(args.config),
          activeVersion: args.activate ? previousSnapshot.version : existing.activeVersion,
          actor,
          now,
        });
        if (!row) throw new Error("Failed to update extension metadata");
        return { extension: rowToExtension(row), isNew: false, contentDeduped: true };
      }

      const newVersion = existing.version + 1;
      const row = await extensions.updateContent(existing.id, {
        description: args.manifest.description,
        runtime: args.manifest.runtime,
        manifestJson,
        contentHash,
        version: newVersion,
        activeVersion: args.activate ? newVersion : existing.activeVersion,
        priority: args.priority ?? existing.priority,
        configJson: args.config === undefined ? existing.configJson : JSON.stringify(args.config),
        actor,
        now,
      });
      if (!row) throw new Error("Failed to update extension");

      await extensions.deleteFiles(existing.id);
      await insertExtensionFiles(extensions, existing.id, files, actor);
      await extensions.insertVersion({
        id: crypto.randomUUID(),
        extensionId: existing.id,
        version: newVersion,
        manifestJson,
        filesJson,
        contentHash,
        changedByAgentId: args.agentId ?? null,
        changedAt: now,
        changeReason: args.changeReason ?? null,
        actor,
      });

      return { extension: rowToExtension(row), isNew: false, contentDeduped: false };
    });
  }

  function installExtension(args: InstallExtensionArgs): Promise<InstallExtensionResult> {
    return persistInstallation(args);
  }

  /** Only the boot installer supplies the trusted catalog entry. */
  function installBuiltinSnapshot(entry: TrustedBuiltinEntry): Promise<InstallExtensionResult> {
    const storage = getStorage();
    const bundle = effectiveBuiltinBundle(entry, {
      dialect: storage.capabilities.dbQueryDialect,
    });
    return persistInstallation({ ...bundle, activate: true }, entry, storage);
  }

  async function getExtensionFiles(extensionId: string): Promise<Record<string, string>> {
    const rows = await repo().listFiles(extensionId);
    return Object.fromEntries(rows.map((row) => [row.path, row.content]));
  }

  async function getExtensionById(id: string): Promise<Extension | null> {
    const row = await repo().findById(id);
    return row ? rowToExtension(row) : null;
  }

  async function getExtensionByName(name: string, lock = false): Promise<Extension | null> {
    const row = await repo().findByName(name, lock);
    return row ? rowToExtension(row) : null;
  }

  async function listExtensions(): Promise<Extension[]> {
    const rows = await repo().list();
    return rows.map(rowToExtension);
  }

  async function listExtensionVersions(extensionId: string): Promise<ExtensionVersion[]> {
    return await repo().listVersions(extensionId);
  }

  async function getExtensionVersion(
    extensionId: string,
    version: number,
  ): Promise<ExtensionVersion | null> {
    return (await repo().getVersion(extensionId, version)) ?? null;
  }

  async function activateExtensionVersionSnapshot(
    extensionId: string,
    version: number,
    updatedBy?: string | null,
  ): Promise<Extension | null> {
    const storage = getStorage();
    const extensions = storage.repos.extensions;
    return await storage.transaction(async () => {
      const snapshot = await extensions.getVersion(extensionId, version);
      if (!snapshot) return null;

      const manifest = JSON.parse(snapshot.manifestJson) as ExtensionManifest;
      const files = JSON.parse(snapshot.filesJson) as Record<string, string>;
      const now = new Date().toISOString();
      const row = await extensions.activateSnapshot(extensionId, {
        description: manifest.description,
        runtime: manifest.runtime,
        manifestJson: snapshot.manifestJson,
        contentHash: snapshot.contentHash,
        activeVersion: version,
        actor: updatedBy ?? null,
        now,
      });
      if (!row) return null;

      await extensions.deleteFiles(extensionId);
      await insertExtensionFiles(extensions, extensionId, files, updatedBy ?? null);
      return rowToExtension(row);
    });
  }

  async function updateExtensionMeta(
    id: string,
    args: UpdateExtensionMetaArgs,
  ): Promise<Extension | null> {
    const update = {
      priority: args.priority,
      configJson: args.config === undefined ? undefined : JSON.stringify(args.config),
      description: args.description,
    };
    const hasChange = Object.values(update).some((value) => value !== undefined);
    if (!hasChange && !args.ownerOnly) return getExtensionById(id);

    const row = await repo().updateColumns(
      id,
      update,
      { actor: args.updatedBy ?? null, now: new Date().toISOString() },
      args.ownerOnly,
    );
    if (!row && args.ownerOnly) {
      throw new ExtensionOwnershipError("Forbidden: extension must be your own disabled draft");
    }
    return row ? rowToExtension(row) : null;
  }

  async function setExtensionState(
    id: string,
    args: SetExtensionStateArgs,
  ): Promise<Extension | null> {
    const update = {
      enabled: args.enabled,
      status: args.status,
      activeVersion: args.activeVersion,
      agentId: args.agentId,
      consecutiveFailures: args.consecutiveFailures,
      lastError: args.lastError,
    };
    if (Object.values(update).every((value) => value === undefined)) return getExtensionById(id);

    const row = await repo().updateColumns(id, update, {
      actor: args.updatedBy ?? null,
      now: new Date().toISOString(),
    });
    return row ? rowToExtension(row) : null;
  }

  async function recordExtensionFailure(
    id: string,
    lastError: string,
    maxConsecutiveFailures: number,
  ): Promise<Extension | null> {
    const row = await repo().recordFailure(
      id,
      lastError,
      maxConsecutiveFailures,
      new Date().toISOString(),
    );
    return row ? rowToExtension(row) : null;
  }

  async function deleteExtension(id: string, ownerOnly?: string): Promise<boolean> {
    const changes = await repo().delete(id, ownerOnly);
    if (changes === 0 && ownerOnly) {
      throw new ExtensionOwnershipError("Forbidden: extension must be your own disabled draft");
    }
    return changes > 0;
  }

  async function insertExtensionRun(args: InsertExtensionRunArgs): Promise<ExtensionRun> {
    const row = await repo().insertRun({
      id: crypto.randomUUID(),
      extensionId: args.extensionId,
      version: args.version,
      event: args.event,
      action: args.action,
      durationMs: args.durationMs ?? null,
      message: args.message ?? null,
      agentId: args.agentId ?? null,
      subject: args.subject ?? null,
      createdAt: new Date().toISOString(),
    });
    if (!row) throw new Error("Failed to insert extension run");
    return row;
  }

  async function pruneExtensionRuns(extensionId: string, keep = 500): Promise<void> {
    await repo().pruneRuns(extensionId, keep);
  }

  async function listExtensionRuns(extensionId: string, limit = 100): Promise<ExtensionRun[]> {
    return await repo().listRuns(extensionId, Math.max(1, Math.min(500, limit)));
  }

  return {
    verifiedExtensionSnapshot,
    installExtension,
    installBuiltinSnapshot,
    getExtensionFiles,
    getExtensionById,
    getExtensionByName,
    listExtensions,
    listExtensionVersions,
    getExtensionVersion,
    activateExtensionVersionSnapshot,
    updateExtensionMeta,
    setExtensionState,
    recordExtensionFailure,
    deleteExtension,
    insertExtensionRun,
    pruneExtensionRuns,
    listExtensionRuns,
  };
}
