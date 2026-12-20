import {
  createConcurrencyGate,
  EXTENSION_CONCURRENT_SCRIPT_RUNS,
} from "@desplega/extensions/runtime-operations";
import { recordInlineScriptRun } from "@/be/db";
import { getWorkflowRunSummary } from "@/be/db/workflow-runs";
import { getScript } from "@/be/scripts/db";
import { runScriptAsExtensionWithRunCredential } from "@/be/scripts/run-credential";
import { getStorage } from "@/be/storage";
import { ownScriptBinding } from "@/extensions/managed-run";
import { extensionActorId, principalAssetOwner } from "@/extensions/principal";
import type { ExtensionPrincipal } from "@/rbac/types";
import { getCurrentRunProvenance } from "@/utils/request-auth-context";
import { scrubObjectWithSweep, scrubSecrets } from "@/utils/secret-scrubber";
import { resolveWorkflowRunPrincipal } from "@/workflows/run-principal";
import { scriptsApiToolResult } from "./script-common";
import { type SwarmToolResult, toolErr } from "./utils";

/**
 * The scope of a principal-mode extension in the workflow and script tools: the assets that its
 * own package manages (`extension_assets` state `managed`). A run of such a workflow or script
 * acts as the extension, never as an agent, the Lead or the operator key (src/extensions/
 * principal.ts). The refusal is the same whether the asset exists or not.
 */

export function outOfScope(kind: string, id: string): SwarmToolResult {
  return toolErr(`Forbidden: ${kind} "${id}" is not one that this extension manages.`, {
    data: { code: "forbidden" },
  });
}

/** True when the extension's package manages the live workflow or script. */
export async function extensionManages(
  extension: ExtensionPrincipal,
  kind: "workflow" | "script",
  assetId: string,
): Promise<boolean> {
  return (await principalAssetOwner(kind, assetId))?.extensionId === extension.extensionId;
}

/** The IDs of the workflows that the extension's package manages. */
export async function managedWorkflowIds(extension: ExtensionPrincipal): Promise<Set<string>> {
  const rows = await getStorage().repos.extensions.listAssets(extension.extensionId);
  return new Set(
    rows.filter((row) => row.kind === "workflow" && row.state === "managed").map((r) => r.assetId),
  );
}

/**
 * A run of a workflow that the extension manages, which acts as that extension. With
 * `sameVersion`, only a run that its running version started: a retry after an upgrade would
 * otherwise run the steps of an older version.
 */
export async function extensionOwnsRun(
  extension: ExtensionPrincipal,
  runId: string,
  sameVersion = false,
): Promise<boolean> {
  const run = await getWorkflowRunSummary(runId);
  if (!run || !(await extensionManages(extension, "workflow", run.workflowId))) return false;
  const principal = await resolveWorkflowRunPrincipal(null, runId);
  return (
    principal.ok === "extension" &&
    principal.extensionId === extension.extensionId &&
    (!sameVersion || principal.version === extension.version)
  );
}

const ownScriptRuns = createConcurrencyGate();

type ScriptRunArgs = {
  name?: string;
  source?: string;
  object?: unknown;
  args?: unknown;
  scope?: string;
  fsMode?: string;
  executor?: string | null;
  idempotencyKey?: string;
};

/**
 * `script-run` for an extension: only a script of its own package, by name, unchanged since
 * install, and only from a hook (a run never starts another run, so runs never nest). The run
 * acts as the extension with the grants of its active version, and records it as the actor.
 */
export async function runOwnScript(
  extension: ExtensionPrincipal,
  input: ScriptRunArgs,
  successDetails: (data: unknown) => string | undefined,
): Promise<SwarmToolResult> {
  const refused = Object.entries({
    source: input.source,
    object: input.object,
    executor: input.executor ?? undefined,
    idempotencyKey: input.idempotencyKey,
    scope: input.scope === "global" ? undefined : input.scope,
    fsMode: input.fsMode === "none" ? undefined : input.fsMode,
  }).filter(([, value]) => value !== undefined);
  if (!input.name || refused.length > 0 || getCurrentRunProvenance()) {
    return toolErr(
      "Forbidden: an extension runs only a global script of its own package, by name, from a hook" +
        (refused.length > 0 ? `, without ${refused.map(([field]) => field).join(", ")}.` : "."),
      { data: { code: "forbidden" } },
    );
  }
  const script = await getScript({ name: input.name, scope: "global" });
  if (!script) return outOfScope("script", input.name);
  let verified: Awaited<ReturnType<typeof ownScriptBinding>>;
  try {
    verified = await ownScriptBinding(extension.extensionId, script);
  } catch (error) {
    return toolErr(`Forbidden: ${error instanceof Error ? error.message : String(error)}`, {
      data: { code: "forbidden" },
    });
  }
  // Only the source the check verified runs: a write in between stored another version.
  if (verified.scriptContentHash !== script.contentHash) {
    return toolErr(`script "${script.name}" changed while the run started. Run it again.`);
  }

  // Each run is a process: a hook that does not wait for its runs cannot pile them up.
  const release = ownScriptRuns.enter(extension.extensionId);
  if (!release) {
    return toolErr(
      `Too many runs: an extension may have at most ${EXTENSION_CONCURRENT_SCRIPT_RUNS} script-run runs in progress. Wait for a run to end.`,
      { data: { code: "too_many_runs" } },
    );
  }
  const runId = crypto.randomUUID();
  const startedAt = new Date().toISOString();
  const output = await runScriptAsExtensionWithRunCredential(
    { source: script.source, args: input.args, fsMode: "none", executor: script.executor },
    verified.binding,
    { sourceScriptRunId: runId },
    "inline",
  ).finally(release);
  const ok = output.exitCode === 0 && !output.error && !output.runtimeError;
  // Observability only: a failed write never changes the answer.
  await recordInlineScriptRun({
    id: runId,
    agentId: extensionActorId(verified.binding),
    scriptName: script.name,
    source: `// Run of '${script.name}' v${script.version} (global, contentHash ${script.contentHash}) by its extension.\n`,
    args: scrubObjectWithSweep(input.args ?? null),
    status: ok ? "completed" : "failed",
    output: scrubObjectWithSweep(output.result),
    error: ok ? undefined : scrubSecrets(output.error || output.stderr || "script failed"),
    startedAt,
    finishedAt: new Date().toISOString(),
  }).catch(() => {});
  const body = scrubObjectWithSweep({
    runId,
    result: output.result,
    truncated: output.truncated,
    durationMs: output.durationMs,
    stdout: output.stdout,
    stderr: output.stderr,
    exitCode: output.exitCode,
    error: output.error,
    runtimeError: output.runtimeError,
  });
  return scriptsApiToolResult(
    body,
    { ok: true, status: 200 },
    { successMessage: () => "Script run completed.", successDetails },
  );
}
