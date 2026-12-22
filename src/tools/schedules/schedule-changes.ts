import type { UpdateScheduledTaskData } from "@/be/db";
import type { ScheduledTask } from "../../types";

/** The update-schedule and patch-schedule arguments that are written as given. */
export type ScheduleToolChanges = {
  newName?: string;
  taskTemplate?: string;
  targetType?: ScheduledTask["targetType"];
  workflowId?: string | null;
  scriptName?: string | null;
  scriptArgs?: Record<string, unknown> | null;
  cronExpression?: string | null;
  intervalMs?: number | null;
  description?: string;
  taskType?: string;
  tags?: string[];
  priority?: number;
  targetAgentId?: string | null;
  timezone?: string;
  enabled?: boolean;
  params?: Record<string, unknown>;
};

/** The row fields that an update-schedule or patch-schedule call sets as given. */
export function scheduleToolChanges(args: ScheduleToolChanges): UpdateScheduledTaskData {
  const changes: UpdateScheduledTaskData = {};
  if (args.newName !== undefined) changes.name = args.newName;
  if (args.taskTemplate !== undefined) changes.taskTemplate = args.taskTemplate;
  if (args.targetType !== undefined) changes.targetType = args.targetType;
  if (args.workflowId !== undefined) changes.workflowId = args.workflowId;
  if (args.scriptName !== undefined) changes.scriptName = args.scriptName;
  if (args.scriptArgs !== undefined) changes.scriptArgs = args.scriptArgs;
  if (args.cronExpression !== undefined) changes.cronExpression = args.cronExpression;
  if (args.intervalMs !== undefined) changes.intervalMs = args.intervalMs;
  if (args.description !== undefined) changes.description = args.description;
  if (args.taskType !== undefined) changes.taskType = args.taskType;
  if (args.tags !== undefined) changes.tags = args.tags;
  if (args.priority !== undefined) changes.priority = args.priority;
  if (args.targetAgentId !== undefined) changes.targetAgentId = args.targetAgentId;
  if (args.timezone !== undefined) changes.timezone = args.timezone;
  if (args.enabled !== undefined) changes.enabled = args.enabled;
  if (args.params !== undefined) changes.params = args.params;
  return changes;
}
