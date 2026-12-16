import type { IncomingMessage, ServerResponse } from "node:http";
import { isBuiltinExtensionName } from "@desplega/extensions/install-policy";
import { z } from "zod";
import { resolveHttpAuditUserId } from "../be/audit-user";
import { ExtensionAssetConflictError } from "../be/extensions/assets";
import {
  ExtensionOwnershipError,
  ExtensionSourceConflict,
  getExtensionById,
  getExtensionByName,
  getExtensionFiles,
  listExtensionRuns,
  listExtensions,
  listExtensionVersions,
  parseStoredManifest,
} from "../be/extensions/db";
import { listReplacedAssets, restoreReplacedAsset } from "../be/extensions/replaced-assets";
import { restoreFailure } from "../be/extensions/replacement-error";
import { restoreCaller } from "../be/extensions/restore-authorization";
import { validateBundle } from "../be/extensions/validate";
import { getStorage } from "../be/storage";
import { getCatalogEntry, getExtensionCatalog } from "../extensions/catalog";
import { EXTENSION_TYPE_DEFINITIONS } from "../extensions/contract-types.generated";
import { extensionOperations, supportedExtensionOperations } from "../extensions/identity";
import {
  activateVersion,
  disableExtension,
  ExtensionAssetsInvalidError,
  ExtensionLifecycleError,
  enableExtension,
  type InstallWithAssetsResult,
  installExtensionWithAssets,
  patchExtension,
  uninstallExtension,
} from "../extensions/lifecycle";
import { ExtensionConfigError } from "../extensions/loader";
import {
  can,
  LEGACY_RULES,
  type PermissionVerb,
  type RbacPrincipal,
  type RbacResource,
} from "../rbac";
import {
  type Extension,
  ExtensionCatalogItemSchema,
  ExtensionDetailSchema,
  ExtensionInstallBodySchema,
  type ExtensionManifest,
  ExtensionManifestSchema,
  ExtensionRunSchema,
  ExtensionSchema,
  ExtensionVersionSchema,
  ReplacedAssetSchema,
  RestoreAssetInputSchema,
  RestoreAssetResultSchema,
} from "../types";
import { isEnvFlagEnabled } from "../utils/env-flag";
import { getRequestAuth } from "../utils/request-auth-context";
import { scrubSecrets } from "../utils/secret-scrubber";
import { agentFirstPrincipal, refuseRestrictedWrite } from "./request-principal";
import { route } from "./route-def";
import { json, jsonError } from "./utils";

const idParamsSchema = z.object({ id: z.string().min(1) });

class InlineInstallDisabledError extends Error {}

/**
 * Inline bundles run arbitrary code with API-process privileges once enabled, so they stay off
 * until the operator opts in. Runs before schema validation so a disabled install names the
 * switch instead of reporting manifest errors. Read per request: a `swarm_config` reload applies.
 */
function gateInlineInstall(body: unknown): unknown {
  if (
    typeof body === "object" &&
    body !== null &&
    ("manifest" in body || "files" in body) &&
    !isEnvFlagEnabled("EXTENSION_ALLOW_INLINE_INSTALL", false)
  ) {
    throw new InlineInstallDisabledError(
      'Inline extension bundles are disabled (EXTENSION_ALLOW_INLINE_INSTALL is off). Install a predefined extension by name: {"template": "<name>"} (see GET /api/extensions/catalog).',
    );
  }
  return body;
}

const ExtensionAssetRefSchema = z.object({
  kind: z.enum(["script", "schedule", "workflow", "skill", "agent-profile"]),
  name: z.string(),
});

const ExtensionAssetsReconcileSchema = z
  .object({
    created: z.array(ExtensionAssetRefSchema),
    updated: z.array(ExtensionAssetRefSchema),
    skipped: z.array(ExtensionAssetRefSchema),
    deleted: z.array(ExtensionAssetRefSchema),
    detached: z.array(ExtensionAssetRefSchema),
  })
  .describe(
    "Asset changes made by this install. Null when the installed version is staged, not active.",
  );

