import type { InstallPolicyOptions } from "@desplega/extensions/install-policy";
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

export type { BundleValidationResult } from "@desplega/extensions/validate";

export async function validateBundle(
  input: {
    manifest: unknown;
    files: Record<string, string>;
  },
  options: InstallPolicyOptions = {},
): Promise<BundleValidationResult> {
  const result = validateBundleStructure(input, options);
  if (!result.ok) return result;
  const { manifest } = result;
  const hookPath = manifest.assets.hooks;
  if (!hookPath) return { ok: true, manifest };
  const source = input.files[hookPath]!;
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
