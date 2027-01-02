import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import {
  cleanupAgentSessions,
  cleanupStaleSessions,
  deleteActiveSession,
  deleteActiveSessionById,
  getActiveSessionForTask,
  getActiveSessions,
  getTaskById,
  heartbeatActiveSession,
  insertActiveSession,
  resetOrphanedInProgressTasksForAgent,
  updateActiveSessionProviderSessionId,
} from "../be/db";
import { getActiveSessionById } from "../be/db/active-sessions";
import { type ActiveSession, ActiveSessionSchema, AgentTaskSchema } from "../types";
import { isMultiRuntimeEnabled } from "../utils/multi-runtime";
import { getRequestAuth } from "../utils/request-auth-context";
import { bodyTask, route } from "./route-def";
import { readableByFor, resolveSessionActor } from "./session-access";
import { jsonError } from "./utils";

// ─── Route Definitions ───────────────────────────────────────────────────────

const listActiveSessions = route({
  method: "get",
  path: "/api/active-sessions",
  pattern: ["api", "active-sessions"],
  summary: "List active sessions",
  tags: ["Active Sessions"],
  query: z.object({
    agentId: z.string().optional(),
  }),
  responses: {
    200: {
      description: "Active session list",
      schema: z.object({ sessions: z.array(ActiveSessionSchema) }),
    },
  },
});

const createActiveSession = route({
  method: "post",
  path: "/api/active-sessions",
  pattern: ["api", "active-sessions"],
  session: bodyTask("taskId"),
  summary: "Create a new active session",
  tags: ["Active Sessions"],
  body: z.object({
    agentId: z.string().min(1),
    taskId: z.string().optional(),
    triggerType: z.string().min(1),
    inboxMessageId: z.string().optional(),
    taskDescription: z.string().optional(),
    runnerSessionId: z.string().optional(),
    runtimeInstanceId: z.string().optional(),
  }),
  responses: {
    201: { description: "Session created", schema: z.object({ session: ActiveSessionSchema }) },
    400: { description: "Validation error" },
    403: { description: "Agent token names another agent or its task" },
  },
  rbac: { ungated: "worker runner bookkeeping for its own active session; no user flow writes it" },
});

const deleteSessionByTask = route({
  method: "delete",
  path: "/api/active-sessions/by-task/{taskId}",
  pattern: ["api", "active-sessions", "by-task", null],
  session: { taskParam: "taskId" },
  summary: "Delete active session by task ID",
  tags: ["Active Sessions"],
  params: z.object({ taskId: z.string() }),
  query: z.object({
    runnerSessionId: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Optional runner session ID guard so a finishing prior attempt cannot delete a newer reopened attempt's active session.",
      ),
  }),
  responses: {
    200: { description: "Session deleted", schema: z.object({ deleted: z.boolean() }) },
    403: { description: "Session belongs to another agent" },
  },
  rbac: { ungated: "worker runner bookkeeping for its own active session; no user flow writes it" },
});

const deleteSessionById = route({
  method: "delete",
  path: "/api/active-sessions/{id}",
  pattern: ["api", "active-sessions", null],
  session: { activeSessionParam: "id" },
  summary: "Delete active session by ID",
  tags: ["Active Sessions"],
  params: z.object({ id: z.string() }),
  responses: {
    200: { description: "Session deleted", schema: z.object({ deleted: z.boolean() }) },
    403: { description: "Session belongs to another agent" },
  },
  rbac: { ungated: "worker runner bookkeeping for its own active session; no user flow writes it" },
});

const heartbeatSession = route({
  method: "put",
  path: "/api/active-sessions/heartbeat/{taskId}",
  pattern: ["api", "active-sessions", "heartbeat", null],
  session: { taskParam: "taskId" },
  summary: "Update heartbeat for an active session",
  tags: ["Active Sessions"],
  params: z.object({ taskId: z.string() }),
  responses: {
    200: { description: "Heartbeat updated", schema: z.object({ updated: z.boolean() }) },
    403: { description: "Session belongs to another agent" },
  },
  rbac: { ungated: "worker runner bookkeeping for its own active session; no user flow writes it" },
});

