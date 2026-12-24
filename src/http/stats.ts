import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import {
  getAgentStatusCounts,
  getAllLogs,
  getConcurrentContext,
  getLogsByAgentId,
  getScheduledTasks,
  getSwarmMetrics,
  getTaskStats,
  withFavoriteFlags,
} from "../be/db";
import { getDbRetentionStats } from "../be/db-retention";
import { withManagedBy } from "../be/extensions/ownership";
import { isSteeringEnabled } from "../be/steering";
import type { AgentLog } from "../types";
import { AgentLogSchema, ManagedBySchema, ScheduledTaskSchema } from "../types";
import { isEnvFlagEnabled } from "../utils/env-flag";
import { isMultiRuntimeEnabled } from "../utils/multi-runtime";
import { resolveHttpFavoriteOwner } from "./favorite-owner";
import { route } from "./route-def";
import { scheduleSummaryWithFavoriteSchema } from "./schedules";
import { readableByFor, resolveSessionActor } from "./session-access";

// ─── Response schemas ────────────────────────────────────────────────────────

const AgentCountsSchema = z.object({
  total: z.number(),
  idle: z.number(),
  busy: z.number(),
  offline: z.number(),
});

// getTaskStats() runs a scalar SUM(CASE ...) aggregate with no GROUP BY: on a
// totally empty agent_tasks table (fresh DB) every SUM comes back SQL NULL
// (COUNT(*) is the only one that reliably yields 0), so these must be
// nullable to match the actual wire payload.
const TaskCountsSchema = z.object({
  total: z.number(),
  unassigned: z.number().nullable(),
  offered: z.number().nullable(),
  reviewing: z.number().nullable(),
  pending: z.number().nullable(),
  in_progress: z.number().nullable(),
  paused: z.number().nullable(),
  completed: z.number().nullable(),
  failed: z.number().nullable(),
});

/** Mirrors the object literal built by handleStats for GET /api/stats. */
const DashboardStatsSchema = z.object({
  agents: AgentCountsSchema,
  tasks: TaskCountsSchema,
  steeringEnabled: z.boolean(),
  multiRuntimeEnabled: z.boolean(),
  devMode: z.boolean(),
});

/** Mirrors `DbRetentionTableStats` (src/be/db-retention.ts). */
const RetentionTableStatsSchema = z.object({
  at: z.string(),
  rowsDeleted: z.number(),
  batches: z.number(),
  durationMs: z.number(),
  dryRun: z.boolean(),
  cumulativeRowsDeleted: z.number(),
  outcome: z.enum(["converged", "budget_exhausted", "error"]),
  drained: z.boolean(),
  backlogRemaining: z.number(),
  batchSize: z.number(),
  slowestStatementMs: z.number(),
  lastError: z.string().optional(),
  lastErrorAt: z.string().optional(),
  lastSuccessAt: z.string().optional(),
});

/** Mirrors `SwarmMetrics` (src/be/db.ts). */
const SwarmMetricsSchema = z.object({
  tasks: z.object({ total: z.number(), by_status: z.record(z.string(), z.number()) }),
  agents: z.object({ total: z.number(), by_status: z.record(z.string(), z.number()) }),
  workflows: z.object({ total: z.number(), enabled: z.number() }),
  pages: z.object({ total: z.number() }),
  sessions: z.object({ active: z.number() }),
  skills: z.object({ total: z.number() }),
  retention: z.object({
    sessionLogs: RetentionTableStatsSchema.optional(),
    agentLog: RetentionTableStatsSchema.optional(),
    events: RetentionTableStatsSchema.optional(),
    contextVersions: RetentionTableStatsSchema.optional(),
    scriptRuns: RetentionTableStatsSchema.optional(),
    sessionTokens: RetentionTableStatsSchema.optional(),
    objectEvents: RetentionTableStatsSchema.optional(),
  }),
});

