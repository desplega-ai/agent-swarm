import type { ScheduledTaskTargetType } from "../../api/types";

/** What a schedule starts, in words. Rows without a target type start an agent task. */
export function scheduleTargetLabel(targetType: ScheduledTaskTargetType | undefined): string {
  return targetType === "workflow" ? "Workflow" : targetType === "script" ? "Script" : "Agent task";
}
