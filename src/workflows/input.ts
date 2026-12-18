import { renderAutomationTokens } from "../be/automation-preflight";
import { getAgentById, getSwarmConfigs } from "../be/db";
import { requesterMayReadSecrets } from "../be/secret-env-policy";
import { can } from "../rbac/can";
import type { WorkflowDefinition } from "../types";
import { isSensitiveKey } from "../utils/secret-scrubber";
import type { WorkflowRunPrincipal } from "./run-principal";

/**
 * Resolve workflow input values.
 *
 * Patterns:
 *   - `${ENV_VAR}` -> process.env[ENV_VAR]
 *   - `secret.NAME` -> look up in DB config store (global scope, isSecret=true)
 *   - literal string -> pass through
 */
export async function resolveInputs(
  input: Record<string, string>,
): Promise<Record<string, string>> {
  const resolved: Record<string, string> = {};

  for (const [key, value] of Object.entries(input)) {
    resolved[key] = await resolveInputValue(value);
  }

  return resolved;
}

/**
 * The `${ENV_VAR}` names a workflow may read, from `WORKFLOW_INPUT_ENV_ALLOWLIST`
 * (comma-separated, blanks ignored). Null means the variable is unset and imposes no
 * restriction. An explicitly empty list allows no names. Read on every call, so a config
 * reload applies at once.
 */
export function workflowInputEnvAllowlist(): Set<string> | null {
  const raw = process.env.WORKFLOW_INPUT_ENV_ALLOWLIST;
  if (raw === undefined) return null;
  const names = raw
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name.length > 0);
  return new Set(names);
}

/**
 * Resolve a single input value, supporting `${ENV_VAR}` and `secret.NAME`
 * references. A plain string is returned unchanged. Throws if a referenced
 * env var or swarm secret cannot be found, or if `WORKFLOW_INPUT_ENV_ALLOWLIST`
 * is set and does not list the env var. This is the only place `${ENV_VAR}` is
 * resolved: workflow input (`resolveInputs`) and webhook HMAC secrets both come here.
 */
export async function resolveInputValue(value: string): Promise<string> {
  // Env var reference: ${MY_VAR}
  const envMatch = /^\$\{(.+)\}$/.exec(value);
  if (envMatch?.[1]) {
    const envName = envMatch[1];
    const allowed = workflowInputEnvAllowlist();
    // Checked before the read, so a name outside the list never touches process.env.
    if (allowed && !allowed.has(envName)) {
      throw new Error(`Environment variable "${envName}" is not in WORKFLOW_INPUT_ENV_ALLOWLIST`);
    }
    const envValue = process.env[envName];
    if (envValue === undefined) {
      throw new Error(`Environment variable "${envName}" is not set`);
    }
    return envValue;
  }

  // Secret reference: secret.NAME
  if (value.startsWith("secret.")) {
    const secretName = value.slice("secret.".length);
    const configs = await getSwarmConfigs({ scope: "global", key: secretName });
    const secretConfig = configs.find((c) => c.isSecret);
    if (!secretConfig) {
      throw new Error(`Secret "${secretName}" not found in config store`);
    }
    return secretConfig.value;
  }

  // Literal
  return value;
}

/**
 * Input keys whose value `resolveInputValue` reads with the API server's own
 * authority: `${ENV_VAR}` (server process env) or `secret.NAME` (global secrets).
 * Writers may store these only with `config.read.secrets`. The run renders
 * `params` into input before resolving it, so a key counts when its stored or
 * its param-rendered value is a ref.
 */
export function serverRefInputKeys(
  input: Record<string, unknown> | null | undefined,
  params?: Record<string, unknown> | null,
): string[] {
  if (!input) return [];
  const rendered = params ? renderAutomationTokens(input, params) : input;
  const isRef = (v: unknown) =>
    typeof v === "string" && (/^\$\{(.+)\}$/.test(v) || v.startsWith("secret."));
  return Object.keys(input).filter((k) => isRef(input[k]) || isRef(rendered[k]));
}

export function serverRefInputDeniedMessage(keys: string[]): string {
  return `Input ${keys.map((k) => `"${k}"`).join(", ")} references an env var or swarm secret (\${VAR} / secret.NAME); setting it requires config.read.secrets.`;
}

/** Whether an agent may store `${ENV_VAR}` / `secret.NAME` workflow input (same gate as get-config). */
export async function agentMaySetServerRefInput(agentId: string): Promise<boolean> {
  const agent = await getAgentById(agentId);
  return can({
    principal: { kind: "agent", agentId, isLead: agent?.isLead ?? false },
    verb: "config.read.secrets",
    resource: { kind: "none" },
    source: "mcp",
  }).allow;
}

/**
 * The `agent-task` nodes of a definition that bind per-task secrets
 * (`config.secretEnv`, a non-empty map), as `<node id>` or, for a foreach
 * body, `<node id> (body)`. Writers may store these only with
 * `config.read.secrets`, the same right as `${VAR}` / `secret.NAME` input: a
 * workflow write that carries a binding needs it even if the binding is
 * unchanged. Checks the stored shape; a templated config still counts when it
 * names the map.
 */
