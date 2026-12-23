/**
 * Generate the `argsJsonSchema` of each built-in script, so a first boot does not start one
 * extractor process per script.
 *
 * Source of truth: `src/be/seed-scripts/catalog/`
 * Output:          `src/be/seed-scripts/args-schemas.generated.json`
 *
 * `src/tests/seed-scripts.test.ts` fails when the output is stale.
 *
 * Usage: bun run build:seed-script-schemas
 */

import { computeContentHash } from "../src/be/db";
import { extractArgsJsonSchema } from "../src/be/scripts/extract-schema";
import { SEED_SCRIPTS } from "../src/be/seed-scripts";

const OUT_PATH = `${import.meta.dir}/../src/be/seed-scripts/args-schemas.generated.json`;

const entries: [string, { contentHash: string; argsJsonSchema: string | null }][] = [];
for (const { name, source } of [...SEED_SCRIPTS].sort((a, b) => (a.name < b.name ? -1 : 1))) {
  entries.push([
    name,
    {
      contentHash: computeContentHash(source),
      argsJsonSchema: await extractArgsJsonSchema(source),
    },
  ]);
}
await Bun.write(OUT_PATH, `${JSON.stringify(Object.fromEntries(entries), null, 2)}\n`);
console.log(`[build-seed-script-schemas] wrote ${entries.length} schemas`);
process.exit(0);
