import type { ScriptRunKind } from "@/api/types";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

const KIND_CONFIG: Record<ScriptRunKind, { label: string; className: string }> = {
  workflow: { label: "WORKFLOW", className: "border-action-script/50 text-action-script" },
  inline: { label: "INLINE", className: "border-status-info/30 text-status-info-strong" },
};

/** An object call on a durable script; matches `DurableBadge`. */
const OBJECT_CONFIG = { label: "OBJECT", className: "border-foreground/30 text-foreground" };

/** The row of a workflow swarm-script step. */
const STEP_CONFIG = {
  label: "WORKFLOW STEP",
  className: "border-action-script/50 text-action-script",
};

function originConfig(kind: ScriptRunKind, object: boolean, step: boolean) {
  if (step) return STEP_CONFIG;
  if (object) return OBJECT_CONFIG;
  return KIND_CONFIG[kind] ?? KIND_CONFIG.workflow;
}

/** The badge's origin label as text, for rows that show no badge (the phone list). */
export function scriptRunOriginLabel(run: {
  kind: ScriptRunKind;
  objectId?: string;
  workflowRunId?: string;
}): string {
  return originConfig(run.kind, !!run.objectId, !!run.workflowRunId).label.toLowerCase();
}

export function ScriptRunKindBadge({
  kind,
  object = false,
  step = false,
  className,
}: {
  kind: ScriptRunKind;
  /** The run called a durable object method. */
  object?: boolean;
  /** The run is a workflow swarm-script step. */
  step?: boolean;
  className?: string;
}) {
  const config = originConfig(kind, object, step);
  return (
    <Badge variant="outline" size="tag" className={cn(config.className, className)}>
      {config.label}
    </Badge>
  );
}
