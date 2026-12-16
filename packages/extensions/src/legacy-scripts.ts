import { hashOf, sha256 } from "./hashes";
import legacyScripts from "./legacy-scripts.json";
import type { ScriptSpec } from "./specs";

// The values identify the first released catalog with each digest (v2.0.0 through v2.19.4).
// Source alone cannot prove the description, intent or schema of a legacy script.
const releasedScripts: Record<string, Record<string, string>> = legacyScripts;

export function releaseProofMatches(
  script: Pick<ScriptSpec, "description" | "intent" | "argsJsonSchema"> & { name: string },
  sourceHash: string,
) {
  try {
    const metadataHash = sha256(JSON.stringify([script.description, script.intent]));
    const schemaHash =
      script.argsJsonSchema === null ? null : hashOf(JSON.parse(script.argsJsonSchema));
    const proof = sha256(JSON.stringify([script.name, sourceHash, metadataHash, schemaHash]));
    return !!releasedScripts[script.name]?.[proof];
  } catch {
    return false;
  }
}
