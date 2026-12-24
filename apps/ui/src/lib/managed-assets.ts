import type { ExtensionAssetKind, ManagedBy } from "../api/types";

/**
 * Assets that an extension manages (`managedBy.state === "managed"`). The server
 * locks their package fields (409 `managed_by_extension`) and leaves the operator
 * settings editable. Only relative imports here: root-run tests import this file.
 */

/** True when an extension manages the asset now. A detached (`replaced`) asset is the user's. */
export function isManaged(managedBy: ManagedBy | null | undefined): managedBy is ManagedBy {
  return managedBy?.state === "managed";
}

/**
 * The fields that a user can still change on a managed asset. Mirrors
 * `OPERATOR_FIELDS` in packages/extensions/src/operator-fields.ts (without the
 * scheduler's `nextRunAt`). Every other field is package content, or locked like it
 * (`LOCK_ONLY_FIELDS` in src/be/resources/gates.ts).
 */
export const EDITABLE_FIELDS: Record<ExtensionAssetKind, readonly string[]> = {
  script: ["key"],
  schedule: [
    "enabled",
    "cronExpression",
    "intervalMs",
    "timezone",
    "params",
    "priority",
    "targetAgentId",
    "model",
    "modelTier",
    "profile",
    "modelGroup",
    "key",
    "tags",
  ],
  workflow: [
    "enabled",
    "params",
    "input",
    "cooldown",
    "triggers",
    "description",
    "dir",
    "vcsRepo",
    "key",
  ],
  skill: ["isEnabled"],
  page: ["key", "authMode"],
  app: [],
};

/** True when the user can change `field` of the asset. Any field of an unmanaged asset is free. */
export function canEditField(
  kind: ExtensionAssetKind,
  managedBy: ManagedBy | null | undefined,
  field: string,
): boolean {
  return !isManaged(managedBy) || EDITABLE_FIELDS[kind].includes(field);
}

/** What the managed notice says stays editable, in words. */
const EDITABLE_SUMMARY: Record<ExtensionAssetKind, string> = {
  script: "its asset group",
  schedule:
    "the enabled state, timing, timezone, setup values, priority, target agent, model and tags",
  workflow: "the enabled state, setup values, inputs, triggers, cooldown and description",
  skill: "the enabled state",
  page: "its asset group and, through the API, who can open it",
  app: "its rows and your own settings",
};

export function editableSummary(kind: ExtensionAssetKind): string {
  return EDITABLE_SUMMARY[kind];
}

const KIND_NOUNS: Record<ExtensionAssetKind, string> = {
  script: "script",
  schedule: "schedule",
  workflow: "workflow",
  skill: "skill",
  page: "page",
  app: "app",
};

export function assetKindNoun(kind: ExtensionAssetKind): string {
  return KIND_NOUNS[kind];
}

/** Settings page of the extension that owns an asset. */
export function extensionHref(extensionId: string): string {
  return `/settings/extensions/${encodeURIComponent(extensionId)}`;
}

/**
 * The extension that created a task, from its `creatorAgentId`: the extension's actor ID
 * `extension:<id>@<version>` (`extensionActorId` on the server). Null for an agent creator.
 */
export function extensionCreatorId(creatorAgentId: string | null | undefined): string | null {
  return creatorAgentId?.match(/^extension:(.+)@\d+$/)?.[1] ?? null;
}

/** The extension that installed a page, from its owner ID `extension:name:<name>`. Null for an agent. */
export function pageExtensionName(agentId: string): string | null {
  return agentId.match(/^extension:name:(.+)$/)?.[1] ?? null;
}

/** Detail page of an asset, by ID. */
export function assetHref(kind: ExtensionAssetKind, id: string): string {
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
    case "page":
      return `/pages/${encoded}`;
    case "app":
      return `/apps/${encoded}`;
  }
}

/** JSON with sorted object keys, so key order never counts as a change. */
function stableJson(value: unknown): string {
  return JSON.stringify(value ?? null, (_key, item: unknown) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(
          Object.entries(item as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)),
        )
      : item,
  );
}

/**
 * The refusal that the notice of this asset shows. A page stays mounted when
 * the user opens another asset of the same kind, so its refusal state can hold
 * a write of another asset: that refusal is dropped. A refreshed `replaced`
 * state wins over an old refusal: the asset is detached now.
 */
export function refusalFor<T extends { kind: ExtensionAssetKind; assetId: string }>(
  refusal: T | null | undefined,
  kind: ExtensionAssetKind,
  id: string,
  managedBy: ManagedBy | null | undefined,
): T | null {
  if (!refusal || refusal.kind !== kind || refusal.assetId !== id) return null;
  return managedBy?.state === "replaced" ? null : refusal;
}

/**
 * The entries of `next` whose values differ from `initial`. An edit form sends
 * only these: the lock refuses a write that names a package field with a new
 * value, and an unchanged field never has to travel. Fields listed together in
 * `pairs` travel together (a schedule's cron and interval). A key that is absent
 * from `initial` compares as null, so an explicit null clear of such a key is no
 * change: send those clears outside this diff.
 */
export function changedEntries(
  initial: Record<string, unknown>,
  next: Record<string, unknown>,
  pairs: readonly (readonly string[])[] = [],
): Record<string, unknown> {
  const changed = new Set(
    Object.keys(next).filter((key) => stableJson(next[key]) !== stableJson(initial[key])),
  );
  for (const pair of pairs) {
    if (pair.some((key) => changed.has(key))) {
      for (const key of pair) if (key in next) changed.add(key);
    }
  }
  return Object.fromEntries([...changed].map((key) => [key, next[key]]));
}
