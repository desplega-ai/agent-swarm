import { createHash } from "node:crypto";
import { type PackageField, packageContent } from "./operator-fields";
import type { ExtensionManifest } from "./schemas";
import type {
  AgentProfileSpec,
  AppSpec,
  ScheduleSpec,
  ScriptSpec,
  SkillFileSpec,
  SkillSpec,
} from "./specs";

function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJson);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([, nested]) => nested !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, nested]) => [key, sortJson(nested)]),
  );
}

export function computeContentHash(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

export function canonicalFiles(files: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(files).sort(([a], [b]) => a.localeCompare(b)));
}

/**
 * Stored as `extensions.contentHash`: changing key order or file sorting would
 * re-mark every installed bundle as changed on the next install or reconcile.
 */
export function bundleContentHash(
  manifest: ExtensionManifest,
  files: Record<string, string>,
): string {
  return computeContentHash(JSON.stringify({ manifest, files: canonicalFiles(files) }));
}

export function hashOf(value: unknown): string {
  return computeContentHash(JSON.stringify(sortJson(value)));
}

export function scriptHash(spec: ScriptSpec): string {
  return hashOf({
    source: spec.source,
    description: spec.description,
    intent: spec.intent,
    signatureJson: spec.signatureJson,
    argsJsonSchema: spec.argsJsonSchema,
    fsMode: spec.fsMode,
  });
}

/**
 * The stored seed hash of a schedule: package content only. The format before operator
 * fields was `hashOf(spec)` over every spec field. Rows written then still hold it.
 */
export function scheduleHash(spec: ScheduleSpec): string {
  return hashOf(packageContent("schedule", spec));
}

/** The stored seed hash of a workflow: package content only. The older format is `hashOf(spec)`. */
export function workflowHash(spec: { [F in PackageField<"workflow">]?: unknown }): string {
  return hashOf(packageContent("workflow", spec));
}

export function skillHash(spec: SkillSpec, files: SkillFileSpec[]): string {
  return hashOf({
    ...spec,
    files: [...files].sort((a, b) => a.path.localeCompare(b.path)).map((f) => [f.path, f.content]),
  });
}

/**
 * The stored seed hash of an app: its name, description and definition (script names, not IDs).
 * The definition is hashed as JSON text, not with sorted keys: key order is content (the sidebar
 * lists pages in definition order, and models, columns, actions, elements and user config fields
 * keep theirs too), so a reorder-only version is an update.
 */
export function appHash(spec: AppSpec): string {
  return hashOf({ ...packageContent("app", spec), definition: JSON.stringify(spec.definition) });
}

/** The stored seed hash of an agent profile: its name, description and payload. */
export function agentProfileHash(spec: AgentProfileSpec): string {
  return hashOf(packageContent("agent-profile", spec));
}
