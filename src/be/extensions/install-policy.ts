/**
 * Extension installation policies: `defaultPolicy` for catalog and inline installs, and
 * `builtinPolicy` for trusted boot-time built-in packages only.
 *
 * Built-in per-asset metadata (`systemDefault`, `userInvocable`, `autoEnableCandidate`,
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
  readonly requireNamePrefix: boolean;
  readonly allowBuiltinScheduleMetadata: boolean;
  readonly allowInlineScriptNodes: boolean;
  readonly executionIdentity: "principal" | "builtin-verified";
  readonly skillScope: "global" | "swarm";
  readonly initialAutomationEnablement: "parent-and-setup" | "four-gates";
  readonly onNewNameCollision: "reject" | "preserve-as-replaced";
  readonly failureScope: "install" | "entry";
  readonly renderDialectSections: boolean;
  readonly allowDisabledTimezonePlaceholder: boolean;
  readonly onMissingCatalogAsset: "delete-if-pristine" | "detach-unless-retired";
  readonly filterDisabledKinds: boolean;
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

/** Parse a stored manifest using the row's trusted `extensions.source` (strict unless `builtin`). */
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

/** Built-in extension package names reserved by the swarm (Plan 1b Phase 2). */
export const RESERVED_BUILTIN_EXTENSION_NAMES = [
  "swarm-core",
  "swarm-dev-workflow",
  "swarm-dreaming",
  "swarm-reports",
  "swarm-github",
  "swarm-integrations",
] as const;

export type ReservedBuiltinExtensionName = (typeof RESERVED_BUILTIN_EXTENSION_NAMES)[number];

/** Built-in packages that cannot be disabled (Plan 1b Phase 2). */
export const REQUIRED_BUILTIN_EXTENSION_NAMES = ["swarm-core"] as const;

const RESERVED_BUILTIN_NAME_SET: ReadonlySet<string> = new Set(RESERVED_BUILTIN_EXTENSION_NAMES);
const REQUIRED_BUILTIN_NAME_SET: ReadonlySet<string> = new Set(REQUIRED_BUILTIN_EXTENSION_NAMES);

export function isReservedBuiltinName(name: string): name is ReservedBuiltinExtensionName {
  return RESERVED_BUILTIN_NAME_SET.has(name);
}

/** True only for a `source: "builtin"` row whose name is in `REQUIRED_BUILTIN_EXTENSION_NAMES`. */
export function isRequiredBuiltinExtension(
  extension: Pick<{ name: string; source: ExtensionSource }, "name" | "source">,
): boolean {
  return extension.source === "builtin" && REQUIRED_BUILTIN_NAME_SET.has(extension.name);
}
