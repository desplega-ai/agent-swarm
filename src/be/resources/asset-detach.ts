/**
 * Detach an asset from the extension that owns it (the escape hatch of the managed lock in
 * gates.ts). The HTTP route `POST /api/assets/{kind}/{id}/detach` calls it, and the MCP tool
 * `extension-asset-detach` calls that route. It authorizes and writes in one transaction.
 */
import type { ExtensionAssetKind } from "@desplega/extensions/specs";
import { withAppDefinitionLock } from "../../apps/schema-migrate";
import type { RbacPrincipal } from "../../rbac";
import type { ManagedBy } from "../../types";
import { liveAssetById, markAssetReplaced, takeOverAsset } from "../extensions/assets";
import { insertExtensionRun } from "../extensions/db";
import { getStorage } from "../storage";
import {
  assetLabel,
  ResourceConflictError,
  ResourceForbiddenError,
  ResourceInvalidError,
  ResourceNotFoundError,
} from "./errors";
import { authorize } from "./gates";
import { takeOverPage } from "./pages";

export type DetachResult = {
  kind: ExtensionAssetKind;
  id: string;
  name: string;
  /** False when the asset was already replaced. The call can still make an agent a page's owner. */
  detached: boolean;
  managedBy: ManagedBy;
};

/**
 * Why an agent profile cannot be detached: a detached profile has no owner, stays available
 * while its extension is disabled, and no route deletes it.
 */
export const AGENT_PROFILE_DETACH_REFUSAL =
  "An agent profile cannot be detached from its extension: only the extension updates or removes it. Workers created from it keep their own copy, so edit the worker instead.";

/**
 * Sets the asset's tracking row to `replaced`: the asset becomes freely editable, upgrades
 * skip it, and extension enable and disable leave it alone. Deletes and copies nothing.
 * Idempotent: an asset that is already replaced stays as it is. Needs `extension.asset.detach`
 * on the owning extension (its installer, a lead, the operator or a user). An asset that is
 * missing or that no extension owns needs an elevated caller to learn so. Audited: the RBAC
 * decision, the actor on the tracking row, and an `asset.detach` run of the extension.
 *
 * A detached schedule or workflow runs as whoever took it over, never with the operator key
 * because it has no creator. A principal-mode installation writes them with no creator, so when
 * an agent detaches one, that agent becomes its creator in the same transaction
 * (`takeOverAsset`). When a person or the operator key detaches it, it stays creator-less: the
 * same as an asset that this person makes in the dashboard, which runs with the operator key.
 * An asset that already has a creator keeps it. A page that an agent detaches becomes that
 * agent's page (`takeOverPage`), also when a person detached it before.
 * An agent profile is refused (ResourceInvalidError) before any read or check.
 */
export async function detachAsset(
  principal: RbacPrincipal,
  kind: ExtensionAssetKind,
  id: string,
  audit: { userId: string | null; agentId: string | null },
): Promise<DetachResult> {
  if (kind === "agent-profile") throw new ResourceInvalidError(AGENT_PROFILE_DETACH_REFUSAL);
  // An app: the definition lock first, as install, upgrade and uninstall take it before their
  // transaction. An uninstall that holds it then reads the row after this detach, never before.
  if (kind === "app") {
    return withAppDefinitionLock(id, () => detachInTransaction(principal, kind, id, audit));
  }
  return detachInTransaction(principal, kind, id, audit);
}

async function detachInTransaction(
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
    if (extension?.source === "builtin") {
      throw new ResourceConflictError(
        `Cannot detach ${kind} "${asset.name}" from built-in extension "${owner.extensionName}": built-in assets cannot be detached.`,
      );
    }
    const detached = owner.state === "managed";
    const agentId = principal.kind === "agent" ? principal.agentId : null;
    if (detached) {
      await markAssetReplaced(owner, audit.userId);
      await takeOverAsset(kind, id, agentId);
    }
    const takenOver = kind === "page" && agentId !== null && (await takeOverPage(id, agentId));
    if (detached || takenOver) {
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
