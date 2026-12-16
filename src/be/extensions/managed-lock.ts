import { assertManagedWriteAllowed } from "@desplega/extensions/managed-lock";

export { changedAssetFields, ManagedAssetError } from "@desplega/extensions/managed-lock";

import type { ManagedBy } from "../../types";
import { assertForkCreator } from "../assets/fork-dependencies";
import { getStorage } from "../storage";
import type { ExtensionAssetKind } from "./assets";
import { getManagedBy } from "./ownership";

/** Call after authorization and live ID resolution, in the mutation transaction. */
export async function checkManagedWrite(
  kind: ExtensionAssetKind,
  id: string,
  fields: readonly string[] | "delete",
  transportAgentId?: string,
): Promise<ManagedBy | null> {
  if (!getStorage().inTransaction()) throw new Error("Managed writes require a transaction");
  if (fields === "delete" && (kind === "schedule" || kind === "workflow"))
    await assertForkCreator(kind, id, transportAgentId, "delete");
  const owner = await getManagedBy(kind, id);
  assertManagedWriteAllowed(owner, kind, fields);
  return owner;
}
