/**
 * Detach an asset from the extension that owns it (the escape hatch of the managed lock in
 * gates.ts). The HTTP route `POST /api/assets/{kind}/{id}/detach` calls it, and the MCP tool
 * `extension-asset-detach` calls that route. It authorizes and writes in one transaction.
 */
import type { ExtensionAssetKind } from "@desplega/extensions/specs";
import type { RbacPrincipal } from "../../rbac";
import type { ManagedBy } from "../../types";
import { liveAssetById, markAssetReplaced } from "../extensions/assets";
import { insertExtensionRun } from "../extensions/db";
import { getStorage } from "../storage";
import { assetLabel, ResourceForbiddenError, ResourceNotFoundError } from "./errors";
import { authorize } from "./gates";

export type DetachResult = {
  kind: ExtensionAssetKind;
  id: string;
  name: string;
  /** False when the asset was already replaced: the call changed nothing. */
  detached: boolean;
  managedBy: ManagedBy;
};

/**
 * Sets the asset's tracking row to `replaced`: the asset becomes freely editable, upgrades
 * skip it, and extension enable and disable leave it alone. Deletes and copies nothing.
 * Idempotent: an asset that is already replaced stays as it is. Needs `extension.asset.detach`
 * on the owning extension (its installer, a lead, the operator or a user). An asset that is
 * missing or that no extension owns needs an elevated caller to learn so. Audited: the RBAC
 * decision, the actor on the tracking row, and an `asset.detach` run of the extension.
 */
export async function detachAsset(
  principal: RbacPrincipal,
  kind: ExtensionAssetKind,
  id: string,
  audit: { userId: string | null; agentId: string | null },
): Promise<DetachResult> {
  const storage = getStorage();
  return storage.transaction(async () => {
    const asset = await liveAssetById(kind, id);
    const owner = asset
      ? await storage.repos.extensions.findAssetOwner(kind, id, asset.name)
      : null;
    const extension = owner ? await storage.repos.extensions.findById(owner.extensionId) : null;
    authorize([
      {
        check: {
          principal,
          verb: "extension.asset.detach",
          // No owner: an extension with no installer, so only an elevated caller passes.
          resource: {
            kind: "extension",
            extensionId: owner?.extensionId ?? "",
            createdByAgentId: extension?.createdByAgentId ?? null,
          },
          source: "http",
        },
        refuse: (reason) =>
          new ResourceForbiddenError("extension.asset.detach", `Forbidden: ${reason}`),
      },
    ]);
    if (!asset) throw new ResourceNotFoundError(`${assetLabel(kind)} not found`);
    if (!owner) {
      throw new ResourceNotFoundError(
        `${assetLabel(kind)} "${asset.name}" is not managed by an extension: edit it directly.`,
      );
    }
    const detached = owner.state === "managed";
    if (detached) {
      await markAssetReplaced(owner, audit.userId);
      await insertExtensionRun({
        extensionId: owner.extensionId,
        version: extension?.activeVersion ?? 1,
        event: "asset.detach",
        action: "continue",
        agentId: audit.agentId,
        subject: `${kind}:${asset.name}`,
        message: `Detached ${kind} ${id}${audit.userId ? ` by user ${audit.userId}` : ""}`,
      });
    }
    return {
      kind,
      id,
      name: asset.name,
      detached,
      managedBy: {
        extensionId: owner.extensionId,
        extensionName: owner.extensionName,
        state: "replaced",
      },
    };
  });
}
