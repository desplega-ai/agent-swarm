/**
 * Asset ownership. The owner of a live asset is the extension whose tracking row
 * (`extension_assets`) matches the asset's kind, ID and live name. A renamed asset has no
 * owner. The managed lock (src/be/resources/gates.ts), the import seeders and `managedBy` on
 * the API responses of scripts, schedules, workflows, skills, apps and pages all read this match.
 */
import type { ExtensionAssetKind } from "@desplega/extensions/specs";
import type { ExtensionAssetOwnerRow } from "@desplega/storage";
import type { ManagedBy } from "../../types";
import { getStorage } from "../storage";

/**
 * The extension that manages `asset`: the matching tracking row, when its state is `managed`.
 * Null for a replaced asset and an asset that no extension owns.
 */
export async function managedOwner(
  kind: ExtensionAssetKind,
  asset: { id: string; name: string },
): Promise<ExtensionAssetOwnerRow | null> {
  const owner = await getStorage().repos.extensions.findAssetOwner(kind, asset.id, asset.name);
  return owner?.state === "managed" ? owner : null;
}

/** `rows` in the same order, each with `managedBy` when an extension owns it. One query per batch. */
export async function withManagedBy<T extends { id: string; name: string }>(
  kind: ExtensionAssetKind,
  rows: readonly T[],
): Promise<(T & { managedBy?: ManagedBy })[]> {
  if (rows.length === 0) return [];
  const owners = new Map<string, ExtensionAssetOwnerRow>();
  const key = (assetId: string, name: string) => JSON.stringify([assetId, name]);
  for (const owner of await getStorage().repos.extensions.listAssetOwners(
    kind,
    rows.map((row) => row.id),
  )) {
    // Managed rows come first, so a managed owner wins over a replaced one.
    const at = key(owner.assetId, owner.name);
    if (!owners.has(at)) owners.set(at, owner);
  }
  return rows.map((row) => {
    const owner = owners.get(key(row.id, row.name));
    if (!owner) return row;
    return {
      ...row,
      managedBy: {
        extensionId: owner.extensionId,
        extensionName: owner.extensionName,
        state: owner.state,
      },
    };
  });
}

/** One row with `managedBy` when an extension owns it. */
export async function oneWithManagedBy<T extends { id: string; name: string }>(
  kind: ExtensionAssetKind,
  row: T,
): Promise<T & { managedBy?: ManagedBy }> {
  const [owned] = await withManagedBy(kind, [row]);
  return owned ?? row;
}
