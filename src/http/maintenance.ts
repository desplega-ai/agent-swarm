import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { getMaintenanceStatus, pauseMaintenance, resumeMaintenance } from "../be/maintenance-pause";
import { ActiveSessionSchema, RuntimeInstanceSchema } from "../types";
import { ensureHttpPermission } from "./config";
import { route } from "./route-def";

const MaintenancePauseSchema = z.object({
  pausedAt: z.string(),
  reason: z.string().nullable(),
});

const MaintenanceStatusSchema = z.object({
  pause: MaintenancePauseSchema.nullable(),
  ready: z
    .boolean()
    .describe(
      "True while paused with no active session, every runtime confirmed stopped, and no agent whose latest final profile sync failed or was followed by a worker write.",
    ),
  activeSessions: z.array(ActiveSessionSchema),
  runtimesNotStopped: z.array(RuntimeInstanceSchema.omit({ metadata: true, externalHandle: true })),
  syncBlockers: z.array(
    z.object({
      agentId: z.string(),
      agentName: z.string(),
      reason: z.enum(["failed", "late-write"]),
      receiptCreatedAt: z.string(),
    }),
  ),
});

const PAUSE_FORBIDDEN = "The maintenance pause requires the lead agent";

const getMaintenance = route({
  method: "get",
  path: "/api/maintenance",
  pattern: ["api", "maintenance"],
  summary: "Maintenance pause state and readiness for profile changes",
  description:
    "Whether the swarm is paused, and what still blocks a safe profile change: active sessions, runtimes not confirmed stopped (offline with no `terminateError`), and agents whose latest final profile sync receipt failed or was followed by a worker profile write.",
  tags: ["Maintenance"],
  responses: {
    200: { description: "Pause state and readiness", schema: MaintenanceStatusSchema },
    403: { description: "Caller may not read swarm-wide sessions and runtimes" },
  },
  // Lists every agent's sessions and runtimes, so it takes the pause permission, not plain read access.
  rbac: { permission: "config.write.any" },
});

const pauseRoute = route({
  method: "post",
  path: "/api/maintenance/pause",
  pattern: ["api", "maintenance", "pause"],
  summary: "Pause new work for maintenance",
  description:
    "Persistently stops task claims and offers on every poll and MCP claim, stops runtime pool provisioning, and drains pool runtimes. The profile PUT keeps working. Idempotent: a second call keeps the first pause. Survives an API restart.",
  tags: ["Maintenance"],
  body: z.object({ reason: z.string().max(500).optional() }).optional(),
  responses: {
    200: { description: "Paused", schema: MaintenanceStatusSchema },
    403: { description: "Caller may not pause the swarm" },
  },
  rbac: { permission: "config.write.any" },
});

const resumeRoute = route({
  method: "post",
  path: "/api/maintenance/resume",
  pattern: ["api", "maintenance", "resume"],
  summary: "Resume work after a maintenance pause",
  tags: ["Maintenance"],
  responses: {
    200: {
      description: "Resumed; `resumed` is false when the swarm was not paused",
      schema: z.object({ resumed: z.boolean() }),
    },
    403: { description: "Caller may not resume the swarm" },
  },
  rbac: { permission: "config.write.any" },
});

export async function handleMaintenance(
  req: IncomingMessage,
  res: ServerResponse,
  pathSegments: string[],
  queryParams: URLSearchParams,
): Promise<boolean> {
  if (getMaintenance.match(req.method, pathSegments)) {
    const parsed = await getMaintenance.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (!(await ensureHttpPermission(req, res, "config.write.any", PAUSE_FORBIDDEN))) return true;
    getMaintenance.respond(res, 200, await getMaintenanceStatus());
    return true;
  }

  if (pauseRoute.match(req.method, pathSegments)) {
    const parsed = await pauseRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (!(await ensureHttpPermission(req, res, "config.write.any", PAUSE_FORBIDDEN))) return true;
    await pauseMaintenance(parsed.body?.reason ?? null);
    pauseRoute.respond(res, 200, await getMaintenanceStatus());
    return true;
  }

  if (resumeRoute.match(req.method, pathSegments)) {
    const parsed = await resumeRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (!(await ensureHttpPermission(req, res, "config.write.any", PAUSE_FORBIDDEN))) return true;
    resumeRoute.respond(res, 200, { resumed: await resumeMaintenance() });
    return true;
  }

  return false;
}
