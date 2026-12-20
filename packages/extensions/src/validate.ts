import { isSafeBundlePath } from "./bundle-path";
import { referencedBundlePaths, skillDirs } from "./manifest-format";
import { type ExtensionManifest, ExtensionManifestSchema } from "./schemas";

export type BundleValidationResult =
  | { ok: true; manifest: ExtensionManifest }
  | { ok: false; diagnostics: string[] };

export function validateBundleStructure(input: {
  manifest: unknown;
  files: Record<string, string>;
}): BundleValidationResult {
  const parsedManifest = ExtensionManifestSchema.safeParse(input.manifest);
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
  if (hookPath !== undefined && !(hookPath in input.files)) {
    return {
      ok: false,
      diagnostics: [`assets.hooks "${hookPath}" does not name a file in files`],
    };
  }
  const referenced = new Set(referencedBundlePaths(manifest));
  const dirs = skillDirs(manifest);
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
