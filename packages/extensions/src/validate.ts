import { parseAgentProfile } from "./agent-profiles";
import { isSafeBundlePath } from "./bundle-path";
import { canonicalBundleJson } from "./canonical";
import {
  assertBuiltinEntry,
  effectiveBuiltinBundle,
  type InstallPolicyOptions,
  isBuiltinPolicy,
} from "./install-policy";
import { extensionManifestSchema, referencedBundlePaths, skillDirs } from "./manifest-format";
import type { ExtensionManifest } from "./schemas";

export type BundleValidationResult =
  | { ok: true; manifest: ExtensionManifest }
  | { ok: false; diagnostics: string[] };

export function validateBundleStructure(
  input: {
    manifest: unknown;
    files: Record<string, string>;
  },
  options: InstallPolicyOptions = {},
): BundleValidationResult {
  if (isBuiltinPolicy(options)) {
    try {
      if (!options.builtinEntry) throw new Error("The trusted built-in entry is missing");
      assertBuiltinEntry(options.builtinEntry);
      const effective = effectiveBuiltinBundle(options.builtinEntry, options);
      if (canonicalBundleJson(input) !== canonicalBundleJson(effective))
        throw new Error("The bundle does not match the trusted built-in entry");
    } catch (error) {
      return { ok: false, diagnostics: [error instanceof Error ? error.message : String(error)] };
    }
  }
  const parsedManifest = extensionManifestSchema(
    isBuiltinPolicy(options) ? { source: "builtin", name: options.builtinEntry!.builtin.name } : {},
  ).safeParse(input.manifest);
  const pathDiagnostics = Object.keys(input.files)
    .filter((path) => !isSafeBundlePath(path))
    .map((path) => `Unsafe bundle file path: ${JSON.stringify(path)}`);
  if (!parsedManifest.success) {
    return {
      ok: false,
      diagnostics: [
        ...pathDiagnostics,
        ...parsedManifest.error.issues.map(
          (issue) => `${issue.path.join(".") || "manifest"}: ${issue.message}`,
        ),
      ],
    };
  }
  if (pathDiagnostics.length > 0) return { ok: false, diagnostics: pathDiagnostics };

  const manifest = parsedManifest.data;
  if (manifest.runtime === "worker") {
    return { ok: false, diagnostics: ['runtime "worker" is not supported in v1'] };
  }

  const hookPath = manifest.assets.hooks;
  if (hookPath && !(hookPath in input.files)) {
    return {
      ok: false,
      diagnostics: [`assets.hooks "${hookPath}" does not name a file in files`],
    };
  }
  const referenced = new Set(referencedBundlePaths(manifest));
  const dirs = skillDirs(manifest);
  const directoryPaths = [
    ...dirs,
    ...(manifest.assets.agentProfiles ?? []).map((profile) => profile.dir),
  ];
  for (const profile of manifest.assets.agentProfiles ?? []) {
    const sharedPath = [...referenced].find(
      (path) => path === profile.dir || path.startsWith(`${profile.dir}/`),
    );
    if (sharedPath) {
      return {
        ok: false,
        diagnostics: [`Manifest file must be outside profile directories: ${sharedPath}`],
      };
    }
    if (
      directoryPaths.filter((dir) => dir === profile.dir).length > 1 ||
      directoryPaths.some(
        (dir) =>
          dir !== profile.dir &&
          (dir.startsWith(`${profile.dir}/`) || profile.dir.startsWith(`${dir}/`)),
      )
    ) {
      return {
        ok: false,
        diagnostics: [`Profile directory overlaps another asset directory: ${profile.dir}`],
      };
    }
  }
  for (const profile of manifest.assets.agentProfiles ?? []) {
    try {
      for (const path of parseAgentProfile(profile.dir, input.files).paths) referenced.add(path);
    } catch (error) {
      return {
        ok: false,
        diagnostics: [
          `agent-profile ${profile.name}: ${error instanceof Error ? error.message : String(error)}`,
        ],
      };
    }
  }
  const missing = [
    ...[...referenced].filter((path) => !(path in input.files)),
    ...dirs.map((dir) => `${dir}/SKILL.md`).filter((path) => !(path in input.files)),
  ];
  if (missing.length > 0) {
    return {
      ok: false,
      diagnostics: missing.map((path) => `Referenced file "${path}" is missing from files`),
    };
  }
  const extraPaths = Object.keys(input.files).filter(
    (path) =>
      !referenced.has(path) &&
      !dirs.some((dir) => path === `${dir}/SKILL.md` || path.startsWith(`${dir}/files/`)),
  );
  if (extraPaths.length > 0) {
    return {
      ok: false,
      diagnostics: [
        `Files not referenced by the manifest are not allowed: ${extraPaths.join(", ")}`,
      ],
    };
  }

  return { ok: true, manifest };
}
