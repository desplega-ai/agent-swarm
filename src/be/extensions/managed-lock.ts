import { isDeepStrictEqual } from "node:util";
import type { ManagedBy } from "../../types";
import { assertForkCreator } from "../assets/fork-dependencies";
import { getStorage } from "../storage";
import type { ExtensionAssetKind } from "./assets";
import { isOperatorField } from "./operator-fields";
import { getManagedBy } from "./ownership";

export class ManagedAssetError extends Error {
  readonly code = "managed_by_extension";
  constructor(readonly owner: ManagedBy) {
    super(
      `Extension ${owner.extensionName} manages this asset. Create a copy to change its content.`,
    );
  }
}

/** Compare normalized stored values, after removing transport flags and applying defaults. */
export function changedAssetFields<Stored extends object>(
  current: Stored,
  changes: Partial<Record<keyof Stored, unknown>>,
): string[] {
  return Object.entries(changes)
    .filter(
      ([field, value]) =>
        value !== undefined && !isDeepStrictEqual(Reflect.get(current, field), value),
    )
    .map(([field]) => field);
}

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
  if (owner && (fields === "delete" || fields.some((field) => !isOperatorField(kind, field)))) {
    throw new ManagedAssetError(owner);
  }
  return owner;
}
