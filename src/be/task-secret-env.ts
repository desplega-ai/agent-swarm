import type { AgentTask, SwarmConfigScope } from "../types";
import { createLogEntry, getResolvedConfig } from "./db";
import { vcsRepoId } from "./model-profile-check";
import { requesterMayReadSecrets, secretEnvBindingErrors } from "./secret-env-policy";
import { registerStoredSecret } from "./secret-registry";
import { isHiddenFromConfigReads } from "./swarm-config-guard";

/**
 * Per-task secret injection, the fetch side: the assigned worker asks for the
 * values of a task's `secretEnv` once the task is `in_progress`, and puts them
 * in that task's env only. Everything here fails closed: a missing key, an
 * empty value, a requester that lost the right to read secrets or a stale
 * claim refuses the whole fetch, and the worker fails the task. There is no
 * fallback to the global env.
 *
 * The audit trail is `agent_log` (`task_secret_env_resolved` /
 * `task_secret_env_denied`): env names, config keys, the requester and the
 * worker, never a value.
 */

export type SecretEnvDenyReason =
  | "not_assigned_worker"
  | "task_not_in_progress"
  | "stale_claim"
  | "no_secret_env"
  | "invalid_binding"
  | "no_requester"
  | "requester_cannot_read_secrets"
  | "config_key_unavailable"
  | "config_value_empty";

export type ResolvedSecretBinding = { envName: string; configKey: string; scope: SwarmConfigScope };

export type SecretEnvOutcome =
  | { ok: true; env: Record<string, string>; bindings: ResolvedSecretBinding[] }
  | { ok: false; status: 403 | 404 | 409 | 422; reason: SecretEnvDenyReason; message: string };

function deny(
  status: 403 | 404 | 409 | 422,
  reason: SecretEnvDenyReason,
  message: string,
): SecretEnvOutcome {
  return { ok: false, status, reason, message };
}

/**
 * Checks a fetch and, when every check passes, reads the values. `claimEpoch`
 * is the epoch the worker was started under; a newer claim means another
 * worker owns the task now.
 */
export async function resolveTaskSecretEnv(
  task: AgentTask,
  workerAgentId: string,
  claimEpoch?: number,
): Promise<SecretEnvOutcome> {
  if (task.agentId !== workerAgentId) {
    return deny(
      403,
      "not_assigned_worker",
      "Only the agent assigned to the task may fetch its secrets",
    );
  }
  if (task.status !== "in_progress") {
    return deny(409, "task_not_in_progress", `The task is ${task.status}, not in_progress`);
  }
  if (claimEpoch !== undefined && task.claimEpoch !== claimEpoch) {
    return deny(409, "stale_claim", "The task was claimed again; this worker no longer owns it");
  }
  const bindings = task.secretEnv ? Object.entries(task.secretEnv) : [];
  if (!task.secretEnv || bindings.length === 0) {
    return deny(404, "no_secret_env", "The task binds no secrets");
  }
  const invalid = secretEnvBindingErrors(task.secretEnv);
  if (invalid.length > 0) return deny(422, "invalid_binding", invalid.join("; "));

  if (!task.requestedByUserId) {
    return deny(403, "no_requester", "The task has no requester, so no secret is injected");
  }
  if (!(await requesterMayReadSecrets(task.requestedByUserId))) {
    return deny(
      403,
      "requester_cannot_read_secrets",
      "The task requester may not read secrets (config.read.secrets)",
    );
  }

  // Repo over agent over global, as the worker's own config overlay resolves it.
  const repoId = (await vcsRepoId(task.vcsRepo)) ?? undefined;
  const rows = new Map(
    (await getResolvedConfig(workerAgentId, repoId, { includeRepoSecrets: true })).map((row) => [
      row.key,
      row,
    ]),
  );
  const env: Record<string, string> = {};
  const resolved: ResolvedSecretBinding[] = [];
  for (const [envName, configKey] of bindings) {
    const row = rows.get(configKey);
    if (!row || isHiddenFromConfigReads(configKey)) {
      return deny(
        422,
        "config_key_unavailable",
        `Config key "${configKey}" is not set for this task`,
      );
    }
    if (row.value.trim().length === 0) {
      return deny(422, "config_value_empty", `Config key "${configKey}" has an empty value`);
    }
    env[envName] = row.value;
    resolved.push({ envName, configKey, scope: row.scope });
  }
  return { ok: true, env, bindings: resolved };
}

/**
 * Records a granted fetch. Throws when the row cannot be written: the caller
 * must not hand out values it could not account for.
 */
export async function auditSecretEnvResolved(
  task: AgentTask,
  workerAgentId: string,
  bindings: ResolvedSecretBinding[],
  claimEpoch: number | undefined,
): Promise<void> {
  await createLogEntry({
    eventType: "task_secret_env_resolved",
    agentId: workerAgentId,
    taskId: task.id,
    metadata: {
      requestedByUserId: task.requestedByUserId,
      claimEpoch: claimEpoch ?? task.claimEpoch,
      bindings,
    },
  });
}

/** Records a refused fetch. Best effort: a refusal must still reach the worker if the log is down. */
export async function auditSecretEnvDenied(
  task: AgentTask,
  callerAgentId: string,
  reason: SecretEnvDenyReason,
): Promise<void> {
  try {
    await createLogEntry({
      eventType: "task_secret_env_denied",
      agentId: callerAgentId,
      taskId: task.id,
      metadata: {
        reason,
        requestedByUserId: task.requestedByUserId,
        assignedAgentId: task.agentId,
        envNames: Object.keys(task.secretEnv ?? {}),
        configKeys: Object.values(task.secretEnv ?? {}),
      },
    });
  } catch (error) {
    console.error(
      `[task-secret-env] could not record a denied fetch for task ${task.id.slice(0, 8)}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** Registers the values with the API process's scrubber so no log or error echoes them. */
export function registerSecretEnvValues(env: Record<string, string>): void {
  for (const [envName, value] of Object.entries(env)) registerStoredSecret(value, envName);
}
