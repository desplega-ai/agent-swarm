import { parseAgentProfile } from "./agent-profiles";
import { isSafeBundlePath } from "./bundle-path";
import { agentProfileDirs, referencedBundlePaths, skillDirs } from "./manifest-format";
import {
  type ExtensionManifest,
  type ManifestParseOptions,
  parseExtensionManifest,
} from "./schemas";

export type BundleValidationOptions = ManifestParseOptions;

export type BundleValidationResult =
  | { ok: true; manifest: ExtensionManifest }
  | { ok: false; diagnostics: string[] };

export function validateBundleStructure(
  input: {
    manifest: unknown;
    files: Record<string, string>;
  },
  options?: BundleValidationOptions,
): BundleValidationResult {
  const parsedManifest = parseExtensionManifest(input.manifest, options);
  const pathDiagnostics = Object.keys(input.files)
    .filter((path) => !isSafeBundlePath(path))
    .map((path) => `Unsafe extension file path: ${JSON.stringify(path)}`);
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
  if (hookPath !== undefined && !(hookPath in input.files)) {
    return {
      ok: false,
      diagnostics: [`assets.hooks "${hookPath}" does not name a file in files`],
    };
  }
  const referenced = new Set(referencedBundlePaths(manifest));
  const dirs = skillDirs(manifest);
  // A profile directory holds only its own files: no other asset path or directory inside it.
  const profileDirs = agentProfileDirs(manifest);
  const inside = (path: string, dir: string) => path === dir || path.startsWith(`${dir}/`);
  const overlaps = profileDirs.flatMap((dir, index) =>
    [...referenced, ...dirs, ...profileDirs.filter((_, other) => other !== index)].flatMap(
      (path) =>
        inside(path, dir) || inside(dir, path)
          ? [`Agent profile directory "${dir}" overlaps "${path}"`]
          : [],
    ),
  );
  if (overlaps.length > 0) return { ok: false, diagnostics: [...new Set(overlaps)] };
  const profileDiagnostics: string[] = [];
  for (const dir of profileDirs) {
    try {
      for (const path of parseAgentProfile(dir, input.files).paths) referenced.add(path);
    } catch (error) {
      profileDiagnostics.push(
        `Agent profile "${dir}": ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  if (profileDiagnostics.length > 0) return { ok: false, diagnostics: profileDiagnostics };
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
