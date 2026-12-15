import { AsyncLocalStorage } from "node:async_hooks";
import { getAgentHeader, isExtensionAgent, isRetiredExtensionAgent } from "../be/db/agents";
import { getRunWorkflow } from "../be/db/workflow-run-definitions";
import { getWorkflowRunPrincipalRow } from "../be/db/workflow-runs";
import { getStorage } from "../be/storage";
import {
  type ExtensionIdentity,
  extensionAssetIdentity,
  resolveExtensionIdentity,
} from "../extensions/identity";
import type { Workflow } from "../types";

export type WorkflowRunPrincipal =
  | { ok: true; agentId?: string; extension?: ExtensionIdentity }
  | { ok: false; error: string; blocked?: true; pause?: true };

const stepPrincipal = new AsyncLocalStorage<{ runId: string; principal: WorkflowRunPrincipal }>();

/** Share one checked principal with the executors of this step. */
export function runWithWorkflowPrincipal<T>(
  runId: string,
  principal: WorkflowRunPrincipal,
  fn: () => T,
): T {
  return stepPrincipal.run({ runId, principal }, fn);
}

/** Executor calls outside an engine step carry no extension authority. */
export function currentWorkflowPrincipal(runId: string): WorkflowRunPrincipal | undefined {
  const scoped = stepPrincipal.getStore();
  return scoped?.runId === runId ? scoped.principal : undefined;
}

function paused(error: string): WorkflowRunPrincipal {
  return { ok: false, error: `Execution paused for caller review: ${error}`, pause: true };
}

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
  inheritedExtension?: ExtensionIdentity,
): Promise<WorkflowRunPrincipal> {
  if (inheritedExtension && !workflow) return paused("The child workflow is missing");
  if (workflow) {
    try {
      const extension = await extensionAssetIdentity("workflow", workflow.id);
      if (
        inheritedExtension &&
        (!extension ||
          extension.extensionId !== inheritedExtension.extensionId ||
          extension.version !== inheritedExtension.version)
      )
        return {
          ok: false,
          error: "A child workflow must belong to the same active installation",
          blocked: true,
        };
      if (extension) return { ok: true, extension };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        blocked: true,
      };
    }
  }
  if (
    workflow &&
    (await getStorage().repos.extensions.findOrigin(
      "extension-caller-review:workflow",
      workflow.id,
    ))
  )
    return paused("The package workflow has no verified caller");
  const creator = workflow?.createdByAgentId;
  for (const id of [creator, triggeredByAgentId]) {
    if (id && (await isRetiredExtensionAgent(id)))
      return paused("Legacy extension runs require ownership conversion");
  }
  if (!creator) return { ok: true, agentId: triggeredByAgentId ?? undefined };
  const editor = workflow.updatedByAgentId;
  if (!editor || editor === creator || (await getAgentHeader(editor))?.isLead) {
    return { ok: true, agentId: creator };
  }
  return {
    ok: false,
    error:
      `workflow "${workflow.name}" was last edited by agent ${editor}, not by its creator ${creator}, when this run started. ` +
      "Its swarm-script and sub-workflow nodes run as the creator, so they stay blocked until the creator or a lead saves the workflow and a new run starts.",
  };
}