const updateProviderSession = route({
  method: "put",
  path: "/api/active-sessions/provider-session/{taskId}",
  pattern: ["api", "active-sessions", "provider-session", null],
  session: { taskParam: "taskId" },
  summary: "Update provider session ID on an active session",
  tags: ["Active Sessions"],
  params: z.object({ taskId: z.string() }),
  body: z.object({ providerSessionId: z.string().min(1) }),
  responses: {
    200: { description: "Provider session ID updated", schema: z.object({ updated: z.boolean() }) },
    403: { description: "Session belongs to another agent" },
  },
  rbac: { ungated: "worker runner bookkeeping for its own active session; no user flow writes it" },
});

const cleanupSessions = route({
  method: "post",
  path: "/api/active-sessions/cleanup",
  pattern: ["api", "active-sessions", "cleanup"],
  session: { agentWide: "Deletes every session of an agent, or every stale session." },
  summary: "Clean up stale sessions",
  tags: ["Active Sessions"],
  body: z
    .object({
      agentId: z.string().optional(),
      maxAgeMinutes: z.number().int().optional(),
    })
    .optional(),
  responses: {
    200: { description: "Cleanup result", schema: z.object({ cleaned: z.number().int() }) },
    403: { description: "Agent token cleans up beyond its own sessions" },
  },
  rbac: { ungated: "worker runner bookkeeping for its own active session; no user flow writes it" },
});

const recoverOrphanedTasks = route({
  method: "post",
  path: "/api/active-sessions/recover-orphaned-tasks",
  pattern: ["api", "active-sessions", "recover-orphaned-tasks"],
  session: { none: "Its handler admits only the calling agent, never a user." },
  summary: "Recover orphaned in-progress tasks for an agent",
  tags: ["Active Sessions"],
  body: z.object({
    agentId: z.string().min(1),
    minAgeSeconds: z.number().int().positive().optional(),
  }),
  responses: {
    200: {
      description: "Recovery result",
      schema: z.object({ recovered: z.number().int(), tasks: z.array(AgentTaskSchema) }),
    },
    403: { description: "Can only recover orphaned tasks for the calling agent" },
  },
  rbac: { ungated: "worker runner bookkeeping for its own active session; no user flow writes it" },
});

const FOREIGN_SESSION_DENIED = "Agent tokens can only change their own agent's active sessions";

/**
 * The agent an `aseph_` token is bound to; undefined for the shared key, which keeps full access.
 * Handlers pass it into the write's SQL too, so a pre-read check and the write cannot diverge.
 */
function tokenAgentId(req: IncomingMessage): string | undefined {
  const auth = getRequestAuth(req);
  return auth?.kind === "agent" ? auth.agentId : undefined;
}

function isForeignRow(row: ActiveSession | null, agentId: string): boolean {
  return row !== null && row.agentId !== agentId;
}

/**
 * Whether `agentId` may open a session for `taskId`: it holds the task (the offeree
 * while offered or in review, else the assignee). A pool trigger's synthetic id
 * names no task and passes.
 */
export async function holdsTask(agentId: string, taskId: string): Promise<boolean> {
  const task = await getTaskById(taskId);
  if (!task) return true;
  const offerOpen = task.status === "offered" || task.status === "reviewing";
  return (offerOpen ? task.offeredTo : task.agentId) === agentId;
}

// ─── Handler ─────────────────────────────────────────────────────────────────

