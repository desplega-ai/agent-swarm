import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { getApp } from "../apps/store";
import { normalizeAssetKey } from "../assets/key";
import { sourceMoveError, sourceOfKey } from "../assets/source-key";
import { auditAssetKeysAsync } from "../be/asset-key-audit";
import { AssetKeyAuthorizationError } from "../be/asset-key-auth";
import { resolveHttpAuditUserId, resolveHttpRequesterUserId } from "../be/audit-user";
import {
  AssetKeyMovesBlockedError,
  getRootTaskChain,
  getTaskById,
  listAssetSummaries,
  moveAssetKey,
  upsertAssetKeyMapping,
} from "../be/db";
import { detachAsset } from "../be/resources/asset-detach";
import { getScriptById } from "../be/scripts/db";
import { getSessionRoot } from "../be/session-shares";
import { getStorage } from "../be/storage";
import { can, type RbacResource } from "../rbac";
import {
  type AssetEntityType,
  AssetEntityTypeSchema,
  AssetKeyMappingSchema,
  AssetKeySchema,
  AssetSummarySchema,
  ExtensionAssetKindSchema,
  ManagedBySchema,
} from "../types";
import { getRequestAuth } from "../utils/request-auth-context";
import { authorizeHttpAssetKeyWrite } from "./asset-key-write";
import { requestPrincipal, requireAuthKind, writePrincipal } from "./request-principal";
import { route } from "./route-def";
import { canReadSession, hasSessionWrite, SESSION_READ_DENIED } from "./session-access";
import { jsonError, respondResourceError } from "./utils";

const AssetKeyAuditIssueSchema = z.object({
  severity: z.enum(["fatal", "warning"]),
  code: z.enum([
    "missing-key",
    "noncanonical-key",
    "unknown-personal-user",
    "missing-provider-mapping",
    "provider-mapping-drift",
  ]),
  entityType: AssetEntityTypeSchema,
  entityId: z.string(),
  message: z.string(),
});

const AssetKeyAuditResultSchema = z.object({
  ok: z.boolean(),
  structuralValid: z.boolean(),
  checked: z.number().int().min(0),
  fatalCount: z.number().int().min(0),
  warningCount: z.number().int().min(0),
  issues: z.array(AssetKeyAuditIssueSchema),
});

const keyAuditRoute = route({
  method: "get",
  path: "/api/assets/key-audit",
  pattern: ["api", "assets", "key-audit"],
  summary: "Audit asset namespace invariants",
  description:
    "Operator-only check for structural key validity, personal-user references, and logical provider mapping drift. Repeated logical keys are valid and are never reported as conflicts.",
  tags: ["Assets"],
  responses: {
    200: { description: "Asset namespace audit result", schema: AssetKeyAuditResultSchema },
    403: { description: "Operator access required" },
  },
});

const listAssetsRoute = route({
  method: "get",
  path: "/api/assets",
  pattern: ["api", "assets"],
  summary: "List lightweight cross-entity asset summaries",
  description:
    "Returns only entity type, ID, namespace key, label, update time, and optional provider reference. It never returns task briefs, page bodies, workflow definitions, secrets, or file bytes. Personal keys are namespace labels, not a privacy or read-visibility guarantee.",
  tags: ["Assets"],
  query: z.object({
    keyPrefix: AssetKeySchema.optional(),
    types: z
      .string()
      .optional()
      .describe("Comma-separated task,workflow,schedule,page,app,script,file list"),
    limit: z.coerce.number().int().min(1).max(1000).optional(),
  }),
  responses: {
    200: {
      description: "Lightweight asset summary list",
      schema: z.object({ assets: z.array(AssetSummarySchema), count: z.number().int() }),
    },
    400: { description: "Invalid entity type" },
  },
});

const registerMappingRoute = route({
  method: "post",
  path: "/api/assets/mappings",
  pattern: ["api", "assets", "mappings"],
  summary: "Register a logical namespace for a provider object",
  description:
    "Idempotently maps a provider tuple to a logical swarm key without moving, renaming, reading, or writing the remote object.",
  tags: ["Assets"],
  body: z.object({
    providerId: z.string().min(1),
    orgId: z.string().optional(),
    driveId: z.string().optional(),
    providerKey: z.string().min(1),
    key: AssetKeySchema.optional(),
  }),
  responses: {
    200: { description: "Mapping registered", schema: AssetKeyMappingSchema },
    400: { description: "Invalid provider tuple or namespace" },
    403: { description: "Operator access required or personal namespace not authorized" },
  },
  rbac: {
    ungated: "operator authentication is checked explicitly before provider metadata registration",
  },
});

