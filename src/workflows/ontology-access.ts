/**
 * Who may listen to row and task events. An event run acts as the workflow's
 * creator (`decideWorkflowRunPrincipal`), so the creator must be able to read
 * what the event carries: checked when the workflow is saved, and again per
 * delivery, since access can be revoked after the save.
 */
import { getAgentById } from "../be/db/agents";
import { getWorkflowRunRootId, getWorkflowRunSummary } from "../be/db/workflow-runs";
import { getUserGrant } from "../be/rbac-roles";
import { restrictedAssetOwner } from "../extensions/principal";
import { can, isRbacEnabled } from "../rbac";
import type { RbacPrincipal } from "../rbac/types";
import { isOntologyEventName, type TriggerConfig, type Workflow } from "../types";
import { compileStringFilter } from "./wait-filter";

/** `id` is absent only for a workflow that is not saved yet. */
type Creator = Pick<Workflow, "createdByAgentId" | "createdBy"> & { id?: string };
type EventTrigger = Extract<TriggerConfig, { type: "event" }>;

/**
 * The workflow's creator: its agent, else its person, else the operator key. A workflow that a
 * principal-mode extension's package manages runs as that extension, which holds no read grant
 * for rows or tasks: it is refused (a guest), never its installer or the operator key. An
 * unedited built-in workflow has no such owner (`restrictedAssetOwner`).
 */
async function creatorPrincipal(workflow: Creator): Promise<RbacPrincipal> {
  if (workflow.id && (await restrictedAssetOwner("workflow", { id: workflow.id }))) {
    return { kind: "guest" };
  }
  if (workflow.createdByAgentId) {
    const agent = await getAgentById(workflow.createdByAgentId);
    return {
      kind: "agent",
      agentId: workflow.createdByAgentId,
      isLead: agent?.isLead ?? false,
    };
  }
  if (workflow.createdBy) {
    const grant = isRbacEnabled() ? await getUserGrant(workflow.createdBy) : undefined;
    return { kind: "user", userId: workflow.createdBy, grant };
  }
  return { kind: "operator" };
}

function wherePins(where: unknown, path: string, value: string): boolean {
  return (
    !!where &&
    typeof where === "object" &&
    !Array.isArray(where) &&
    (where as Record<string, unknown>)[path] === value
  );
}

/**
 * Save-time check of one trigger. `app.row.*`: the creator holds `app.use` on
 * `match.appId`. `swarm:task.updated`: the creator passes `task.read.own`,
 * which every agent and the operator do (agents read any task today); a person
 * must pin `where["after.requestedByUserId"]` to their own id, since they read
 * only the tasks they requested. A string `where` must compile.
 */
