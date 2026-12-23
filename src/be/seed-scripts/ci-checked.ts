import { computeContentHash } from "../db";
import argsSchemas from "./args-schemas.generated.json";

/** Written by `bun run build:seed-script-schemas`. */
type GeneratedArgsSchema = { contentHash: string; argsJsonSchema: string | null };

/**
 * The args schema of a built-in script whose source is exactly the one CI checked, else null.
 * `seed-scripts.test.ts` runs the import allowlist, the typecheck and the schema extraction on
 * every catalog script, so a boot of the same image does not run them again.
 */
export function ciCheckedScript(name: string, source: string): GeneratedArgsSchema | null {
  const entry = (argsSchemas as Record<string, GeneratedArgsSchema | undefined>)[name];
  return entry?.contentHash === computeContentHash(source) ? entry : null;
}
