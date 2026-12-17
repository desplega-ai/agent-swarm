import { AsyncLocalStorage } from "node:async_hooks";
import { workflowExecutionNodes } from "@desplega/extensions/workflow-nodes";
import type { ForkAutomationKind, ForkAutomationRow, ForkDependencyRow } from "@desplega/storage";
import { assetForkPrincipal } from "../../http/request-principal";
import { decide, type RbacPrincipal } from "../../rbac";
import type { ForkPackageDependency, ScheduledTask, ScriptRecord, Workflow } from "../../types";
import { getCurrentRequestAuth, type HttpRequestAuth } from "../../utils/request-auth-context";
import { scrubSecrets } from "../../utils/secret-scrubber";
import { isActiveUser } from "../access-summary";
import { renderAutomationTokens } from "../automation-preflight";
import {
  getScheduledTaskById,
  getUserById,
  getWorkflow,
  updateScheduledTask,
  updateWorkflow,
} from "../db";
import { getAgentHeader, isRetiredExtensionAgent } from "../db/agents";
import { getScript } from "../scripts/db";
import { getStorage } from "../storage";

export type ForkCaller = { agentId?: string; userId?: string };
export type ForkRunOrigin = { kind: ForkAutomationKind; id: string; revision: number };

export class ForkDependencyError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 = 400,
  ) {
    super(message);
    this.name = "ForkDependencyError";
  }
}

type Reference = {
  reference: string;
  localReference: string;
  sourceId: string;
  selector: string;
  targetKind: "script" | "workflow";
  targetName: string;
  scope?: "global" | "agent";
};

const repo = () => getStorage().repos.assets;
const forkDispatch = new AsyncLocalStorage<ForkRunOrigin>();

/** Limit automatic dispatch to the checked timer or parent that supplied this origin. */
export function runWithForkDispatch<T>(origin: ForkRunOrigin, fn: () => T): T {
  return forkDispatch.run(origin, fn);
}

export function currentForkDispatch(): ForkRunOrigin | undefined {
  return forkDispatch.getStore();
}

export function sameForkOrigin(a: ForkRunOrigin | undefined, b: ForkRunOrigin): boolean {
  return a?.kind === b.kind && a.id === b.id && a.revision === b.revision;
}

/** Resolve the caller from authentication, never from audit attribution. */
export async function assertForkCreator(
  kind: ForkAutomationKind,
  id: string,
  transportAgentId?: string,
  operation: "manage" | "disable" | "delete" = "manage",
): Promise<ForkCaller | null> {
  const fork = await repo().findFork(kind, id);
  if (!fork) return null;
  const auth = getCurrentRequestAuth();
  const principal = await assetForkPrincipal(auth, transportAgentId);
  // The write route has already authorized the request. Stopping an orphan must
  // never authorize content changes, a new caller, or another execution.
  if (
    operation !== "manage" &&
    principal &&
    decide({
      principal,
      source: "http",
      verb: kind === "workflow" ? "workflow.write.any" : "schedule.write.any",
      resource: { kind: "none" },
    }).allow &&
    !(await hasActiveCaller(callerOf(fork)))
  )
    return null;
  return assertAuthenticatedCaller(callerOf(fork), auth, principal);
}

/** Deleting a fork removes its record. Its open runs keep the creator pinned at start. */
export async function assertPinnedForkCaller(
  caller: ForkCaller,
  transportAgentId?: string,
): Promise<ForkCaller> {
  const auth = getCurrentRequestAuth();
  return assertAuthenticatedCaller(caller, auth, await assetForkPrincipal(auth, transportAgentId));
}

async function assertAuthenticatedCaller(
  caller: ForkCaller,
  auth: HttpRequestAuth | null | undefined,
  principal: RbacPrincipal | null,
): Promise<ForkCaller> {
  let verified = principal?.kind === "agent" && caller.agentId === principal.agentId;
  if (principal?.kind === "user" && caller.userId === principal.userId) {
    verified = true;
    if (auth?.kind === "user" && auth.tokenId) {
      const token = await getStorage().repos.users.findUserTokenSummary(auth.tokenId);
      verified =
        token?.userId === auth.userId &&
        token.label !== "script-run" &&
        (await getStorage().repos.users.isLiveUserToken(
          auth.tokenId,
          auth.userId,
          new Date().toISOString(),
        ));
    }
  }
  if (!verified)
    throw new ForkDependencyError(
      "Only the authenticated creator can change or manually execute this fork. Create your own fork to use another caller.",
      403,
    );
  await checkCaller(caller);
  return caller;
}

