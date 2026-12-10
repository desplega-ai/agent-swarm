import { renderAutomationTokens } from "../be/automation-preflight";
import { getRunWorkflow } from "../be/db";
import type { Workflow, WorkflowRun } from "../types";

export function renderWorkflowParams(workflow: Workflow): Workflow {
  return renderAutomationTokens(workflow, workflow.params ?? {});
}

/** Reload the execution view from the run's pin, or the live workflow for older runs. */
export async function getRenderedRunWorkflow(
  run: Pick<WorkflowRun, "id" | "workflowId">,
): Promise<Workflow | null> {
  const workflow = await getRunWorkflow(run);
  if (!workflow?.params || Object.keys(workflow.params).length === 0) return workflow;
  return renderWorkflowParams(workflow);
}
