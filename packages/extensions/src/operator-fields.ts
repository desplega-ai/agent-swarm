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
    "tags",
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
  // An app row has no enabled flag and no setting. Its rows and per-user config are user data
  // outside the definition: no upgrade or lock touches them.
  app: [],
  // Who may open the page is the operator's decision. The password goes with `authMode`.
  page: ["key", "authMode"],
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
    "workflowName",
    "taskType",
    "requiredParams",
    "requires",
  ],
  workflow: ["name", "definition", "triggerSchema", "requiredParams", "requires"],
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
  app: ["name", "description", "definition"],
  page: ["name", "title", "description", "contentType", "body", "theme"],
} as const satisfies Record<ExtensionAssetKind, readonly string[]>;

export type PackageField<K extends ExtensionAssetKind> = (typeof PACKAGE_FIELDS)[K][number];

/**
 * The package content of an asset. Operator settings and bookkeeping never enter it. A field
 * that `value` leaves out is absent from the result too, so a field added to the list later
 * does not change the hash of an asset that does not declare it.
 */
export function packageContent<K extends ExtensionAssetKind>(
  kind: K,
  value: { [F in PackageField<K>]?: unknown },
): Record<string, unknown> {
  const fields: readonly string[] = PACKAGE_FIELDS[kind];
  return Object.fromEntries(
    fields.flatMap((field) => {
      const content = Reflect.get(value, field);
      return content === undefined ? [] : [[field, content]];
    }),
  );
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

/**
 * A schedule's model selection is one setting: a task takes a model, a tier, a profile or a
 * group, and a profile or a group excludes the others. So a tier that a new version seeds does
 * not join a profile or a group that the operator chose.
 */
export const MODEL_SELECTION_FIELDS: readonly string[] = [
  "model",
  "modelTier",
  "profile",
  "modelGroup",
];

/** The schedule settings that merge as one: the timing and the model selection. */
const SCHEDULE_SETTING_GROUPS: readonly (readonly string[])[] = [
  TIMING_FIELDS,
  MODEL_SELECTION_FIELDS,
];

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
 * changed keeps its live value. The schedule timing merges as one setting, and so does the
 * schedule model selection. The workflow input merges per key. Returns only the settings
 * whose value changes.
 */
export function mergeSettings(
  kind: ExtensionAssetKind,
  base: Settings,
  live: Settings,
  next: Settings,
): Settings {
  const fields = settingFields(kind);
  const grouped = kind === "schedule" ? SCHEDULE_SETTING_GROUPS : [];
  const groups = [
    ...grouped,
    ...fields.filter((f) => !grouped.some((group) => group.includes(f))).map((f) => [f]),
  ];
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
