import { createConcurrencyGate, scriptTimeLeftMs } from "@desplega/extensions/runtime-operations";
import { type ExtensionRunBinding, mintExtensionCredential } from "../../extensions/principal";
import { getDeploymentScriptExecutorName } from "../../scripts-runtime/executors/registry";
import { type RunScriptInput, type RunScriptOutput, runScript } from "../../scripts-runtime/loader";
import { AGENT_FS_API_KEY_CONFIG } from "../../scripts-runtime/script-fs";
import { recordScriptRun, type ScriptRunTrigger } from "../../telemetry-activity";
import { getApiKey } from "../../utils/api-key";
import type { ScriptRunProvenance } from "../../utils/request-auth-context";
import { getAgentById } from "../db";
import { getExtensionById } from "../extensions/db";
import { getScriptApiConnectionDescriptors } from "../script-connections";
import { buildScriptCredentialBindingsWithFailures } from "../script-credential-broker";
import { getStorage } from "../storage";
import {
  mintScriptRunToken,
  mintUserScriptRunToken,
  revokeSessionToken,
  revokeUserScriptRunToken,
} from "../users";

/**
 * Backstop lifetime of a script run's api credential. The run revokes its
 * token the moment it ends (see `runScriptWithRunCredential`); this bounds a
 * token whose run died without releasing. Comfortably above the 5m maximum
 * script wall clock.
 */
const SCRIPT_RUN_TOKEN_TTL_MS = 15 * 60 * 1000;

/**
 * Lifetime of a user MCP run's token. `SCRIPT_RUN_USER_TOKEN_TTL_MS` is a test
 * seam (the e2e suite sets it so a run can watch its own token expire); it can
 * only shorten the backstop, never extend it.
 */
function userScriptRunTokenTtlMs(): number {
  const override = Number(process.env.SCRIPT_RUN_USER_TOKEN_TTL_MS);
  return override > 0 && override < SCRIPT_RUN_TOKEN_TTL_MS ? override : SCRIPT_RUN_TOKEN_TTL_MS;
}

export type ScriptApiCredential = {
  /**
   * The bearer the script's `ctx.swarm` SDK calls present to the api, or
   * `undefined` to let `runScript` fall back to the swarm API key.
   */
  apiKey: string | undefined;
  /** Revoke the per-run token, if one was minted. Safe to call more than once. */
  release: () => Promise<void>;
};

/**
 * Resolve the api credential a script run acts as. When the run has a real
 * executing agent, mint a short-lived token bound to it so `ctx.swarm` calls
 * are scoped to that agent at the api, instead of carrying the swarm API key
 * (the operator). System runs with no real agent (scheduler and workflow runs
 * pass sentinel ids like "schedule"/"workflow") keep the operator key, their
 * existing behavior. The caller must `release()` when the run ends.
 */
export async function acquireScriptApiCredential(
  agentId: string,
  provenance: ScriptRunProvenance = {},
  ttlMs = SCRIPT_RUN_TOKEN_TTL_MS,
): Promise<ScriptApiCredential> {
  if (!(await getAgentById(agentId))) {
    return { apiKey: undefined, release: async () => {} };
  }
  const token = await mintScriptRunToken(agentId, ttlMs, provenance);
  let released = false;
  return {
    apiKey: token.plaintext,
    release: async () => {
      if (released) return;
      released = true;
      await revokeSessionToken(token.tokenId);
    },
  };
}

/** Run `run` and count it in the hourly `org.activity` rollup, thrown errors as failed. */
async function countedRun(
  trigger: ScriptRunTrigger,
  executor: string | null | undefined,
  run: () => Promise<RunScriptOutput>,
): Promise<RunScriptOutput> {
  const startedAt = Date.now();
  let status: "completed" | "failed" | "timeout" = "failed";
  try {
    const output = await run();
    if (output.exitCode === 0 && !output.error && !output.runtimeError) status = "completed";
    else if (output.error === "timeout") status = "timeout";
    return output;
  } finally {
    recordScriptRun({
      trigger,
      executor: executor ?? getDeploymentScriptExecutorName(),
      status,
      durationMs: Date.now() - startedAt,
    });
  }
}

