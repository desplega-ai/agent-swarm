import { afterEach, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { bundleContentHash, canonicalFiles } from "@desplega/extensions/hashes";
import { ResolvedExtensionListingSchema } from "@desplega/extensions/listing";
import { scanRuntimeOperations } from "@desplega/extensions/runtime-scan";
import { validateBundle } from "../be/extensions/validate";
import { getCatalogEntry, getExtensionCatalog } from "../extensions/catalog";
import { ExtensionManifestSchema } from "../types";

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

// One test per bundled entry. Each entry runs a full TypeScript program (~0.5-2.5s locally, more on
// a loaded CI runner), so a single test looping over the whole catalog spent a shared 15s budget
// that grew with every new extension and timed out on slow shards. Add new names here.
const BUNDLED_ENTRIES = [
  "comms-adherence-gate",
  "deploy-awareness",
  "github-sender-allowlist",
  "notify-on-complete",
  "require-ticket-ref",
  "require-verification-note",
  "slack-agent-router",
  "slack-reply-gate",
  "sql-admin-only",
  "task-digest",
];

describe("predefined extension catalog", () => {
  for (const name of BUNDLED_ENTRIES) {
    test(
      `bundled entry ${name} passes the manifest schema and bundle validation`,
      async () => {
        const catalog = getExtensionCatalog();
        // Fails every entry's test when a bundled template is added or removed without updating the list.
        expect(Object.keys(catalog).sort()).toEqual(BUNDLED_ENTRIES);
        const entry = catalog[name];
        expect(entry).toBeDefined();
        expect(entry!.manifest.name).toBe(name);
        expect(ExtensionManifestSchema.safeParse(entry!.manifest).success).toBe(true);
        expect(ResolvedExtensionListingSchema.safeParse(entry!.listing).success).toBe(true);
        expect(entry!.listing.publisher).toBe("Desplega");
        expect(entry!.listing.verified).toBe(true);
        expect(entry!.listing.source).toBe("catalog");
        expect(entry!.listing.contentHash).toBe(
          bundleContentHash(entry!.manifest, canonicalFiles(entry!.files)),
        );
        expect(entry!.listing.operations).toEqual(scanRuntimeOperations(entry!.files).used);
        expect(scanRuntimeOperations(entry!.files).unmapped).toEqual([]);
        const result = await validateBundle({ manifest: entry!.manifest, files: entry!.files });
        expect(result).toMatchObject({ ok: true });
        expect(getCatalogEntry("task-digest")?.manifestFile).toBe("manifest.yaml");
        expect(getCatalogEntry("toString")).toBeNull();
      },
      { timeout: 15_000 },
    );
  }
});
