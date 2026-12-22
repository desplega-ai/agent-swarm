import { type AdmissionGrant, can, type PermissionVerb } from "@/rbac";
import type { AgentTask, User } from "@/types";
import { type RequestInfo, requestExtension, type SwarmToolResult, toolErr } from "./utils";

export type ToolCtx =
  | {
      kind: "owner";
      agentId?: string;
      runtimeInstanceId?: string;
      sourceTaskId?: string;
      sessionId?: string;
      requestInfo?: RequestInfo;
    }
  | { kind: "user"; userId: string; user: User; sessionId?: string; grant?: AdmissionGrant };

export function ownerCtx(info: RequestInfo): ToolCtx {
  return {
    kind: "owner",
    agentId: info.agentId,
    runtimeInstanceId: info.runtimeInstanceId,
    sourceTaskId: info.sourceTaskId,
    sessionId: info.sessionId,
    requestInfo: info,
  };
}

export function userCtx(user: User, sessionId?: string, grant?: AdmissionGrant): ToolCtx {
  return {
    kind: "user",
    userId: user.id,
    user,
    sessionId,
    grant,
  };
}

/** `runStarterUserId`: see `RbacResource`. Only a read passes it. */
export function assertOwnsTask(
  ctx: ToolCtx,
  task: AgentTask,
  verb: PermissionVerb = "task.read.own",
  runStarterUserId?: string | null,
): SwarmToolResult | null {
  // A principal-mode extension has no agent: it is never the operator (src/rbac/can.ts).
  const extension = ctx.kind === "owner" && ctx.requestInfo && requestExtension(ctx.requestInfo);
  const decision = can({
    principal:
      ctx.kind === "owner"
        ? extension ||
          (ctx.agentId
            ? { kind: "agent", agentId: ctx.agentId, isLead: false }
            : { kind: "operator" })
        : { kind: "user", userId: ctx.userId, grant: ctx.grant },
    verb,
    resource: {
      kind: "task",
      taskId: task.id,
      requestedByUserId: task.requestedByUserId,
      creatorAgentId: task.creatorAgentId,
      runStarterUserId,
    },
    source: "mcp",
  });
  if (decision.allow) {
    return null;
  }

  return toolErr(
    decision.reason.startsWith("missing permission")
      ? `Forbidden: ${decision.reason}`
      : `Forbidden: this task is not yours (task ${task.id}).`,
    {
      data: { code: "forbidden" },
    },
  );
}
