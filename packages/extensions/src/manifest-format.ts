import { type ExtensionManifest, ExtensionManifestSchema } from "./schemas";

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
export function parseManifestText(filename: string, text: string): ExtensionManifest {
  const parsed = ExtensionManifestSchema.safeParse(parseStructuredText(filename, text));
  if (!parsed.success) {
    const issues = parsed.error.issues.map(
      (issue) => `  ${issue.path.join(".") || "manifest"}: ${issue.message}`,
    );
    throw new Error(`${filename}: invalid extension manifest\n${issues.join("\n")}`);
  }
  return parsed.data;
}

/**
 * Every single-file bundle path the manifest points at: hooks, scripts, workflow files, the
 * task prompts of agent-task schedules, app files and page files. Two schedules may share one
 * prompt file.
 */
export function referencedBundlePaths(manifest: ExtensionManifest): string[] {
  const prompts = (manifest.assets.schedules ?? []).flatMap((schedule) =>
    schedule.task === undefined ? [] : [schedule.task],
  );
  return [
    ...(manifest.assets.hooks === undefined ? [] : [manifest.assets.hooks]),
    ...(manifest.assets.scripts ?? []).map((script) => script.file),
    ...(manifest.assets.workflows ?? []).map((workflow) => workflow.file),
    ...new Set([...prompts, ...(manifest.setup?.task === undefined ? [] : [manifest.setup.task])]),
    ...(manifest.assets.apps ?? []).map((app) => app.file),
    ...(manifest.assets.pages ?? []).map((page) => page.file),
  ];
}

/** Skill directories: each holds `SKILL.md` plus optional `files/**`. */
export function skillDirs(manifest: ExtensionManifest): string[] {
  return (manifest.assets.skills ?? []).map((skill) => skill.dir);
}

/** Agent profile directories: each holds `config.json` plus the files that it declares. */
export function agentProfileDirs(manifest: ExtensionManifest): string[] {
  return (manifest.assets.agentProfiles ?? []).map((profile) => profile.dir);
}
