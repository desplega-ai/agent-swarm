import { isBuiltinExtensionName } from "./install-policy";
import {
  BuiltinExtensionManifestSchema,
  type ExtensionManifest,
  ExtensionManifestSchema,
} from "./schemas";

export type ManifestSourceContext = { source?: string; name?: string };

/** Use only stored provenance or the embedded catalog to supply this context. */
export function extensionManifestSchema(context: ManifestSourceContext = {}) {
  if (context.source === "builtin" && (!context.name || !isBuiltinExtensionName(context.name)))
    throw new Error("The stored built-in name is not reserved");
  return context.source === "builtin" && context.name && isBuiltinExtensionName(context.name)
    ? BuiltinExtensionManifestSchema
    : ExtensionManifestSchema;
}

export function parseExtensionManifest(
  input: unknown,
  context: ManifestSourceContext = {},
): ExtensionManifest {
  const parsed = extensionManifestSchema(context).parse(input);
  if (context.name !== undefined && parsed.name !== context.name)
    throw new Error("The manifest name does not match the stored extension identity");
  return parsed;
}

/** A predefined extension directory holds exactly one of these. */
export const MANIFEST_FILENAMES = ["manifest.yaml", "manifest.yml", "manifest.json"] as const;

/** Parse YAML (`.yaml`/`.yml`) or JSON (`.json`) text into a plain value. */
export function parseStructuredText(filename: string, text: string): unknown {
  const lower = filename.toLowerCase();
  try {
    if (lower.endsWith(".yaml") || lower.endsWith(".yml")) return Bun.YAML.parse(text);
    if (lower.endsWith(".json")) return JSON.parse(text);
  } catch (error) {
    throw new Error(
      `${filename}: cannot parse: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  throw new Error(`${filename}: unsupported format, expected .yaml, .yml or .json`);
}

/** Parse a YAML or JSON manifest and validate it against `ExtensionManifestSchema`. */
export function parseManifestText(
  filename: string,
  text: string,
  context: ManifestSourceContext = {},
): ExtensionManifest {
  const parsed = extensionManifestSchema(context).safeParse(parseStructuredText(filename, text));
  if (!parsed.success) {
    const issues = parsed.error.issues.map(
      (issue) => `  ${issue.path.join(".") || "manifest"}: ${issue.message}`,
    );
    throw new Error(`${filename}: invalid extension manifest\n${issues.join("\n")}`);
  }
  if (context.name !== undefined && parsed.data.name !== context.name)
    throw new Error(`${filename}: the manifest name does not match the stored extension identity`);
  return parsed.data;
}

/** Return the hook, script, workflow, and task files that the manifest declares. */
export function referencedBundlePaths(manifest: ExtensionManifest): string[] {
  return [
    ...(manifest.assets.hooks ? [manifest.assets.hooks] : []),
    ...(manifest.assets.scripts ?? []).map((script) => script.file),
    ...(manifest.assets.workflows ?? []).map((workflow) => workflow.file),
    ...(manifest.assets.schedules ?? []).flatMap((schedule) =>
      schedule.task ? [schedule.task] : [],
    ),
  ];
}

/** Skill directories: each holds `SKILL.md` plus optional `files/**`. */
export function skillDirs(manifest: ExtensionManifest): string[] {
  return (manifest.assets.skills ?? []).map((skill) => skill.dir);
}