const installRoute = route({
  method: "post",
  path: "/api/extensions/install",
  pattern: ["api", "extensions", "install"],
  operationId: "extensions_install",
  summary: "Install an extension from the catalog or an inline bundle",
  description:
    "Installs the named `template` from `GET /api/extensions/catalog`, or an inline `manifest` plus `files`. Inline bundles are rejected with `inline_install_disabled` unless `EXTENSION_ALLOW_INLINE_INSTALL` is on, and then only lead, operator, and dashboard-user callers may send them (workers get 403). Any authenticated agent can install a catalog draft owned by its agent ID. Workers can update only their own bundles. A new extension is always disabled; activation remains lead/operator-only.",
  tags: ["Extensions"],
  body: z.preprocess(gateInlineInstall, ExtensionInstallBodySchema),
  responses: {
    200: {
      description: "Installed extension",
      schema: z.object({
        extension: ExtensionSchema,
        manifest: ExtensionManifestSchema,
        contentDeduped: z.boolean(),
        assets: ExtensionAssetsReconcileSchema.nullable(),
      }),
    },
    400: {
      description:
        "Inline install disabled, invalid body (template and manifest/files are mutually exclusive), or bundle validation failed",
    },
    403: { description: "Permission denied, including inline bundles from workers" },
    404: { description: "Template not found in the catalog" },
    409: { description: "The extension name is reserved for a built-in package" },
  },
  rbac: { permission: "extension.write" },
});

const catalogRoute = route({
  method: "get",
  path: "/api/extensions/catalog",
  pattern: ["api", "extensions", "catalog"],
  operationId: "extensions_catalog",
  summary: "List predefined extensions available to install",
  tags: ["Extensions"],
  responses: {
    200: {
      description: "Predefined extensions with their installed state",
      schema: z.object({ extensions: z.array(ExtensionCatalogItemSchema) }),
    },
  },
});

const listRoute = route({
  method: "get",
  path: "/api/extensions",
  pattern: ["api", "extensions"],
  operationId: "extensions_list",
  summary: "List installed extensions",
  tags: ["Extensions"],
  responses: {
    200: {
      description: "Installed extensions",
      schema: z.object({ extensions: z.array(ExtensionSchema) }),
    },
  },
});

const typeDefsRoute = route({
  method: "get",
  path: "/api/extensions/type-defs",
  pattern: ["api", "extensions", "type-defs"],
  operationId: "extensions_type_defs",
  summary: "Get extension authoring type definitions",
  tags: ["Extensions"],
  responses: {
    200: {
      description: "Generated swarm-extension.d.ts",
      unstructured: "Plain TypeScript declaration text",
    },
  },
});

const replacedAssetsRoute = route({
  method: "get",
  path: "/api/extensions/replaced-assets",
  pattern: ["api", "extensions", "replaced-assets"],
  operationId: "extensions_replaced_assets",
  summary: "List preserved local copies and the names of changed fields",
  tags: ["Extensions"],
  responses: {
    200: {
      description: "Local copies available for review",
      schema: z.object({ assets: z.array(ReplacedAssetSchema) }),
    },
  },
});

const restoreAssetRoute = route({
  method: "post",
  path: "/api/extensions/{id}/assets/{kind}/{assetId}/restore",
  pattern: ["api", "extensions", null, "assets", null, null, "restore"],
  operationId: "extensions_restore_asset",
  summary: "Preserve a recovery copy and restore the reviewed extension asset",
  description:
    "Admins and operators can confirm a restore directly. A Lead must supply the approval request ID for this revision.",
  tags: ["Extensions"],
  params: z.object({
    id: RestoreAssetInputSchema.shape.extensionId,
    kind: RestoreAssetInputSchema.shape.kind,
    assetId: RestoreAssetInputSchema.shape.assetId,
  }),
  body: RestoreAssetInputSchema.pick({ reviewRevision: true, approvalRequestId: true }),
  bodyRequired: true,
  responses: {
    200: {
      description: "Restored asset and independent recovery copy",
      schema: RestoreAssetResultSchema,
    },
    400: { description: "Invalid restore request" },
    403: { description: "The caller lacks permission or a matching admin approval" },
    409: {
      description:
        "The review is stale or the server cannot preserve the copy. Request a fresh review.",
    },
    422: { description: "The server cannot restore this asset" },
  },
  rbac: { permission: "extension.write" },
});

