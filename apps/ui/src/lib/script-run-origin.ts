import type { ScriptRunKind } from "@/api/types";

/** What started a script run, in words. */
export function scriptRunOriginLabel(run: {
  kind: ScriptRunKind;
  /** The run called a durable object method. */
  objectId?: string;
  /** The run is a workflow swarm-script step. */
  workflowRunId?: string;
}): string {
  if (run.workflowRunId) return "Workflow step";
  if (run.objectId) return "Object";
  return run.kind === "inline" ? "Inline" : "Workflow";
}
