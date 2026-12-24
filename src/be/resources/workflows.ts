/**
 * Workflow writes made for a caller. HTTP and MCP resolve the principal, run
 * `assertCanWriteWorkflow` before they validate the request (so a refused
 * caller gets 403 before any 400 or idempotency replay), then call the
 * operation with the final data. The operation authorizes the write again and
 * applies it in one transaction: the second check closes the race with the
 * pre-check.
 *
 * Each decision is audited once per request. The pre-check decides without an
 * audit and audits only its refusal. The operation audits its allow after the
 * commit, or its refusal after the rollback, so a Postgres retry or
 * `--tx-replay` does not add rows.
 *
 * After the RBAC check, the managed lock (gates.ts) refuses a change to the
 * package fields of a workflow that an extension manages, and its delete.
 *
 * Internal writers (seeders, import, extension asset adapters) call the raw db
 * functions or `src/workflows/` helpers directly. scripts/check-resource-writes.ts
 * keeps src/http/ and src/tools/ off them.
 *
 * The operations end in `For` (`createWorkflowFor`) because the raw db functions
 * already own the plain names (`createWorkflow`), and the guard matches by name.
 */
import type { RbacPrincipal } from "../../rbac";
import type { Workflow, WorkflowDefinition, WorkflowVersion } from "../../types";
import {
  type PreparedWorkflowDefinitionPatch,
  prepareWorkflowDefinitionPatch,
  type WorkflowDefinitionPatchOptions,
} from "../../workflows/patch-definition";
import { snapshotAndUpdateWorkflowInTx } from "../../workflows/version";
import { createWorkflow, deleteWorkflow, getWorkflow, type updateWorkflow } from "../db";
import {
  assertWorkflowIdempotencyKeyUnused,
  recordAcceptedWorkflowOperation,
  type WorkflowIdempotencyClaim,
} from "../db/workflow-idempotency";
import { getStorage } from "../storage";
import { workerWritesRestricted } from "../worker-write-restriction";
import { ResourceForbiddenError, ResourceNotFoundError } from "./errors";
import {
  auditOnCommit,
  authorize,
  enforce,
  type Gate,
  lockManagedAsset,
  lockPackageFields,
  precheck,
} from "./gates";

type Source = "http" | "mcp";

export type CreateWorkflowData = Parameters<typeof createWorkflow>[0];
export type UpdateWorkflowData = Parameters<typeof updateWorkflow>[1];

export type PatchWorkflowOptions = WorkflowDefinitionPatchOptions & {
  id: string;
  snapshotAgentId?: string;
  /** HTTP handlers keep updating when the snapshot fails; tools surface it. */
  snapshotOptional?: boolean;
};

export type PatchWorkflowResult =
  | { ok: true; workflow: Workflow; version: number | null; definition: WorkflowDefinition }
  | Extract<PreparedWorkflowDefinitionPatch, { ok: false }>;

const notFound = (id: string) =>
  new ResourceNotFoundError("Workflow not found", `Workflow not found: ${id}`);

const telemetrySource = (source: Source): "api" | "mcp" => (source === "http" ? "api" : "mcp");

function writeGates(principal: RbacPrincipal, source: Source): Gate[] {
  if (!workerWritesRestricted()) return [];
  return [
    {
      check: { principal, verb: "workflow.write.any", resource: { kind: "none" }, source },
      refuse: (reason) =>
        new ResourceForbiddenError("workflow.write.any", `Forbidden: ${reason}`, {
          toolMessage: "Changing workflows requires a lead agent, operator, or user.",
          restricted: true,
        }),
    },
  ];
}

/** Throws ResourceForbiddenError when `principal` may not write a workflow. */
export function assertCanWriteWorkflow(principal: RbacPrincipal, source: Source): void {
  precheck(writeGates(principal, source));
}

/**
 * Create a workflow after authorizing the write in one transaction. With
 * `idempotency`, the key check and the stored response run in the same
 * transaction, so a rollback leaves neither row, and the result is the exact
 * body it stored. Send that body as is: the first response and a replay match.
 */
