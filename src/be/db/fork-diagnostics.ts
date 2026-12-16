import { getStorage } from "../storage";

/** One metadata read covers a complete list, including its slim projection. */
export async function withForkDiagnostics<T extends { id: string }>(
  kind: "schedule" | "workflow",
  assets: T[],
): Promise<T[]> {
  if (!assets.length) return assets;
  const diagnostics = new Map(
    (
      await getStorage().repos.assets.listForks(
        kind,
        assets.map((asset) => asset.id),
      )
    )
      .filter((row) => row.diagnostic)
      .map((row) => [row.assetId, row.diagnostic!]),
  );
  return assets.map((asset) =>
    diagnostics.has(asset.id) ? { ...asset, dependencyError: diagnostics.get(asset.id) } : asset,
  );
}

export async function withForkDiagnostic<T extends { id: string }>(
  kind: "schedule" | "workflow",
  asset: T,
): Promise<T> {
  const fork = await getStorage().repos.assets.findFork(kind, asset.id);
  return fork?.diagnostic ? { ...asset, dependencyError: fork.diagnostic } : asset;
}