const staticValue = (value: unknown): value is string =>
  typeof value === "string" && !!value && !value.includes("{{");

function references(kind: ForkAutomationKind, asset: ScheduledTask | Workflow): Reference[] {
  const rendered = renderAutomationTokens(asset, asset.params ?? {});
  const result: Reference[] = [];
  const add = (
    reference: string,
    targetKind: "script" | "workflow",
    value: unknown,
    scope?: "global" | "agent",
  ) => {
    if (!staticValue(value)) return;
    result.push({
      reference,
      localReference: reference,
      sourceId: asset.id,
      targetKind,
      targetName: value,
      scope,
      selector: JSON.stringify([targetKind, value, scope ?? null]),
    });
  };
  if (kind === "schedule") {
    const schedule = rendered as ScheduledTask;
    if (schedule.targetType === "script")
      add("scriptName", "script", schedule.scriptName, "global");
    if (schedule.targetType === "workflow") add("workflowId", "workflow", schedule.workflowId);
  } else {
    for (const node of (rendered as Workflow).definition.nodes.flatMap(workflowExecutionNodes)) {
      if (node.type === "swarm-script")
        add(
          `nodes.${node.id}.scriptName`,
          "script",
          node.config.scriptName,
          node.config.scope === "agent"
            ? "agent"
            : node.config.scope === "global"
              ? "global"
              : undefined,
        );
      if (node.type === "sub-workflow")
        add(`nodes.${node.id}.workflowId`, "workflow", node.config.workflowId);
    }
  }
  return result;
}

const MAX_FORK_CHILD_WORKFLOWS = 16;
// Each binding path of a shared child is a separate pin, so repeated children multiply the list.
const MAX_FORK_REFERENCES = 256;

type ExpansionNode = { key: string; refs: Reference[] };

async function expandedReferences(
  kind: ForkAutomationKind,
  asset: ScheduledTask | Workflow,
): Promise<Reference[]> {
  const node = (nodeKind: ForkAutomationKind, value: ScheduledTask | Workflow) => ({
    key: `${nodeKind}:${value.id}`,
    refs: references(nodeKind, value),
  });
  // Load and read each child once. Expand per path: the cycle check depends on the ancestors.
  const children = new Map<string, ExpansionNode | null>();
  let total = 0;
  const expand = async (
    { key, refs }: ExpansionNode,
    ancestors: ReadonlySet<string>,
  ): Promise<Reference[]> => {
    if (ancestors.has(key)) return [];
    const path = new Set(ancestors).add(key);
    if (path.size > MAX_FORK_CHILD_WORKFLOWS + 1)
      throw new ForkDependencyError(
        `The fork dependency graph exceeds ${MAX_FORK_CHILD_WORKFLOWS} child workflows`,
      );
    total += refs.length;
    if (total > MAX_FORK_REFERENCES)
      throw new ForkDependencyError(
        `The fork dependency graph exceeds ${MAX_FORK_REFERENCES} references`,
      );
    const all = [...refs];
    for (const ref of refs) {
      if (ref.targetKind !== "workflow") continue;
      if (!children.has(ref.targetName)) {
        const workflow = await getWorkflow(ref.targetName);
        children.set(ref.targetName, workflow ? node("workflow", workflow) : null);
      }
      const child = children.get(ref.targetName);
      if (!child) continue;
      for (const nested of await expand(child, path))
        all.push({ ...nested, reference: `${ref.reference}/${nested.reference}` });
    }
    return all;
  };
  return expand(node(kind, asset), new Set());
}

async function load(kind: ForkAutomationKind, id: string) {
  return kind === "schedule" ? getScheduledTaskById(id) : getWorkflow(id);
}

