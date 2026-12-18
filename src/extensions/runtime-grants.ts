import {
  isGrantableRuntimeOperation,
  MAX_RUNTIME_GRANTS,
} from "@desplega/extensions/runtime-operations";
import { getExtensionById, getExtensionVersion, insertExtensionRun } from "../be/extensions/db";
import { getStorage } from "../be/storage";
import type { Extension } from "../types";

/**
 * Administrator runtime grants (extensions stack, PR 5).
 *
 * A grant lets the active version of one installation, with exactly the content hash of its
 * stored snapshot, use one runtime operation from `@desplega/extensions/runtime-operations`.
 *
 * Nothing enforces grants yet: an extension still acts through its `ext:` agent with Lead
 * equivalence (`src/extensions/dispatcher.ts` `registerLoaded`). PR 6a replaces that agent with
 * an extension principal and reads `activeRuntimeGrants` when it resolves the principal for a
 * hook or scheduled script, so a missing grant becomes a denial at that point.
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
};

/**
 * The grants that apply to the active version now. A grant of another version or of other
 * content never counts. PR 6a reads this to build the extension principal.
 */
export async function activeRuntimeGrants(
  extension: Pick<Extension, "id" | "activeVersion">,
): Promise<RuntimeGrants> {
  const snapshot = await getExtensionVersion(extension.id, extension.activeVersion);
  const rows = snapshot
    ? await getStorage().repos.extensions.listPermissions(
        extension.id,
        extension.activeVersion,
        snapshot.contentHash,
      )
    : [];
  return {
    extensionId: extension.id,
    activeVersion: extension.activeVersion,
    activeContentHash: snapshot?.contentHash ?? null,
    // Sorted here: a database collation may order punctuation differently.
    operations: rows.map((row) => row.operation).sort(),
    grantedBy: rows[0]?.created_by ?? null,
    grantedAt: rows[0]?.createdAt ?? null,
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
  event: "replaced" | "revoked",
  operations: readonly string[],
): Promise<void> {
  await insertExtensionRun({
    extensionId: extension.id,
    version: extension.activeVersion,
    event: `lifecycle.runtime-grants.${event}`,
    action: "continue",
    message: `Runtime grants: ${operations.length > 0 ? operations.join(", ") : "none"}.`,
    subject: extension.name,
  });
}

/**
 * Replace every grant of the installation. The caller names the version and content hash it
 * reviewed: both must be the active ones, or the change is refused with 409. An empty list
 * revokes every grant.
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
        `Version ${input.version} with this content hash is not the active version. Read the grants again and review the active version.`,
        409,
      );
    if (snapshot?.contentHash !== input.contentHash) throw stale();
    // The repository locks the extension row and checks the active version in the same write.
    const written = await storage.repos.extensions.replacePermissions({
      extensionId: extension.id,
      version: input.version,
      contentHash: input.contentHash,
      operations,
      actor: input.actor,
      now: new Date().toISOString(),
    });
    if (!written) throw stale();
    await recordGrantChange(extension, "replaced", operations);
    return await activeRuntimeGrants({ id: extension.id, activeVersion: input.version });
  });
}

/** Delete every grant of the installation, for all versions. */
export async function revokeRuntimeGrants(extensionId: string): Promise<RuntimeGrants> {
  return await getStorage().transaction(async () => {
    const extension = await getExtensionById(extensionId);
    if (!extension) throw new RuntimeGrantError("Extension not found", 404);
    await getStorage().repos.extensions.deletePermissions(extension.id);
    await recordGrantChange(extension, "revoked", []);
    return await activeRuntimeGrants(extension);
  });
}
