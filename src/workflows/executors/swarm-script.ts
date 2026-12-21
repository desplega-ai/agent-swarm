import { extensionScriptRunWaitMs } from "@desplega/extensions/runtime-operations";
import { z } from "zod";
import { getWorkflowRunOriginChain } from "../../be/db/workflow-runs";
import {
  getScriptApiConnectionDescriptors,
  getScriptMcpConnectionDescriptors,
} from "../../be/script-connections";
import { buildScriptCredentialBindingsWithFailures } from "../../be/script-credential-broker";
import {
  getScript,
  getScriptVersion,
  restoreScratchScriptLastUsedIfUnchanged,
  touchScratchScriptLastUsed,
} from "../../be/scripts/db";
import {
  runScriptAsExtensionWithRunCredential,
  runScriptWithRunCredential,
} from "../../be/scripts/run-credential";
import { type ExtensionRunBinding, principalScriptRefusal } from "../../extensions/principal";
import {
  DEFAULT_SCRIPT_RESOURCES,
  MAX_SCRIPT_WALL_CLOCK_MS,
  MIN_SCRIPT_WALL_CLOCK_MS,
} from "../../scripts-runtime/executors/types";
import type { ExecutorMeta } from "../../types";
import { findInterpolationTokens } from "../../utils/template";
import { resolveWorkflowRunPrincipal } from "../run-principal";
import { BaseExecutor, type ExecutorInput, type ExecutorResult } from "./base";

const SWARM_SCRIPT_DEFAULT_TIMEOUT_MS = DEFAULT_SCRIPT_RESOURCES.wallClockMs;
const SWARM_SCRIPT_MIN_TIMEOUT_MS = MIN_SCRIPT_WALL_CLOCK_MS;
const SWARM_SCRIPT_MAX_TIMEOUT_MS = MAX_SCRIPT_WALL_CLOCK_MS;

const SwarmScriptConfigSchema = z.object({
  scriptName: z.string().min(1),
  scope: z.enum(["global", "agent"]).optional(),
  pinHash: z.string().min(1).optional(),
  args: z.record(z.string(), z.unknown()).default({}),
  fsMode: z.enum(["none", "workspace-rw"]).default("none"),
  timeoutMs: z
    .number()
    .int()
    .min(SWARM_SCRIPT_MIN_TIMEOUT_MS)
    .max(SWARM_SCRIPT_MAX_TIMEOUT_MS)
    .default(SWARM_SCRIPT_DEFAULT_TIMEOUT_MS),
});

export const SwarmScriptOutputSchema = z.object({
  result: z.unknown().optional(),
  stdout: z.string(),
  stderr: z.string(),
  truncated: z.object({ stdout: z.boolean(), stderr: z.boolean() }),
  durationMs: z.number(),
  exitCode: z.number(),
  scriptName: z.string(),
  contentHash: z.string(),
  version: z.number(),
});

type SwarmScriptConfig = z.infer<typeof SwarmScriptConfigSchema>;
type SwarmScriptOutput = z.infer<typeof SwarmScriptOutputSchema>;

const WORKFLOW_INTERPOLATION_ROOTS = new Set(["trigger", "input", "workflow", "swarm", "run"]);

function findWorkflowSourceTokens(
  source: string,
  inputCtx: Readonly<Record<string, unknown>> | undefined,
): string[] {
  const roots = new Set([...WORKFLOW_INTERPOLATION_ROOTS, ...Object.keys(inputCtx ?? {})]);
  return findInterpolationTokens(source).filter((token) => {
    const root = token.split(".")[0];
    return root !== undefined && roots.has(root);
  });
}

export class SwarmScriptExecutor extends BaseExecutor<
  typeof SwarmScriptConfigSchema,
  typeof SwarmScriptOutputSchema
