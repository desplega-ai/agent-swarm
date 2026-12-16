import type { ExtensionsRepository, MaintenanceRepository, Storage } from "@desplega/storage";
import { BUILTIN_GROUPS } from "./builtin-groups";
import { SEEDED_ASSET_KINDS, type SeededAssetKind } from "./install-policy";

export const BUILTIN_ADOPTION_STATE_KEY = "builtin-extensions-adopted-v1";

export type BuiltinProgressStorage = Pick<Storage, "transaction"> & {
  readonly repos: {
    readonly extensions: Pick<ExtensionsRepository, "findByName">;
    readonly maintenance: Pick<MaintenanceRepository, "getState" | "setState">;
  };
};

export interface BuiltinProgressStore {
  /** The installation ID scopes the proof. A different parent cannot reuse an old completion. */
  pendingSeedKinds(extensionId: string): Promise<SeededAssetKind[]>;
  /** The caller records progress in the same transaction as the package and its assets. */
  recordSeedProgress(
    extensionId: string,
    pending: readonly SeededAssetKind[],
    reconciled: readonly SeededAssetKind[],
  ): Promise<void>;
  /** A partial boot can finish the last pending kind. Never advance on a failed entry. */
  finishSeedAdoption(): Promise<void>;
  /** Legacy name-only evidence expires even when another group still needs a retry. */
  legacySeedPending(kind: SeededAssetKind, name: string): Promise<boolean>;
}

async function readPendingSeedKinds(
  maintenance: Pick<MaintenanceRepository, "getState">,
  extensionId: string,
): Promise<SeededAssetKind[]> {
  if ((await maintenance.getState(BUILTIN_ADOPTION_STATE_KEY)) === "complete") return [];
  const recorded = await maintenance.getState(`${BUILTIN_ADOPTION_STATE_KEY}:${extensionId}`);
  const completed = new Set(recorded?.split(","));
  return SEEDED_ASSET_KINDS.filter((kind) => !completed.has(kind));
}

export function createBuiltinProgress(
  getStorage: () => BuiltinProgressStorage,
): BuiltinProgressStore {
  async function pendingSeedKinds(extensionId: string): Promise<SeededAssetKind[]> {
    return readPendingSeedKinds(getStorage().repos.maintenance, extensionId);
  }

  async function recordSeedProgress(
    extensionId: string,
    pending: readonly SeededAssetKind[],
    reconciled: readonly SeededAssetKind[],
  ): Promise<void> {
    if (!pending.some((kind) => reconciled.includes(kind))) return;
    const completed = SEEDED_ASSET_KINDS.filter(
      (kind) => !pending.includes(kind) || reconciled.includes(kind),
    );
    await getStorage().repos.maintenance.setState(
      `${BUILTIN_ADOPTION_STATE_KEY}:${extensionId}`,
      completed.join(","),
    );
  }

  async function finishSeedAdoption(): Promise<void> {
    const storage = getStorage();
    await storage.transaction(async () => {
      const { maintenance, extensions } = storage.repos;
      if ((await maintenance.getState(BUILTIN_ADOPTION_STATE_KEY)) === "complete") return;
      for (const group of BUILTIN_GROUPS) {
        const row = await extensions.findByName(group.name);
        if (row?.source !== "builtin" || (await readPendingSeedKinds(maintenance, row.id)).length)
          return;
      }
      await maintenance.setState(BUILTIN_ADOPTION_STATE_KEY, "complete");
    });
  }

  async function legacySeedPending(kind: SeededAssetKind, name: string): Promise<boolean> {
    const { maintenance, extensions } = getStorage().repos;
    if ((await maintenance.getState(BUILTIN_ADOPTION_STATE_KEY)) === "complete") return false;
    const group = BUILTIN_GROUPS.find((entry) => entry[`${kind}s`].includes(name));
    if (!group) return true;
    const parent = await extensions.findByName(group.name);
    return (
      !parent ||
      (parent.source === "builtin" &&
        (await readPendingSeedKinds(maintenance, parent.id)).includes(kind))
    );
  }

  return {
    pendingSeedKinds,
    recordSeedProgress,
    finishSeedAdoption,
    legacySeedPending,
  };
}
