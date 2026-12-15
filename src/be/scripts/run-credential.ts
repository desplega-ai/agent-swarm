import { acquireExtensionCredential, type ExtensionIdentity } from "../../extensions/identity";
import { getDeploymentScriptExecutorName } from "../../scripts-runtime/executors/registry";
import { type RunScriptInput, type RunScriptOutput, runScript } from "../../scripts-runtime/loader";
import { recordScriptRun, type ScriptRunTrigger } from "../../telemetry-activity";
import {
  SCRIPT_RUN_TOKEN_TTL_MS,
  type ScriptRunProvenance,
} from "../../utils/request-auth-context";
import { getAgentById, isExtensionAgent, isRetiredExtensionAgent } from "../db/agents";
import { insertExtensionRun } from "../extensions/db";
import { getStorage } from "../storage";
import {
  mintScriptRunToken,
  mintUserScriptRunToken,
  revokeSessionToken,
  revokeUserScriptRunToken,
} from "../users";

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

type ScriptCredentialOptions = { requireAgent?: boolean; validate?: () => Promise<void> };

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
  options: ScriptCredentialOptions = {},
): Promise<ScriptApiCredential> {
  const acquire = async (): Promise<ScriptApiCredential> => {
    await options.validate?.();
    const agent = await getAgentById(agentId);
    if (await isRetiredExtensionAgent(agentId, agent))
      throw new Error("Legacy extension credentials are retired");
    if (options.requireAgent && (!agent || isExtensionAgent(agent)))
      throw new Error(
        "The automation has no verified worker caller. Execution cannot use an operator credential.",
      );
    if (!agent) return { apiKey: undefined, release: async () => {} };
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
  };
  // Serializable credential creation prevents caller deletion between validation and token creation.
  return options.requireAgent || options.validate ? getStorage().transaction(acquire) : acquire();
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
  options: ScriptCredentialOptions = {},
): Promise<RunScriptOutput> {
  const credential = await acquireScriptApiCredential(
    input.agentId,
    provenance,
    SCRIPT_RUN_TOKEN_TTL_MS,
    options,
  );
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
  options: Pick<ScriptCredentialOptions, "validate"> = {},
): Promise<RunScriptOutput> {
  const acquire = async () => {
    await options.validate?.();
    return mintUserScriptRunToken(userId, userScriptRunTokenTtlMs());
  };
  const token = await (options.validate ? getStorage().transaction(acquire) : acquire());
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

/** Run as an installation, with no inherited worker credentials or deployment bindings. */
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
  identity: ExtensionIdentity,
  provenance: ScriptRunProvenance = {},
  trigger: ScriptRunTrigger = "other",
): Promise<RunScriptOutput> {
  const credential = await acquireExtensionCredential(identity, provenance);
  let success = false;
  try {
    const output = await countedRun(trigger, input.executor, () =>
      runScript({
        ...input,
        apiKey: credential.apiKey,
        dbDialect: scriptDbDialect(),
        agentId: "",
        egressSecrets: [],
        failedBindings: [],
        userConfig: {},
        apiConnections: [],
        mcpConnections: [],
      }),
    );
    success = output.exitCode === 0 && !output.error && !output.runtimeError;
    return output;
  } finally {
    await credential.release();
    await insertExtensionRun({
      ...identity,
      event: `script.${trigger}`,
      action: success ? "continue" : "error",
      subject: provenance.sourceStepId ?? provenance.sourceScriptRunId ?? null,
    });
  }
}
