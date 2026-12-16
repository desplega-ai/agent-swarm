import { expect, test } from "bun:test";
import { builtinPolicy, type TrustedBuiltinEntry } from "@desplega/extensions/install-policy";
import type { ExtensionManifest } from "@desplega/extensions/schemas";
import {
  type BundleValidationResult,
  validateBundleStructure,
} from "@desplega/extensions/validate";

// Built-in packages keep the unprefixed asset names of the former seeders.
const manifest: ExtensionManifest = {
  name: "swarm-reports",
  description: "Reports",
  version: "1.0.0",
  runtime: "api",
  assets: {
    scripts: [{ name: "daily-report", file: "scripts/daily-report.ts", description: "Daily" }],
  },
};
const files = { "scripts/daily-report.ts": "export default async () => 'ok';\n" };
const entry: TrustedBuiltinEntry = {
  manifestFile: "manifest.json",
  manifest,
  files,
  readme: null,
  builtin: { name: "swarm-reports", required: false, assets: {}, retired: [] },
};

test("only the trusted policy object relaxes the ordinary manifest rules", () => {
  const prefixRule: BundleValidationResult = {
    ok: false,
    diagnostics: ['assets.scripts.0.name: script name must start with "swarm-reports-"'],
  };

  expect(validateBundleStructure({ manifest, files })).toEqual(prefixRule);
  // A caller can copy the policy fields, but the copy is not the trusted policy.
  expect(
    validateBundleStructure(
      { manifest, files },
      { policy: { ...builtinPolicy }, builtinEntry: entry },
    ),
  ).toEqual(prefixRule);
  expect(
    validateBundleStructure({ manifest, files }, { policy: builtinPolicy, builtinEntry: entry }),
  ).toEqual({ ok: true, manifest });
});

test("the trusted policy accepts only the exact hook-free embedded bundle", () => {
  const edited = { "scripts/daily-report.ts": "export default async () => 'edited';\n" };
  const hooked: TrustedBuiltinEntry = {
    ...entry,
    manifest: { ...manifest, assets: { ...manifest.assets, hooks: "hooks.ts" } },
    files: { ...files, "hooks.ts": "export default {};\n" },
  };
  const trusted = (
    builtinEntry: TrustedBuiltinEntry | undefined,
    bundleFiles: Record<string, string> = files,
  ) =>
    validateBundleStructure(
      { manifest: builtinEntry?.manifest ?? manifest, files: bundleFiles },
      { policy: builtinPolicy, builtinEntry },
    );

  expect({
    editedFile: trusted(entry, edited),
    missingEntry: trusted(undefined),
    hooks: trusted(hooked, hooked.files),
  }).toEqual({
    editedFile: {
      ok: false,
      diagnostics: ["The bundle does not match the trusted built-in entry"],
    },
    missingEntry: { ok: false, diagnostics: ["The trusted built-in entry is missing"] },
    hooks: { ok: false, diagnostics: ["The built-in catalog identity is invalid"] },
  });
});
