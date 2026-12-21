/**
 * Unchanged-install fast path for extensions.
 *
 * When an extension is already installed, active, healthy, in principal mode, has matching
 * provenance, metadata, effective content, runtime grants, and every tracked asset in enabled
 * kinds matches its live row and stored seed hash, a repeated install skips asset preflight
 * (including script TypeScript checks) and writes nothing.
 *
 * Any mismatch, missing or failed activation, provisional or corrupt snapshot, source conflict,
 * pending grant, metadata edit, missing managed asset, drifted live row, retired tracked row,
 * or concurrent write returns null so the caller runs the full install and reconciliation path.
 */
import { bundleContentHash, canonicalFiles, hashOf } from "@desplega/extensions/hashes";
import { verifyTrackedAssetsUnchanged } from "../be/extensions/assets";
import {
  getExtensionByName,
  getExtensionFiles,
  getExtensionVersion,
  type InstallExtensionArgs,
} from "../be/extensions/db";
import {
  type BuiltinAssetMetadata,
  policyForSource,
  safeParseStoredExtensionManifest,
} from "../be/extensions/install-policy";
import type { Extension, ExtensionManifest } from "../types";
import type { InstallGrant, InstallWithAssetsResult } from "./lifecycle";
import { gatedMemoryWriteOperations, grantedRuntimeOperations } from "./runtime-grants";

function sameFileMap(a: Record<string, string>, b: Record<string, string>): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i++) {
    const key = keysA[i]!;
    if (key !== keysB[i] || a[key] !== b[key]) return false;
  }
  return true;
}

function sameManifestIgnoringVersion(a: ExtensionManifest, b: ExtensionManifest): boolean {
  return hashOf({ ...a, version: "" }) === hashOf({ ...b, version: "" });
}

function sameExtensionState(a: Extension, b: Extension): boolean {
  return (
    a.id === b.id &&
    a.version === b.version &&
    a.activeVersion === b.activeVersion &&
    a.contentHash === b.contentHash &&
    a.updatedAt === b.updatedAt &&
    a.source === b.source &&
    a.identityMode === b.identityMode &&
    a.enabled === b.enabled &&
    a.status === b.status &&
    a.priority === b.priority &&
    a.configJson === b.configJson &&
    a.consecutiveFailures === b.consecutiveFailures &&
    a.lastError === b.lastError &&
    a.createdByAgentId === b.createdByAgentId
  );
}

/**
 * Verify read-only whether `args` matches the installed active extension with no work needed.
 * Returns a full `InstallWithAssetsResult` (`unchanged: true`) without opening a write
 * transaction or running script typechecks, or null when the full install path must run.
 */
export async function tryUnchangedExtensionInstall(
  args: InstallExtensionArgs & { grant?: InstallGrant; builtinMeta?: BuiltinAssetMetadata },
): Promise<InstallWithAssetsResult | null> {
  const incomingSource = args.source ?? "inline";
  if (incomingSource !== "builtin" && incomingSource !== "catalog" && incomingSource !== "inline") {
    return null;
  }

  const parsedIncoming = safeParseStoredExtensionManifest(incomingSource, args.manifest);
  if (!parsedIncoming.success) return null;
  const manifest = parsedIncoming.data;

  const existing = await getExtensionByName(manifest.name);
  if (!existing) return null;

  // Never bypass ownership checks, source conflicts, legacy rows, or staged/rolled-back state.
  if (args.ownerOnly && existing.createdByAgentId !== args.ownerOnly) return null;
  if (existing.source !== incomingSource) return null;
  if (existing.identityMode !== "principal") return null;
  if (existing.activeVersion < 1 || existing.activeVersion !== existing.version) return null;

  const expectedStatus = existing.enabled ? "enabled" : "disabled";
  if (
    existing.status !== expectedStatus ||
    existing.consecutiveFailures !== 0 ||
    existing.lastError !== null
  ) {
    return null;
  }

  if (args.priority !== undefined && args.priority !== existing.priority) return null;
  if (args.config !== undefined && JSON.stringify(args.config) !== existing.configJson) return null;

  // Reject provisional, missing, or inconsistent active version snapshots and file projections.
  const snapshot = await getExtensionVersion(existing.id, existing.activeVersion);
  if (!snapshot) return null;
  if (snapshot.identityMode !== "principal" || snapshot.contentHash !== existing.contentHash) {
    return null;
  }

  let parsedSnapshotRaw: unknown;
  let snapshotFilesRaw: unknown;
  try {
    parsedSnapshotRaw = JSON.parse(snapshot.manifestJson);
    snapshotFilesRaw = JSON.parse(snapshot.filesJson);
  } catch {
    return null;
  }
  const parsedSnapshot = safeParseStoredExtensionManifest(existing.source, parsedSnapshotRaw);
  if (!parsedSnapshot.success) return null;
  if (!snapshotFilesRaw || typeof snapshotFilesRaw !== "object" || Array.isArray(snapshotFilesRaw)) {
    return null;
  }
  const snapshotFiles = canonicalFiles(snapshotFilesRaw as Record<string, string>);
  if (bundleContentHash(parsedSnapshot.data, snapshotFiles) !== snapshot.contentHash) return null;

  const incomingFiles = canonicalFiles(args.files);
  const incomingHash = bundleContentHash(manifest, incomingFiles);
  const policy = policyForSource(incomingSource);

  if (policy.name === "builtin") {
    if (
      !sameManifestIgnoringVersion(manifest, parsedSnapshot.data) ||
      !sameFileMap(incomingFiles, snapshotFiles)
    ) {
      return null;
    }
  } else if (incomingHash !== existing.contentHash) {
    return null;
  }

  const storedFiles = canonicalFiles(await getExtensionFiles(existing.id));
  if (!sameFileMap(storedFiles, snapshotFiles)) return null;

  // Never skip pending or memory-gated runtime grants.
  if (args.grant && args.grant.operations.length > 0) {
    if (incomingHash !== existing.contentHash) return null;
    if (gatedMemoryWriteOperations(args.grant.operations).length > 0) return null;
    const granted = await grantedRuntimeOperations(
      existing.id,
      existing.activeVersion,
      existing.contentHash,
    );
    if (args.grant.operations.some((op) => !granted.includes(op))) return null;
  }

  const verified = await verifyTrackedAssetsUnchanged({
    extensionId: existing.id,
    manifest,
    files: incomingFiles,
    policy,
    builtinMeta: policy.name === "builtin" ? args.builtinMeta : undefined,
    requireSettledEnablement: existing.enabled,
  });
  if (!verified) return null;

  // Guard against a concurrent write between the initial extension read and asset checks.
  const current = await getExtensionByName(manifest.name);
  if (!current || !sameExtensionState(existing, current)) return null;

  return {
    extension: current,
    isNew: false,
    contentDeduped: true,
    unchanged: true,
    assets: {
      created: [],
      updated: [],
      skipped: verified.skipped,
      deleted: [],
      detached: [],
    },
    autoGranted: [],
  };
}