function ensureOperator(req: IncomingMessage, res: ServerResponse): boolean {
  return requireAuthKind(req, res, ["operator"], "Operator access required") !== null;
}

const moveAssetBodySchema = z.object({ key: AssetKeySchema });
const moveGenericAssetBodySchema = moveAssetBodySchema.extend({
  cascade: z
    .boolean()
    .optional()
    .describe("For tasks only, also move every descendant task recursively through parentTaskId."),
});
const moveAssetSuccessSchema = z.object({
  entityType: AssetEntityTypeSchema,
  id: z.string(),
  key: AssetKeySchema,
  movedTaskIds: z.array(z.string()).optional(),
});
const moveAssetResponses = {
  200: { description: "Asset namespace updated", schema: moveAssetSuccessSchema },
  400: { description: "Invalid namespace" },
  403: { description: "Move not authorized" },
  404: { description: "Asset not found" },
  409: { description: "Moves blocked until audit warnings are repaired" },
} as const;

// Register permission-specific paths before the polymorphic fallback so RBAC
// admission can preserve each resource's mutation posture for scoped roles.
const moveAppAssetRoute = route({
  method: "patch",
  path: "/api/assets/app/{id}/key",
  pattern: ["api", "assets", "app", null, "key"],
  summary: "Move an app to another logical namespace",
  tags: ["Assets"],
  params: z.object({ id: z.string().min(1) }),
  body: moveAssetBodySchema,
  responses: moveAssetResponses,
  rbac: { permission: "app.manage" },
});

const moveScriptAssetRoute = route({
  method: "patch",
  path: "/api/assets/script/{id}/key",
  pattern: ["api", "assets", "script", null, "key"],
  summary: "Move a script to another logical namespace",
  tags: ["Assets"],
  params: z.object({ id: z.string().min(1) }),
  body: moveAssetBodySchema,
  responses: moveAssetResponses,
  rbac: { permission: "script.global.write" },
});

const moveAssetRoute = route({
  method: "patch",
  path: "/api/assets/{entityType}/{id}/key",
  pattern: ["api", "assets", null, null, "key"],
  summary: "Move an asset to another logical namespace",
  description:
    "Updates namespace metadata only. Provider-backed files keep the same provider key, org, and drive; no remote move occurs. Personal keys are labels, not a privacy guarantee.",
  tags: ["Assets"],
  params: z.object({ entityType: AssetEntityTypeSchema, id: z.string().min(1) }),
  body: moveGenericAssetBodySchema,
  responses: moveAssetResponses,
  rbac: {
    ungated:
      "preserves each entity's current mutation posture; task moves use task.fs.mutate, app moves use app.manage, scripts preserve agent ownership/global-lead rules, file moves require operator authentication, and personal destinations require a matching trusted user",
  },
});

const detachAssetRoute = route({
  method: "post",
  path: "/api/assets/{kind}/{id}/detach",
  pattern: ["api", "assets", null, null, "detach"],
  operationId: "assets_detach_from_extension",
  summary: "Detach an asset from its extension",
  description:
    "Takes a script, schedule, workflow, skill, app or page out of the extension that manages it. An agent profile cannot be detached (400): only its extension updates or removes it. Its tracking state becomes `replaced`: the extension fields become editable, and extension upgrades skip the asset. Deletes and copies nothing. Idempotent: `detached` is false when the asset was already replaced. An agent that detaches a page becomes its owner, also when a person detached it before. Needs `extension.asset.detach`: the agent that installed the extension, a lead, the operator or a user (with RBAC on, an admin user). Recorded in the RBAC audit and in the extension's run log (`asset.detach`).",
  tags: ["Assets"],
  params: z.object({ kind: ExtensionAssetKindSchema, id: z.string().min(1) }),
  responses: {
    200: {
      description: "The asset is detached",
      schema: z.object({
        kind: ExtensionAssetKindSchema,
        id: z.string(),
        name: z.string(),
        detached: z.boolean(),
        managedBy: ManagedBySchema,
      }),
    },
    400: { description: "The kind is agent-profile, which cannot be detached" },
    403: { description: "Not the extension's owner, a lead, the operator or a user" },
    404: { description: "Asset not found, or no extension manages it" },
    409: { description: "Assets of a built-in extension cannot be detached" },
  },
  rbac: { permission: "extension.asset.detach" },
});

