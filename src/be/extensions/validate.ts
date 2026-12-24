import {
  type BundleValidationResult,
  validateBundleStructure,
} from "@desplega/extensions/validate";
import { EXTENSION_TYPE_DEFINITIONS } from "../../extensions/contract-types.generated";
import { checkImportAllowlist } from "../../scripts-runtime/import-allowlist";
import {
  SCRIPT_SDK_TYPES,
  SCRIPT_STDLIB_MODULE_TYPES,
  typecheckWithAmbient,
} from "../scripts/typecheck";
import {
  defaultPolicy,
  type ExtensionInstallPolicy,
  manifestParseOptionsForPolicy,
} from "./install-policy";

export async function validateBundle(
  input: {
    manifest: unknown;
    files: Record<string, string>;
  },
  policy: ExtensionInstallPolicy = defaultPolicy,
): Promise<BundleValidationResult> {
  const structure = validateBundleStructure(input, manifestParseOptionsForPolicy(policy));
  if (!structure.ok) return structure;
  const { manifest } = structure;
  // A package without hooks ships only assets: preflightAssets checks its scripts.
  if (manifest.assets.hooks === undefined) return structure;

  const source = input.files[manifest.assets.hooks]!;
  const imports = checkImportAllowlist(source, {
    allowedBare: ["swarm-extension", "zod", "stdlib"],
    allowRelative: false,
    strictDynamic: true,
  });
  if (!imports.ok) return { ok: false, diagnostics: [imports.diagnostic] };

  const typecheck = await typecheckWithAmbient({
    source,
    modules: {
      "swarm-extension": EXTENSION_TYPE_DEFINITIONS,
      "swarm-sdk": SCRIPT_SDK_TYPES,
      stdlib: SCRIPT_STDLIB_MODULE_TYPES,
    },
    checkFile: `/// <reference path="./runtime-globals.d.ts" />
import * as hooks from "./user-script";
import type { SwarmExtension } from "swarm-extension";
import type { ZodTypeAny } from "zod";
const manifest = ${JSON.stringify(manifest)} as const;
type Manifest = typeof hooks extends { config: infer Config extends ZodTypeAny }
  ? typeof manifest & { config: Config }
  : typeof manifest;
const _extension: SwarmExtension<Manifest> = hooks.default;
type ConfigIsValid = typeof hooks extends { config: infer Config }
  ? Config extends ZodTypeAny ? true : false
  : true;
const _configIsValid: ConfigIsValid = true;
void _extension;
void _configIsValid;
`,
  });
  if (!typecheck.ok) {
    return {
      ok: false,
      diagnostics: typecheck.structured.map(
        (diagnostic) =>
          `${diagnostic.file}:${diagnostic.line}:${diagnostic.column} TS${diagnostic.code}: ${diagnostic.message}`,
      ),
    };
  }

  return { ok: true, manifest };
}
