import { AsyncLocalStorage } from "node:async_hooks";
import { workflowExecutionNodes } from "@desplega/extensions/workflow-nodes";
import { ConflictingAssetOwnersError } from "@desplega/storage";
import {
  assertForkAvailable,
  assertForkChild,
  assertForkCreator,
  assertForkEditor,
  assertPinnedForkCaller,
  currentForkDispatch,
  type ForkCaller,
  ForkDependencyError,
  type ForkRunOrigin,
  sameForkOrigin,
} from "../be/assets/fork-dependencies";
import { getWorkflowRunStep } from "../be/db";
import { getAgentHeader, isExtensionAgent, isRetiredExtensionAgent } from "../be/db/agents";
import { getRunWorkflow } from "../be/db/workflow-run-definitions";
import { getWorkflowRunPrincipalRow } from "../be/db/workflow-runs";
import { getStorage } from "../be/storage";
import {
  assertBuiltinCaller,
  assertBuiltinUser,
  assertBuiltinWorkflow,
  builtinAssetIdentity,
  builtinManualUser,
  type ExtensionIdentity,
  extensionAssetIdentity,
  resolveExtensionIdentity,
} from "../extensions/identity";
import type { Workflow } from "../types";
import type { WorkflowExecutionOptions } from "./engine";

export type WorkflowRunPrincipal =
  | {
      ok: true;
      agentId?: string;
      userId?: string;
      extension?: ExtensionIdentity;
      builtin?: ExtensionIdentity;
      fork?: ForkRunOrigin;
    }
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