const getRoute = route({
  method: "get",
  path: "/api/extensions/{id}",
  pattern: ["api", "extensions", null],
  operationId: "extensions_get",
  summary: "Get an extension bundle",
  tags: ["Extensions"],
  params: idParamsSchema,
  responses: {
    200: {
      description: "Extension bundle",
      schema: ExtensionDetailSchema,
    },
    404: { description: "Extension not found" },
  },
});

const versionsRoute = route({
  method: "get",
  path: "/api/extensions/{id}/versions",
  pattern: ["api", "extensions", null, "versions"],
  operationId: "extensions_versions",
  summary: "List extension versions",
  tags: ["Extensions"],
  params: idParamsSchema,
  responses: {
    200: {
      description: "Extension versions",
      schema: z.object({
        versions: z.array(ExtensionVersionSchema.extend({ operations: z.array(z.string()) })),
      }),
    },
    404: { description: "Extension not found" },
  },
});

const runsRoute = route({
  method: "get",
  path: "/api/extensions/{id}/runs",
  pattern: ["api", "extensions", null, "runs"],
  operationId: "extensions_runs",
  summary: "List extension run log entries",
  tags: ["Extensions"],
  params: idParamsSchema,
  query: z.object({ limit: z.coerce.number().int().min(1).max(500).optional() }),
  responses: {
    200: {
      description: "Extension run log",
      schema: z.object({ runs: z.array(ExtensionRunSchema) }),
    },
    404: { description: "Extension not found" },
  },
});

const patchRoute = route({
  method: "patch",
  path: "/api/extensions/{id}",
  pattern: ["api", "extensions", null],
  operationId: "extensions_update",
  summary: "Update extension priority, config, or description",
  description:
    "Workers may edit their own disabled extensions. Leads, operators, and dashboard users retain access to all extensions.",
  tags: ["Extensions"],
  params: idParamsSchema,
  body: z
    .object({
      priority: z.number().int().optional(),
      config: z.record(z.string(), z.unknown()).optional(),
      description: z.string().optional(),
    })
    .strict(),
  responses: {
    200: { description: "Updated extension", schema: z.object({ extension: ExtensionSchema }) },
    400: { description: "Extension config validation failed" },
    403: { description: "Permission denied" },
    404: { description: "Extension not found" },
  },
  rbac: { permission: "extension.write" },
});

const deleteRoute = route({
  method: "delete",
  path: "/api/extensions/{id}",
  pattern: ["api", "extensions", null],
  operationId: "extensions_delete",
  summary: "Uninstall a disabled extension",
  description:
    "Workers may uninstall their own disabled extensions. Leads, operators, and dashboard users retain access to all extensions.",
  tags: ["Extensions"],
  params: idParamsSchema,
  responses: {
    200: {
      description: "Extension uninstalled",
      schema: z.object({
        deleted: z.literal(true),
        assets: z.object({
          deleted: z.array(ExtensionAssetRefSchema),
          detached: z.array(ExtensionAssetRefSchema),
        }),
      }),
    },
    403: { description: "Permission denied" },
    404: { description: "Extension not found" },
    409: { description: "Enabled or built-in extensions cannot be uninstalled" },
  },
  rbac: { permission: "extension.write" },
});

const enableRoute = route({
  method: "post",
  path: "/api/extensions/{id}/enable",
  pattern: ["api", "extensions", null, "enable"],
  operationId: "extensions_enable",
  summary: "Enable an extension",
  description:
    "Loads and enables an extension. Available to leads, operators, and dashboard users.",
  tags: ["Extensions"],
  params: idParamsSchema,
  responses: {
    200: { description: "Enabled extension", schema: z.object({ extension: ExtensionSchema }) },
    400: { description: "Extension load or config validation failed" },
    403: { description: "Permission denied" },
    404: { description: "Extension not found" },
  },
  rbac: { permission: "extension.activate" },
});

const disableRoute = route({
  method: "post",
  path: "/api/extensions/{id}/disable",
  pattern: ["api", "extensions", null, "disable"],
  operationId: "extensions_disable",
  summary: "Disable an extension",
  description:
    "Unloads and disables an extension. Available to leads, operators, and dashboard users.",
  tags: ["Extensions"],
  params: idParamsSchema,
  responses: {
    200: { description: "Disabled extension", schema: z.object({ extension: ExtensionSchema }) },
    403: { description: "Permission denied" },
    404: { description: "Extension not found" },
    409: { description: "Required built-in extensions must stay enabled" },
  },
  rbac: { permission: "extension.activate" },
});

