import {
  claimsExtensionActor,
  EXTENSION_RUN_FOREACH_ITEMS,
} from "@desplega/extensions/runtime-operations";
import { getWorkflowRunPrincipalRow } from "../be/db/workflow-runs";
import {
  extensionScriptRunStarts,
  TOO_MANY_EXTENSION_SCRIPT_RUNS,
} from "../extensions/extension-task";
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

/** The installation that started each recent run, or null. A run's starter never changes. */
const runStarters = new Map<string, string | null>();
const RUN_STARTERS_KEPT = 1_000;

/**
 * The installation that started or retried run `runId` (its `triggeredByAgentId`), or null. A
 * value that claims an extension but does not parse counts as a starter too (fail closed).
 */
export async function extensionStarterOf(runId: string): Promise<string | null> {
  const known = runStarters.get(runId);
  if (known !== undefined) return known;
  const row = await getWorkflowRunPrincipalRow(runId);
  const actor = row?.triggeredByAgentId;
  const starter =
    actor?.match(/^extension:(.+)@\d+$/)?.[1] ?? (claimsExtensionActor(actor) ? actor! : null);
  if (!row) return starter;
  if (runStarters.size >= RUN_STARTERS_KEPT) runStarters.delete(runStarters.keys().next().value!);
  runStarters.set(runId, starter);
  return starter;
}

/**
 * The error of one refused executor call in run `runId`, or null when it may run. In a run that an
 * extension started: a node outside EXTENSION_RUN_NODE_TYPES, a `foreach` of more than
 * EXTENSION_RUN_FOREACH_ITEMS items, or a `swarm-script` node past the script runs per minute of
 * the extension (it takes one). A run of a person, a schedule or a webhook is never refused here.
 */
export async function extensionRunNodeRefusal(
  type: string,
  config: unknown,
  runId: string | undefined,
): Promise<string | null> {
  const limited = type === "swarm-script" || type === "foreach";
  if (!runId || (!limited && allowedInExtensionRun(type, config))) return null;
  const extensionId = await extensionStarterOf(runId);
  if (!extensionId) return null;
  if (!allowedInExtensionRun(type, config)) return `Forbidden: ${refusal([type])}.`;
  const items = (config as { over?: unknown[] } | undefined)?.over?.length ?? 0;
  if (type === "foreach" && items > EXTENSION_RUN_FOREACH_ITEMS) {
    return `Forbidden: a run that an extension starts may run a foreach of at most ${EXTENSION_RUN_FOREACH_ITEMS} items, not ${items}.`;
  }
  if (type === "swarm-script" && !extensionScriptRunStarts.take(extensionId)) {
    return TOO_MANY_EXTENSION_SCRIPT_RUNS;
  }
  return null;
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
