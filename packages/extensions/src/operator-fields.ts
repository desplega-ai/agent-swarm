import type { ExtensionAssetKind } from "./specs";

/**
 * Fields an operator may change on an installed asset. An operator change is not a user
 * edit: the asset stays managed, and a package update keeps the live value.
 */
export const OPERATOR_FIELDS = {
  script: ["key"],
  schedule: [
    "enabled",
    "cronExpression",
    "intervalMs",
    "timezone",
    "params",
    "nextRunAt",
    "priority",
    "targetAgentId",
    "model",
    "modelTier",
    "profile",
    "modelGroup",
    "key",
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
  // A managed profile has no operator setting. Its workers are independent copies.
  "agent-profile": [],
} as const satisfies Record<ExtensionAssetKind, readonly string[]>;

/**
 * Fields the package owns. The stored seed hash covers exactly these, so a change to one
 * of them is a user edit. Runtime bookkeeping (run times, counters, audit columns) is in
 * neither list.
 */
export const PACKAGE_FIELDS = {
  script: ["source", "description", "intent", "signatureJson", "argsJsonSchema", "fsMode"],
  schedule: [
    "name",
    "description",
    "targetType",
    "workflowId",
    "taskTemplate",
    "scriptName",
    "scriptArgs",
  ],
  workflow: ["name", "definition", "triggerSchema"],
  skill: [
    "name",
    "description",
    "content",
    "scope",
    "systemDefault",
    "allowedTools",
    "model",
    "effort",
    "context",
    "agent",
    "disableModelInvocation",
    "userInvocable",
    "sourceUrl",
    "sourceRepo",
    "sourcePath",
    "sourceBranch",
    "sourceHash",
    "isComplex",
    "files",
  ],
  "agent-profile": ["name", "description", "payload"],
} as const satisfies Record<ExtensionAssetKind, readonly string[]>;

export type PackageField<K extends ExtensionAssetKind> = (typeof PACKAGE_FIELDS)[K][number];

/** The package content of an asset. Operator settings and bookkeeping never enter it. */
export function packageContent<K extends ExtensionAssetKind>(
  kind: K,
  value: Record<PackageField<K>, unknown>,
): Record<string, unknown> {
  const fields: readonly string[] = PACKAGE_FIELDS[kind];
  return Object.fromEntries(fields.map((field) => [field, Reflect.get(value, field)]));
}

/**
 * The `fields` whose values differ between `before` and `after`. JSON equality, key order
 * ignored, absent and null the same value.
 */
export function changedFields(
  fields: readonly string[],
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): string[] {
  return fields.filter((field) => !same(before[field], after[field]));
}

/**
 * Operator fields that extension enable and disable manage (and, for `nextRunAt`, the
 * scheduler). They are lifecycle state, not settings: no merge and no change check.
 */
export const LIFECYCLE_FIELDS: readonly string[] = ["enabled", "isEnabled", "nextRunAt"];

/** A schedule's timing is one setting: its timezone sets the hour of its cron. */
export const TIMING_FIELDS: readonly string[] = ["cronExpression", "intervalMs", "timezone"];

/** Settings: the operator fields of a kind that hold values, not lifecycle state. */
export function settingFields(kind: ExtensionAssetKind): string[] {
  return OPERATOR_FIELDS[kind].filter((field) => !LIFECYCLE_FIELDS.includes(field));
}

export type Settings = Record<string, unknown>;

/** Every setting of `kind` has the same value in both. */
export function sameSettings(kind: ExtensionAssetKind, left: Settings, right: Settings): boolean {
  return settingFields(kind).every((field) => same(left[field], right[field]));
}

/**
 * The settings an upgrade writes: a three-way merge per setting. `base` is what the
 * package seeded before, `live` the current values, `next` what the new version seeds. A
 * setting whose live value still equals `base` takes `next`. A setting the operator
 * changed keeps its live value. The schedule timing merges as one setting. The workflow
 * input merges per key. Returns only the settings whose value changes.
 */
export function mergeSettings(
  kind: ExtensionAssetKind,
  base: Settings,
  live: Settings,
  next: Settings,
): Settings {
  const fields = settingFields(kind);
  const groups =
    kind === "schedule"
      ? [[...TIMING_FIELDS], ...fields.filter((f) => !TIMING_FIELDS.includes(f)).map((f) => [f])]
      : fields.map((field) => [field]);
  const merged: Settings = {};
  for (const group of groups) {
    const untouched = group.every((field) => same(live[field], base[field]));
    for (const field of group) merged[field] = untouched ? next[field] : live[field];
  }
  if (kind === "workflow") merged.input = mergeInput(base.input, live.input, next.input);
  return Object.fromEntries(
    Object.entries(merged).filter(([field, value]) => !same(value, live[field])),
  );
}

type Input = Record<string, unknown>;

/**
 * Per key: a key the new version adds is added, a key the operator removed stays removed,
 * a key with the previous value takes the new value (or goes when the new version drops
 * it), and a key the operator changed keeps its value.
 */
function mergeInput(base: unknown, live: unknown, next: unknown): Input | null {
  const before = (base ?? {}) as Input;
  const now = (live ?? {}) as Input;
  const after = (next ?? {}) as Input;
  const merged: Input = {};
  for (const [key, value] of Object.entries(now)) {
    if (!Object.hasOwn(before, key) || !same(value, before[key])) merged[key] = value;
    else if (Object.hasOwn(after, key)) merged[key] = after[key];
  }
  for (const [key, value] of Object.entries(after)) {
    if (!Object.hasOwn(before, key) && !Object.hasOwn(now, key)) merged[key] = value;
  }
  if (Object.keys(merged).length > 0) return merged;
  // An operator who cleared the input keeps it cleared.
  if (live == null) return base != null ? null : next != null ? {} : null;
  // An empty map is not "no input": turning {} into null reads as an operator change,
  // so uninstall would keep and detach an untouched workflow.
  if (next != null) return {};
  return same(live, base) ? null : {};
}

/** JSON equality, key order ignored, with undefined as null. */
function same(left: unknown, right: unknown): boolean {
  if ((left ?? null) === (right ?? null)) return true;
  if (typeof left !== "object" || typeof right !== "object" || !left || !right) return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  const a = left as Record<string, unknown>;
  const b = right as Record<string, unknown>;
  const keys = (value: Record<string, unknown>) =>
    Object.keys(value).filter((key) => value[key] !== undefined);
  return (
    keys(a).length === keys(b).length &&
    keys(a).every((key) => Object.hasOwn(b, key) && same(a[key], b[key]))
  );
}