export async function canMutateTaskNamespace(
  task: { id: string; agentId: string | null; creatorAgentId?: string },
  myAgentId: string | undefined,
  req: IncomingMessage,
): Promise<boolean> {
  const resource: RbacResource = {
    kind: "task",
    taskId: task.id,
    agentId: task.agentId,
    creatorAgentId: task.creatorAgentId,
  };
  const principal = await requestPrincipal(req, myAgentId);
  if (!principal) return false;
  return can({ principal, verb: "task.fs.mutate", resource, source: "http" }).allow;
}

async function canManageAppNamespace(
  id: string,
  req: IncomingMessage,
  myAgentId: string | undefined,
): Promise<boolean> {
  const principal = await requestPrincipal(req, myAgentId);
  return (
    !!principal &&
    can({ principal, verb: "app.manage", resource: { kind: "app", appId: id }, source: "http" })
      .allow
  );
}

async function canManageScriptNamespace(
  script: NonNullable<Awaited<ReturnType<typeof getScriptById>>>,
  req: IncomingMessage,
  myAgentId: string | undefined,
): Promise<boolean> {
  const principal = await requestPrincipal(req, myAgentId);
  if (!principal) return false;
  if (principal.kind === "operator") return true;
  if (principal.kind !== "agent") return false;
  if (script.scope === "agent") return script.scopeId === principal.agentId;
  return can({
    principal,
    verb: "script.global.write",
    resource: { kind: "owned", scope: "global" },
    source: "http",
  }).allow;
}

