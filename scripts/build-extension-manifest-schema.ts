/**
 * Generate the JSON Schema for extension manifests.
 *
 * Source of truth: `ExtensionManifestSchema` in `packages/extensions/src/schemas.ts`
 * Output:          `templates/extensions/manifest.schema.json`
 *
 * Manifests reference it for editor typing: YAML with
 * `# yaml-language-server: $schema=../manifest.schema.json`, JSON with
 * `"$schema": "../manifest.schema.json"`. The one-target rule of a schedule is
 * added here as a `oneOf` (Zod emits the targets as optional fields). Refinements
 * (name prefix, schedule cross-references, cron-xor-interval) cannot be expressed
 * in JSON Schema; the catalog generator and install enforce them.
 *
 * Usage:  bun run build:extension-schema
 *         bun run check:extension-schema    # CI drift check, no write
 */

import { join } from "node:path";
import { ExtensionManifestSchema } from "@desplega/extensions/schemas";
import { z } from "zod";

/** The part of a JSON Schema node this script walks. */
type SchemaNode = {
  properties?: Record<string, SchemaNode>;
  items?: SchemaNode;
  oneOf?: unknown[];
};

const REPO_ROOT = join(import.meta.dir, "..");
const OUT_PATH = join(REPO_ROOT, "templates", "extensions", "manifest.schema.json");

/** The target fields of a schedule entry: an entry sets exactly one of them. */
const SCHEDULE_TARGETS = ["script", "workflow", "task"] as const;

function build(): string {
  const schema = z.toJSONSchema(ExtensionManifestSchema, { target: "draft-7", io: "input" });
  // An editor then flags an entry with no target, or with two.
  const scheduleItem = (schema as SchemaNode).properties?.assets?.properties?.schedules?.items;
  if (!scheduleItem) throw new Error("manifest schema has no assets.schedules.items");
  scheduleItem.oneOf = SCHEDULE_TARGETS.map((target) => ({ required: [target] }));
  const document = {
    ...schema,
    $id: "https://github.com/desplega-ai/agent-swarm/blob/main/templates/extensions/manifest.schema.json",
    title: "Agent Swarm extension manifest",
    description:
      "Manifest for a predefined agent-swarm extension (templates/extensions/<name>/manifest.{yaml,yml,json}). Asset names must start with `<name>-`. A schedule has exactly one target (`script`: a declared script, `workflow`: a workflow of the bundle, or `task`: a Markdown task prompt), which this schema checks. A schedule also needs exactly one of cronExpression or intervalMs, and its target must exist in the bundle: build and install enforce those rules, not this schema.",
  };
  return `${JSON.stringify(document, null, 2)}\n`;
}

const generated = build();

if (process.argv.includes("--check")) {
  const out = Bun.file(OUT_PATH);
  const current = (await out.exists()) ? await out.text() : "";
  if (current !== generated) {
    console.error(
      "[build-extension-manifest-schema] manifest.schema.json is stale.\n" +
        "Run `bun run build:extension-schema` and commit the result.",
    );
    process.exit(1);
  }
  console.log("[build-extension-manifest-schema] up to date");
} else {
  await Bun.write(OUT_PATH, generated);
  console.log(`[build-extension-manifest-schema] wrote ${OUT_PATH}`);
}