const activateVersionRoute = route({
  method: "post",
  path: "/api/extensions/{id}/activate-version",
  pattern: ["api", "extensions", null, "activate-version"],
  operationId: "extensions_activate_version",
  summary: "Activate an extension version",
  description: "Activates a stored version. Available to leads, operators, and dashboard users.",
  tags: ["Extensions"],
  params: idParamsSchema,
  body: z.object({ version: z.number().int().min(1) }).strict(),
  responses: {
    200: { description: "Activated extension", schema: z.object({ extension: ExtensionSchema }) },
    400: { description: "Extension load or config validation failed" },
    403: { description: "Permission denied" },
    409: { description: "Only a server upgrade can activate a built-in version" },
    404: { description: "Extension or version not found" },
  },
  rbac: { permission: "extension.activate" },
});

/** Operator-supplied config may carry tokens; scrub before it leaves the API. */
function redactExtension<T extends { configJson: string }>(extension: T): T {
  return { ...extension, configJson: scrubSecrets(extension.configJson) };
}

// Matches every marker shape `scrubSecrets` emits: env-key names (`EXT_TOKEN`) and
// structural pattern names (`github_token`, `sk-ant`).
const REDACTED_CONFIG_VALUE = /^\[REDACTED:[A-Za-z0-9_.:-]+\]$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Walk `incoming` alongside `stored`; wherever the operator submitted an unchanged
 * redaction placeholder, restore the stored value at that path (objects and arrays
 * are recursed so nested secrets survive a dashboard round trip).
 */
function restoreRedacted(incoming: unknown, stored: unknown): unknown {
  if (typeof incoming === "string") {
    return REDACTED_CONFIG_VALUE.test(incoming) && stored !== undefined ? stored : incoming;
  }
  if (Array.isArray(incoming)) {
    const storedArray = Array.isArray(stored) ? stored : [];
    return incoming.map((item, index) => restoreRedacted(item, storedArray[index]));
  }
  if (isPlainObject(incoming)) {
    const storedObject = isPlainObject(stored) ? stored : {};
    return Object.fromEntries(
      Object.entries(incoming).map(([key, value]) => [
        key,
        restoreRedacted(value, storedObject[key]),
      ]),
    );
  }
  return incoming;
}

function preserveRedactedConfigValues(
  incoming: Record<string, unknown>,
  storedJson: string,
): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(storedJson);
  } catch {
    parsed = {};
  }
  return restoreRedacted(incoming, parsed) as Record<string, unknown>;
}

/**
 * Prefer the supplied X-Agent-ID even when the request carries the shared API key.
 * This prevents agents from using that key to bypass the route's declared RBAC permission.
 */
async function extensionPrincipal(
  req: IncomingMessage,
  callerAgentId: string | undefined,
): Promise<RbacPrincipal> {
  return agentFirstPrincipal(req, callerAgentId, { unauthenticatedFallback: "anonymous-agent" });
}

/** Restrict ordinary agents; retain the existing blanket access for elevated writers. */
function ownerOnlyAgentId(principal: RbacPrincipal): string | undefined {
  return principal.kind === "agent" &&
    !LEGACY_RULES["lead-or-operator-or-user"].evaluate(principal, undefined)
    ? principal.agentId
    : undefined;
}

async function requirePermission(
  req: IncomingMessage,
  res: ServerResponse,
  callerAgentId: string | undefined,
  verb: Extract<
    PermissionVerb,
    "extension.write" | "extension.activate" | "extension.install.inline"
  >,
  resource: RbacResource = { kind: "none" },
): Promise<RbacPrincipal | null> {
  const principal = await extensionPrincipal(req, callerAgentId);
  const decision = can({ principal, verb, resource, source: "http" });
  if (decision.allow) return principal;
  jsonError(res, `Forbidden: ${decision.reason}`, 403);
  return null;
}

