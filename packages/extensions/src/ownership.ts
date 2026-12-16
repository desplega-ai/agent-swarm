import type { ExtensionsRepository } from "@desplega/storage";
import { OPERATOR_FIELDS } from "./operator-fields";
import type { AssetForkKind, ManagedBy, Replaces } from "./schemas";

export type ExtensionOwnershipStorage = {
  readonly repos: {
    readonly extensions: Pick<ExtensionsRepository, "listAssetRelationships" | "findAssetOwner">;
  };
};

export type AssetOwnerSummary = Pick<ManagedBy, "extensionId" | "extensionName">;

export type DecoratedAsset<T> = T & {
  managedBy: ManagedBy | null;
  replaces?: Replaces | null;
};

export interface ExtensionOwnership {
  withManagedBy<T extends { id: string }>(
    kind: AssetForkKind,
    rows: readonly T[],
  ): Promise<Array<DecoratedAsset<T>>>;
  getManagedBy(kind: AssetForkKind, id: string): Promise<ManagedBy | null>;
  withAssetOwner<T extends { id: string }>(kind: AssetForkKind, row: T): Promise<DecoratedAsset<T>>;
}

export function describeAssetOwner(
  kind: AssetForkKind,
  owner: AssetOwnerSummary | null | undefined,
): ManagedBy | null {
  return owner
    ? {
        extensionId: owner.extensionId,
        extensionName: owner.extensionName,
        operatorFields: [...OPERATOR_FIELDS[kind]],
      }
    : null;
}

export function createExtensionOwnership(
  getStorage: () => ExtensionOwnershipStorage,
): ExtensionOwnership {
  async function withManagedBy<T extends { id: string }>(
    kind: AssetForkKind,
    rows: readonly T[],
  ): Promise<Array<DecoratedAsset<T>>> {
    const relationships = await getStorage().repos.extensions.listAssetRelationships(
      kind,
      rows.map((row) => row.id),
    );
    const byId = new Map(relationships.map((row) => [row.assetId, row]));
    return rows.map((row) => {
      const relationship = byId.get(row.id);
      const replaces = relationship?.replaces;
      return {
        ...row,
        managedBy: describeAssetOwner(kind, relationship?.managedBy),
        ...(kind === "agent-profile"
          ? {}
          : {
              replaces: replaces
                ? { extensionId: replaces.extensionId, extensionName: replaces.extensionName }
                : null,
            }),
      };
    });
  }

  async function getManagedBy(kind: AssetForkKind, id: string): Promise<ManagedBy | null> {
    const owner = await getStorage().repos.extensions.findAssetOwner(kind, id);
    return describeAssetOwner(kind, owner);
  }

  async function withAssetOwner<T extends { id: string }>(
    kind: AssetForkKind,
    row: T,
  ): Promise<DecoratedAsset<T>> {
    const [decorated] = await withManagedBy(kind, [row]);
    return decorated!;
  }

  return { withManagedBy, getManagedBy, withAssetOwner };
}
