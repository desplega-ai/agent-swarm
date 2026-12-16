import { z } from "zod";
import { assertForkScript } from "../../be/assets/fork-dependencies";
import { getRunWorkflow } from "../../be/db/workflow-run-definitions";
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
  runScriptAsUserWithRunCredential,
  runScriptWithRunCredential,
} from "../../be/scripts/run-credential";
import {
  assertBuiltinScript,
  assertBuiltinUser,
  assertExtensionScript,
} from "../../extensions/identity";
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

    // Never `trigger.agentId`: trigger data is caller-supplied, so reading the
    // principal from it let any agent run a creator-less workflow's scripts as
    // the lead. The run row carries the server-stamped starting agent.
    const principal = await resolveWorkflowRunPrincipal({ id: meta.workflowId }, meta.runId);
    if (!principal.ok) return { status: "failed", error: `swarm-script: ${principal.error}` };
    const agentId = principal.agentId;
    const resolved = await resolveScriptSource(config, agentId);

    if (!resolved.ok) {
      return { status: "failed", error: resolved.error };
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

    if (principal.extension) await assertExtensionScript(principal.extension, resolved.script);
    const validateBuiltin = principal.builtin
      ? async () => {
          const workflow = await getRunWorkflow({ id: meta.runId, workflowId: meta.workflowId });
          if (!workflow) throw new Error("The built-in workflow is missing");
          if (principal.userId) await assertBuiltinUser(principal.userId);
          await assertBuiltinScript(
            principal.builtin!,
            workflow,
            resolved.script,
            principal.agentId,
            resolved.source,
          );
        }
      : undefined;
    await validateBuiltin?.();
    const fork = principal.fork;
    const validateFork = fork
      ? () =>
          assertForkScript(fork, resolved.script, {
            workflowId: meta.workflowId,
            nodeId: meta.nodeId,
            scope: config.scope,
          })
      : undefined;
    const forkCredentials = {
      requireAgent: !!agentId || !!fork || !!principal.builtin,
      validate: validateBuiltin ?? validateFork,
    };
    const extensionInput = {
      source: resolved.source,
      args: config.args,
      fsMode: "none" as const,
      executor: resolved.script.executor,
      timeoutMs: config.timeoutMs,
      signal: meta.signal,
    };
    let output: Awaited<ReturnType<typeof runScriptWithRunCredential>>;
    if (principal.extension) {
      output = await runScriptAsExtensionWithRunCredential(
        extensionInput,
        principal.extension,
        { sourceStepId: meta.stepId },
        "workflow_node",
      );
    } else if ((principal.builtin || principal.fork) && principal.userId) {
      output = await runScriptAsUserWithRunCredential(
        extensionInput,
        principal.userId,
        forkCredentials,
      );
    } else {
      const credentials = await buildScriptCredentialBindingsWithFailures({ agentId });
      output = await runScriptWithRunCredential(
        {
          ...extensionInput,
          agentId: agentId ?? "workflow",
          egressSecrets: credentials.egressSecrets,
          failedBindings: credentials.failedBindings,
          userConfig: credentials.userConfig,
          agentFs: credentials.agentFs,
          apiConnections: await getScriptApiConnectionDescriptors({ agentId }),
          mcpConnections: await getScriptMcpConnectionDescriptors({ agentId }),
        },
        { sourceStepId: meta.stepId },
        "workflow_node",
        forkCredentials,
      );
    }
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
