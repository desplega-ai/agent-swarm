import type { ExtensionManifest } from "./schemas";

export type ExtensionCatalogEntry = {
  /** The manifest file name in the template directory (`manifest.yaml`, `manifest.yml` or `manifest.json`). */
  manifestFile: string;
  manifest: ExtensionManifest;
  /** Every bundle file the manifest references, keyed by bundle path. */
  files: Record<string, string>;
  readme: string | null;
};
