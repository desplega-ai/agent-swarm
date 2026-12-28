import { readFileSync } from "node:fs";
import { getWorkflow, getWorkflowVersions } from "../be/db";
import { getWorkflowRunSummary } from "../be/db/workflow-runs";
import { isEnvFlagEnabled } from "../utils/env-flag";
import {
  BUN_NO_ORPHANS_FLAG,
  resolveSandboxIdentity,
  type SandboxIdentity,
} from "../utils/sandboxed-process";

const SETTING = "WORKFLOW_SCRIPT_DROP_PRIVILEGES";

/** CAP_CHOWN, CAP_KILL, CAP_SETGID and CAP_SETUID, as bits of `CapEff`. */
const SWITCH_USER_CAPABILITIES = 0b1110_0001n;

/** False for a root API whose container dropped a capability that switching users needs. */
export function canSwitchUser(
  readStatus: () => string = () => readFileSync("/proc/self/status", "utf8"),
): boolean {
  let effective: string | undefined;
  try {
    effective = /^CapEff:\s*([0-9a-f]+)$/m.exec(readStatus())?.[1];
  } catch {
    // Without /proc, the switch itself reports what is wrong.
  }
  if (effective === undefined) return true;
  return (BigInt(`0x${effective}`) & SWITCH_USER_CAPABILITIES) === SWITCH_USER_CAPABILITIES;
}

let warnedApiUser = false;

/**
 * The user of a workflow `script` node. Without `runAs` it is the user of the API.
 *
 * Nodes use the same reduced identity as other scripts, unless `WORKFLOW_SCRIPT_DROP_PRIVILEGES`
 * is false. When the API cannot switch users, only an explicit `true` refuses the nodes of agents;
 * with the variable unset they run as the API user. Deployment env only: the key is reserved in
 * src/be/swarm-config-guard.ts, so no config row can set it.
 */
export function resolveWorkflowScriptIdentity(
  resolveIdentity: () => SandboxIdentity | undefined = resolveSandboxIdentity,
  canSwitch: () => boolean = canSwitchUser,
): { runAs?: SandboxIdentity; refuseAgents: boolean } {
  if (!isEnvFlagEnabled(SETTING, true)) return { refuseAgents: false };
  const runAs = resolveIdentity();
  if (isEnvFlagEnabled(SETTING, false)) return { runAs, refuseAgents: !runAs };
  if (runAs && canSwitch()) return { runAs, refuseAgents: false };
  if (!warnedApiUser) {
    warnedApiUser = true;
    console.warn(
      `[workflows] script nodes run as the user of the API: this process cannot switch users (it needs root with setpriv and the CHOWN, KILL, SETGID and SETUID capabilities). Set ${SETTING}=false to keep this without the warning, or true to refuse script nodes of workflows that an agent created or last changed.`,
    );
  }
  return { refuseAgents: false };
}

/** The step error when the API cannot switch the user of an agent's `script` node. */
export const WORKFLOW_SCRIPT_IDENTITY_UNAVAILABLE =
  "This script node did not start. The server runs workflow scripts as a separate user (WORKFLOW_SCRIPT_DROP_PRIVILEGES), but this API process cannot switch users: it needs to run as root with setpriv installed. " +
  "This applies to workflows that an agent created or last changed. Use a swarm-script node, or ask the operator to change the API deployment.";

/**
 * True when an agent created the run's workflow or last changed it. A run keeps the definition it
 * started with, so the edit in force at its start counts too, not only the latest one. A run or
 * workflow that is gone has no known author and counts as an agent's.
 */
export async function isAgentAuthoredRun(runId: string): Promise<boolean> {
  const run = await getWorkflowRunSummary(runId);
  const workflow = run && (await getWorkflow(run.workflowId));
  if (!run || !workflow) return true;
  if (workflow.createdByAgentId || workflow.updatedByAgentId) return true;

  // Newest first. SQLite stores version times in whole seconds, so compare whole seconds and keep
  // every edit from the second the run started.
  const startedAt = Math.floor(Date.parse(run.startedAt) / 1000) * 1000;
  const versions = await getWorkflowVersions(workflow.id);
  const inForce = versions.findIndex((version) => Date.parse(version.createdAt) < startedAt);
  const edits = inForce === -1 ? versions : versions.slice(0, inForce + 1);
  return edits.some((version) => Boolean(version.changedByAgentId));
}

/**
 * Enters `$0` as the reduced user, then runs the command. The explicit `env -u` drops the
 * variables that `cd` exports, so the script sees the same environment as without `cwd`.
 */
const ENTER_CWD = `if ! { cd -- "$0" && [ -r . ]; } 2>/dev/null; then
  printf '%s\\n' "The script user cannot read the working directory \\"$0\\", or it does not exist. Set cwd to a folder that every user can read, or remove cwd." >&2
  exit 126
fi
exec env -u PWD -u OLDPWD "$@"`;

/** `command`, started inside `cwd` by the user that runs the script instead of by the API. */
export function enterCwdCommand(cwd: string, command: readonly string[]): string[] {
  const [runtime = "", ...rest] = command;
  // buildSandboxedCommand adds this flag only when bun is the outer command.
  const inner = runtime === "bun" ? [runtime, BUN_NO_ORPHANS_FLAG, ...rest] : command;
  return ["sh", "-c", ENTER_CWD, cwd, ...inner];
}