/** Admit a fork only from its creator, its checked timer, or its checked parent step. */
export async function assertWorkflowForkAdmission(
  workflow: Workflow,
  options: WorkflowExecutionOptions,
): Promise<void> {
  const own = await getStorage().repos.assets.findFork("workflow", workflow.id);
  if (!own && !options.fork) return;
  if (options.extension || options.builtin)
    throw new ForkDependencyError(
      "An extension cannot execute a fork with the creator's authority",
      403,
    );
  if (options.fork) {
    let trusted =
      options.scheduleId === options.fork.id &&
      options.fork.kind === "schedule" &&
      sameForkOrigin(currentForkDispatch(), options.fork);
    if (options.parentStepId) {
      const step = await getWorkflowRunStep(options.parentStepId);
      const parent = step ? currentWorkflowPrincipal(step.runId) : undefined;
      trusted = !!(
        step?.status === "running" &&
        parent?.ok &&
        sameForkOrigin(parent.fork, options.fork)
      );
    }
    if (!trusted)
      throw new ForkDependencyError(
        "Automatic execution requires this fork's own timer or a child step of the same verified fork.",
        403,
      );
    const principal = await resolveForkPrincipal(workflow, options.fork);
    if (!principal.ok) throw new ForkDependencyError(principal.error);
    return;
  }
  if (options.parentStepId || options.triggerType === "event" || options.triggerType === "schedule")
    throw new ForkDependencyError(
      "Automatic triggers cannot use a fork creator's authority. Use the fork's own timer or a child of that verified fork.",
      403,
    );
  await assertForkCreator("workflow", workflow.id, options.triggeredByAgentId);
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
  inheritedFork?: ForkRunOrigin,
  inheritedBuiltin?: ExtensionIdentity,
  builtinCaller: { manual?: boolean; userId?: string } = {},
): Promise<WorkflowRunPrincipal> {
  const fork = workflow ? await getStorage().repos.assets.findFork("workflow", workflow.id) : null;
  const origin =
    inheritedFork ??
    (fork ? { kind: "workflow" as const, id: fork.assetId, revision: fork.revision } : undefined);
  if (origin && (inheritedExtension || inheritedBuiltin))
    return paused("An extension cannot execute a fork with the fork creator's authority");
  if (origin) return resolveForkPrincipal(workflow, origin);
  if ((inheritedExtension || inheritedBuiltin) && !workflow)
    return paused("The child workflow is missing");
  if (workflow) {
    try {
      const extension = await extensionAssetIdentity("workflow", workflow.id);
      if (inheritedBuiltin) {
        const builtin = await builtinAssetIdentity("workflow", workflow.id);
        if (
          inheritedExtension ||
          builtin?.extensionId !== inheritedBuiltin.extensionId ||
          builtin.version !== inheritedBuiltin.version
        )
          return paused("The built-in workflow no longer belongs to the pinned installation");
      }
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
      if (extension) {
        const builtin = await builtinAssetIdentity("workflow", workflow.id);
        // An ordinary extension keeps its own restricted principal, including on resume.
        if (!builtin || inheritedExtension) return { ok: true, extension };
        await assertBuiltinWorkflow(builtin, workflow);
        if (!workflow.createdByAgentId) {
          const userId = builtinCaller.manual ? await builtinManualUser() : builtinCaller.userId;
          if (userId) return { ok: true, builtin, userId: await assertBuiltinUser(userId) };
          if (!triggeredByAgentId && !needsExecutionCaller(workflow)) return { ok: true, builtin };
        }
        if (triggeredByAgentId) await assertBuiltinCaller(triggeredByAgentId);
        const caller = await decideAgentPrincipal(workflow, triggeredByAgentId);
        if (!caller.ok) return { ...caller, blocked: true };
        return { ...caller, agentId: await assertBuiltinCaller(caller.agentId), builtin };
      }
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
  // A replacement keeps verified callers. It never receives the caller-less script sentinel.
  if (
    workflow &&
    !workflow.createdByAgentId &&
    !triggeredByAgentId &&
    needsExecutionCaller(workflow) &&
    (await replacesPackageAsset("workflow", workflow.id))
  )
    return paused("The replaced package workflow has no verified caller");
  return decideAgentPrincipal(workflow, triggeredByAgentId);
}

/** True for a replaced copy that no installation manages. Conflicting links fail closed. */
export async function replacesPackageAsset(
  kind: "schedule" | "workflow",
  assetId: string,
): Promise<boolean> {
  try {
    const [links] = await getStorage().repos.extensions.listAssetRelationships(kind, [assetId]);
    return !!links?.replaces && !links.managedBy;
  } catch (error) {
    if (error instanceof ConflictingAssetOwnersError) return true;
    throw error;
  }
}

// Event-only graphs can create tasks without acquiring an agent or a user credential.
export function needsExecutionCaller(workflow: Pick<Workflow, "definition">) {
  return workflow.definition.nodes
    .flatMap(workflowExecutionNodes)
    .some((node) => node.type === "swarm-script" || node.type === "sub-workflow");
}

async function decideAgentPrincipal(
  workflow: Workflow | null,
  triggeredByAgentId: string | null | undefined,
): Promise<WorkflowRunPrincipal> {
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
    if (workflow && (await getStorage().repos.assets.findFork("workflow", workflow.id)))
      return paused("This fork has no pinned caller");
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
  if (raw.kind === "fork") {
    if (!workflow || owners.length || !onlyKeys(raw, ["kind", "fork", "agentId", "userId"]))
      return paused("The stored fork identity is invalid");
    const origin = raw.fork as Partial<ForkRunOrigin> | null;
    if (
      !origin ||
      typeof origin !== "object" ||
      !onlyKeys(origin, ["kind", "id", "revision"]) ||
      (origin.kind !== "schedule" && origin.kind !== "workflow") ||
      typeof origin.id !== "string" ||
      !Number.isSafeInteger(origin.revision) ||
      (origin.revision as number) < 1
    )
      return paused("The stored fork origin is invalid");
    const pinned = await getRunWorkflow({ id: runId, workflowId: workflow.id });
    const principal = await resolveForkPrincipal(pinned, origin as ForkRunOrigin);
    if (principal.ok && (raw.agentId !== principal.agentId || raw.userId !== principal.userId))
      return paused("The stored fork caller does not match its verified creator");
    return principal;
  }
  if (workflow && (await getStorage().repos.assets.findFork("workflow", workflow.id)))
    return paused("This fork has no pinned fork identity");
  if (raw.kind === "builtin") {
    if (
      !workflow ||
      !onlyKeys(raw, ["kind", "extensionId", "version", "agentId", "userId"]) ||
      typeof raw.extensionId !== "string" ||
      !Number.isSafeInteger(raw.version) ||
      (raw.version as number) < 1 ||
      (raw.agentId !== undefined && typeof raw.agentId !== "string") ||
      (raw.userId !== undefined && (typeof raw.userId !== "string" || raw.agentId !== undefined))
    )
      return paused("The stored built-in identity is invalid");
    const identity = { extensionId: raw.extensionId, version: raw.version as number };
    try {
      const pinned = await getRunWorkflow({ id: runId, workflowId: workflow.id });
      if (!pinned) return paused("The built-in workflow is missing");
      await assertBuiltinWorkflow(identity, pinned);
      if (typeof raw.userId === "string")
        return { ok: true, userId: await assertBuiltinUser(raw.userId), builtin: identity };
      if (raw.agentId === undefined && !needsExecutionCaller(pinned))
        return { ok: true, builtin: identity };
      return { ok: true, agentId: await assertBuiltinCaller(raw.agentId), builtin: identity };
    } catch (error) {
      return paused(error instanceof Error ? error.message : String(error));
    }
  }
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
    } else if (workflow && (await replacesPackageAsset("workflow", workflow.id))) {
      // A run pinned before the replacement keeps only its verified caller.
      const pinned = await getRunWorkflow({ id: runId, workflowId: workflow.id });
      if (!pinned || needsExecutionCaller(pinned))
        return paused("The replaced package workflow has no verified caller");
    }
    return raw as WorkflowRunPrincipal;
  }
  return paused("The stored execution identity is invalid");
}

/**
 * Only a retry can execute more steps as the original user. Forks also restrict cancellation
 * to their authenticated creator. Only a retry also needs an executable fork.
 */