export async function createWorkflowFor(
  principal: RbacPrincipal,
  data: CreateWorkflowData,
  options: {
    source: Source;
    idempotency?: { claim: WorkflowIdempotencyClaim; warnings: string[] };
  },
): Promise<Workflow & { warnings?: string[] }> {
  const { idempotency } = options;
  return getStorage().transaction(async () => {
    authorize(writeGates(principal, options.source));
    // Before the insert: a concurrent winner's workflow holds the same name.
    if (idempotency) await assertWorkflowIdempotencyKeyUnused(idempotency.claim);
    const workflow = await createWorkflow(data, telemetrySource(options.source));
    if (!idempotency) return workflow;
    const { claim, warnings } = idempotency;
    const body = warnings.length > 0 ? { ...workflow, warnings } : workflow;
    await recordAcceptedWorkflowOperation(claim, { workflowId: workflow.id, status: 201, body });
    return body;
  });
}

/** Snapshot the current state and apply a full update in one transaction. */
export async function updateWorkflowFor(
  principal: RbacPrincipal,
  id: string,
  updates: UpdateWorkflowData,
  options: { source: Source; changedByAgentId?: string; snapshotOptional: true },
): Promise<{ workflow: Workflow; version: WorkflowVersion | null }>;
export async function updateWorkflowFor(
  principal: RbacPrincipal,
  id: string,
  updates: UpdateWorkflowData,
  options: { source: Source; changedByAgentId?: string; snapshotOptional?: false },
): Promise<{ workflow: Workflow; version: WorkflowVersion }>;
export async function updateWorkflowFor(
  principal: RbacPrincipal,
  id: string,
  updates: UpdateWorkflowData,
  options: { source: Source; changedByAgentId?: string; snapshotOptional?: boolean },
): Promise<{ workflow: Workflow; version: WorkflowVersion | null }> {
  return getStorage().transaction(async () => {
    authorize(writeGates(principal, options.source));
    const existing = await getWorkflow(id);
    if (!existing) throw notFound(id);
    const { workflow, version } = await snapshotAndUpdateWorkflowInTx(
      id,
      await lockPackageFields("workflow", existing, updates),
      options,
    );
    if (!workflow) throw notFound(id);
    return { workflow, version };
  });
}

/**
 * Authorize, read, merge a node patch, validate, snapshot and write in one
 * transaction. Throws ResourceForbiddenError before touching the row and
 * ResourceNotFoundError when the workflow is missing. Validation or patch
 * failures return `{ ok: false, ... }` without writing or auditing an allow.
 */
export async function patchWorkflowFor(
  principal: RbacPrincipal,
  options: PatchWorkflowOptions,
  { source }: { source: Source },
): Promise<PatchWorkflowResult> {
  return getStorage().transaction(async (): Promise<PatchWorkflowResult> => {
    // Audit the allow only after the patch validates: a 400 adds no allow row.
    const gates = enforce(writeGates(principal, source));
    const existing = await getWorkflow(options.id);
    if (!existing) throw notFound(options.id);

    const prepared = await prepareWorkflowDefinitionPatch(existing, options);
    if (!prepared.ok) return prepared;

    const { workflow, version } = await snapshotAndUpdateWorkflowInTx(
      options.id,
      await lockPackageFields("workflow", existing, {
        ...options.updates,
        definition: prepared.definition,
      }),
      { changedByAgentId: options.snapshotAgentId, snapshotOptional: options.snapshotOptional },
    );
    if (!workflow) throw notFound(options.id);
    auditOnCommit(gates);
    return {
      ok: true,
      workflow,
      version: version?.version ?? null,
      definition: prepared.definition,
    };
  });
}

/** Delete a workflow and its cascading rows in one transaction. Returns the row before delete. */
export async function deleteWorkflowFor(
  principal: RbacPrincipal,
  id: string,
  { source }: { source: Source },
): Promise<Workflow> {
  return getStorage().transaction(async () => {
    authorize(writeGates(principal, source));
    const existing = await getWorkflow(id);
    if (!existing) throw notFound(id);
    await lockManagedAsset("workflow", existing, "delete");
    if (!(await deleteWorkflow(id, telemetrySource(source)))) throw notFound(id);
    return existing;
  });
}