/** Mirrors `ConcurrentContext` (src/be/db.ts). */
const ConcurrentContextSchema = z.object({
  processingInboxMessages: z.array(
    z.object({
      id: z.string(),
      content: z.string(),
      source: z.string(),
      slackChannelId: z.string().nullable(),
      slackThreadTs: z.string().nullable(),
      createdAt: z.string(),
    }),
  ),
  recentTaskDelegations: z.array(
    z.object({
      id: z.string(),
      task: z.string(),
      agentId: z.string().nullable(),
      agentName: z.string().nullable(),
      creatorAgentId: z.string().nullable(),
      status: z.string(),
      createdAt: z.string(),
    }),
  ),
  activeSwarmTasks: z.array(
    z.object({
      id: z.string(),
      task: z.string(),
      agentId: z.string().nullable(),
      agentName: z.string().nullable(),
      status: z.string(),
      createdAt: z.string(),
      progress: z.string().nullable(),
    }),
  ),
});

// ─── Route Definitions ───────────────────────────────────────────────────────

const listLogs = route({
  method: "get",
  path: "/api/logs",
  pattern: ["api", "logs"],
  summary: "List agent logs",
  tags: ["Stats"],
  query: z.object({
    limit: z.coerce.number().int().min(1).optional(),
    agentId: z.string().optional(),
  }),
  responses: {
    200: { description: "Agent logs", schema: z.object({ logs: z.array(AgentLogSchema) }) },
  },
});

const getStats = route({
  method: "get",
  path: "/api/stats",
  pattern: ["api", "stats"],
  summary: "Dashboard summary stats",
  tags: ["Stats"],
  responses: {
    200: { description: "Agent and task statistics", schema: DashboardStatsSchema },
  },
});

const getMetrics = route({
  method: "get",
  path: "/api/metrics",
  pattern: ["api", "metrics"],
  summary: "Lightweight swarm-wide counts",
  description:
    "Single JSON object of cheap `COUNT(*)` metrics — tasks (by status), agents (by status), workflows (total + enabled), pages, active sessions, skills. Use this instead of fetching full list payloads just to count. Powers UI footers/sidebars and MCP context.",
  tags: ["Stats"],
  responses: {
    200: { description: "Swarm metrics counts", schema: SwarmMetricsSchema },
  },
});

const listScheduledTasks = route({
  method: "get",
  path: "/api/scheduled-tasks",
  pattern: ["api", "scheduled-tasks"],
  summary: "List scheduled tasks",
  description:
    "Returns full schedules by default. Pass `fields=slim` for the list-view shape, which swaps the full `taskTemplate` for a bounded `taskTemplatePreview`. Fetch one schedule in full via `GET /api/schedules/{id}`.",
  tags: ["Stats"],
  query: z.object({
    enabled: z.enum(["true", "false"]).optional(),
    name: z.string().optional(),
    scheduleType: z.enum(["recurring", "one_time"]).optional(),
    hideCompleted: z.enum(["true", "false"]).optional(),
    targetType: z.enum(["agent-task", "workflow", "script"]).optional(),
    workflowId: z.string().uuid().optional(),
    scriptName: z.string().optional(),
    limit: z.coerce.number().int().min(1).max(500).optional(),
    /** `slim` is the list-view shape (no full `taskTemplate`); default is full. */
    fields: z.enum(["full", "slim"]).optional(),
  }),
  responses: {
    200: {
      description: "Scheduled tasks list",
      schema: z.object({
        scheduledTasks: z.union([
          z.array(ScheduledTaskSchema.safeExtend({ managedBy: ManagedBySchema.optional() })),
          z.array(scheduleSummaryWithFavoriteSchema),
        ]),
      }),
    },
  },
});

const getConcurrentContextRoute = route({
  method: "get",
  path: "/api/concurrent-context",
  pattern: ["api", "concurrent-context"],
  summary: "Get concurrent session context for lead awareness",
  tags: ["Stats"],
  responses: {
    200: { description: "Concurrent context data", schema: ConcurrentContextSchema },
  },
});

// ─── Handler ─────────────────────────────────────────────────────────────────

