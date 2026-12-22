import { getAgentById } from "../be/db/agents";
import { getWorkflowRunPrincipalRow } from "../be/db/workflow-runs";
import { restrictedAssetOwner } from "../extensions/principal";
import type { Workflow } from "../types";

export type WorkflowRunPrincipal =
  | { ok: true; agentId?: string }
  | { ok: false; error: string }
  /**
   * A workflow that a principal-mode extension's package manages (src/extensions/principal.ts):
   * its script nodes run as that extension and the version active when the run started. `ok`
   * is not `true`, so a reader from before this shape refuses the stored row instead of running
   * the nodes with no identity.
   */
  | { ok: "extension"; extensionId: string; version: number };

/**
 * The agent a run's `swarm-script` and `sub-workflow` nodes act as: the
 * workflow's creator, else the agent the server stamped on the run. Any agent
 * can edit a workflow, so the creator's identity holds only while the last
 * edit came from the creator, a lead, or a person (no agent).
 *
 * Pass the workflow exactly as the run pins it: the decision is stored on the
 * run row, so a later edit or re-save of the live row cannot change it.
 */
export async function decideWorkflowRunPrincipal(
  workflow: Workflow | null,
  triggeredByAgentId: string | null | undefined,
  triggeredByExtension?: { extensionId: string; version: number },
): Promise<WorkflowRunPrincipal> {
  // A principal-mode extension's workflow runs as that extension, never as an agent, the
  // operator key or the caller that triggered the run. An unedited built-in workflow has no such
  // owner: it follows the creator rules below, as a seeded one.
  const owner = workflow ? await restrictedAssetOwner("workflow", workflow) : null;
  // An extension starts only its own workflow, as its active version: a workflow that left its
  // package, or a version that is no longer active, after the check gets no run.
  if (
    triggeredByExtension &&
    (owner?.extensionId !== triggeredByExtension.extensionId ||
      owner.record.activeVersion !== triggeredByExtension.version)
  ) {
    return {
      ok: false,
      error:
        "the workflow no longer belongs to the active version of the extension that started it",
    };
  }
  if (owner) {
    return { ok: "extension", extensionId: owner.extensionId, version: owner.record.activeVersion };
  }
  const creator = workflow?.createdByAgentId;
  if (!creator) return { ok: true, agentId: triggeredByAgentId ?? undefined };
  const editor = workflow.updatedByAgentId;
  if (!editor || editor === creator || (await getAgentById(editor))?.isLead) {
    return { ok: true, agentId: creator };
  }
  return {
    ok: false,
    error:
      `workflow "${workflow.name}" was last edited by agent ${editor}, not by its creator ${creator}, when this run started. ` +
      "Its swarm-script and sub-workflow nodes run as the creator, so they stay blocked until the creator or a lead saves the workflow and a new run starts.",
  };
}

/** An extension's start that the engine refuses before it creates a run. */
export class ExtensionStartRefusedError extends Error {
  constructor(
    message: string,
    readonly code: "forbidden" | "needs_setup" = "forbidden",
  ) {
    super(message);
    this.name = "ExtensionStartRefusedError";
  }
}

/**
 * The principal stored when the run pinned its definition. A run from before
 * migration 367 has none and decides from the live row, as it did before.
 */
export async function resolveWorkflowRunPrincipal(
  liveWorkflow: Workflow | null,
  runId: string,
): Promise<WorkflowRunPrincipal> {
  const row = await getWorkflowRunPrincipalRow(runId);
  if (!row?.principal) return decideWorkflowRunPrincipal(liveWorkflow, row?.triggeredByAgentId);
  try {
    const stored = JSON.parse(row.principal) as WorkflowRunPrincipal;
    if (
      stored.ok === true ||
      (stored.ok === false && typeof stored.error === "string") ||
      (stored.ok === "extension" &&
        typeof stored.extensionId === "string" &&
        typeof stored.version === "number")
    ) {
      return stored;
    }
  } catch {}
  return { ok: false, error: "the run's stored principal is unreadable" };
}