async function resolveTarget(reference: Reference, caller: ForkCaller) {
  if (reference.targetKind === "workflow") {
    const workflow = await getWorkflow(reference.targetName);
    return workflow
      ? { id: workflow.id, name: workflow.name, scope: "swarm" as const, scopeId: null }
      : null;
  }
  const agentScript =
    reference.scope !== "global" && caller.agentId
      ? await getScript({ name: reference.targetName, scope: "agent", scopeId: caller.agentId })
      : null;
  const script =
    agentScript ??
    (reference.scope === "agent"
      ? null
      : await getScript({ name: reference.targetName, scope: "global" }));
  return script
    ? { id: script.id, name: script.name, scope: script.scope, scopeId: script.scopeId ?? null }
    : null;
}

async function hasActiveCaller(caller: ForkCaller): Promise<boolean> {
  if (caller.agentId) {
    const agent = await getAgentHeader(caller.agentId);
    return !!agent && !(await isRetiredExtensionAgent(caller.agentId, agent));
  }
  const user = caller.userId ? await getUserById(caller.userId) : null;
  return !!user && isActiveUser(user);
}

async function checkCaller(caller: ForkCaller): Promise<void> {
  if (!(await hasActiveCaller(caller)))
    throw new ForkDependencyError(
      `The fork has no active ${caller.agentId ? "worker" : "user"} caller. Create a new fork with a verified caller.`,
    );
}

/** A worker cannot lend another caller to content that an untrusted worker edited. */
export async function assertForkEditor(
  asset: ScheduledTask | Workflow,
  caller: ForkCaller,
): Promise<void> {
  const editor = asset.updatedByAgentId;
  if (editor && editor !== caller.agentId)
    throw new ForkDependencyError(
      `Another worker edited automation "${asset.name}". The verified creator must save it before execution.`,
    );
}

function callerOf(row: ForkAutomationRow): ForkCaller {
  return { agentId: row.agentId ?? undefined, userId: row.userId ?? undefined };
}

function publicDependency(row: ForkDependencyRow): ForkPackageDependency {
  const {
    reference,
    targetKind,
    targetId,
    targetName,
    scope,
    scopeId,
    extensionId,
    extensionName,
  } = row;
  return {
    reference,
    targetKind,
    targetId,
    targetName,
    scope,
    scopeId,
    extensionId,
    extensionName,
  };
}

async function collect(
  kind: ForkAutomationKind,
  id: string,
  asset: ScheduledTask | Workflow,
  caller: ForkCaller,
  previous: ForkDependencyRow[],
): Promise<ForkDependencyRow[]> {
  const pins: ForkDependencyRow[] = [];
  for (const ref of await expandedReferences(kind, asset)) {
    // Keep an old ID even when a different row now resolves under the same name.
    const old = previous.find(
      (row) => row.reference === ref.reference && row.selector === ref.selector,
    );
    if (old) {
      pins.push({ ...old, kind, assetId: id });
      continue;
    }
    const target = await resolveTarget(ref, caller);
    if (!target) continue;
    const owner = await getStorage().repos.extensions.findAssetOwner(ref.targetKind, target.id);
    if (owner)
      pins.push({
        kind,
        assetId: id,
        reference: ref.reference,
        selector: ref.selector,
        targetKind: ref.targetKind,
        targetId: target.id,
        targetName: target.name,
        scope: target.scope,
        scopeId: target.scopeId,
        extensionId: owner.extensionId,
        extensionName: owner.extensionName,
      });
  }
  return pins.sort((a, b) => a.reference.localeCompare(b.reference));
}

/** Call after creation inside the same transaction. The caller comes from authentication. */
export async function recordForkDependencies(
  kind: ForkAutomationKind,
  id: string,
  caller: ForkCaller,
  sourceId?: string,
): Promise<ForkPackageDependency[]> {
  await checkCaller(caller);
  const asset = await load(kind, id);
  if (!asset) throw new ForkDependencyError("The new fork does not exist");
  const now = new Date().toISOString();
  await repo().insertFork(
    {
      kind,
      assetId: id,
      agentId: caller.agentId ?? null,
      userId: caller.agentId ? null : (caller.userId ?? null),
      revision: 1,
      diagnostic: null,
    },
    now,
  );
  const previous = sourceId ? await repo().listForkDependencies(kind, sourceId) : [];
  const rows = await collect(kind, id, asset, caller, previous);
  await repo().replaceForkDependencies(kind, id, rows, now);
  return rows.map(publicDependency);
}