function respondLifecycleError(res: ServerResponse, error: unknown): void {
  if (
    error instanceof ExtensionAssetsInvalidError ||
    error instanceof ExtensionAssetConflictError
  ) {
    json(res, { error: "extension_validation_failed", diagnostics: error.diagnostics }, 400);
    return;
  }
  const status =
    error instanceof ExtensionOwnershipError
      ? 403
      : error instanceof ExtensionConfigError
        ? 400
        : error instanceof ExtensionLifecycleError
          ? error.status
          : 500;
  jsonError(res, scrubSecrets(error instanceof Error ? error.message : String(error)), status);
}

export async function handleExtensions(
  req: IncomingMessage,
  res: ServerResponse,
  pathSegments: string[],
  queryParams: URLSearchParams,
  agentId?: string,
): Promise<boolean> {
  if (installRoute.match(req.method, pathSegments)) {
    let parsed: Awaited<ReturnType<typeof installRoute.parse>>;
    try {
      parsed = await installRoute.parse(req, res, pathSegments, queryParams);
    } catch (error) {
      if (!(error instanceof InlineInstallDisabledError)) throw error;
      json(res, { error: "inline_install_disabled", message: error.message }, 400);
      return true;
    }
    if (!parsed) return true;
    // An install creates the extension's workflow, schedule and skill.
    if (await refuseRestrictedWrite(req, res, agentId, "workflow.write.any")) return true;
    const { template: templateName, manifest: inlineManifest, files: inlineFiles } = parsed.body;
    let source: { manifest: ExtensionManifest; files: Record<string, string> };
    if (templateName && isBuiltinExtensionName(templateName)) {
      jsonError(res, "This extension name is reserved for a built-in package", 409);
      return true;
    }
    if (inlineManifest !== undefined && inlineFiles !== undefined) {
      // The flag was checked while parsing; the caller's role is checked here.
      if (!(await requirePermission(req, res, agentId, "extension.install.inline"))) return true;
      source = { manifest: inlineManifest, files: inlineFiles };
    } else {
      // The body schema guarantees a template here.
      const template = getCatalogEntry(templateName ?? "");
      if (!template) {
        json(
          res,
          {
            error: "extension_template_not_found",
            message: `No predefined extension named "${templateName}"`,
          },
          404,
        );
        return true;
      }
      source = { manifest: template.manifest, files: template.files };
    }
    const existing = await getExtensionByName(source.manifest.name);
    const principal = await requirePermission(req, res, agentId, "extension.write", {
      kind: "extension",
      extensionId: existing?.id,
      createdByAgentId: existing?.createdByAgentId,
    });
    if (!principal) return true;
    if (isBuiltinExtensionName(source.manifest.name)) {
      jsonError(res, "This extension name is reserved for a built-in package", 409);
      return true;
    }
    const validation = await validateBundle(source);
    if (!validation.ok) {
      json(res, { error: "extension_validation_failed", diagnostics: validation.diagnostics }, 400);
      return true;
    }
    const writerAgentId = principal.kind === "agent" ? principal.agentId : undefined;
    const updatedBy = await resolveHttpAuditUserId(req, writerAgentId);
    const shouldActivate = principal.kind !== "agent" && existing?.enabled === true;
    // Enforce ownership again inside the upsert transaction: validation can yield
    // while another agent installs the same name.
    const ownerOnly = ownerOnlyAgentId(principal);
    let result: InstallWithAssetsResult;
    try {
      result = await installExtensionWithAssets({
        source: templateName ? "catalog" : "inline",
        manifest: validation.manifest,
        files: source.files,
        priority: parsed.body.priority,
        config:
          existing && parsed.body.config
            ? preserveRedactedConfigValues(parsed.body.config, existing.configJson)
            : parsed.body.config,
        agentId: writerAgentId,
        createdBy: updatedBy,
        activate: shouldActivate,
        ownerOnly,
      });
    } catch (error) {
      if (
        error instanceof ExtensionAssetsInvalidError ||
        error instanceof ExtensionAssetConflictError
      ) {
        json(res, { error: "extension_validation_failed", diagnostics: error.diagnostics }, 400);
        return true;
      }
      if (error instanceof ExtensionLifecycleError || error instanceof ExtensionConfigError) {
        respondLifecycleError(res, error);
        return true;
      }
      if (error instanceof ExtensionSourceConflict) {
        jsonError(res, error.message, 409);
        return true;
      }
      if (!(error instanceof ExtensionOwnershipError)) throw error;
      jsonError(res, error.message, 403);
      return true;
    }
    const extension = result.extension;
    installRoute.respond(res, 200, {
      extension: redactExtension(extension),
      manifest: validation.manifest,
      contentDeduped: result.contentDeduped,
      assets: result.assets,
    });
    return true;
  }

  if (listRoute.match(req.method, pathSegments)) {
    const parsed = await listRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    listRoute.respond(res, 200, { extensions: (await listExtensions()).map(redactExtension) });
    return true;
  }

  if (catalogRoute.match(req.method, pathSegments)) {
    const parsed = await catalogRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const installed = new Map((await listExtensions()).map((row) => [row.name, row]));
    const extensions = Object.values(getExtensionCatalog()).map((entry) => {
      const row = installed.get(entry.manifest.name);
      const { hooks: _hooks, ...declared } = entry.manifest.assets;
      return {
        name: entry.manifest.name,
        description: entry.manifest.description,
        version: entry.manifest.version,
        manifestFile: entry.manifestFile,
        hasHooks: !!entry.manifest.assets.hooks,
        operations: extensionOperations(entry.manifest, entry.files),
        assets: Object.fromEntries(
          Object.entries(declared).map(([kind, list]) => [kind, list?.length ?? 0]),
        ),
        readme: entry.readme,
        installed: row ? { id: row.id, version: row.version, enabled: row.enabled } : null,
      };
    });
    catalogRoute.respond(res, 200, { extensions });
    return true;
  }

  if (typeDefsRoute.match(req.method, pathSegments)) {
    const parsed = await typeDefsRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    res.end(EXTENSION_TYPE_DEFINITIONS);
    return true;
  }

  if (versionsRoute.match(req.method, pathSegments)) {
    const parsed = await versionsRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (!(await getExtensionById(parsed.params.id))) {
      jsonError(res, "Extension not found", 404);
      return true;
    }
    versionsRoute.respond(res, 200, {
      versions: await Promise.all(
        (await listExtensionVersions(parsed.params.id)).map(async (version) => ({
          ...version,
          operations: await supportedExtensionOperations({
            extensionId: parsed.params.id,
            version: version.version,
          }),
        })),
      ),
    });
    return true;
  }

  if (runsRoute.match(req.method, pathSegments)) {
    const parsed = await runsRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (!(await getExtensionById(parsed.params.id))) {
      jsonError(res, "Extension not found", 404);
      return true;
    }
    runsRoute.respond(res, 200, {
      runs: await listExtensionRuns(parsed.params.id, parsed.query.limit),
    });
    return true;
  }

  if (replacedAssetsRoute.match(req.method, pathSegments)) {
    replacedAssetsRoute.respond(res, 200, { assets: await listReplacedAssets() });
    return true;
  }

  if (restoreAssetRoute.match(req.method, pathSegments)) {
    const parsed = await restoreAssetRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const { id, kind, assetId } = parsed.params;
    try {
      const restored = await restoreReplacedAsset(
        { extensionId: id, kind, assetId, ...parsed.body },
        restoreCaller(getRequestAuth(req), agentId, "http"),
      );
      restoreAssetRoute.respond(res, 200, restored);
    } catch (error) {
      const failure = restoreFailure(error);
      jsonError(res, failure.message, failure.status);
    }
    return true;
  }

  if (getRoute.match(req.method, pathSegments)) {
    const parsed = await getRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const extension = await getExtensionById(parsed.params.id);
    if (!extension) {
      jsonError(res, "Extension not found", 404);
      return true;
    }
    getRoute.respond(res, 200, {
      extension: redactExtension(extension),
      manifest: parseStoredManifest(extension, extension.manifestJson),
      operations: await supportedExtensionOperations({
        extensionId: extension.id,
        version: extension.version,
      }),
      activeOperations: await supportedExtensionOperations({
        extensionId: extension.id,
        version: extension.activeVersion,
      }),
      files: await getExtensionFiles(extension.id),
      dependentCopies: await getStorage().repos.extensions.listDependentCopies(extension.id),
      assets: (await getStorage().repos.extensions.listManagedAssets(extension.id)).map(
        (asset) => ({
          kind: asset.kind,
          id: asset.id,
          name: asset.name,
          ...(asset.kind === "script" ? { scope: asset.scope!, scopeId: asset.scopeId } : {}),
        }),
      ),
    });
    return true;
  }

  if (patchRoute.match(req.method, pathSegments)) {
    const parsed = await patchRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const stored = await getExtensionById(parsed.params.id);
    if (!stored) {
      jsonError(res, "Extension not found", 404);
      return true;
    }
    const principal = await requirePermission(req, res, agentId, "extension.write", {
      kind: "extension",
      extensionId: stored.id,
      createdByAgentId: stored.createdByAgentId,
    });
    if (!principal) return true;
    const writerAgentId = principal.kind === "agent" ? principal.agentId : undefined;
    const ownerOnly = ownerOnlyAgentId(principal);
    // PATCH reloads live code; ordinary owners may edit only disabled drafts.
    if (
      stored.enabled &&
      ownerOnly &&
      !(await requirePermission(req, res, agentId, "extension.activate"))
    ) {
      return true;
    }
    const config = parsed.body.config
      ? preserveRedactedConfigValues(parsed.body.config, stored.configJson)
      : parsed.body.config;
    let extension: Extension | null;
    try {
      extension = await patchExtension(stored, {
        ...parsed.body,
        ...(config === undefined ? {} : { config }),
        updatedBy: await resolveHttpAuditUserId(req, writerAgentId),
        ownerOnly,
      });
    } catch (error) {
      respondLifecycleError(res, error);
      return true;
    }
    patchRoute.respond(res, 200, { extension: redactExtension(extension) });
    return true;
  }

  if (deleteRoute.match(req.method, pathSegments)) {
    const parsed = await deleteRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const stored = await getExtensionById(parsed.params.id);
    if (!stored) {
      jsonError(res, "Extension not found", 404);
      return true;
    }
    const principal = await requirePermission(req, res, agentId, "extension.write", {
      kind: "extension",
      extensionId: stored.id,
      createdByAgentId: stored.createdByAgentId,
    });
    if (!principal) return true;
    let assets: Awaited<ReturnType<typeof uninstallExtension>>;
    try {
      assets = await uninstallExtension(stored.id, ownerOnlyAgentId(principal));
    } catch (error) {
      respondLifecycleError(res, error);
      return true;
    }
    deleteRoute.respond(res, 200, { deleted: true, assets });
    return true;
  }

  if (enableRoute.match(req.method, pathSegments)) {
    const parsed = await enableRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const principal = await requirePermission(req, res, agentId, "extension.activate");
    if (!principal) return true;
    const writerAgentId = principal.kind === "agent" ? principal.agentId : undefined;
    try {
      const extension = await enableExtension(parsed.params.id, {
        by: await resolveHttpAuditUserId(req, writerAgentId),
        agentId: writerAgentId,
      });
      enableRoute.respond(res, 200, { extension: redactExtension(extension) });
    } catch (error) {
      respondLifecycleError(res, error);
    }
    return true;
  }

  if (disableRoute.match(req.method, pathSegments)) {
    const parsed = await disableRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const principal = await requirePermission(req, res, agentId, "extension.activate");
    if (!principal) return true;
    const writerAgentId = principal.kind === "agent" ? principal.agentId : undefined;
    try {
      const extension = await disableExtension(parsed.params.id, {
        by: await resolveHttpAuditUserId(req, writerAgentId),
        agentId: writerAgentId,
      });
      disableRoute.respond(res, 200, { extension: redactExtension(extension) });
    } catch (error) {
      respondLifecycleError(res, error);
    }
    return true;
  }

  if (activateVersionRoute.match(req.method, pathSegments)) {
    const parsed = await activateVersionRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const principal = await requirePermission(req, res, agentId, "extension.activate");
    if (!principal) return true;
    const writerAgentId = principal.kind === "agent" ? principal.agentId : undefined;
    try {
      const extension = await activateVersion(parsed.params.id, parsed.body.version, {
        by: await resolveHttpAuditUserId(req, writerAgentId),
        agentId: writerAgentId,
      });
      activateVersionRoute.respond(res, 200, { extension: redactExtension(extension) });
    } catch (error) {
      respondLifecycleError(res, error);
    }
    return true;
  }

  return false;
}
