/**
 * Generate the JSON Schema for author-written extension listing files (`listing.{json,yaml}`).
 *
 * Source of truth: `ExtensionListingSchema` in `packages/extensions/src/listing.ts`
 * Output:          `docs-site/public/schemas/v1/extension-listing.schema.json`
 *
 * Usage:  bun run build:extension-listing-schema
 *         bun run check:extension-listing-schema    # CI drift check, no write
 */

import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ExtensionListingSchema } from "@desplega/extensions/listing";
import { z } from "zod";

const REPO_ROOT = join(import.meta.dir, "..");
const OUTPUT_PATHS = [
  join(REPO_ROOT, "docs-site", "public", "schemas", "v1", "extension-listing.schema.json"),
] as const;

export const LISTING_SCHEMA_ID =
  "https://docs.agent-swarm.dev/schemas/v1/extension-listing.schema.json";

export function buildExtensionListingSchema(): string {
  const schema = z.toJSONSchema(ExtensionListingSchema, { target: "draft-7", io: "input" });
  const document = {
    ...schema,
    $id: LISTING_SCHEMA_ID,
    title: "Agent Swarm extension listing",
    description:
      "Author-written marketplace metadata for an Agent Swarm extension package (listing.json or listing.yaml, outside the bundle content hash). Build-owned fields (publisher, verified, source, events, operations, full assets, accent, contentHash, score) are never author-written. Zod (`ExtensionListingSchema`) is the validation authority for example graph invariants and URL/path refinements.",
  };
  return `${JSON.stringify(document, null, 2)}\n`;
}

if (import.meta.main) {
  const generated = buildExtensionListingSchema();

  if (process.argv.includes("--check")) {
    const stale: string[] = [];
    for (const outPath of OUTPUT_PATHS) {
      const out = Bun.file(outPath);
      if (((await out.exists()) ? await out.text() : "") !== generated) stale.push(outPath);
    }
    if (stale.length > 0) {
      console.error(
        `[build-extension-listing-schema] stale file(s): ${stale.join(", ")}. Run \`bun run build:extension-listing-schema\`.`,
      );
      process.exit(1);
    }
    console.log("[build-extension-listing-schema] up to date");
  } else {
    for (const outPath of OUTPUT_PATHS) {
      await mkdir(dirname(outPath), { recursive: true });
      await Bun.write(outPath, generated);
    }
    console.log(
      "[build-extension-listing-schema] wrote docs-site/public/schemas/v1/extension-listing.schema.json",
    );
  }
}
