/**
 * The predefined extension catalog: every bundle under `templates/extensions/`,
 * embedded at build time as `catalog.generated.json` (regenerate with
 * `bun run build:extension-catalog`). Install accepts only names from here.
 */
import { bundleContentHash, canonicalFiles } from "@desplega/extensions/hashes";
import type { ResolvedExtensionListing } from "@desplega/extensions/listing";
import { type ExtensionManifest, ExtensionManifestSchema } from "../types";
import generated from "./catalog.generated.json";

export type ExtensionCatalogEntry = {
  /** The manifest file name in the template directory (`manifest.yaml`, `manifest.yml` or `manifest.json`). */
  manifestFile: string;
  manifest: ExtensionManifest;
  /** Every file the manifest references, keyed by relative path. */
  files: Record<string, string>;
  readme: string | null;
  /** Resolved marketplace listing built from `listing.{json,yaml,yml}` and the extension files. */
  listing: ResolvedExtensionListing;
};

const BUNDLED = generated as Record<string, ExtensionCatalogEntry>;
let override: Record<string, ExtensionCatalogEntry> | null = null;

export function getExtensionCatalog(): Record<string, ExtensionCatalogEntry> {
  return override ?? BUNDLED;
}

export function getCatalogEntry(name: string): ExtensionCatalogEntry | null {
  const catalog = getExtensionCatalog();
  return Object.hasOwn(catalog, name) ? (catalog[name] ?? null) : null;
}

/**
 * True when `contentHash` is the content of the catalog entry `name` in this image, hashed as an
 * install stores it (the parsed manifest and the files in canonical order). This code ships in
 * the image and is reviewed in this repository, so an install or an activation of exactly this
 * content grants the runtime operations its code uses, whoever the caller is
 * (src/extensions/runtime-grants.ts). Any other content of the same name is not catalog content.
 */
export function isCatalogContent(name: string, contentHash: string): boolean {
  const entry = getCatalogEntry(name);
  if (!entry) return false;
  const manifest = ExtensionManifestSchema.safeParse(entry.manifest);
  return (
    manifest.success &&
    bundleContentHash(manifest.data, canonicalFiles(entry.files)) === contentHash
  );
}

/**
 * Test seam: replace the catalog with fixture entries (`null` restores the bundled catalog).
 * There is no runtime equivalent; production installs only what was bundled at build time.
 */
export function setExtensionCatalogForTests(
  entries: Record<string, ExtensionCatalogEntry> | null,
): void {
  override = entries;
}