export async function handleStats(
  req: IncomingMessage,
  res: ServerResponse,
  pathSegments: string[],
  queryParams: URLSearchParams,
  myAgentId?: string,
): Promise<boolean> {
  if (listLogs.match(req.method, pathSegments)) {
    const parsed = await listLogs.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const limit = parsed.query.limit ?? 100;
    const agentId = parsed.query.agentId;
    const readableBy = readableByFor(await resolveSessionActor(req, myAgentId));
    let logs: AgentLog[] = [];
    if (agentId) {
      logs = (await getLogsByAgentId(agentId, readableBy)).slice(0, limit);
    } else {
      logs = await getAllLogs(limit, readableBy);
    }
    listLogs.respond(res, 200, { logs });
    return true;
  }

  if (getStats.match(req.method, pathSegments)) {
    const agents = await getAgentStatusCounts();
    const taskStats = await getTaskStats();

    const stats = {
      agents,
      tasks: {
        total: taskStats.total,
        unassigned: taskStats.unassigned,
        offered: taskStats.offered,
        reviewing: taskStats.reviewing,
        pending: taskStats.pending,
        in_progress: taskStats.in_progress,
        paused: taskStats.paused,
        completed: taskStats.completed,
        failed: taskStats.failed,
      },
      // Authenticated home for the steering feature flag — deliberately NOT on
      // the unauthenticated /health endpoint (config must not leak).
      steeringEnabled: isSteeringEnabled(),
      devMode: isEnvFlagEnabled("SWARM_DEV_MODE", false),
      // Same authenticated home, for the same reason. Read through the helper
      // the server itself branches on, and read PER REQUEST rather than
      // captured at module load, so the reported value tracks a `swarm_config`
      // reload the way every other consumer of the flag does.
      //
      // Worth stating because the difference is not visible from the outside:
      // when the mode is off, runtime-instance rows are never written, so an
      // empty runtime-instance list means either "no runtimes registered" or
      // "this server does not track them at all". Those need different
      // responses from a client, and nothing else on the API separates them.
      multiRuntimeEnabled: isMultiRuntimeEnabled(),
    };

    getStats.respond(res, 200, stats);
    return true;
  }

  if (getMetrics.match(req.method, pathSegments)) {
    getMetrics.respond(res, 200, {
      ...(await getSwarmMetrics()),
      retention: getDbRetentionStats(),
    });
    return true;
  }

  if (listScheduledTasks.match(req.method, pathSegments)) {
    const parsed = await listScheduledTasks.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const filters = {
      enabled: parsed.query.enabled !== undefined ? parsed.query.enabled === "true" : undefined,
      name: parsed.query.name || undefined,
      scheduleType: (parsed.query.scheduleType as "recurring" | "one_time") || undefined,
      hideCompleted:
        parsed.query.hideCompleted !== undefined
          ? parsed.query.hideCompleted !== "false"
          : undefined,
      targetType: parsed.query.targetType,
      workflowId: parsed.query.workflowId,
      scriptName: parsed.query.scriptName,
      limit: parsed.query.limit,
    };
    const favoriteScope = (await resolveHttpFavoriteOwner(req, myAgentId))?.scope;
    const favoriteOpts = { favoriteScope, itemType: "schedule" as const };
    // Opt-in: API, MCP and script callers that don't ask keep the full rows. Each row names
    // the extension that owns it (`managedBy`), as on `GET /api/schedules`.
    listScheduledTasks.respond(res, 200, {
      scheduledTasks:
        parsed.query.fields === "slim"
          ? await withManagedBy(
              "schedule",
              await withFavoriteFlags(
                await getScheduledTasks(filters, { slim: true }),
                favoriteOpts,
              ),
            )
          : await withManagedBy(
              "schedule",
              await withFavoriteFlags(await getScheduledTasks(filters), favoriteOpts),
            ),
    });
    return true;
  }

  if (getConcurrentContextRoute.match(req.method, pathSegments)) {
    const context = await getConcurrentContext(
      readableByFor(await resolveSessionActor(req, myAgentId)),
    );
    getConcurrentContextRoute.respond(res, 200, context);
    return true;
  }

  return false;
}