> {
  readonly type = "swarm-script";
  readonly mode = "instant" as const;
  readonly configSchema = SwarmScriptConfigSchema;
  readonly outputSchema = SwarmScriptOutputSchema;

  override async run(input: ExecutorInput): Promise<ExecutorResult<SwarmScriptOutput>> {
    // The interpolated name, before config validation or any check: an attempt
    // that fails before the lookup is still filed under the script it asked for.
    const name = input.config.scriptName;
    if (input.meta.scriptRun && typeof name === "string") input.meta.scriptRun.scriptName = name;
    return super.run(input);
  }

  /** A script node of an agent's or a person's workflow: as before step 6a. */
  private async runAsAgent(
    config: SwarmScriptConfig,
    source: string,
    executor: Parameters<typeof runScriptWithRunCredential>[0]["executor"],
    agentId: string | undefined,
    meta: ExecutorMeta,
  ) {
    const credentials = await buildScriptCredentialBindingsWithFailures({
      agentId: agentId ?? undefined,
    });
    return await runScriptWithRunCredential(
      {
        source,
        args: config.args,
        fsMode: "none",
        executor,
        agentId: agentId ?? "workflow",
        egressSecrets: credentials.egressSecrets,
        failedBindings: credentials.failedBindings,
        userConfig: credentials.userConfig,
        agentFs: credentials.agentFs,
        apiConnections: await getScriptApiConnectionDescriptors({ agentId: agentId ?? undefined }),
        mcpConnections: await getScriptMcpConnectionDescriptors({ agentId: agentId ?? undefined }),
        timeoutMs: config.timeoutMs,
        // The step watchdog aborts this when the node budget runs out, which
        // kills the script process: a step reported as timed out must not go
        // on to perform the script's side effects.
        signal: meta.signal,
      },
      // Rows the script creates through its token point back at this step, and
      // the row and task events its writes emit carry the run's origin chain.
      await runScriptProvenance(meta.stepId, meta.runId),
      "workflow_node",
    );
  }

  protected async execute(
    config: SwarmScriptConfig,
    _context: Readonly<Record<string, unknown>>,
    meta: ExecutorMeta,
  ): Promise<ExecutorResult<SwarmScriptOutput>> {
    if (config.fsMode === "workspace-rw") {
      return {
        status: "failed",
        error: "swarm-script: fsMode 'workspace-rw' is v2 only; use 'none' or omit",
      };
    }

    const workflow = await this.deps.db.getRunWorkflow({
      id: meta.runId,
      workflowId: meta.workflowId,
    });
    // Never `trigger.agentId`: trigger data is caller-supplied, so reading the
    // principal from it let any agent run a creator-less workflow's scripts as
    // the lead. The run row carries the server-stamped starting agent.
    const principal = await resolveWorkflowRunPrincipal(workflow, meta.runId);
    if (!principal.ok) return { status: "failed", error: `swarm-script: ${principal.error}` };
    const agentId = principal.ok === true ? principal.agentId : undefined;
    // An extension's workflow runs its own pristine package script as the extension, with its
    // runtime grants (src/extensions/managed-run.ts). It never borrows an agent or the key.
    let extension: ExtensionRunBinding | undefined;
    let verifiedContentHash: string | undefined;
    if (principal.ok === "extension") {
      if (!workflow || (config.scope ?? "global") !== "global") {
        return {
          status: "failed",
          error:
            "swarm-script: an extension's workflow runs only the global scripts of its package",
        };
      }
      try {
        // Lazy: the asset module behind it imports the scheduler, which imports the workflows.
        const { workflowScriptBinding } = await import("../../extensions/managed-run");
        const verified = await workflowScriptBinding(workflow, principal, config.scriptName);
        extension = verified.binding;
        verifiedContentHash = verified.scriptContentHash;
      } catch (err) {
        return {
          status: "failed",
          error: `swarm-script: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }
    const resolved = await resolveScriptSource(config, agentId);

    if (!resolved.ok) {
      return { status: "failed", error: resolved.error };
    }
    // Any other workflow (made or detached by a person) never runs an extension's script.
    // The hash is that of the source to run: a pinned version is not always the live one.
    const refusal = extension
      ? null
      : await principalScriptRefusal({ ...resolved.script, contentHash: resolved.contentHash });
    if (refusal) return { status: "failed", error: `swarm-script: ${refusal}` };
    // Only the source the check above verified runs as the extension: not a pinned older
    // version, and not a version that a write stored after the check.
    if (extension && resolved.contentHash !== verifiedContentHash) {
      return {
        status: "failed",
        error:
          "swarm-script: an extension's workflow runs only the current version of its package script",
      };
    }
    if (meta.scriptRun) {
      meta.scriptRun.scriptName = resolved.script.name;
      meta.scriptRun.source = resolved.source;
    }

    // Catalog source is never workflow-interpolated. Only reject tokens whose
    // root is a source available to this node (builtins or declared aliases);
    // other mustache syntax is literal script data.
    const sourceTokens = findWorkflowSourceTokens(resolved.source, meta.inputCtx);
    if (sourceTokens.length > 0) {
      const renderedTokens = [...new Set(sourceTokens)].map((token) => `{{${token}}}`).join(", ");
      return {
        status: "failed",
        error:
          `swarm-script body interpolation failed for node "${meta.nodeId}": unresolved token(s): ${renderedTokens}. ` +
          "Named script source is not workflow-interpolated; pass dynamic values through config.args and read them from args.",
      };
    }

    // Touch before executing so an already-stale scratch script isn't reaped
    // by the retention sweep while this run is still in flight.
    const runStartTouch = resolved.script.isScratch
      ? await touchScratchScriptLastUsed(resolved.script.id)
      : null;

    const output = extension
      ? await runScriptAsExtensionWithRunCredential(
          {
            source: resolved.source,
            args: config.args,
            fsMode: "none",
            executor: resolved.script.executor,
            timeoutMs: config.timeoutMs,
            signal: meta.signal,
          },
          extension,
          // As for an agent: rows the script creates point back at this step.
          await runScriptProvenance(meta.stepId, meta.runId),
          "workflow_node",
          {
            // A fan-out waits for a run slot of the extension, inside this step's budget. A
            // serial poller never waits.
            waitMs: meta.noRunSlotWait ? 0 : extensionScriptRunWaitMs(config.timeoutMs),
            onSlot: async (waitedMs) => {
              meta.runSlotWaitMs = waitedMs;
              await stopIfRunEnded(waitedMs, () => this.deps.db.getWorkflowRun(meta.runId));
            },
          },
        )
      : await this.runAsAgent(config, resolved.source, resolved.script.executor, agentId, meta);
    if (output.exitCode === 0 && !output.error && !output.runtimeError) {
      await touchScratchScriptLastUsed(resolved.script.id);
    } else if (resolved.script.isScratch && runStartTouch) {
      // Failed run — restore the pre-run timestamp so it doesn't buy the
      // script another retention window, unless a concurrent run already
      // touched it since.
      await restoreScratchScriptLastUsedIfUnchanged(
        resolved.script.id,
        resolved.script.updatedAt,
        runStartTouch,
      );
    }

    const workflowOutput = {
      result: output.result,
      stdout: output.stdout,
      stderr: output.stderr,
      truncated: output.truncated,
      durationMs: output.durationMs,
      exitCode: output.exitCode,
      scriptName: resolved.script.name,
      contentHash: resolved.contentHash,
      version: resolved.version,
    };

    if (output.exitCode !== 0 || output.error) {
      return {
        status: "failed",
        error:
          output.stderr ||
          `swarm-script: script exited with code ${output.exitCode}${
            output.error ? ` (${output.error})` : ""
          }`,
        output: workflowOutput,
      };
    }

    return {
      status: "success",
      output: workflowOutput,
      nextPort: "success",
    };
  }
}

async function resolveScriptSource(
  config: SwarmScriptConfig,
  agentId: string | undefined,
): Promise<
  | {
      ok: true;
      script: NonNullable<Awaited<ReturnType<typeof getScript>>>;
      source: string;
      contentHash: string;
      version: number;
    }
  | { ok: false; error: string }
> {
  if (config.scope === "agent" && !agentId) {
    return {
      ok: false,
      error:
        "swarm-script: agent-scoped scripts require the workflow to have createdByAgentId or the run to be started by an agent",
    };
  }

  const script =
    config.scope === "global"
      ? await getScript({ name: config.scriptName, scope: "global" })
      : config.scope === "agent"
        ? await getScript({ name: config.scriptName, scope: "agent", scopeId: agentId })
        : agentId
          ? ((await getScript({ name: config.scriptName, scope: "agent", scopeId: agentId })) ??
            (await getScript({ name: config.scriptName, scope: "global" })))
          : await getScript({ name: config.scriptName, scope: "global" });

  if (!script) {
    const scopeHint = config.scope ? ` in ${config.scope} scope` : "";
    return {
      ok: false,
      error: `swarm-script: script '${config.scriptName}' not found${scopeHint}`,
    };
  }

  if (!config.pinHash) {
    return {
      ok: true,
      script,
      source: script.source,
      contentHash: script.contentHash,
      version: script.version,
    };
  }

  const version = await getScriptVersion({ scriptId: script.id, contentHash: config.pinHash });
  if (!version) {
    return {
      ok: false,
      error: `swarm-script: pinHash '${config.pinHash}' not found for script '${config.scriptName}'`,
    };
  }

  return {
    ok: true,
    script,
    source: version.source,
    contentHash: version.contentHash,
    version: version.version,
  };
}

/**
 * After a wait for a run slot of the extension: throw, so the script does not start, when the
 * run ended meanwhile. A cancel during the wait does not reach the waiting step.
 */
export async function stopIfRunEnded(
  waitedMs: number,
  readRun: () => Promise<{ status: string } | null | undefined>,
): Promise<void> {
  if (waitedMs === 0) return;
  const run = await readRun();
  if (run && run.status !== "running" && run.status !== "waiting") {
    throw new Error(`swarm-script: the run is ${run.status}, so the script did not run`);
  }
}

/** A run started by a row or task event hands its origin chain to the script's token. */
async function runScriptProvenance(stepId: string, runId: string) {
  const originChain = await getWorkflowRunOriginChain(runId);
  return originChain.length > 0
    ? { sourceStepId: stepId, objectChain: originChain }
    : { sourceStepId: stepId };
}
