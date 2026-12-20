import {
  EXTENSION_RUNTIME_OPERATIONS,
  EXTENSION_STATE_OPERATIONS,
  isGrantableRuntimeOperation,
  MAX_RUNTIME_GRANTS,
  SHARED_STATE_GRANT_PREFIX,
} from "@desplega/extensions/runtime-operations";
import {
  getExtensionById,
  getExtensionVersion,
  insertExtensionRun,
  listExtensionVersions,
} from "../be/extensions/db";
import { getStorage } from "../be/storage";
import { SDK_TOOL_NAME_MAP } from "../scripts-runtime/sdk-allowlist";
import type { Extension } from "../types";

/**
 * Administrator runtime grants (extensions stack, PR 5 and step 6a).
 *
 * A grant lets one version of one installation, with exactly the content hash of its stored
 * snapshot, use one runtime operation from `@desplega/extensions/runtime-operations`. The
 * grants of the active version apply. An admin can also prepare the grants of any other stored
 * version before activating it: a staged one before an upgrade, an older one before a rollback.
 *
 * A principal-mode installation (src/extensions/principal.ts) gets exactly these operations,
 * plus its own KV state. A legacy installation still acts through its `ext:` agent and does
 * not read them until step 6b converts it, or until a version stored from migration 463 on
 * becomes active (`missingRuntimeGrants` asks for its grants first).
 */

/** A refused grant change. `status` is the HTTP answer. */
export class RuntimeGrantError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409,
  ) {
    super(message);
    this.name = "RuntimeGrantError";
  }
}

export type RuntimeGrants = {
  extensionId: string;
  activeVersion: number;
  /** Content hash of the active version snapshot. Null when the snapshot is missing. */
  activeContentHash: string | null;
  /** Granted operations, sorted. Only grants of the active version and content hash count. */
  operations: string[];
  grantedBy: string | null;
  grantedAt: string | null;
  /** The newest version above the active one (installed, not active yet), with its grants. */
  staged: { version: number; contentHash: string; operations: string[] } | null;
};

async function versionGrants(extensionId: string, version: number, contentHash: string) {
  const rows = await getStorage().repos.extensions.listPermissions(
    extensionId,
    version,
    contentHash,
  );
  // Sorted here: a database collation may order punctuation differently.
  return { rows, operations: rows.map((row) => row.operation).sort() };
}

/** The newest stored version above the active one, if any: an install that is not active yet. */
async function stagedVersion(extension: Pick<Extension, "id" | "activeVersion">) {
  const [newest] = await listExtensionVersions(extension.id);
  return newest && newest.version > extension.activeVersion ? newest : null;
}

/**
 * The grants that apply to the active version now, and those prepared for a staged version.
 * A grant of another version or of other content never counts.
 */
export async function activeRuntimeGrants(
  extension: Pick<Extension, "id" | "activeVersion">,
): Promise<RuntimeGrants> {
  const snapshot = await getExtensionVersion(extension.id, extension.activeVersion);
  const active = snapshot
    ? await versionGrants(extension.id, extension.activeVersion, snapshot.contentHash)
    : { rows: [], operations: [] };
  const staged = await stagedVersion(extension);
  return {
    extensionId: extension.id,
    activeVersion: extension.activeVersion,
    activeContentHash: snapshot?.contentHash ?? null,
    operations: active.operations,
    grantedBy: active.rows[0]?.created_by ?? null,
    grantedAt: active.rows[0]?.createdAt ?? null,
    staged: staged
      ? {
          version: staged.version,
          contentHash: staged.contentHash,
          operations: (await versionGrants(extension.id, staged.version, staged.contentHash))
            .operations,
        }
      : null,
  };
}

/** The runtime operations a version's code names, against the grants of that version. */
export type VersionRuntimeOperations = {
  version: number;
  contentHash: string;
  /** Grantable operations that the code names, from a scan of its source files. */
  used: string[];
  /** Operations granted to this version and content hash. */
  granted: string[];
  /** `used` operations without a grant: denied until an admin grants them. */
  ungranted: string[];
  /** SDK operations that the code names and no grant allows: always denied. */
  unsupported: string[];
};

