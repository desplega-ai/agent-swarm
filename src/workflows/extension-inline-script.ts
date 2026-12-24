import { getWorkflowRunPrincipalRow } from "../be/db/workflow-runs";

/**
 * Inline `script` nodes in a workflow that acts as an extension (a principal-mode package
 * manages it). The node runs code from the definition as a subprocess of the API process: as the
 * server's OS user, with no extension identity, no grants and no run slot of the extension. A
 * package script in a `swarm-script` node runs as the extension instead. So install and
 * activation refuse the node (`preflightAssets` in src/be/extensions/assets.ts), and a run that
 * acts as the extension fails the step before it starts a process (executors/script.ts).
 */

type DefinitionNode = {
  id: string;
  type: string;
  config?: Record<string, unknown>;
  validation?: { executor?: string } | null;
};

/**
 * The IDs of the nodes that run an inline `script`: as the node itself, as its `foreach` body,
 * or as its validation executor. A body is never a `foreach` (foreach-body.ts), so one level is
 * the whole walk.
 */
export function inlineScriptNodeIds(definition: { nodes: readonly DefinitionNode[] }): string[] {
  return definition.nodes
    .filter((node) => {
      const body = node.type === "foreach" ? node.config?.body : undefined;
      return (
        node.type === "script" ||
        (body as { type?: unknown } | undefined)?.type === "script" ||
        node.validation?.executor === "script"
      );
    })
    .map((node) => node.id);
}

const FIX =
  "Move the code to a package script (assets.scripts) and run it from a swarm-script node.";

/** The install and activation diagnostic for one package workflow. */
export function inlineScriptDiagnostic(workflow: string, nodeIds: readonly string[]): string {
  const nodes = nodeIds.map((id) => `"${id}"`).join(", ");
  return `workflow ${workflow}: node ${nodes} runs an inline script, which a package that runs as its extension cannot run. ${FIX}`;
}

/** The step error of an inline script node in a run that acts as an extension. */
export const EXTENSION_INLINE_SCRIPT_REFUSED = `a workflow that runs as an extension cannot run an inline script node, so no process was started. ${FIX}`;

/**
 * True when the run acts as an extension, from its stored principal (decided at run start, see
 * run-principal.ts). One read of the run row. It fails closed: only a readable agent or person
 * principal keeps the old path. A run with no stored principal is from before migration 367,
 * long before principal mode, so it never acts as an extension.
 */
export async function runActsAsExtension(runId: string): Promise<boolean> {
  const row = await getWorkflowRunPrincipalRow(runId);
  if (!row?.principal) return false;
  try {
    const stored = JSON.parse(row.principal) as { ok?: unknown; error?: unknown };
    return !(stored.ok === true || (stored.ok === false && typeof stored.error === "string"));
  } catch {
    return true;
  }
}