/** `ctx.db.dialect` of a run: the active storage engine's `db_query` dialect. */
function scriptDbDialect(): RunScriptInput["dbDialect"] {
  return getStorage().capabilities.dbQueryDialect;
}

/**
 * Run a script with a per-run credential bound to its executing agent, and
 * revoke that credential when the run ends: on success, a thrown error, a
 * timeout or an abort. Every api-side script-run caller goes through here.
 * The mint and revoke stay on the api side because `src/scripts-runtime/` is
 * a no-DB zone (`scripts/check-db-boundary.sh`); `runScript` only receives the
 * bearer.
 */
export async function runScriptWithRunCredential(
  input: Omit<RunScriptInput, "apiKey" | "dbDialect">,
  provenance: ScriptRunProvenance = {},
  trigger: ScriptRunTrigger = "other",
): Promise<RunScriptOutput> {
  const credential = await acquireScriptApiCredential(input.agentId, provenance);
  try {
    return await countedRun(trigger, input.executor, () =>
      runScript({ ...input, apiKey: credential.apiKey, dbDialect: scriptDbDialect() }),
    );
  } finally {
    await credential.release();
  }
}

/**
 * Run a script for a user, with no executing agent: its `ctx.swarm` calls
 * present a short-lived token bound to `userId`, so the api applies that
 * user's permissions, and the run gets no agent's credentials, connections or
 * deployment egress secrets. The token is revoked when the run ends.
 */
export async function runScriptAsUserWithRunCredential(
  input: Omit<
    RunScriptInput,
    | "apiKey"
    | "dbDialect"
    | "agentId"
    | "egressSecrets"
    | "failedBindings"
    | "userConfig"
    | "apiConnections"
    | "mcpConnections"
    | "agentFs"
  >,
  userId: string,
): Promise<RunScriptOutput> {
  const token = await mintUserScriptRunToken(userId, userScriptRunTokenTtlMs());
  try {
    return await countedRun("inline", input.executor, () =>
      runScript({
        ...input,
        apiKey: token.plaintext,
        dbDialect: scriptDbDialect(),
        // Empty: the SDK then sends no X-Agent-ID, which the api refuses on a user token.
        agentId: "",
        // Explicit empties: omitted, the loader falls back to deployment-wide bindings.
        egressSecrets: [],
        failedBindings: [],
        userConfig: {},
        apiConnections: [],
        mcpConnections: [],
      }),
    );
  } finally {
    await revokeUserScriptRunToken(token.tokenId);
  }
}

/**
 * The script runs in progress per principal-mode installation, in this process. Every run that
 * acts as an extension passes through it: `script-run` from a hook, a workflow node, a schedule.
 */
const extensionScriptRuns = createConcurrencyGate();

/** Keys that a script of an extension never gets, also after the move from legacy mode. */
const isWithheld = (key: string, value: string) =>
  key.toUpperCase() === AGENT_FS_API_KEY_CONFIG || opensSwarmApi(value);

/** The bearers of the swarm API other than its key: a user, an agent or an extension token. */
const SWARM_TOKEN = /(?:aswt|aseph|aseext)_[A-Za-z0-9]{20,}/;

/**
 * True for a value that opens the swarm API as somebody else. The reserved names of the swarm API
 * key never resolve for a script; this also refuses a copy that is stored under another name.
 */
function opensSwarmApi(value: string): boolean {
  const apiKey = getApiKey();
  return (apiKey !== "" && value.includes(apiKey)) || SWARM_TOKEN.test(value);
}

/**
 * What the scripts of an extension may use besides `ctx.swarm`. An installation that moved from
 * legacy to principal mode keeps what its scripts had as its `ext:` agent: the config, credential
 * bindings and HTTP connections in the scope of that agent. `extensions.agentId` marks it: only
 * the enable of a legacy installation writes it, and a new installation has none, so its scripts
 * get nothing.
 *
 * MCP and SQL connections call back to the API with an agent identity, which the run does not
 * have, so they are left out. So is agent-fs, with its key. An error here fails the run: it
 * never starts without the credentials.
 */