/** Only changed target selectors receive new pins. Ordinary settings retain missing IDs. */
export async function refreshForkDependencies(
  kind: ForkAutomationKind,
  asset: ScheduledTask | Workflow,
): Promise<boolean> {
  const fork = await repo().findFork(kind, asset.id);
  if (!fork) return false;
  const old = await repo().listForkDependencies(kind, asset.id);
  const rows = await collect(kind, asset.id, asset, callerOf(fork), old);
  const fingerprint = (values: ForkDependencyRow[]) =>
    JSON.stringify(
      values
        .map((row) => [
          row.reference,
          row.selector,
          row.targetKind,
          row.targetId,
          row.targetName,
          row.scope,
          row.scopeId,
          row.extensionId,
          row.extensionName,
        ])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    );
  if (fingerprint(rows) !== fingerprint(old)) {
    const now = new Date().toISOString();
    let remainingDiagnostic: string | null = null;
    const refs = await expandedReferences(kind, asset);
    for (const row of rows) {
      if (!(await pinnedTarget(refs, row, callerOf(fork)))) {
        remainingDiagnostic = scrubSecrets(missing(row).message);
        break;
      }
    }
    await repo().replaceForkDependencies(kind, asset.id, rows, now);
    if (remainingDiagnostic)
      await repo().setForkDiagnostic(kind, asset.id, remainingDiagnostic, now);
    if (
      kind === "schedule" &&
      fork.diagnostic &&
      (asset as ScheduledTask).lastErrorMessage === fork.diagnostic
    )
      await updateScheduledTask(asset.id, {
        lastErrorAt: remainingDiagnostic ? (asset as ScheduledTask).lastErrorAt : null,
        lastErrorMessage: remainingDiagnostic,
      });
  }
  return true;
}

async function pinnedTarget(refs: Reference[], row: ForkDependencyRow, caller: ForkCaller) {
  const ref = refs.find((ref) => ref.reference === row.reference && ref.selector === row.selector);
  const target = ref ? await resolveTarget(ref, caller) : null;
  return target &&
    target.id === row.targetId &&
    target.scope === row.scope &&
    target.scopeId === row.scopeId
    ? target
    : null;
}

function missing(row: ForkDependencyRow): ForkDependencyError {
  return new ForkDependencyError(
    `Missing ${row.targetKind} "${row.targetName}" at ${row.reference}. Choose a valid replacement before enabling this fork.`,
  );
}

/** Return the durable caller. Never select package or operator authority for a fork. */
async function checkedForkAvailable(
  kind: ForkAutomationKind,
  id: string,
  snapshot?: ScheduledTask | Workflow,
  revision?: number,
): Promise<(ForkCaller & { origin: ForkRunOrigin; references: Reference[] }) | null> {
  const fork = await repo().findFork(kind, id);
  if (!fork) {
    if (revision !== undefined)
      throw new ForkDependencyError("The fork execution record no longer exists");
    return null;
  }
  if (revision !== undefined && fork.revision !== revision)
    throw new ForkDependencyError(
      "The fork targets changed. Start a new run with the repaired targets.",
    );
  if (await getStorage().repos.extensions.findAssetOwner(kind, id))
    throw new ForkDependencyError(
      "The fork has conflicting package ownership. Execution requires review.",
    );
  const asset = snapshot ?? (await load(kind, id));
  if (!asset) throw new ForkDependencyError("The fork no longer exists");
  const caller = callerOf(fork);
  await checkCaller(caller);
  await assertForkEditor(asset, caller);
  const refs = await expandedReferences(kind, asset);
  for (const row of await repo().listForkDependencies(kind, id)) {
    const target = await pinnedTarget(refs, row, caller);
    if (!target) throw missing(row);
    if (
      row.targetKind === "workflow" &&
      (await getStorage().repos.extensions.findAssetOwner("workflow", target.id))
    )
      throw new ForkDependencyError(
        `Workflow "${target.name}" belongs to a package. Choose an independent workflow before dispatch.`,
      );
  }
  const children = new Set<string>();
  for (const ref of refs) {
    if (ref.targetKind !== "workflow" || children.has(ref.targetName)) continue;
    children.add(ref.targetName);
    const child = await getWorkflow(ref.targetName);
    if (child) await assertForkChild(child, caller);
  }
  return { ...caller, origin: { kind, id, revision: fork.revision }, references: refs };
}