export async function assertRunControlCaller(
  action: "cancel" | "retry",
  workflowId: string,
  runId: string,
  transportAgentId?: string,
): Promise<void> {
  const row = await getWorkflowRunPrincipalRow(runId);
  let isFork = !!(await getStorage().repos.assets.findFork("workflow", workflowId));
  let origin: unknown = { kind: "workflow", id: workflowId };
  let pinned: ForkCaller | undefined;
  if (row?.principal) {
    try {
      const stored = JSON.parse(row.principal);
      if (stored?.kind === "fork") {
        isFork = true;
        origin = stored.fork;
        pinned = pinnedForkCaller(stored);
      }
      if (
        action === "retry" &&
        stored?.kind === "builtin" &&
        stored.userId &&
        stored.userId !== (await builtinManualUser())
      )
        throw new ForkDependencyError(
          "Only the user who started this built-in run can retry it.",
          403,
        );
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      /* The principal reader handles malformed identities. */
    }
  }
  if (!isFork) return;
  if (action === "cancel") return assertForkRunCanceller(origin, pinned, transportAgentId);
  const principal = await resolveWorkflowRunPrincipal({ id: workflowId }, runId, true);
  if (!principal.ok || !principal.fork)
    throw new ForkDependencyError(
      principal.ok ? "The fork run has no verified caller" : principal.error,
    );
  await assertForkCreator(principal.fork.kind, principal.fork.id, transportAgentId);
}

/** A changed revision or a missing target stops execution. It must not stop the creator's cancel. */
async function assertForkRunCanceller(
  origin: unknown,
  pinned: ForkCaller | undefined,
  transportAgentId?: string,
): Promise<void> {
  const fork = origin as Partial<ForkRunOrigin> | null | undefined;
  if (
    !fork ||
    (fork.kind !== "schedule" && fork.kind !== "workflow") ||
    typeof fork.id !== "string" ||
    !fork.id
  )
    throw new ForkDependencyError("The stored fork origin is invalid");
  if (await assertForkCreator(fork.kind, fork.id, transportAgentId)) return;
  // Deleting the fork's timer or workflow removes its record, not the run's creator.
  // The server pinned that creator from the verified record when the run started.
  if (!pinned) throw new ForkDependencyError("The fork execution record no longer exists");
  await assertPinnedForkCaller(pinned, transportAgentId);
}

/** Trust only the identity shape the run reader accepts, with exactly one creator. */
function pinnedForkCaller(stored: Record<string, unknown>): ForkCaller | undefined {
  const origin = stored.fork as Partial<ForkRunOrigin> | null;
  if (
    !onlyKeys(stored, ["kind", "fork", "agentId", "userId"]) ||
    !origin ||
    typeof origin !== "object" ||
    !onlyKeys(origin, ["kind", "id", "revision"]) ||
    !Number.isSafeInteger(origin.revision) ||
    (origin.revision as number) < 1
  )
    return undefined;
  const { agentId, userId } = stored;
  if (typeof agentId === "string" && agentId && userId === undefined) return { agentId };
  if (typeof userId === "string" && userId && agentId === undefined) return { userId };
  return undefined;
}

function onlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

/** Older readers reject this shape instead of interpreting it as operator execution. */
export function serializeWorkflowRunPrincipal(principal: WorkflowRunPrincipal): string {
  return JSON.stringify(
    principal.ok && principal.extension
      ? { kind: "extension", ...principal.extension }
      : principal.ok && principal.builtin
        ? {
            kind: "builtin",
            ...principal.builtin,
            agentId: principal.agentId,
            userId: principal.userId,
          }
        : principal.ok && principal.fork
          ? {
              kind: "fork",
              fork: principal.fork,
              agentId: principal.agentId,
              userId: principal.userId,
            }
          : principal,
  );
}

async function resolveForkPrincipal(
  workflow: Workflow | null,
  origin: ForkRunOrigin,
): Promise<WorkflowRunPrincipal> {
  try {
    if (!workflow) return paused("The fork workflow is missing");
    if (await getStorage().repos.extensions.findAssetOwner("workflow", workflow.id))
      return paused(
        "A fork cannot execute a child workflow with package authority. Choose an independent workflow.",
      );
    const caller = await assertForkAvailable(
      origin.kind,
      origin.id,
      origin.kind === "workflow" && origin.id === workflow.id ? workflow : undefined,
      origin.revision,
    );
    if (!caller) return paused("The fork caller is missing");
    await assertForkEditor(workflow, caller);
    if (origin.kind !== "workflow" || origin.id !== workflow.id) {
      await assertForkChild(workflow, caller);
      const own = await getStorage().repos.assets.findFork("workflow", workflow.id);
      if (own) await assertForkAvailable("workflow", workflow.id, workflow);
    }
    return { ok: true, agentId: caller.agentId, userId: caller.userId, fork: origin };
  } catch (error) {
    return paused(error instanceof Error ? error.message : String(error));
  }
}
