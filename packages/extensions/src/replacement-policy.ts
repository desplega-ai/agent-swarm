import { canonicalBundleJson } from "./canonical";
import { sha256 } from "./hashes";
import { OPERATOR_FIELDS, PACKAGE_FIELDS } from "./operator-fields";
import type { ReplacedAssetKind } from "./schemas";

/** Version the derivation so that a later change can never match an earlier decision. */
const REVIEW_REVISION_PREFIX = "rr1_";

/** The proven inputs of one review. Content never enters a response or a log. */
export type ReviewRevisionInput = {
  extension: { id: string; name: string; version: number; snapshotHash: string };
  asset: { kind: ReplacedAssetKind; id: string; name: string; trackingId: string };
  content: AssetContent;
};

/**
 * Package fields, stable operator values, scope identity and durable edit markers of
 * one live row. A changed setting after review must not inherit an older decision.
 */
export type AssetContent = {
  identity: Record<string, unknown>;
  package: Record<string, unknown>;
  operator: Record<string, unknown>;
  markers: Record<string, unknown>;
};

/** The scheduler and run counters write these values. They never mark a user edit. */
const AUTOMATIC_FIELDS: ReadonlySet<string> = new Set(["nextRunAt"]);

/** Return an opaque revision. A digest never exposes a raw value. */
export function reviewRevisionOf(input: ReviewRevisionInput): string {
  return `${REVIEW_REVISION_PREFIX}${sha256(canonicalBundleJson({ v: 1, ...input }))}`;
}

export function isReviewRevision(value: string): boolean {
  return /^rr1_[0-9a-f]{64}$/.test(value);
}

/** Digest a copy at creation. Reuse requires the same digest from the live copy. */
export function assetContentDigest(content: AssetContent): string {
  return sha256(canonicalBundleJson({ v: 1, ...content }));
}

/** Name only the package fields that differ. Never return either value. */
export function differingPackageFields(
  kind: ReplacedAssetKind,
  live: Record<string, unknown>,
  wanted: Record<string, unknown>,
): string[] {
  return PACKAGE_FIELDS[kind].filter(
    (field) =>
      canonicalBundleJson(live[field] ?? null) !== canonicalBundleJson(wanted[field] ?? null),
  );
}

/** Select the operator values that only a person or agent changes. */
export function stableOperatorValues(
  kind: ReplacedAssetKind,
  row: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  return Object.fromEntries(
    OPERATOR_FIELDS[kind]
      .filter((field) => !AUTOMATIC_FIELDS.has(field))
      .map((field) => [field, row[field] ?? null]),
  );
}

/** A copy starts disabled in its own namespace. Every other stable setting must match. */
function copiedOperatorFieldsMatch(
  source: Record<string, unknown>,
  copy: Record<string, unknown>,
): boolean {
  return Object.keys({ ...source, ...copy })
    .filter((field) => field !== "enabled" && field !== "isEnabled" && field !== "key")
    .every(
      (field) =>
        canonicalBundleJson(source[field] ?? null) === canonicalBundleJson(copy[field] ?? null),
    );
}

// A skill copy is never system-default and never keeps a remote source link.
const SKILL_COPY_FIELDS: ReadonlySet<string> = new Set([
  "systemDefault",
  "sourceUrl",
  "sourceRepo",
  "sourcePath",
  "sourceBranch",
  "sourceHash",
]);

// The copy renames the asset. Every other preserved field must match the source.
export function recoveryContentMatches(
  kind: ReplacedAssetKind,
  original: AssetContent,
  recovery: AssetContent,
  renameSkill: (source: string, name: string) => string,
): boolean {
  if (kind === "skill" && recovery.operator.isEnabled !== false) return false;
  if ((kind === "schedule" || kind === "workflow") && recovery.operator.enabled !== false)
    return false;
  if (!copiedOperatorFieldsMatch(original.operator, recovery.operator)) return false;
  const source = original.package;
  const copy = recovery.package;
  if (typeof copy.name !== "string" || copy.name === source.name) return false;
  const name = copy.name;
  return Object.keys({ ...source, ...copy }).every((field) => {
    if (field === "name") return true;
    if (kind === "skill" && field === "content")
      return (
        typeof source.content === "string" && copy.content === renameSkill(source.content, name)
      );
    if (kind === "skill" && SKILL_COPY_FIELDS.has(field)) return true;
    return canonicalBundleJson(source[field] ?? null) === canonicalBundleJson(copy[field] ?? null);
  });
}

/** Select the operator values of one row for a comparison before and after a write. */
export function operatorValues(
  kind: ReplacedAssetKind,
  row: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  return Object.fromEntries(OPERATOR_FIELDS[kind].map((field) => [field, row[field] ?? null]));
}

/**
 * Return the operator fields that a restore changed. A workflow keeps each live input
 * value and can receive new package input defaults. Every other field must stay equal.
 */
export function changedOperatorFields(
  kind: ReplacedAssetKind,
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): string[] {
  return OPERATOR_FIELDS[kind].filter((field) => {
    const left = before[field] ?? null;
    const right = after[field] ?? null;
    if (kind === "workflow" && field === "input") {
      const kept = (left ?? {}) as Record<string, unknown>;
      const merged = (right ?? {}) as Record<string, unknown>;
      return Object.entries(kept).some(
        ([key, value]) => canonicalBundleJson(merged[key] ?? null) !== canonicalBundleJson(value),
      );
    }
    return canonicalBundleJson(left) !== canonicalBundleJson(right);
  });
}

const NAME_LIMITS: Record<ReplacedAssetKind, number> = {
  script: 200,
  skill: 200,
  workflow: 200,
  schedule: 100,
};

/** Derive a stable, unique candidate. Attempt 1 has no counter. */
export function recoveryCopyName(
  kind: ReplacedAssetKind,
  name: string,
  revision: string,
  attempt: number,
): string {
  const suffix = `-recovery-${revision.slice(REVIEW_REVISION_PREFIX.length, REVIEW_REVISION_PREFIX.length + 8)}${
    attempt > 1 ? `-${attempt}` : ""
  }`;
  return `${name.slice(0, NAME_LIMITS[kind] - suffix.length)}${suffix}`;
}