export async function handleAssets(
  req: IncomingMessage,
  res: ServerResponse,
  pathSegments: string[],
  queryParams: URLSearchParams,
  myAgentId: string | undefined,
): Promise<boolean> {
  if (keyAuditRoute.match(req.method, pathSegments)) {
    const parsed = await keyAuditRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (!ensureOperator(req, res)) return true;
    // One read-only transaction: the audit sees one snapshot and never another
    // request's uncommitted writes on the shared connection.
    const audit = await getStorage().transaction(() => auditAssetKeysAsync(), { readOnly: true });
    keyAuditRoute.respond(res, 200, audit);
    return true;
  }

  if (listAssetsRoute.match(req.method, pathSegments)) {
    const parsed = await listAssetsRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const types: AssetEntityType[] = [];
    for (const token of parsed.query.types?.split(",").map((value) => value.trim()) ?? []) {
      if (!token) continue;
      const result = AssetEntityTypeSchema.safeParse(token);
      if (!result.success) {
        jsonError(res, `Invalid asset entity type: ${token}`, 400);
        return true;
      }
      types.push(result.data);
    }
    const assets = await listAssetSummaries({
      keyPrefix: parsed.query.keyPrefix,
      types: types.length > 0 ? types : undefined,
      limit: parsed.query.limit,
    });
    listAssetsRoute.respond(res, 200, { assets, count: assets.length });
    return true;
  }

  if (registerMappingRoute.match(req.method, pathSegments)) {
    const parsed = await registerMappingRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (!ensureOperator(req, res)) return true;
    try {
      const actor = await resolveHttpRequesterUserId(req, myAgentId);
      const key = parsed.body.key
        ? await authorizeHttpAssetKeyWrite(req, myAgentId, parsed.body.key, actor)
        : undefined;
      const mapping = await upsertAssetKeyMapping({
        providerId: parsed.body.providerId,
        providerOrgId: parsed.body.orgId,
        providerDriveId: parsed.body.driveId,
        providerKey: parsed.body.providerKey,
        key,
        createdBy: actor ?? undefined,
        updatedBy: actor ?? undefined,
      });
      registerMappingRoute.respond(res, 200, mapping);
    } catch (error) {
      if (error instanceof AssetKeyAuthorizationError) {
        jsonError(res, error.message, error.statusCode);
        return true;
      }
      jsonError(res, error instanceof Error ? error.message : String(error), 400);
    }
    return true;
  }

  if (detachAssetRoute.match(req.method, pathSegments)) {
    const parsed = await detachAssetRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    try {
      const result = await detachAsset(
        await writePrincipal(getRequestAuth(req), myAgentId),
        parsed.params.kind,
        parsed.params.id,
        {
          userId: await resolveHttpAuditUserId(req, myAgentId),
          agentId: myAgentId ?? null,
        },
      );
      detachAssetRoute.respond(res, 200, result);
    } catch (error) {
      if (respondResourceError(res, error)) return true;
      throw error;
    }
    return true;
  }

  if (
    moveAppAssetRoute.match(req.method, pathSegments) ||
    moveScriptAssetRoute.match(req.method, pathSegments) ||
    moveAssetRoute.match(req.method, pathSegments)
  ) {
    const parsed = await moveAssetRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (parsed.body.cascade && parsed.params.entityType !== "task") {
      jsonError(res, "Cascade is only supported for task namespace moves", 400);
      return true;
    }
    if (parsed.params.entityType === "file" && !ensureOperator(req, res)) return true;
    let descendantTaskIds: string[] | undefined;
    if (parsed.params.entityType === "task") {
      const task = await getTaskById(parsed.params.id);
      if (!task) {
        jsonError(res, "Asset not found", 404);
        return true;
      }
      if (!(await hasSessionWrite(req, myAgentId, task.id))) {
        jsonError(
          res,
          (await canReadSession(req, myAgentId, task.id))
            ? "You can view this session but not move it."
            : SESSION_READ_DENIED,
          403,
        );
        return true;
      }
      const destination = normalizeAssetKey(parsed.body.key);
      if (sourceOfKey(destination)) {
        // The session root's own source key is the only allowed source key
        // (Undo). A root we cannot load allows none.
        const rootId = task.parentTaskId ? (await getSessionRoot(task.id))?.id : task.id;
        const root = rootId === task.id ? task : rootId ? await getTaskById(rootId) : null;
        const sourceError = sourceMoveError(destination, root ?? { id: task.id });
        if (sourceError) {
          jsonError(res, sourceError, 400);
          return true;
        }
      }
      // Only the tasks checked here move: a subtask created after this read stays put.
      const tasks = parsed.body.cascade ? await getRootTaskChain(task.id) : [task];
      for (const target of tasks) {
        if (!(await canMutateTaskNamespace(target, myAgentId, req))) {
          jsonError(res, "Not authorized to move this task namespace", 403);
          return true;
        }
      }
      descendantTaskIds = tasks
        .filter((target) => target.id !== task.id)
        .map((target) => target.id);
    }
    if (parsed.params.entityType === "app") {
      if (!(await getApp(parsed.params.id))) {
        jsonError(res, "Asset not found", 404);
        return true;
      }
      if (!(await canManageAppNamespace(parsed.params.id, req, myAgentId))) {
        jsonError(res, "Not authorized to move this app namespace", 403);
        return true;
      }
    }
    if (parsed.params.entityType === "script") {
      const script = await getScriptById(parsed.params.id);
      if (!script) {
        jsonError(res, "Asset not found", 404);
        return true;
      }
      if (!(await canManageScriptNamespace(script, req, myAgentId))) {
        jsonError(res, "Not authorized to move this script namespace", 403);
        return true;
      }
    }

    try {
      const actor = await resolveHttpRequesterUserId(req, myAgentId);
      const key = await authorizeHttpAssetKeyWrite(req, myAgentId, parsed.body.key, actor);
      const moved = await moveAssetKey({
        entityType: parsed.params.entityType,
        id: parsed.params.id,
        key,
        changedBy: actor ?? undefined,
        changedByAgentId: myAgentId,
        descendantTaskIds,
      });
      if (!moved) {
        jsonError(res, "Asset not found", 404);
        return true;
      }
      moveAssetRoute.respond(res, 200, {
        entityType: parsed.params.entityType,
        id: parsed.params.id,
        key,
        ...moved,
      });
    } catch (error) {
      if (error instanceof AssetKeyAuthorizationError) {
        jsonError(res, error.message, error.statusCode);
        return true;
      }
      const message = error instanceof Error ? error.message : String(error);
      jsonError(res, message, error instanceof AssetKeyMovesBlockedError ? 409 : 400);
    }
    return true;
  }

  return false;
}