/** Resolve the pinned principal without reading the workflow definition for each step. */
export async function resolveWorkflowRunPrincipal(
  workflow: Pick<Workflow, "id"> | null,
  runId: string,
  fresh = false,
): Promise<WorkflowRunPrincipal> {
  const scoped = stepPrincipal.getStore();
  if (!fresh && scoped?.runId === runId) return scoped.principal;
  const row = await getWorkflowRunPrincipalRow(runId);
  if (!row) return paused("The run has no execution identity");
  if (
    workflow &&
    (await getStorage().repos.extensions.findOrigin(
      "extension-caller-review:workflow",
      workflow.id,
    ))
  ) {
    const managed = await getStorage().repos.extensions.findAssetsById("workflow", workflow.id);
    if (!managed.length) return paused("The package workflow has no verified caller");
  }
  if (row.principal === null) {
    if (!workflow) return paused("This legacy run has no workflow");
    const owners = await getStorage().repos.extensions.findAssetsById("workflow", workflow.id);
    if (owners.length) return paused("This managed workflow has no pinned extension identity");
    const legacy = await getRunWorkflow({ id: runId, workflowId: workflow.id });
    if (!legacy) return paused("This legacy run has no workflow");
    const callerId = legacy.createdByAgentId ?? row.triggeredByAgentId;
    if (!callerId || !(await getAgentHeader(callerId)))
      return paused("This legacy run has no verifiable caller");
    return decideWorkflowRunPrincipal(legacy, row.triggeredByAgentId);
  }
  let raw: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(row.principal);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      return paused("The stored execution identity is unreadable");
    raw = parsed as Record<string, unknown>;
  } catch {
    return paused("The stored execution identity is unreadable");
  }
  const owners = workflow
    ? await getStorage().repos.extensions.findAssetsById("workflow", workflow.id)
    : [];
  if (raw.kind === "extension") {
    if (
      !onlyKeys(raw, ["kind", "extensionId", "version"]) ||
      typeof raw.extensionId !== "string" ||
      !raw.extensionId.trim() ||
      !Number.isSafeInteger(raw.version) ||
      (raw.version as number) < 1
    )
      return paused("The stored extension identity is invalid");
    const identity = { extensionId: raw.extensionId, version: raw.version as number };
    if (owners.length !== 1 || owners[0]!.extensionId !== identity.extensionId)
      return paused("The stored extension does not own this workflow");
    try {
      await resolveExtensionIdentity(identity);
      return { ok: true, extension: identity };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        blocked: true,
      };
    }
  }
  if (owners.length) return paused("This managed workflow has no pinned extension identity");
  if (
    raw.ok === false &&
    typeof raw.error === "string" &&
    raw.error.trim() &&
    onlyKeys(raw, ["ok", "error", "blocked", "pause"]) &&
    (raw.blocked === undefined || raw.blocked === true) &&
    (raw.pause === undefined || raw.pause === true)
  ) {
    if (raw.error.startsWith("Legacy extension")) return paused(raw.error);
    return raw as WorkflowRunPrincipal;
  }
  if (
    raw.ok === true &&
    onlyKeys(raw, ["ok", "agentId"]) &&
    (raw.agentId === undefined || (typeof raw.agentId === "string" && raw.agentId.trim()))
  ) {
    if (typeof raw.agentId === "string") {
      const agent = await getAgentHeader(raw.agentId);
      if (await isRetiredExtensionAgent(raw.agentId, agent))
        return paused("The pinned agent is a retired extension identity");
      if (!agent) {
        const last = await getStorage().repos.agents.latestHistory(raw.agentId);
        if (last?.event !== "deleted") return paused("The pinned agent no longer exists");
        // A recorded worker deletion preserves attribution for ordinary nodes.
        // Never resolve the missing worker to a system credential for scripts or children.
        try {
          const snapshot = JSON.parse(last.snapshot_json);
          if (snapshot?.id !== raw.agentId || isExtensionAgent(snapshot))
            return paused("The deleted caller cannot be verified");
        } catch {
          return paused("The deletion record is unreadable");
        }
        return { ok: false, error: "The workflow's pinned worker has been deleted" };
      }
    }
    return raw as WorkflowRunPrincipal;
  }
  return paused("The stored execution identity is invalid");
}

function onlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

/** Older readers reject this shape instead of interpreting it as operator execution. */
export function serializeWorkflowRunPrincipal(principal: WorkflowRunPrincipal): string {
  return JSON.stringify(
    principal.ok && principal.extension ? { kind: "extension", ...principal.extension } : principal,
  );
}
