import { memoryProjectVisibilityEnabled } from "../../memory/project-visibility-flag";
import { can, type RbacPrincipal } from "../../rbac";
import type { AgentTask } from "../../types";
import type { HttpRequestAuth } from "../../utils/request-auth-context";
import { getTaskById } from "../db";
import { getUserGrant } from "../rbac-roles";

export { memoryProjectVisibilityEnabled };

export function projectMemoryVisibility(projectId: string): string {
  return `project:${projectId}`;
}

export function memoryProjectOfTask(
  task: Pick<AgentTask, "agentId" | "memoryProjectId" | "memoryProjectAgentId">,
): string | null {
  return task.agentId && task.agentId === task.memoryProjectAgentId
    ? (task.memoryProjectId ?? null)
    : null;
}

type MemoryProjectContext = {
  projectId: string | null;
  taskId: string | null;
  allowedVisibilities: readonly string[];
};

const sharedOnly: MemoryProjectContext = {
  projectId: null,
  taskId: null,
  allowedVisibilities: ["shared"],
};

export async function resolveMemoryProjectContext(
  principal: RbacPrincipal,
  auth: HttpRequestAuth | null | undefined,
  taskId?: string,
  options?: { allowFinishedTask?: boolean },
): Promise<MemoryProjectContext | undefined> {
  if (!memoryProjectVisibilityEnabled()) return undefined;
  if (auth?.page) return sharedOnly;
  if (principal.kind === "operator" || principal.kind === "user") return undefined;
  if (principal.kind !== "agent" || auth?.kind !== "agent" || auth.agentId !== principal.agentId) {
    return sharedOnly;
  }
  const boundTaskId = auth.taskId;
  if (boundTaskId && taskId && boundTaskId !== taskId) return sharedOnly;

  const sourceTaskId = boundTaskId ?? taskId;
  if (!sourceTaskId) return principal.isLead ? undefined : sharedOnly;
  const task = await getTaskById(sourceTaskId);
  if (
    !task ||
    task.agentId !== auth.agentId ||
    (!boundTaskId &&
      task.status !== "pending" &&
      task.status !== "in_progress" &&
      !(options?.allowFinishedTask && task.finishedAt))
  ) {
    return sharedOnly;
  }
  const projectId = memoryProjectOfTask(task);
  return {
    projectId,
    taskId: task.id,
    allowedVisibilities: projectId ? ["shared", projectMemoryVisibility(projectId)] : ["shared"],
  };
}

export function memoryVisible(
  row: { visibility?: string | null },
  allowedVisibilities: readonly string[] | undefined,
): boolean {
  return (
    !allowedVisibilities || (row.visibility != null && allowedVisibilities.includes(row.visibility))
  );
}

async function mayChangeMemoryVisibility(
  principal: RbacPrincipal,
  auth: HttpRequestAuth | null | undefined,
  source: "http" | "mcp",
  verb: "memory.visibility.admin" | "memory.publish.shared",
): Promise<boolean> {
  if (!auth || auth.page || auth.kind !== principal.kind) return false;
  if (auth.kind === "user" && !(await getUserGrant(auth.userId)).grantsAll) return false;
  return can({ principal, verb, resource: { kind: "none" }, source }).allow;
}

export function mayAdministerMemoryVisibility(
  principal: RbacPrincipal,
  auth: HttpRequestAuth | null | undefined,
  source: "http" | "mcp",
): Promise<boolean> {
  return mayChangeMemoryVisibility(principal, auth, source, "memory.visibility.admin");
}

export function mayPublishSharedMemory(
  principal: RbacPrincipal,
  auth: HttpRequestAuth | null | undefined,
  source: "http" | "mcp",
): Promise<boolean> {
  return mayChangeMemoryVisibility(principal, auth, source, "memory.publish.shared");
}

/** Arbitrary SQL cannot enforce the caller's project context. */
export async function mayRunUnscopedMemoryQueries(
  auth: HttpRequestAuth | null | undefined,
  agentId: string | undefined,
): Promise<boolean> {
  if (!memoryProjectVisibilityEnabled()) return true;
  if (!auth || auth.page) return false;
  if (auth.kind === "operator") return !agentId;
  return auth.kind === "user" && (await getUserGrant(auth.userId)).grantsAll;
}
