import { principalScriptRefusal } from "../../extensions/principal";
import { startSpan, withSpan } from "../../otel";
import type { RunScriptOutput } from "../../scripts-runtime/loader";
import type { ScriptRecord } from "../../types";
import type { ScriptRunProvenance } from "../../utils/request-auth-context";
import {
  getScriptApiConnectionDescriptors,
  getScriptMcpConnectionDescriptors,
} from "../script-connections";
import { buildScriptCredentialBindingsWithFailures } from "../script-credential-broker";
import { restoreScratchScriptLastUsedIfUnchanged, touchScratchScriptLastUsed } from "./db";
import { runScriptWithRunCredential } from "./run-credential";

export function getSavedScriptOwnerAgentId(script: ScriptRecord): string | null {
  return script.scopeId ?? script.createdByAgentId;
}

/**
 * Run a saved script with the selected agent's credential and connection bindings.
 * `signal` covers the whole call: an abort during credential setup means the
 * script never starts, and an abort during execution kills it.
 */
export async function runSavedScriptAsAgent(
  args: {
    script: ScriptRecord;
    input: unknown;
    agentId: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    /** Stamped on the run's token, so rows the script creates point back at it. */
    provenance?: ScriptRunProvenance;
  },
  deps: { buildCredentials?: typeof buildScriptCredentialBindingsWithFailures } = {},
) {
  // Every caller runs the script as an identity that is not the extension: a gate, an app sync
  // or action, a card action. An extension's script never runs here.
  const refusal = await principalScriptRefusal(args.script);
  if (refusal) throw new Error(refusal);
  // Touch before executing (not just after) so a scratch script that's already
  // stale when a run starts can't be reaped by the retention sweep while the
  // run — which may take up to the runtime's wall-clock ceiling — is in flight.
  const runStartTouch = args.script.isScratch
    ? await touchScratchScriptLastUsed(args.script.id)
    : null;

  const buildCredentials = deps.buildCredentials ?? buildScriptCredentialBindingsWithFailures;
  // Per-phase spans (no-ops when OTel is off) split the run prelude into
  // credential build, connection descriptors and the script run itself.
  const credentials = await withSpan("script.credentials", () =>
    buildCredentials({ agentId: args.agentId }),
  );
  const descriptorSpan = startSpan("script.descriptors");
  const apiConnections = await getScriptApiConnectionDescriptors({ agentId: args.agentId });
  const mcpConnections = await getScriptMcpConnectionDescriptors({ agentId: args.agentId });
  descriptorSpan.end();
  const output: RunScriptOutput = args.signal?.aborted
    ? {
        result: undefined,
        stdout: "",
        stderr: "aborted before execution started",
        truncated: { stdout: false, stderr: false },
        durationMs: 0,
        exitCode: 1,
        error: "killed",
      }
    : await runScriptWithRunCredential(
        {
          source: args.script.source,
          args: args.input,
          fsMode: args.script.fsMode,
          executor: args.script.executor,
          agentId: args.agentId,
          egressSecrets: credentials.egressSecrets,
          failedBindings: credentials.failedBindings,
          userConfig: credentials.userConfig,
          agentFs: credentials.agentFs,
          apiConnections,
          mcpConnections,
          ...(args.timeoutMs ? { timeoutMs: args.timeoutMs } : {}),
          ...(args.signal ? { signal: args.signal } : {}),
        },
        args.provenance,
      );
  if (output.exitCode === 0 && !output.error && !output.runtimeError) {
    await touchScratchScriptLastUsed(args.script.id);
  } else if (runStartTouch) {
    // The run-start touch didn't pan out — restore the pre-run timestamp so a
    // failed invocation doesn't buy the script another retention window, as
    // long as no concurrent run has touched it since.
    await restoreScratchScriptLastUsedIfUnchanged(
      args.script.id,
      args.script.updatedAt,
      runStartTouch,
    );
  }
  return output;
}
