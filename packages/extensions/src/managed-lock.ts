import { isDeepStrictEqual } from "node:util";
import { isOperatorField } from "./operator-fields";
import type { AssetForkKind, ManagedBy } from "./schemas";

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

export function assertManagedWriteAllowed(
  owner: ManagedBy | null,
  kind: AssetForkKind,
  fields: readonly string[] | "delete",
): void {
  // Replacement links identify user copies. Only managed ownership restricts writes.
  if (owner && (fields === "delete" || fields.some((field) => !isOperatorField(kind, field)))) {
    throw new ManagedAssetError(owner);
  }
}
