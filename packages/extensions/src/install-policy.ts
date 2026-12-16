import { canonicalBundleJson } from "./canonical";
import type { ExtensionCatalogEntry } from "./catalog";
import { renderDialectSections } from "./dialect";
import { sha256 } from "./hashes";
import type { AutomationIntegrationId, ExtensionManifest } from "./schemas";
import {
  isSeedAutomationsEnabled,
  isSeedSchedulesEnabled,
  isSeedScriptsEnabled,
  isSeedSkillsEnabled,
  isSeedWorkflowsEnabled,
  resolveSeededEnabled,
} from "./seed-policy";

export const BUILTIN_EXTENSION_NAMES = [
  "swarm-core",
  "swarm-dev-workflow",
  "swarm-dreaming",
  "swarm-reports",
  "swarm-github",
  "swarm-integrations",
] as const;
export type BuiltinExtensionName = (typeof BUILTIN_EXTENSION_NAMES)[number];
export type SeededAssetKind = "script" | "workflow" | "schedule" | "skill";
export const SEEDED_ASSET_KINDS: readonly SeededAssetKind[] = [
  "script",
  "workflow",
  "schedule",
  "skill",
];

export function isBuiltinExtensionName(name: string): name is BuiltinExtensionName {
  return (BUILTIN_EXTENSION_NAMES as readonly string[]).includes(name);
}

/** These fields belong to the embedded catalog. An external manifest cannot supply them. */
export interface BuiltinAssetMetadata {
  systemDefault?: boolean;
  userInvocable?: boolean;
  autoEnableCandidate?: boolean;
  templateRecommendsEnabled?: boolean;
  initialEnabled?: boolean;
  adoptHashes?: readonly string[];
  /** A released source digest whose independent metadata proof must also match. */
  adoptionMetadataSource?: string;
  /** Exact package metadata for each historical digest, independent of content and scope. */
  adoptionMetadata?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
}

export interface BuiltinRetiredAsset {
  kind: SeededAssetKind;
  name: string;
  hashes: readonly string[];
  metadata: Readonly<Record<string, unknown>>;
}

export interface BuiltinExternalPrerequisite {
  /** Only this embedded workflow may use the external target. */
  consumer: string;
  kind: "script" | "workflow";
  name: string;
  scope: "global" | "agent";
  /** An omitted agent scope ID requires the verified caller's own script at execution. */
  scopeId?: string;
}

export interface TrustedBuiltinEntry extends ExtensionCatalogEntry {
  builtin: {
    name: BuiltinExtensionName;
    required: boolean;
    assets: Partial<Record<SeededAssetKind, Readonly<Record<string, BuiltinAssetMetadata>>>>;
    retired: readonly BuiltinRetiredAsset[];
    externalPrerequisites?: readonly BuiltinExternalPrerequisite[];
  };
}

export interface InstallPolicy {
  readonly enforceNamePrefix: boolean;
  readonly skillScope: "global" | "swarm";
  readonly preserveCollisions: boolean;
  readonly preserveRemoved: boolean;
  readonly embedScripts: boolean;
}

export const defaultPolicy: InstallPolicy = Object.freeze({
  enforceNamePrefix: true,
  skillScope: "global",
  preserveCollisions: false,
  preserveRemoved: false,
  embedScripts: true,
});
export const builtinPolicy: InstallPolicy = Object.freeze({
  enforceNamePrefix: false,
  skillScope: "swarm",
  preserveCollisions: true,
  preserveRemoved: true,
  embedScripts: false,
});

export interface InstallPolicyOptions {
  policy?: InstallPolicy;
  builtinEntry?: TrustedBuiltinEntry;
  selectedKinds?: readonly SeededAssetKind[];
  dialect?: string;
  env?: NodeJS.ProcessEnv;
  /** The caller verified its completion marker, active version and effective digest. */
  completedBuiltin?: boolean;
}

export function isBuiltinPolicy(options: InstallPolicyOptions): boolean {
  return options.policy === builtinPolicy;
}

/** Unrecognized policy objects never relax the ordinary install rules. */
export function installPolicy(options: InstallPolicyOptions): InstallPolicy {
  return isBuiltinPolicy(options) ? builtinPolicy : defaultPolicy;
}

export function assertBuiltinEntry(entry: TrustedBuiltinEntry): void {
  if (
    !isBuiltinExtensionName(entry.builtin.name) ||
    entry.builtin.name !== entry.manifest.name ||
    entry.manifest.runtime !== "api" ||
    entry.manifest.assets.hooks ||
    entry.manifest.assets.agentProfiles?.length
  )
    throw new Error("The built-in catalog identity is invalid");
}

export function selectedBuiltinKinds(options: InstallPolicyOptions): SeededAssetKind[] {
  const env = options.env ?? process.env;
  const enabled = {
    script: isSeedScriptsEnabled(env),
    workflow: isSeedWorkflowsEnabled(env),
    schedule: isSeedSchedulesEnabled(env),
    skill: isSeedSkillsEnabled(env),
  };
  return SEEDED_ASSET_KINDS.filter((kind) =>
    options.selectedKinds ? options.selectedKinds.includes(kind) : enabled[kind],
  );
}

/** Return the full snapshot. Kind filtering changes the write plan, not this snapshot. */
export function effectiveBuiltinBundle(
  entry: TrustedBuiltinEntry,
  options: InstallPolicyOptions = {},
): { manifest: ExtensionManifest; files: Record<string, string> } {
  assertBuiltinEntry(entry);
  const files = { ...entry.files };
  const paths = [
    ...(entry.manifest.assets.skills ?? []).map(({ dir }) => `${dir}/SKILL.md`),
    ...(entry.manifest.assets.schedules ?? []).flatMap(({ task }) => (task ? [task] : [])),
  ];
  for (const path of paths) {
    if (files[path] !== undefined)
      files[path] = renderDialectSections(files[path], options.dialect ?? "sqlite");
  }
  return { manifest: entry.manifest, files };
}

export function builtinPolicyInputs(
  entry: TrustedBuiltinEntry,
  options: InstallPolicyOptions = {},
) {
  const { manifest, files } = effectiveBuiltinBundle(entry, options);
  const { version: _releaseLabel, ...content } = manifest;
  return {
    manifest: content,
    files,
    builtin: entry.builtin,
    policy: builtinPolicy,
    dialect: options.dialect ?? "sqlite",
    selectedKinds: selectedBuiltinKinds(options),
    automationsEnabled: isSeedAutomationsEnabled(options.env),
  };
}

export function builtinContentHash(
  entry: TrustedBuiltinEntry,
  options: InstallPolicyOptions = {},
): string {
  return sha256(canonicalBundleJson(builtinPolicyInputs(entry, options)));
}

export function builtinAssetMetadata(
  options: InstallPolicyOptions,
  kind: SeededAssetKind,
  name: string,
): BuiltinAssetMetadata {
  return options.builtinEntry?.builtin.assets[kind]?.[name] ?? {};
}

export function builtinInitialEnabled(
  options: InstallPolicyOptions,
  kind: SeededAssetKind,
  name: string,
  requires: readonly AutomationIntegrationId[] = [],
  requiredParams: readonly string[] = [],
): boolean {
  const metadata = builtinAssetMetadata(options, kind, name);
  if (kind === "skill") return metadata.initialEnabled !== false;
  if (kind === "script") return false;
  return resolveSeededEnabled({
    requires,
    requiredParams,
    autoEnableCandidate: metadata.autoEnableCandidate === true,
    templateRecommendsEnabled: metadata.templateRecommendsEnabled !== false,
    env: options.env,
  });
}
