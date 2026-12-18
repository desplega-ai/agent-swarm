import type { updateWorkflow } from "../be/db";
import type { Workflow, WorkflowDefinition, WorkflowPatch } from "../types";
import { applyDefinitionPatch, definitionNodeIds, validateDefinition } from "./definition";
import type { ExecutorRegistry } from "./executors/registry";
import {
  secretEnvDeniedMessage,
  secretEnvRefKeys,
  serverRefInputDeniedMessage,
  serverRefInputKeys,
} from "./input";
import { workflowModelErrors } from "./model-validation";

export type WorkflowDefinitionPatchOptions = {
  patch: WorkflowPatch;
  /** Same optional executor registry `validateDefinition` takes. */
  registry?: ExecutorRegistry;
  /**
   * The columns that do not derive from the definition (asset key, trigger
   * schema, audit user). Resolve them before the write so their authorization
   * failures stay outside the lock.
   */
  updates?: Omit<Parameters<typeof updateWorkflow>[1], "definition">;
  /**
   * False when the caller lacks `config.read.secrets`. A workflow whose input
   * holds `${ENV_VAR}` / `secret.NAME` references, stored or rendered from its
   * (new) params, then refuses the patch, since a node or params edit decides
   * where those resolved values go. So does one whose definition, before or
   * after the patch, binds per-task secrets (`config.secretEnv`).
   */
  serverRefInputAllowed?: boolean;
};

export type PreparedWorkflowDefinitionPatch =
  | { ok: true; definition: WorkflowDefinition }
  | { ok: false; reason: "patch" | "invalid" | "forbidden"; errors: string[] };

/**
 * Merge a node patch onto `existing` and validate the resulting definition
 * without writing to the database. `patchWorkflowFor` in
 * src/be/resources/workflows.ts runs this inside the write transaction: the
 * whole definition lives in one column and `updateWorkflow` has no version
 * predicate, so a read-merge-write outside one transaction would drop a
 * concurrent patch's node edit.
 */
export async function prepareWorkflowDefinitionPatch(
  existing: Workflow,
  options: WorkflowDefinitionPatchOptions,
): Promise<PreparedWorkflowDefinitionPatch> {
  const { patch, registry, updates } = options;
  if (options.serverRefInputAllowed === false) {
    const refKeys = serverRefInputKeys(existing.input, updates?.params ?? existing.params);
    if (refKeys.length > 0) {
      return { ok: false, reason: "forbidden", errors: [serverRefInputDeniedMessage(refKeys)] };
    }
  }

  const patchResult = applyDefinitionPatch(existing.definition, patch);
  if (patchResult.errors.length > 0) {
    return { ok: false, reason: "patch", errors: patchResult.errors };
  }

  // Per-task secret bindings: a patch of a definition that has them, or that
  // adds them, is refused without the right, even when the bindings are unchanged.
  if (options.serverRefInputAllowed === false) {
    const secretEnvNodes = [
      ...new Set([
        ...secretEnvRefKeys(existing.definition),
        ...secretEnvRefKeys(patchResult.definition),
      ]),
    ];
    if (secretEnvNodes.length > 0) {
      return { ok: false, reason: "forbidden", errors: [secretEnvDeniedMessage(secretEnvNodes)] };
    }
  }

  const validation = validateDefinition(patchResult.definition, registry, {
    legacyNodeIds: definitionNodeIds(existing.definition),
  });
  if (!validation.valid) {
    return { ok: false, reason: "invalid", errors: validation.errors };
  }
  const modelErrors = await workflowModelErrors(patchResult.definition, {
    vcsRepo: updates?.vcsRepo === undefined ? existing.vcsRepo : updates.vcsRepo,
  });
  if (modelErrors.length > 0) {
    return { ok: false, reason: "invalid", errors: modelErrors };
  }

  return { ok: true, definition: patchResult.definition };
}