const SDK_CALL = /\b([A-Za-z][A-Za-z0-9]*_[A-Za-z0-9_]+)\s*\(/g;
const SHARED_NAMESPACE_LITERAL = /["'`](ext:[A-Za-z0-9][A-Za-z0-9._:-]*)["'`]/g;
const SOURCE_FILE = /\.(?:ts|mts|js|mjs)$/;

/**
 * The runtime operations that a bundle's hook and script code names: each `ctx.swarm` method
 * call it contains, and each `ext:` namespace literal when it calls a KV method. Advice only, so
 * that an admin can grant before activation: a call the scan misses is still denied at run time.
 */
export function scanRuntimeOperations(files: Record<string, string>): {
  used: string[];
  unsupported: string[];
} {
  const methods = SDK_TOOL_NAME_MAP as Record<string, string>;
  const grantable = EXTENSION_RUNTIME_OPERATIONS as readonly string[];
  const state = EXTENSION_STATE_OPERATIONS as readonly string[];
  const used = new Set<string>();
  const unsupported = new Set<string>();
  const sources = Object.entries(files)
    .filter(([path]) => SOURCE_FILE.test(path))
    .map(([, content]) => content);
  let usesState = false;
  for (const content of sources) {
    for (const [, method] of content.matchAll(SDK_CALL)) {
      const tool = method ? methods[method] : undefined;
      if (!tool) continue;
      if (state.includes(tool)) usesState = true;
      else if (grantable.includes(tool)) used.add(tool);
      else unsupported.add(tool);
    }
  }
  if (usesState) {
    for (const content of sources) {
      for (const [, namespace] of content.matchAll(SHARED_NAMESPACE_LITERAL)) {
        const grant = `${SHARED_STATE_GRANT_PREFIX}${namespace}`;
        if (isGrantableRuntimeOperation(grant)) used.add(grant);
      }
    }
  }
  return { used: [...used].sort(), unsupported: [...unsupported].sort() };
}

/** What `version` uses and is granted. Null when the version is not stored. */
export async function versionRuntimeOperations(
  extensionId: string,
  version: number,
): Promise<VersionRuntimeOperations | null> {
  const snapshot = await getExtensionVersion(extensionId, version);
  if (!snapshot) return null;
  const scanned = scanRuntimeOperations(JSON.parse(snapshot.filesJson) as Record<string, string>);
  const { operations: granted } = await versionGrants(extensionId, version, snapshot.contentHash);
  return {
    version,
    contentHash: snapshot.contentHash,
    used: scanned.used,
    granted,
    ungranted: scanned.used.filter((operation) => !granted.includes(operation)),
    unsupported: scanned.unsupported,
  };
}

/**
 * The operations that `version` would use without a grant once it is active: its ungranted and
 * its unsupported operations, sorted. Empty when it would still run as a legacy installation
 * (a legacy installation that activates a version stored before migration 463), which ignores
 * grants. Null when the version is not stored.
 */
export async function missingRuntimeGrants(
  extension: Pick<Extension, "id" | "identityMode">,
  version: number,
): Promise<string[] | null> {
  const snapshot = await getExtensionVersion(extension.id, version);
  if (!snapshot) return null;
  if (extension.identityMode === "legacy" && snapshot.identityMode !== "principal") return [];
  const operations = await versionRuntimeOperations(extension.id, version);
  return operations ? [...operations.ungranted, ...operations.unsupported].sort() : null;
}

/** The runtime operations of the active version and of a staged one, for the extension detail. */
export async function extensionRuntimeOperations(
  extension: Pick<Extension, "id" | "activeVersion">,
): Promise<{ active: VersionRuntimeOperations | null; staged: VersionRuntimeOperations | null }> {
  const staged = await stagedVersion(extension);
  return {
    active: await versionRuntimeOperations(extension.id, extension.activeVersion),
    staged: staged ? await versionRuntimeOperations(extension.id, staged.version) : null,
  };
}

/** Sorted, unique operations. Throws 400 for too many grants or an unknown operation. */
function normalizeOperations(operations: readonly string[]): string[] {
  if (operations.length > MAX_RUNTIME_GRANTS) {
    throw new RuntimeGrantError(`Send at most ${MAX_RUNTIME_GRANTS} operations.`, 400);
  }
  const unknown = [...new Set(operations.filter((op) => !isGrantableRuntimeOperation(op)))];
  if (unknown.length > 0) {
    throw new RuntimeGrantError(
      `Unknown runtime operations: ${unknown.map((op) => JSON.stringify(op)).join(", ")}. Grant only a supported operation or an exact kv-namespace:ext:<namespace>.`,
      400,
    );
  }
  return [...new Set(operations)].sort();
}

async function recordGrantChange(
  extension: Extension,
  version: number,
  event: "replaced" | "revoked",
  operations: readonly string[],
): Promise<void> {
  await insertExtensionRun({
    extensionId: extension.id,
    version,
    event: `lifecycle.runtime-grants.${event}`,
    action: "continue",
    message: `Runtime grants: ${operations.length > 0 ? operations.join(", ") : "none"}.`,
    subject: extension.name,
  });
}

/**
 * Replace the grants of one version of the installation. The caller names the version and
 * content hash it reviewed: any stored version (the active one, a staged one before an upgrade,
 * an older one before a rollback) with that version's content hash. A version that is not
 * stored, or another content hash, is refused with 409. An empty list revokes that version's
 * grants.
 */
export async function replaceRuntimeGrants(input: {
  extensionId: string;
  version: number;
  contentHash: string;
  operations: readonly string[];
  actor: string | null;
}): Promise<RuntimeGrants> {
  const operations = normalizeOperations(input.operations);
  const storage = getStorage();
  return await storage.transaction(async () => {
    const extension = await getExtensionById(input.extensionId);
    if (!extension) throw new RuntimeGrantError("Extension not found", 404);
    const snapshot = await getExtensionVersion(extension.id, input.version);
    const stale = () =>
      new RuntimeGrantError(
        `Version ${input.version} with this content hash is not a stored version of this extension. Read the extension again and review the version you grant.`,
        409,
      );
    if (snapshot?.contentHash !== input.contentHash) throw stale();
    // The repository locks the extension row, so an activation runs before or after this write.
    const written = await storage.repos.extensions.replacePermissions({
      extensionId: extension.id,
      version: input.version,
      contentHash: input.contentHash,
      operations,
      actor: input.actor,
      now: new Date().toISOString(),
    });
    if (!written) throw stale();
    await recordGrantChange(extension, input.version, "replaced", operations);
    return await activeRuntimeGrants(extension);
  });
}

/** Delete every grant of the installation, for all versions. */
export async function revokeRuntimeGrants(extensionId: string): Promise<RuntimeGrants> {
  return await getStorage().transaction(async () => {
    const extension = await getExtensionById(extensionId);
    if (!extension) throw new RuntimeGrantError("Extension not found", 404);
    await getStorage().repos.extensions.deletePermissions(extension.id);
    await recordGrantChange(extension, extension.activeVersion, "revoked", []);
    return await activeRuntimeGrants(extension);
  });
}