export function secretEnvRefKeys(definition: WorkflowDefinition | null | undefined): string[] {
  if (!definition) return [];
  const binds = (config: unknown): boolean => {
    if (typeof config !== "object" || config === null) return false;
    const map = (config as Record<string, unknown>).secretEnv;
    if (typeof map === "string") return map.trim().length > 0;
    return typeof map === "object" && map !== null && Object.keys(map).length > 0;
  };
  const refs: string[] = [];
  for (const node of definition.nodes) {
    if (node.type === "agent-task" && binds(node.config)) refs.push(node.id);
    if (node.type === "foreach") {
      const body = node.config.body;
      if (typeof body === "object" && body !== null) {
        const { type, config } = body as { type?: unknown; config?: unknown };
        if (type === "agent-task" && binds(config)) refs.push(`${node.id} (body)`);
      }
    }
  }
  return refs;
}

export function secretEnvDeniedMessage(nodes: string[]): string {
  return `Node ${nodes.map((n) => `"${n}"`).join(", ")} binds per-task secrets (config.secretEnv); setting it requires config.read.secrets.`;
}

/**
 * Why an `agent-task` dispatch with `secretEnv` must not run, or null when it
 * may: both the task's requester and the run principal (the agent the run acts
 * as) must be able to read secrets. A principal with no agent, a human-authored
 * workflow that no agent started, cannot be shown to read them and is refused.
 */
export async function secretEnvDispatchError(args: {
  requestedByUserId: string | undefined;
  principal: WorkflowRunPrincipal;
}): Promise<string | null> {
  const { requestedByUserId, principal } = args;
  if (!principal.ok) return `secretEnv refused: ${principal.error}`;
  if (!requestedByUserId) {
    return "secretEnv refused: the run has no requester, so no secret is injected";
  }
  if (!(await requesterMayReadSecrets(requestedByUserId))) {
    return "secretEnv refused: the run's requester may not read secrets (config.read.secrets)";
  }
  if (!principal.agentId) {
    return "secretEnv refused: no agent runs this workflow, so its right to read secrets cannot be checked";
  }
  if (!(await agentMaySetServerRefInput(principal.agentId))) {
    return `secretEnv refused: agent ${principal.agentId} may not read secrets (config.read.secrets)`;
  }
  return null;
}

/**
 * Marker placed in persisted step inputs in place of a secret value.
 * Kept short and stable so future readers (logs, debug tools) can grep for it.
 */
export const REDACTED_SECRET_VALUE = "***REDACTED***";

/**
 * Determine which keys of a workflow's `input` map carry a secret value once
 * resolved. A key is treated as a secret iff it references either:
 *   - `secret.NAME` — always sensitive (DB-stored swarm secrets).
 *   - `${ENV_VAR}` where ENV_VAR's name matches the secret-scrubber sensitive
 *     heuristic (`*_TOKEN`, `*_KEY`, `*_SECRET`, etc., or an explicit
 *     `SENSITIVE_KEY_EXACT` entry).
 *
 * Pure function — does NOT resolve values. Safe to call during recovery
 * without DB lookups.
 */
export function getSecretInputKeys(input: Record<string, string> | undefined): Set<string> {
  const keys = new Set<string>();
  if (!input) return keys;
  for (const [key, value] of Object.entries(input)) {
    if (typeof value !== "string") continue;
    if (value.startsWith("secret.")) {
      keys.add(key);
      continue;
    }
    const envMatch = /^\$\{(.+)\}$/.exec(value);
    if (envMatch?.[1] && isSensitiveKey(envMatch[1])) {
      keys.add(key);
    }
  }
  return keys;
}

/**
 * Return a shallow clone of `ctx` suitable for persistence to
 * `workflow_run_steps.input`, with `ctx.input[k]` replaced by
 * `REDACTED_SECRET_VALUE` for every k in `secretKeys`.
 *
 * The live `ctx` is not mutated — executors continue to see real values.
 * Only the persisted record is redacted, eliminating the leak surface that
 * `get-workflow-run` and any other reader of `workflow_run_steps` exposes.
 *
 * Empty secretKeys → returns `ctx` unchanged (no allocation).
 */
export function redactSecretsForStorage(
  ctx: Record<string, unknown>,
  secretKeys: Set<string>,
): Record<string, unknown> {
  if (secretKeys.size === 0) return ctx;
  const inputBlock = ctx.input;
  if (!inputBlock || typeof inputBlock !== "object") return ctx;
  const redactedInput: Record<string, unknown> = { ...(inputBlock as Record<string, unknown>) };
  let touched = false;
  for (const key of secretKeys) {
    if (key in redactedInput) {
      redactedInput[key] = REDACTED_SECRET_VALUE;
      touched = true;
    }
  }
  if (!touched) return ctx;
  return { ...ctx, input: redactedInput };
}
