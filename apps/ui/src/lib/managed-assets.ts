import type { AssetForkKind, ManagedBy } from "../api/types";

/**
 * The first API release that reports `managedBy`, serves `/api/agent-profiles`
 * and forks assets. Gate ownership controls with `useFeatureGate` on it.
 */
export const MANAGED_ASSETS_MIN_VERSION = "2.19.7";

/**
 * The first API release that installs built-in extensions, reports `replaces`
 * on replaced assets and serves replacement review and restore routes.
 * Gate built-in extension controls with `useFeatureGate` on it.
 */
export const BUILTIN_EXTENSIONS_MIN_VERSION = "2.19.7";

/**
 * True when the user can change `field`. An unmanaged asset allows every field.
 * A managed asset allows only the fields the server lists in `operatorFields`.
 */
export function canEditField(managedBy: ManagedBy | null | undefined, field: string): boolean {
  return !managedBy || managedBy.operatorFields.includes(field);
}

/** Fields the server tracks for itself. The notice does not list them. */
const HIDDEN_OPERATOR_FIELDS = new Set(["nextRunAt"]);

const FIELD_LABELS: Record<string, string> = {
  enabled: "enabled state",
  isEnabled: "enabled state",
  cronExpression: "cron",
  intervalMs: "interval",
  timezone: "timezone",
  params: "setup values",
  priority: "priority",
  targetAgentId: "target agent",
  model: "model",
  modelTier: "model tier",
  profile: "model profile",
  modelGroup: "model group",
  // The asset key groups an asset (`shared/...` or `personal/<user>/...`).
  // A bare "key" reads like the operator key or an API key.
  key: "asset key (group path)",
  input: "input variables",
  cooldown: "cooldown",
  triggers: "triggers",
  description: "description",
  dir: "directory",
  vcsRepo: "repository",
};

function humanize(field: string): string {
  return field.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
}

/** Readable names of the fields the user can change, in server order, without repeats. */
export function operatorFieldLabels(managedBy: ManagedBy): string[] {
  const labels = managedBy.operatorFields
    .filter((field) => !HIDDEN_OPERATOR_FIELDS.has(field))
    .map((field) => FIELD_LABELS[field] ?? humanize(field));
  return [...new Set(labels)];
}

/** Settings page of the extension that owns an asset. */
export function extensionHref(extensionId: string): string {
  return `/settings/extensions/${encodeURIComponent(extensionId)}`;
}

/** Settings page of an extension scrolled to a replaced asset entry. */
export function replacementHref(extensionId: string, assetId: string): string {
  return `${extensionHref(extensionId)}#replacement-${encodeURIComponent(assetId)}`;
}

/**
 * Detail page of an asset. Scripts and skills open by ID, so the page shows the
 * exact scope of that record, never a same-name script in another scope.
 */
export function assetHref(kind: AssetForkKind, id: string): string {
  const encoded = encodeURIComponent(id);
  switch (kind) {
    case "script":
      return `/scripts/${encoded}`;
    case "schedule":
      return `/schedules/${encoded}`;
    case "workflow":
      return `/workflows/${encoded}`;
    case "skill":
      return `/skills/${encoded}`;
    case "agent-profile":
      return `/agents?view=profiles&profile=${encoded}`;
  }
}

const KIND_NOUNS: Record<AssetForkKind, string> = {
  script: "script",
  schedule: "schedule",
  workflow: "workflow",
  skill: "skill",
  "agent-profile": "agent profile",
};

export function assetKindNoun(kind: AssetForkKind): string {
  return KIND_NOUNS[kind];
}

/** The suggested name of a copy: `<name>-copy`. */
export function suggestedCopyName(name: string): string {
  return `${name}-copy`;
}
