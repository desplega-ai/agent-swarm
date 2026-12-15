import type { ManagedBy } from "../../types";
import { getStorage } from "../storage";
import type { ExtensionAssetKind } from "./assets";
import { OPERATOR_FIELDS } from "./operator-fields";

function describeOwner(
  kind: ExtensionAssetKind,
  owner: Pick<ManagedBy, "extensionId" | "extensionName"> | null | undefined,
): ManagedBy | null {
  return owner
    ? {
        extensionId: owner.extensionId,
        extensionName: owner.extensionName,
        operatorFields: [...OPERATOR_FIELDS[kind]],
      }
    : null;
}

export async function withManagedBy<T extends { id: string }>(
  kind: ExtensionAssetKind,
  rows: readonly T[],
): Promise<Array<T & { managedBy: ManagedBy | null }>> {
  const owners = await getStorage().repos.extensions.listAssetOwners(
    kind,
    rows.map((row) => row.id),
  );
  const byId = new Map(owners.map((owner) => [owner.assetId, owner]));
  return rows.map((row) => ({ ...row, managedBy: describeOwner(kind, byId.get(row.id)) }));
}

export async function getManagedBy(
  kind: ExtensionAssetKind,
  id: string,
): Promise<ManagedBy | null> {
  const owner = await getStorage().repos.extensions.findAssetOwner(kind, id);
  return describeOwner(kind, owner);
}

export async function withAssetOwner<T extends { id: string }>(kind: ExtensionAssetKind, row: T) {
  return { ...row, managedBy: await getManagedBy(kind, row.id) };
}
