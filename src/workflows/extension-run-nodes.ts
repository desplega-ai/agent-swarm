import { claimsExtensionActor } from "@desplega/extensions/runtime-operations";
import { getWorkflowRunPrincipalRow } from "../be/db/workflow-runs";
import { extensionServerRefInputMessage, serverRefInputKeys } from "./input";

/**
 * The nodes that a run an extension started or retried may execute (its `triggeredByAgentId` is
 * the extension's actor ID, which only the principal path writes). Each stays inside the rights
 * of the extension:
 * - `swarm-script` runs a script of its own package as the extension (src/extensions/managed-run.ts).
 * - `property-match` and `code-match` (QuickJS, no host access) only route on the run context.
 * - `foreach` only repeats its body, which BaseExecutor.run checks as a node of its own.
 * - `wait` in time mode only waits. In event mode it would hand the run another event's data.
 * Every other node (agent-task, notify, raw-llm, system-one-*, script, vcs, validate,
 * human-in-the-loop, sub-workflow) acts with rights that a hook on untrusted events must not
 * reach at its own rate. A run that a person, a schedule or a webhook starts runs every node.
 */
export const EXTENSION_RUN_NODE_TYPES: ReadonlySet<string> = new Set([
  "swarm-script",
  "property-match",
  "code-match",
  "foreach",
]);

function allowedInExtensionRun(type: string, config: unknown): boolean {
  if (EXTENSION_RUN_NODE_TYPES.has(type)) return true;
  return type === "wait" && (config as { mode?: unknown } | undefined)?.mode === "time";
}

const refusal = (types: readonly string[]) =>
  `a run that an extension starts cannot run ${types.map((type) => `"${type}"`).join(", ")} nodes, only swarm-script, property-match, code-match, foreach and time-mode wait nodes`;

/** The refusal of one node in run `runId`, or null when the node may run. */
export async function extensionRunNodeRefusal(
  type: string,
  config: unknown,
  runId: string | undefined,
): Promise<string | null> {
  if (!runId || allowedInExtensionRun(type, config)) return null;
  const row = await getWorkflowRunPrincipalRow(runId);
  return claimsExtensionActor(row?.triggeredByAgentId) ? refusal([type]) : null;
}

type DefinitionNode = {
  type: string;
  config?: Record<string, unknown>;
  validation?: { executor?: string; config?: unknown } | null;
};

/** The refusal of a definition before an extension starts it, or null when every node may run. */
export function extensionRunDefinitionRefusal(definition: {
  nodes: readonly DefinitionNode[];
}): string | null {
  const refused = new Set<string>();
  for (const node of definition.nodes) {
    const runs: [string, unknown][] = [[node.type, node.config]];
    const body = node.config?.body as DefinitionNode | undefined;
    if (node.type === "foreach" && body) runs.push([body.type, body.config]);
    if (node.validation) {
      runs.push([node.validation.executor || "validate", node.validation.config]);
    }
    for (const [type, config] of runs) if (!allowedInExtensionRun(type, config)) refused.add(type);
  }
  return refused.size > 0 ? refusal([...refused].sort()) : null;
}

/**
 * The refusal of a workflow before an extension starts or retries a run of it: a node outside
 * EXTENSION_RUN_NODE_TYPES, or input that the server would resolve with its own authority (the
 * engine refuses that input at start too). Null when the run may start.
 */
export function extensionStartRefusal(workflow: {
  definition: { nodes: readonly DefinitionNode[] };
  input?: Record<string, unknown> | null;
  params?: Record<string, unknown> | null;
}): string | null {
  const refKeys = serverRefInputKeys(workflow.input, workflow.params);
  if (refKeys.length > 0) return extensionServerRefInputMessage(refKeys);
  return extensionRunDefinitionRefusal(workflow.definition);
}