async function extensionScriptCredentials(
  extensionId: string,
): Promise<
  Required<
    Pick<RunScriptInput, "egressSecrets" | "failedBindings" | "userConfig" | "apiConnections">
  >
> {
  const extension = await getExtensionById(extensionId);
  const agentId = extension?.identityMode === "principal" ? extension.agentId : null;
  // Explicit empties: omitted, the loader falls back to deployment-wide bindings.
  if (!agentId)
    return { egressSecrets: [], failedBindings: [], userConfig: {}, apiConnections: [] };
  const credentials = await buildScriptCredentialBindingsWithFailures({ agentId });
  const connections = await getScriptApiConnectionDescriptors({ agentId });
  return {
    egressSecrets: credentials.egressSecrets.filter(
      (entry) => !isWithheld(entry.configKey, entry.value),
    ),
    failedBindings: credentials.failedBindings,
    userConfig: Object.fromEntries(
      Object.entries(credentials.userConfig).filter(
        ([key, entry]) => !isWithheld(key, entry.value),
      ),
    ),
    apiConnections: connections.filter((connection) => connection.kind !== "sql"),
  };
}

/**
 * Run a script as a principal-mode extension (src/extensions/principal.ts), for a schedule or a
 * workflow that the extension's package manages. Its `ctx.swarm` calls present a credential
 * bound to the installation and version, which the api accepts only on `/api/mcp-bridge`, where
 * the extension's runtime grants decide each call. The run gets no agent and no operator key. It gets
 * credentials and connections only when the installation moved from legacy mode
 * (`extensionScriptCredentials`). The credential carries `provenance`
 * like an agent's run token, so the rows its calls create point back at the schedule's script
 * run or the workflow step. The credential is released when the run ends.
 *
 * At most EXTENSION_CONCURRENT_SCRIPT_RUNS runs of one installation are in progress at once. The
 * next run waits up to `slot.waitMs` for a slot (`input.signal` ends the wait), then throws
 * TooManyScriptRunsError. The wait comes before the credential exists, and a run that waited
 * keeps only the rest of its `timeoutMs`. `slot.onSlot` runs in the slot before the script, with
 * the time the run waited: when it throws, the slot is freed and the script does not run.
 */
export async function runScriptAsExtensionWithRunCredential(
  input: Omit<
    RunScriptInput,
    | "apiKey"
    | "dbDialect"
    | "agentId"
    | "egressSecrets"
    | "failedBindings"
    | "userConfig"
    | "apiConnections"
    | "mcpConnections"
    | "agentFs"
  >,
  binding: ExtensionRunBinding,
  provenance: ScriptRunProvenance,
  trigger: ScriptRunTrigger,
  slot: { waitMs?: number; onSlot?: (waitedMs: number) => Promise<void> } = {},
): Promise<RunScriptOutput> {
  return extensionScriptRuns.run(
    binding.extensionId,
    async (waitedMs) => {
      await slot.onSlot?.(waitedMs);
      const credentials = await extensionScriptCredentials(binding.extensionId);
      const credential = await mintExtensionCredential(binding, provenance);
      try {
        return await countedRun(trigger, input.executor, () =>
          runScript({
            ...input,
            timeoutMs:
              waitedMs > 0 && input.timeoutMs
                ? scriptTimeLeftMs(input.timeoutMs, waitedMs)
                : input.timeoutMs,
            apiKey: credential.token,
            dbDialect: scriptDbDialect(),
            // Empty: the SDK then sends no X-Agent-ID.
            agentId: "",
            ...credentials,
            mcpConnections: [],
          }),
        );
      } finally {
        await credential.release();
      }
    },
    { waitMs: slot.waitMs, signal: input.signal },
  );
}
