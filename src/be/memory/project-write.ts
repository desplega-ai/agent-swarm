import * as z from "zod";
import type { RbacPrincipal } from "@/rbac";
import type { AgentTask } from "@/types";
import type { HttpRequestAuth } from "@/utils/request-auth-context";
import {
  mayPublishSharedMemory,
  memoryProjectOfTask,
  memoryProjectVisibilityEnabled,
  projectMemoryVisibility,
  resolveMemoryProjectContext,
} from "./project-visibility";

export const MemoryWriteVisibilitySchema = z.enum(["project", "shared"]);

export class MemoryVisibilityError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403,
  ) {
    super(message);
    this.name = "MemoryVisibilityError";
  }
}

/** A terminal write can publish an automatic note for the target task's project. */
export function hasConflictingProjectTaskToken(
  task: Pick<AgentTask, "id" | "agentId" | "memoryProjectId" | "memoryProjectAgentId">,
  auth: HttpRequestAuth | null | undefined,
): boolean {
  return (
    memoryProjectVisibilityEnabled() &&
    auth?.kind === "agent" &&
    auth.taskId !== null &&
    auth.taskId !== task.id &&
    memoryProjectOfTask(task) !== null
  );
}

/** Resolve a memory's visibility and its task attribution from the same authorized context. */
export async function resolveMemoryWriteVisibility(options: {
  principal: RbacPrincipal;
  auth: HttpRequestAuth | null | undefined;
  taskId?: string;
  visibility?: z.infer<typeof MemoryWriteVisibilitySchema>;
  /** Harnesses can index private session summaries after completing their assigned task. */
  allowFinishedTask?: boolean;
  source: "http" | "mcp";
}): Promise<{ visibility: string | null | undefined; taskId: string | undefined }> {
  const { principal, auth, taskId, visibility, source } = options;
  if (!memoryProjectVisibilityEnabled()) {
    if (visibility) {
      throw new MemoryVisibilityError("Project memory visibility is disabled.", 400);
    }
    return { visibility: undefined, taskId };
  }

  if (auth?.kind === "agent" && auth.taskId && taskId && auth.taskId !== taskId) {
    throw new MemoryVisibilityError("The memory task must match the task bound to the token.", 403);
  }

  const context = await resolveMemoryProjectContext(principal, auth, taskId, {
    allowFinishedTask: options.allowFinishedTask,
  });
  if (taskId && context && context.taskId !== taskId) {
    throw new MemoryVisibilityError("You do not have access to the memory's task.", 403);
  }
  const sourceTaskId = context === undefined ? taskId : (context.taskId ?? undefined);
  if (visibility === "shared") {
    if (!(await mayPublishSharedMemory(principal, auth, source))) {
      throw new MemoryVisibilityError("You do not have permission to publish shared memory.", 403);
    }
    return { visibility: "shared", taskId: sourceTaskId };
  }
  if (context?.projectId) {
    return { visibility: projectMemoryVisibility(context.projectId), taskId: sourceTaskId };
  }
  if (visibility === "project") {
    throw new MemoryVisibilityError("Project memory requires an authorized project task.", 403);
  }
  return { visibility: null, taskId: sourceTaskId };
}
