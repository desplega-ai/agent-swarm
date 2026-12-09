import type { AgentTask } from "@/api/types";
import { taskModelPin } from "../../../../src/tasks/model-pin";

/** The `POST /api/tasks` body that runs a task again. */
interface RetryTaskInput {
  opencodeAgent?: string;
  task: string;
  agentId?: string;
  routingReason?: "continuity";
  parentTaskId: string;
  taskType?: string;
  tags?: string[];
  priority?: number;
  model?: string;
  modelTier?: string;
  profile?: string;
  modelGroup?: string;
  continueModelGroup?: true;
  effort?: string;
  requestedByUserId?: string;
  source: "ui";
}

/**
 * Replay task-level selection, not a previous execution's model or profile.
 * Session reporting overwrites `model`; `taskModelPin` recovers the original
 * pin (including aliases) from the claim record. Agent defaults resolve again.
 * The server copies the parent's Slack thread, VCS, `dir` and `contextKey`.
 */
export function buildRetryInput(
  task: Pick<
    AgentTask,
    | "id"
    | "task"
    | "agentId"
    | "taskType"
    | "tags"
    | "priority"
    | "model"
    | "modelTier"
    | "modelSource"
    | "modelAlias"
    | "resolvedModel"
    | "claudeSessionId"
    | "profile"
    | "modelGroup"
    | "effort"
    | "opencodeAgent"
  >,
  userId: string | null | undefined,
): RetryTaskInput {
  const agentId = task.agentId ?? undefined;
  // A fallback row's group/history comes from the authorized parent on the
  // server, separately from the mutually exclusive create-time selector.
  const selection = task.profile
    ? { profile: task.profile, ...(task.modelGroup ? { continueModelGroup: true as const } : {}) }
    : task.modelGroup
      ? { modelGroup: task.modelGroup }
      : { model: taskModelPin(task), modelTier: task.modelTier };
  return {
    task: task.task,
    agentId,
    // `POST /api/tasks` requires a routing reason with an explicit agent.
    routingReason: agentId ? "continuity" : undefined,
    parentTaskId: task.id,
    taskType: task.taskType,
    tags: task.tags,
    priority: task.priority,
    ...selection,
    effort: task.effort,
    ...(task.opencodeAgent ? { opencodeAgent: task.opencodeAgent } : {}),
    requestedByUserId: userId ?? undefined,
    source: "ui",
  };
}