/** A child must not acquire another creator's authority through audit attribution. */
export async function assertForkChild(workflow: Workflow, caller: ForkCaller): Promise<void> {
  const own = await repo().findFork("workflow", workflow.id);
  if (own) {
    if (own.agentId !== (caller.agentId ?? null) || own.userId !== (caller.userId ?? null))
      throw new ForkDependencyError(
        `Child workflow "${workflow.name}" must have the same verified creator as its parent fork.`,
      );
  } else if (caller.userId) {
    throw new ForkDependencyError(
      `Select a child workflow fork with the same verified user creator for "${workflow.name}". Audit attribution cannot approve a child workflow.`,
    );
  } else if (workflow.createdByAgentId !== caller.agentId) {
    throw new ForkDependencyError(
      `The fork creator must also create child workflow "${workflow.name}", or select a child fork with the same verified creator.`,
    );
  }
  if (!own && !workflow.updatedByAgentId && workflow.lastUpdatedAt !== workflow.createdAt)
    throw new ForkDependencyError(
      `The verified creator must save child workflow "${workflow.name}" before it can inherit the fork caller.`,
    );
  await assertForkEditor(workflow, caller);
}

export async function assertForkAvailable(
  kind: ForkAutomationKind,
  id: string,
  snapshot?: ScheduledTask | Workflow,
  revision?: number,
): Promise<(ForkCaller & { origin: ForkRunOrigin }) | null> {
  const checked = await checkedForkAvailable(kind, id, snapshot, revision);
  return checked
    ? { agentId: checked.agentId, userId: checked.userId, origin: checked.origin }
    : null;
}

/** Check the final script ID after interpolation and immediately before credential creation. */
export async function assertForkScript(
  origin: ForkRunOrigin,
  script: ScriptRecord,
  execution?: { workflowId: string; nodeId: string; scope?: "global" | "agent" },
): Promise<void> {
  const checked = await checkedForkAvailable(origin.kind, origin.id, undefined, origin.revision);
  if (!checked) throw new ForkDependencyError("The fork execution record no longer exists");
  const rows = await repo().listForkDependencies(origin.kind, origin.id);
  let candidates = rows;
  if (execution) {
    const nodeId = execution.nodeId.includes("#")
      ? `${execution.nodeId.split("#")[0]}.body`
      : execution.nodeId;
    const refs = checked.references.filter(
      (ref) =>
        ref.sourceId === execution.workflowId &&
        (ref.localReference === `nodes.${nodeId}.scriptName` ||
          ref.localReference === `nodes.${nodeId}.validation.scriptName`) &&
        ref.targetName === script.name &&
        ref.scope === execution.scope,
    );
    candidates = rows.filter((row) => refs.some((ref) => ref.reference === row.reference));
  }
  const named = candidates.filter(
    (row) => row.targetKind === "script" && row.targetName === script.name,
  );
  if (
    named.some(
      (row) =>
        row.targetId !== script.id ||
        row.scope !== script.scope ||
        row.scopeId !== (script.scopeId ?? null),
    )
  )
    throw missing(named[0]!);
  const managed = await getStorage().repos.extensions.findAssetOwner("script", script.id);
  if (managed && !named.some((row) => row.targetId === script.id))
    throw new ForkDependencyError(
      "The package script target is not pinned. Select a static target before execution.",
    );
}

/** Disable current dependents before deletion. Leave every copy and immutable target ID intact. */
export async function disableForkDependents(
  targetKind: "script" | "workflow",
  targetId: string,
): Promise<void> {
  const now = new Date().toISOString();
  for (const row of await repo().listForkTargetDependents(targetKind, targetId)) {
    const diagnostic = scrubSecrets(missing(row).message);
    await repo().setForkDiagnostic(row.kind, row.assetId, diagnostic, now);
    if (row.kind === "schedule")
      await updateScheduledTask(row.assetId, {
        enabled: false,
        nextRunAt: null,
        lastErrorAt: now,
        lastErrorMessage: diagnostic,
      });
    else await updateWorkflow(row.assetId, { enabled: false });
  }
}
