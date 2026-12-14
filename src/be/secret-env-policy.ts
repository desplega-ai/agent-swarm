import { openAICompatibleProviders } from "@desplega/model-catalog";
import type { SecretEnv } from "../types";
import { isEnvExportRestrictedKey } from "../utils/config-env-export";
import { CREDENTIAL_POOL_VARS, PROVIDER_CREDENTIAL_VARS } from "../utils/credentials";
import { userMayReadSecrets } from "./rbac-roles";
import { getStorage } from "./storage";
import {
  invalidConfigKeyError,
  isApiProcessControlEnvKey,
  isHiddenFromConfigReads,
  isReservedConfigKey,
} from "./swarm-config-guard";

/**
 * Rules for per-task secret injection (`secretEnv`), kept apart from the
 * resolver (`src/be/task-secret-env.ts`) so `createTaskExtended` can import
 * them without a cycle through the config reads.
 */

/** A `secretEnv` the caller may not create. `status` is the HTTP status to answer with. */
export class TaskSecretEnvError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 = 400,
  ) {
    super(message);
    this.name = "TaskSecretEnvError";
  }
}

/**
 * Env names the harness reads its own credentials from. A binding must not
 * override them: the credential pool, the per-harness vars and the registry
 * providers' alias names (the runner copies an alias into the canonical var).
 */
const CREDENTIAL_ENV_NAMES: ReadonlySet<string> = new Set(
  [
    ...CREDENTIAL_POOL_VARS,
    ...Object.values(PROVIDER_CREDENTIAL_VARS).flat(),
    ...openAICompatibleProviders().flatMap((provider) => provider.aliasEnvVars),
  ].map((name) => name.toUpperCase()),
);

/** Why `envName` cannot be a binding target, or null when it can. */
export function secretEnvNameError(envName: string): string | null {
  if (isReservedConfigKey(envName)) {
    return `secretEnv name "${envName}" is reserved and cannot be set per task`;
  }
  if (CREDENTIAL_ENV_NAMES.has(envName.toUpperCase())) {
    return `secretEnv name "${envName}" is a harness credential variable and cannot be set per task`;
  }
  if (isApiProcessControlEnvKey(envName)) {
    return `secretEnv name "${envName}" changes how a process starts and cannot be set per task`;
  }
  return null;
}

/**
 * Why `configKey` cannot be the source of a binding, or null when it can. These
 * keys are never handed to a worker's env (server-side secrets) or never read
 * through the generic config API.
 */
export function secretEnvConfigKeyError(configKey: string): string | null {
  const invalid = invalidConfigKeyError(configKey);
  if (invalid) return invalid;
  if (
    isReservedConfigKey(configKey) ||
    isEnvExportRestrictedKey(configKey) ||
    isHiddenFromConfigReads(configKey)
  ) {
    return `secretEnv config key "${configKey}" cannot be injected into a task`;
  }
  return null;
}

/** Every structural problem of a `secretEnv` map (names and keys), empty when it is fine. */
export function secretEnvBindingErrors(secretEnv: SecretEnv): string[] {
  const errors: string[] = [];
  for (const [envName, configKey] of Object.entries(secretEnv)) {
    const nameError = secretEnvNameError(envName);
    if (nameError) errors.push(nameError);
    const keyError = secretEnvConfigKeyError(configKey);
    if (keyError) errors.push(keyError);
  }
  return errors;
}

/**
 * THE rule for who may have a secret injected into a task: the task's
 * requester must be a user the swarm knows and must hold `config.read.secrets`
 * (the user branch of `requestSecretReadScope`, so every user passes while RBAC
 * is off). This is the only place that decides it: creation, the secret-env
 * fetch and the workflow dispatch all call it, so a narrower rule is one edit.
 */
export async function requesterMayReadSecrets(userId: string): Promise<boolean> {
  if (!(await getStorage().repos.users.findUserById(userId))) return false;
  return userMayReadSecrets(userId);
}

/**
 * Refuses an explicit `secretEnv` at task creation: a bad name or key, no
 * requester, or a requester who may not read secrets. Call sites check the
 * caller on top (see `agentMaySetServerRefInput`, `requestSecretReadScope`).
 */
export async function assertSecretEnvAllowed(
  secretEnv: SecretEnv,
  requestedByUserId: string | undefined,
): Promise<void> {
  const errors = secretEnvBindingErrors(secretEnv);
  if (errors.length > 0) throw new TaskSecretEnvError(errors.join("; "), 400);
  if (!requestedByUserId) {
    throw new TaskSecretEnvError(
      "secretEnv needs a requester: the task has no requestedByUserId, so no secret is injected",
      403,
    );
  }
  if (!(await requesterMayReadSecrets(requestedByUserId))) {
    throw new TaskSecretEnvError(
      "secretEnv refused: the task requester may not read secrets (config.read.secrets)",
      403,
    );
  }
}