export async function handleActiveSessions(
  req: IncomingMessage,
  res: ServerResponse,
  pathSegments: string[],
  queryParams: URLSearchParams,
  myAgentId: string | undefined,
): Promise<boolean> {
  if (listActiveSessions.match(req.method, pathSegments)) {
    const parsed = await listActiveSessions.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const sessions = await getActiveSessions(
      parsed.query.agentId || undefined,
      readableByFor(await resolveSessionActor(req, myAgentId)),
    );
    listActiveSessions.respond(res, 200, { sessions });
    return true;
  }

  if (createActiveSession.match(req.method, pathSegments)) {
    const parsed = await createActiveSession.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const caller = tokenAgentId(req);
    if (
      caller &&
      (parsed.body.agentId !== caller ||
        (parsed.body.taskId && !(await holdsTask(caller, parsed.body.taskId))))
    ) {
      jsonError(res, FOREIGN_SESSION_DENIED, 403);
      return true;
    }
    const session = await insertActiveSession({
      agentId: parsed.body.agentId,
      taskId: parsed.body.taskId,
      triggerType: parsed.body.triggerType,
      inboxMessageId: parsed.body.inboxMessageId,
      taskDescription: parsed.body.taskDescription,
      runnerSessionId: parsed.body.runnerSessionId,
      runtimeInstanceId: parsed.body.runtimeInstanceId,
    });
    createActiveSession.respond(res, 201, { session });
    return true;
  }

  if (deleteSessionByTask.match(req.method, pathSegments)) {
    const parsed = await deleteSessionByTask.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const caller = tokenAgentId(req);
    const existing = await getActiveSessionForTask(parsed.params.taskId);
    if (caller && isForeignRow(existing, caller)) {
      if (
        parsed.query.runnerSessionId &&
        existing?.runnerSessionId !== parsed.query.runnerSessionId
      ) {
        deleteSessionByTask.respond(res, 200, { deleted: false });
        return true;
      }
      jsonError(res, FOREIGN_SESSION_DENIED, 403);
      return true;
    }
    const deleted = await deleteActiveSession(
      parsed.params.taskId,
      caller,
      parsed.query.runnerSessionId,
    );
    deleteSessionByTask.respond(res, 200, { deleted });
    return true;
  }

  if (deleteSessionById.match(req.method, pathSegments)) {
    const parsed = await deleteSessionById.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const caller = tokenAgentId(req);
    if (caller && isForeignRow(await getActiveSessionById(parsed.params.id), caller)) {
      jsonError(res, FOREIGN_SESSION_DENIED, 403);
      return true;
    }
    const deleted = await deleteActiveSessionById(parsed.params.id, caller);
    deleteSessionById.respond(res, 200, { deleted });
    return true;
  }

  if (heartbeatSession.match(req.method, pathSegments)) {
    const parsed = await heartbeatSession.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const caller = tokenAgentId(req);
    if (caller && isForeignRow(await getActiveSessionForTask(parsed.params.taskId), caller)) {
      jsonError(res, FOREIGN_SESSION_DENIED, 403);
      return true;
    }
    const updated = await heartbeatActiveSession(parsed.params.taskId, caller);
    heartbeatSession.respond(res, 200, { updated });
    return true;
  }

  if (updateProviderSession.match(req.method, pathSegments)) {
    const parsed = await updateProviderSession.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const caller = tokenAgentId(req);
    if (caller && isForeignRow(await getActiveSessionForTask(parsed.params.taskId), caller)) {
      jsonError(res, FOREIGN_SESSION_DENIED, 403);
      return true;
    }
    const updated = await updateActiveSessionProviderSessionId(
      parsed.params.taskId,
      parsed.body.providerSessionId,
      caller,
    );
    updateProviderSession.respond(res, 200, { updated });
    return true;
  }

  if (cleanupSessions.match(req.method, pathSegments)) {
    const parsed = await cleanupSessions.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    // An agent token cleans only its own sessions; the swarm-wide stale sweep stays operator-only.
    const caller = tokenAgentId(req);
    if (caller && parsed.body?.agentId !== caller) {
      jsonError(res, FOREIGN_SESSION_DENIED, 403);
      return true;
    }
    let cleaned = 0;
    if (parsed.body?.agentId) {
      // Multi-runtime: several processes share this agent id, and a booting
      // worker has no evidence distinguishing a crashed predecessor's session
      // from a live-but-quiet sibling's — a session's heartbeat only moves on
      // tool activity or provider output, and during the activation window a
      // live worker's runtime may have no row at all. Reclamation stays with
      // the heartbeat's stalled-task classifier (stale session AND stale
      // task), backstopped by the sweep's stale-session cleanup; boot cleanup
      // deletes nothing.
      cleaned = isMultiRuntimeEnabled() ? 0 : await cleanupAgentSessions(parsed.body.agentId);
    } else {
      cleaned = await cleanupStaleSessions(parsed.body?.maxAgeMinutes ?? 30);
    }
    cleanupSessions.respond(res, 200, { cleaned });
    return true;
  }

  if (recoverOrphanedTasks.match(req.method, pathSegments)) {
    const parsed = await recoverOrphanedTasks.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (!myAgentId || parsed.body.agentId !== myAgentId) {
      jsonError(res, "Can only recover orphaned tasks for the calling agent", 403);
      return true;
    }
    const tasks = await resetOrphanedInProgressTasksForAgent(
      parsed.body.agentId,
      parsed.body.minAgeSeconds ?? 60,
    );
    recoverOrphanedTasks.respond(res, 200, { recovered: tasks.length, tasks });
    return true;
  }

  return false;
}
