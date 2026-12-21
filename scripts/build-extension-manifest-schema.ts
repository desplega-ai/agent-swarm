/**
 * Generate the JSON Schema for extension manifests.
 *
 * Source of truth: `ExtensionManifestSchema` in `packages/extensions/src/schemas.ts`
 * Outputs:
 *   - `templates/extensions/manifest.schema.json`
 *   - `docs-site/public/schemas/v1/extension-manifest.schema.json`
 *
 * Usage:  bun run build:extension-schema
 *         bun run check:extension-schema    # CI drift check, no write
 */

import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ExtensionManifestSchema } from "@desplega/extensions/schemas";
import { z } from "zod";

/** The part of a JSON Schema node this script walks. */
type SchemaNode = {
  properties?: Record<string, SchemaNode>;
  items?: SchemaNode;
  oneOf?: unknown[];
};

const REPO_ROOT = join(import.meta.dir, "..");
const OUTPUT_PATHS = [
  join(REPO_ROOT, "templates", "extensions", "manifest.schema.json"),
  join(REPO_ROOT, "docs-site", "public", "schemas", "v1", "extension-manifest.schema.json"),
] as const;

export const MANIFEST_SCHEMA_ID =
  "https://docs.agent-swarm.dev/schemas/v1/extension-manifest.schema.json";

/** The target fields of a schedule entry: an entry sets exactly one of them. */
const SCHEDULE_TARGETS = ["script", "workflow", "task"] as const;

export function buildExtensionManifestSchema(): string {
  const schema = z.toJSONSchema(ExtensionManifestSchema, { target: "draft-7", io: "input" });
  // An editor then flags an entry with no target, or with two.
  const scheduleItem = (schema as SchemaNode).properties?.assets?.properties?.schedules?.items;
  if (!scheduleItem) throw new Error("manifest schema has no assets.schedules.items");
  scheduleItem.oneOf = SCHEDULE_TARGETS.map((target) => ({ required: [target] }));
  const document = {
    ...schema,
    $id: MANIFEST_SCHEMA_ID,
    title: "Agent Swarm extension manifest",
    description:
      "Manifest for an Agent Swarm extension package (manifest.{yaml,yml,json}). Asset names must start with `<name>-`. A schedule has exactly one target (`script`, `workflow`, or `task`), which this schema checks. Zod (`ExtensionManifestSchema` and `isSafeBundlePath`) is the validation authority for refinements not expressible in JSON Schema.",
  };
  return `${JSON.stringify(document, null, 2)}\n`;
}

if (import.meta.main) {
  const generated = buildExtensionManifestSchema();

  if (process.argv.includes("--check")) {
    const stale: string[] = [];
    for (const outPath of OUTPUT_PATHS) {
      const out = Bun.file(outPath);
      if (((await out.exists()) ? await out.text() : "") !== generated) stale.push(outPath);
    }
    if (stale.length > 0) {
      console.error(
        `[build-extension-manifest-schema] stale file(s): ${stale.join(", ")}. Run \`bun run build:extension-schema\`.`,
      );
      process.exit(1);
    }
    console.log("[build-extension-manifest-schema] up to date");
  } else {
    for (const outPath of OUTPUT_PATHS) {
      await mkdir(dirname(outPath), { recursive: true });
      await Bun.write(outPath, generated);
    }
    console.log(
      "[build-extension-manifest-schema] wrote templates/extensions/manifest.schema.json and docs-site/public/schemas/v1/extension-manifest.schema.json",
    );
  }
}
