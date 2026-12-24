import { bundleContentHash, canonicalFiles } from "@desplega/extensions/hashes";
import type { ResolvedExtensionListing } from "@desplega/extensions/listing";
import { sql } from "@desplega/storage";
import { getStorage } from "../../../be/storage";
import {
  type ExtensionCatalogEntry,
  setExtensionCatalogForTests,
} from "../../../extensions/catalog";
import { resolveCatalogListing } from "../../../extensions/catalog-build";
import type { ExtensionManifest } from "../../../types";

export type BundleFixture = { manifest: ExtensionManifest; files: Record<string, string> };

/** Read `fixtures/extensions/<name>/`: its manifest plus every file the manifest references. */
export async function loadBundleFixture(name: string): Promise<BundleFixture> {
  const directory = new URL(`./${name}/`, import.meta.url);
  const manifest = (await Bun.file(
    new URL("manifest.json", directory),
  ).json()) as ExtensionManifest;
  const paths = [
    ...(manifest.assets.hooks === undefined ? [] : [manifest.assets.hooks]),
    ...(Array.isArray(manifest.assets.scripts)
      ? manifest.assets.scripts.map((script) => script.file)
      : []),
  ];
  const files: Record<string, string> = {};
  for (const path of paths) files[path] = await Bun.file(new URL(path, directory)).text();
  return { manifest, files };
}

export function catalogEntry(
  bundle: BundleFixture,
  rawListing: Record<string, unknown> = { title: bundle.manifest.name },
): ExtensionCatalogEntry {
  let listing: ResolvedExtensionListing;
  try {
    listing = resolveCatalogListing({
      manifest: bundle.manifest,
      files: bundle.files,
      rawListing,
      label: `fixture/${bundle.manifest.name}`,
    });
  } catch {
    // Intentionally malformed test fixtures (such as `reserved-assets`) still mount in the
    // mock catalog so HTTP install tests can assert `extension_validation_failed` diagnostics.
    listing = {
      title: String(rawListing.title ?? bundle.manifest.name),
      name: bundle.manifest.name,
      description: bundle.manifest.description ?? "",
      version: bundle.manifest.version ?? "1.0.0",
      publisher: "Desplega",
      verified: true,
      source: "catalog",
      pricing: { kind: "free" },
      needs: [],
      events: [],
      operations: [],
      assets: [],
      contentHash: bundleContentHash(bundle.manifest, canonicalFiles(bundle.files)),
    };
  }
  return {
    manifestFile: "manifest.json",
    manifest: bundle.manifest,
    files: bundle.files,
    readme: null,
    listing,
  };
}

/**
 * Register fixtures as the extension catalog (install accepts only catalog names).
 * Pass fixture directory names, or bundles keyed by the template name to install them under.
 */
export async function useFixtureCatalog(
  fixtures: string[] | Record<string, BundleFixture>,
): Promise<void> {
  const bundles = Array.isArray(fixtures)
    ? Object.fromEntries(
        await Promise.all(
          fixtures.map(async (name) => [name, await loadBundleFixture(name)] as const),
        ),
      )
    : fixtures;
  setExtensionCatalogForTests(
    Object.fromEntries(
      Object.entries(bundles).map(([name, bundle]) => [name, catalogEntry(bundle)]),
    ),
  );
}

export function resetFixtureCatalog(): void {
  setExtensionCatalogForTests(null);
}

/**
 * Make an installation a legacy one, as every installation from before migration 463 is: it
 * acts through its `ext:<name>` agent with Lead equivalence. A new install is in principal mode.
 */
export async function markLegacyInstallation(id: string): Promise<void> {
  await getStorage().executor.run(
    sql`UPDATE extensions SET "identityMode" = 'legacy' WHERE id = ${id}`,
  );
}