export async function ontologyTriggerSaveError(
  workflow: Creator,
  trigger: EventTrigger,
): Promise<string | null> {
  if (!isOntologyEventName(trigger.eventName)) return null;
  const where = trigger.match?.where;
  if (typeof where === "string") {
    try {
      await compileStringFilter(where);
    } catch (err) {
      return `${trigger.eventName} match.where: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
  const principal = await creatorPrincipal(workflow);
  if (trigger.eventName === "swarm:task.updated") {
    if (principal.kind === "user" && !wherePins(where, "after.requestedByUserId", principal.userId))
      return `${trigger.eventName}: a person's workflow must set match.where["after.requestedByUserId"] to their own user id`;
    // With the pin, the tasks it can see are the person's own: they still need the verb in role mode.
    const decision = can({
      principal,
      verb: "task.read.own",
      resource: {
        kind: "task",
        taskId: "",
        requestedByUserId: principal.kind === "user" ? principal.userId : null,
      },
      source: "http",
    });
    return decision.allow ? null : `${trigger.eventName}: ${decision.reason}`;
  }
  const appId = trigger.match?.appId ?? "";
  const decision = can({
    principal,
    verb: "app.use",
    resource: { kind: "app", appId },
    source: "http",
  });
  return decision.allow ? null : `${trigger.eventName} on app ${appId}: ${decision.reason}`;
}

/** Errors of every row or task event trigger in `triggers`, for the save routes. */
export async function ontologyTriggerSaveErrors(
  workflow: Creator,
  triggers: readonly TriggerConfig[] | undefined,
): Promise<string[]> {
  const errors: string[] = [];
  for (const trigger of triggers ?? []) {
    if (trigger.type !== "event") continue;
    const error = await ontologyTriggerSaveError(workflow, trigger);
    if (error) errors.push(error);
  }
  return errors;
}

/**
 * Dispatch-time check: the creator may still read this row or task. Returns
 * the reason to skip the workflow, or null.
 */
export async function ontologyDeliveryReadError(
  workflow: Creator,
  eventName: string,
  payload: Record<string, unknown>,
): Promise<string | null> {
  return recordReadError(
    await creatorPrincipal(workflow),
    eventName === "swarm:task.updated",
    payload,
  );
}

/** Null when `principal` may read the row or task an event payload snapshots, else the reason. */
function recordReadError(
  principal: RbacPrincipal,
  isTask: boolean,
  payload: Record<string, unknown>,
): string | null {
  if (isTask) {
    const after = (payload.after ?? payload.before ?? {}) as Record<string, unknown>;
    const str = (value: unknown) => (typeof value === "string" ? value : null);
    const decision = can({
      principal,
      verb: "task.read.own",
      resource: {
        kind: "task",
        taskId: String(payload.rowId ?? ""),
        requestedByUserId: str(after.requestedByUserId),
        creatorAgentId: str(after.creatorAgentId),
        agentId: str(after.agentId),
      },
      source: "http",
    });
    return decision.allow ? null : decision.reason;
  }
  const decision = can({
    principal,
    verb: "app.use",
    resource: { kind: "app", appId: String(payload.appId ?? "") },
    source: "http",
  });
  return decision.allow ? null : decision.reason;
}

/**
 * The event payload a row or task event run was started with, or null for any
 * other run. Judged by shape: a run does not store its trigger type.
 */
function ontologyRunEvent(triggerData: unknown): Record<string, unknown> | null {
  if (!triggerData || typeof triggerData !== "object" || Array.isArray(triggerData)) return null;
  const data = triggerData as Record<string, unknown>;
  return typeof data.model === "string" &&
    typeof data.rowId === "string" &&
    typeof data.delivery_id === "string" &&
    !!data.origin &&
    typeof data.origin === "object"
    ? data
    : null;
}

/** A child run whose root run is gone: no record to judge it by. */
const ORPHAN = Symbol("orphan");

/** The event payload that gates `run`: its own, or its root run's when it is a sub-workflow child. */
async function ontologyRunGate(run: {
  id?: string;
  parentStepId?: string;
  triggerData?: unknown;
}): Promise<Record<string, unknown> | typeof ORPHAN | null> {
  // A child run's triggerData is its parent's `inputs`, which can carry the
  // root event's record (`{{trigger.after}}`), so the root's event gates it.
  if (!run.id || !run.parentStepId) return ontologyRunEvent(run.triggerData);
  const rootId = await getWorkflowRunRootId(run.id);
  const root = rootId ? await getWorkflowRunSummary(rootId) : null;
  // A deleted parent workflow takes the root event with it: fail closed.
  return root ? ontologyRunEvent(root.triggerData) : ORPHAN;
}

/** Null when `principal` may read a run gated by `event`, else the reason. */
function gateReadError(
  principal: RbacPrincipal,
  event: Record<string, unknown> | typeof ORPHAN,
): string | null {
  if (event !== ORPHAN) return recordReadError(principal, typeof event.appId !== "string", event);
  // Operator and lead pass every live root's check too (task.read.own, app.use); a
  // person never does for every root, so no person reads an orphan.
  const admin = principal.kind === "operator" || (principal.kind === "agent" && principal.isLead);
  return admin ? null : "the run's root run is gone, so its record cannot be checked";
}

/**
 * Run reads: a row or task event run snapshots the record in `triggerData`
 * (and its context and steps), and its sub-workflow children can receive it as
 * inputs, so a reader of the run or any descendant needs the same access to
 * that record as the workflow's creator. A child whose root run is gone is
 * admin-only. Null when allowed or not an event run.
 */
export async function ontologyRunReadError(
  principal: RbacPrincipal,
  run: { id?: string; parentStepId?: string; triggerData?: unknown },
): Promise<string | null> {
  const event = await ontologyRunGate(run);
  return event ? gateReadError(principal, event) : null;
}

/**
 * A run list row whose record `principal` may not read keeps only the root
 * event's envelope (none for an orphan child) and drops `error`, which can
 * carry a failed step's output.
 */
export async function redactOntologyRun<
  T extends { id?: string; parentStepId?: string; triggerData?: unknown; error?: string },
>(principal: RbacPrincipal, run: T): Promise<T> {
  const event = await ontologyRunGate(run);
  if (!event || !gateReadError(principal, event)) return run;
  const { error: _error, ...rest } = run;
  if (event === ORPHAN) return { ...rest, triggerData: {} } as T;
  const { appId, model, rowId, op, changed, delivery_id } = event;
  return { ...rest, triggerData: { appId, model, rowId, op, changed, delivery_id } } as T;
}
