/**
 * Operator switches for the built-in catalog.
 *
 * `SEED_SCRIPTS_ENABLED`, `SEED_SKILLS_ENABLED`, `SEED_WORKFLOWS_ENABLED` and
 * `SEED_SCHEDULES_ENABLED` decide whether the installer writes each asset kind.
 * Each one defaults to on. Storage provisioning has no switch here and always runs.
 *
 * `SEED_AUTOMATIONS_ENABLED` decides only whether a new workflow or schedule
 * starts enabled. The installer inventories the automation either way.
 *
 * Always read the environment at call time. A `swarm_config` reload must take effect.
 */
import type { AutomationIntegrationId } from "./schemas";

/**
 * Keep this consistent with parseEnvFlag(raw, true) in src/utils/env-flag.ts. Only a trimmed,
 * case-insensitive "false" or "0" turns a kind off. Absent, empty and
 * unrecognized values keep it on.
 */
function isSeedKindEnabled(key: string, env: NodeJS.ProcessEnv): boolean {
  const raw = env[key]?.trim().toLowerCase();
  return raw !== "false" && raw !== "0";
}

export function isSeedScriptsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return isSeedKindEnabled("SEED_SCRIPTS_ENABLED", env);
}

export function isSeedSkillsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return isSeedKindEnabled("SEED_SKILLS_ENABLED", env);
}

export function isSeedWorkflowsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return isSeedKindEnabled("SEED_WORKFLOWS_ENABLED", env);
}

export function isSeedSchedulesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return isSeedKindEnabled("SEED_SCHEDULES_ENABLED", env);
}

/*
 * Initial enablement of built-in workflows and schedules. All four gates must pass:
 *
 * 1. The operator permits automation through `SEED_AUTOMATIONS_ENABLED`.
 * 2. The template requires no integrations or parameters.
 * 3. The template explicitly declares `autoEnableCandidate: true`.
 * 4. The template payload does not declare `enabled: false`.
 *
 * A failed gate leaves the new asset disabled. Updates preserve operator settings.
 */

const SEED_AUTOMATIONS_ENABLED_ENV = "SEED_AUTOMATIONS_ENABLED";

// Flip this to change the shipped default for every install path (Helm,
// docker-compose, bare `bun run start:http`) in one place. The Helm chart's
// `config.seedAutomationsEnabled` default should track this value.
const SEED_AUTOMATIONS_ENABLED_DEFAULT = true;

/**
 * Gate 1: is the operator switch on? Unset or empty falls back to the shipped default.
 * Otherwise only "true" (any case) or exactly "1" passes. This parse differs from the
 * seed kind switches on purpose: it does not trim, and unrecognized values fail.
 */
export function isSeedAutomationsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[SEED_AUTOMATIONS_ENABLED_ENV];
  if (raw === undefined || raw === "") return SEED_AUTOMATIONS_ENABLED_DEFAULT;
  return raw.toLowerCase() === "true" || raw === "1";
}

/** Gate 2: no required integration and no required param/placeholder. */
export function isZeroConfigAutomation(
  requires: readonly AutomationIntegrationId[],
  requiredParams: readonly string[],
): boolean {
  return requires.length === 0 && requiredParams.length === 0;
}

/** Combine all four gates into the initial `enabled` value for a built-in asset. */
export function resolveSeededEnabled(params: {
  requires: readonly AutomationIntegrationId[];
  requiredParams: readonly string[];
  autoEnableCandidate: boolean;
  templateRecommendsEnabled: boolean;
  env?: NodeJS.ProcessEnv;
}): boolean {
  return (
    isSeedAutomationsEnabled(params.env) &&
    isZeroConfigAutomation(params.requires, params.requiredParams) &&
    params.autoEnableCandidate &&
    params.templateRecommendsEnabled
  );
}
