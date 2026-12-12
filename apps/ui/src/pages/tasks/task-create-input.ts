import type { TaskFormData } from "./create-task-dialog";

/** Shared by the actual Tasks page submit path and its HTTP wiring test. */
export function taskCreateInput(data: TaskFormData, currentUserId?: string | null) {
  const tags = data.tags
    .split(",")
    .map((tag) => tag.trim())
    .filter(Boolean);
  return {
    task: data.task,
    agentId: data.agentId,
    routingReason: data.agentId ? ("human_pinned" as const) : undefined,
    ...(data.taskType && { taskType: data.taskType }),
    ...(tags.length > 0 && { tags }),
    ...(data.priority !== 50 && { priority: data.priority }),
    ...(data.dependsOn.length > 0 && { dependsOn: data.dependsOn }),
    ...(data.modelTier && { modelTier: data.modelTier }),
    ...(data.effort && { effort: data.effort }),
    ...(data.opencodeAgent && { opencodeAgent: data.opencodeAgent }),
    ...(data.vcsRepo && { vcsRepo: data.vcsRepo }),
    ...(currentUserId && { requestedByUserId: currentUserId }),
  };
}
