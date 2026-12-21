/**
 * Extension installation policies: `defaultPolicy` for catalog and inline installs, and
 * `builtinPolicy` for trusted boot-time built-in packages only.
 *
 * Per-asset built-in metadata (`systemDefault`, `userInvocable`, `autoEnableCandidate`,
 * `templateRecommendsEnabled`, `adoptHashes`, `retired`, `enabledKinds`, `dialect`) lives
 * on `BuiltinAssetMetadata` outside `ExtensionManifestSchema`, so HTTP and MCP inputs can
 * never supply or override it.
 */
import {
  type ExtensionManifest,
  type ManifestParseOptions,
  parseExtensionManifest,
} from "@desplega/extensions/schemas";
import type { ExtensionAssetKind } from "@desplega/extensions/specs";
import type { ExtensionSource } from "@desplega/storage";
import type { z } from "zod";

export type ExtensionInstallPolicy = {
  readonly name: "default" | "builtin";
  /** Enforce the `<extension name>-` prefix on every asset name. */
  readonly requireNamePrefix: boolean;
  /** Permit legacy seeded schedule metadata (title-case `taskType`, `tags`/`taskType` on any target). */
  readonly allowBuiltinScheduleMetadata: boolean;
  /** Permit inline `script` nodes in disabled built-in workflows that predate package scripts. */
  readonly allowInlineScriptNodes: boolean;
  /** Execution identity policy for managed assets of this installation. */
  readonly executionIdentity: "principal" | "builtin-verified";
  /** Skill creation scope: `global` (subscribed agents) or `swarm` (ownerless, swarm-wide). */
  readonly skillScope: "global" | "swarm";
  /**
   * How initial `enabledBefore` is decided for newly created workflows and schedules:
   * - `parent-and-setup`: enable with parent unless the asset declares `placeholders` or `requires`.
   * - `four-gates`: apply all four seed automation gates (`resolveSeededEnabled`).
   */
  readonly initialAutomationEnablement: "parent-and-setup" | "four-gates";
  /**
   * How a new untracked asset name collision is handled:
   * - `reject`: roll back with `ExtensionAssetConflictError`.
   * - `preserve-as-replaced`: preserve the live row as `replaced` unless another extension manages it.
   */
  readonly onNewNameCollision: "reject" | "preserve-as-replaced";
  /** Failure rollback boundary: whole install vs per-entry with dependent deferral. */
  readonly failureScope: "install" | "entry";
  /** Render `<!-- dialect:<name> -->` sections in skills and schedule task prompts before hashing. */
  readonly renderDialectSections: boolean;
  /** Permit a `{{PARAM}}` timezone placeholder on a disabled schedule (cron validated in UTC). */
  readonly allowDisabledTimezonePlaceholder: boolean;
  /**
   * How an asset dropped from the catalog is handled:
   * - `delete-if-pristine`: delete when unchanged in package content and settings, else detach.
   * - `detach-unless-retired`: always detach and keep, deleting only explicitly retired pristine items.
   */
  readonly onMissingCatalogAsset: "delete-if-pristine" | "detach-unless-retired";
  /** Skip kinds turned off by `SEED_*_ENABLED` without detaching prior tracking rows. */
  readonly filterDisabledKinds: boolean;
  /** Script embedding behavior during reconcile (`after-commit` vs `skip` for boot backfill). */
  readonly scriptEmbeddingMode: "after-commit" | "skip";
};

export type BuiltinSkillMeta = {
  readonly systemDefault: boolean;
  readonly userInvocable: boolean;
};

export type BuiltinAutomationMeta = {
  readonly autoEnableCandidate: boolean;
  readonly templateRecommendsEnabled: boolean;
};

export type BuiltinScriptMeta = {
  readonly adoptHashes?: readonly string[];
};

/** Trusted built-in metadata carried in memory outside `ExtensionManifestSchema`. */
export type BuiltinAssetMetadata = {
  readonly skills?: Readonly<Record<string, BuiltinSkillMeta>>;
  readonly workflows?: Readonly<Record<string, BuiltinAutomationMeta>>;
  readonly schedules?: Readonly<Record<string, BuiltinAutomationMeta>>;
  readonly scripts?: Readonly<Record<string, BuiltinScriptMeta>>;
  readonly retired?: Readonly<Partial<Record<ExtensionAssetKind, readonly string[]>>>;
  readonly enabledKinds?: ReadonlySet<ExtensionAssetKind>;
  readonly dialect?: string;
};

export const defaultPolicy: ExtensionInstallPolicy = Object.freeze({
  name: "default",
  requireNamePrefix: true,
  allowBuiltinScheduleMetadata: false,
  allowInlineScriptNodes: false,
  executionIdentity: "principal",
  skillScope: "global",
  initialAutomationEnablement: "parent-and-setup",
  onNewNameCollision: "reject",
  failureScope: "install",
  renderDialectSections: false,
  allowDisabledTimezonePlaceholder: false,
  onMissingCatalogAsset: "delete-if-pristine",
  filterDisabledKinds: false,
  scriptEmbeddingMode: "after-commit",
});

export const builtinPolicy: ExtensionInstallPolicy = Object.freeze({
  name: "builtin",
  requireNamePrefix: false,
  allowBuiltinScheduleMetadata: true,
  allowInlineScriptNodes: true,
  executionIdentity: "builtin-verified",
  skillScope: "swarm",
  initialAutomationEnablement: "four-gates",
  onNewNameCollision: "preserve-as-replaced",
  failureScope: "entry",
  renderDialectSections: true,
  allowDisabledTimezonePlaceholder: true,
  onMissingCatalogAsset: "detach-unless-retired",
  filterDisabledKinds: true,
  scriptEmbeddingMode: "skip",
});

/** Select the install policy from trusted stored `extensions.source` provenance. */
export function policyForSource(source: ExtensionSource): ExtensionInstallPolicy {
  return source === "builtin" ? builtinPolicy : defaultPolicy;
}

export function manifestParseOptionsForPolicy(
  policy: ExtensionInstallPolicy,
): ManifestParseOptions {
  return {
    requireNamePrefix: policy.requireNamePrefix,
    allowBuiltinScheduleMetadata: policy.allowBuiltinScheduleMetadata,
  };
}

/**
 * Parse a manifest read from storage using the row's trusted `extensions.source`.
 * Non-builtin sources (`legacy`, `catalog`, `inline`) always parse strictly.
 */
export function safeParseStoredExtensionManifest(
  source: ExtensionSource,
  raw: unknown,
): z.ZodSafeParseResult<ExtensionManifest> {
  return parseExtensionManifest(raw, manifestParseOptionsForPolicy(policyForSource(source)));
}

export function parseStoredExtensionManifest(
  source: ExtensionSource,
  raw: unknown,
): ExtensionManifest {
  const parsed = safeParseStoredExtensionManifest(source, raw);
  if (!parsed.success) throw parsed.error;
  return parsed.data;
}
