import type { IncomingMessage, ServerResponse } from "node:http";
import * as z from "zod";
import type { AppActionCaller } from "../apps/action-caller";
import {
  ActionRunStateSchema,
  MAX_ACTION_RUN_WAIT_SECONDS,
  resolveActionRunState,
} from "../apps/action-run-status";
import { runAppAction } from "../apps/action-runner";
import { AppBundleSchema, type AppImportWriter, exportAppBundle } from "../apps/bundle";
import {
  CATALOG_TOPICS,
  catalogAction,
  catalogComponent,
  catalogIndex,
  catalogTopic,
} from "../apps/catalog-reference";
import { CLOSEST_NAME_MAX_LENGTH } from "../apps/closest-names";
import {
  type AppDefinition,
  AppDefinitionOpSchema,
  AppNameSchema,
  type AppQueryDef,
  type AppRowLinks,
  AppRowLinksSchema,
  type AppValidationIssue,
  applyAppDefinitionOps,
  applyAppDefinitionPatch,
  isIso8601Date,
  type ModelDef,
  ScalarColumnKindSchema,
  SORTABLE_SYSTEM_DATE_COLUMNS,
  SYSTEM_COLUMN_KINDS,
  scriptCompatWarnings,
} from "../apps/definition";
import { attachRowLinks, taskReadCheck } from "../apps/row-links";
import {
  type AppRow,
  AppRowAppNotFoundError,
  AppRowValidationError,
  createAppRow,
  createAppRows,
  deleteAppRow,
  getAppRow,
  listAppRows,
  patchAppRow,
} from "../apps/row-store";
import {
  AppMigrationReportSchema,
  AppMigrationSchema,
  AppSchemaMigrationError,
  AppSnapshotFailure,
  ForceElementBreakSchema,
} from "../apps/schema-migrate";
import { appWriteTypesWarnings } from "../apps/script-types";
import { appDefinitionNeedsRepair, getApp, listApps } from "../apps/store";
import { collectAppSyncStatus, packageScriptSyncRefusal, runAppSync } from "../apps/sync";
import {
  getAppUserConfigValues,
  isReservedUserConfigKey,
  mergeUserConfigValues,
  upsertAppUserConfigValues,
  userConfigValueIssues,
} from "../apps/user-config";
import {
  AppRollbackAppNotFoundError,
  AppRollbackDefinitionError,
  AppRollbackVersionNotFoundError,
  decodeAppVersion,
} from "../apps/version";
import type { AppWriteFailure } from "../apps/write";
import {
  getAgentHeader,
  getAppVersion,
  getAppVersions,
  getTaskById,
  withFavoriteFlags,
} from "../be/db";
import { oneWithManagedBy } from "../be/extensions/ownership";
import {
  type AppWriter,
  assertCanManageApp,
  createAppFor,
  deleteAppFor,
  importAppFor,
  patchAppFor,
  replaceAppFor,
  rollbackAppFor,
} from "../be/resources/apps";
import { ResourceManagedError } from "../be/resources/errors";
import type { RbacPrincipal, RbacResource } from "../rbac";
import { can } from "../rbac";
import { APP_SESSION_KEY_PATTERN, appSessionContextKey } from "../tasks/context-key";
import { AgentTaskStatusSchema, AppIconSchema, ManagedBySchema } from "../types";
import { getRequestAuth } from "../utils/request-auth-context";
import { scrubObject } from "../utils/secret-scrubber";
import { resolveHttpFavoriteOwner } from "./favorite-owner";
import { agentFirstPrincipal, authUser, authUserId, requestPrincipal } from "./request-principal";
import { bodyTask, route } from "./route-def";
import { denyParentAttach } from "./session-access";
import { resolveTaskRequester } from "./task-requester";
import {
  BODY_TOO_LARGE,
  enforceContentLengthCap,
  json,
  jsonError,
  MANAGED_ASSET_CONFLICT,
  respondResourceError,
} from "./utils";

const MAX_APP_BODY_BYTES = 5 * 1024 * 1024;
export const MAX_APP_ROW_BODY_BYTES = 1 * 1024 * 1024;
export const MAX_APP_BULK_ROWS_BODY_BYTES = 10 * 1024 * 1024;
const MAX_APP_BUNDLE_BODY_BYTES = 64 * 1024 * 1024;
/**
 * Callers with an import in flight: one import per caller at a time.
 * shortcut: in-process only; move to a shared lock if the API runs replicas.
 */
const importsInFlight = new Set<string>();
const MAX_USER_CONFIG_BODY_BYTES = 64 * 1024;
const MAX_USER_CONFIG_VALUES_BYTES = 16 * 1024;
const DECIMAL_NUMBER_PATTERN = /^[+-]?\d+(?:\.\d+)?$/;

const appParamsSchema = z.object({ id: z.string().min(1) });
const appVersionParamsSchema = z.object({
  id: z.string().min(1),
  version: z.coerce.number().int().positive(),
});
const modelParamsSchema = z.object({ id: z.string().min(1), model: AppNameSchema });
const rowParamsSchema = z.object({
  id: z.string().min(1),
  model: AppNameSchema,
  rowId: z.string().min(1),
});
const valuesSchema = z.record(z.string(), z.unknown());

const AppValidationIssueSchema = z.object({ path: z.string(), message: z.string() });

/**
 * Any JSON value. Used for the genuinely free-form-but-ALWAYS-PRESENT payloads
 * below. `z.unknown()` would be wrong for those: it accepts `undefined`, so the
 * generator drops the property from the spec's `required` list even though
 * every write path emits it (same reasoning as `argsJsonSchemaValueSchema` in
 * src/http/scripts.ts).
 */
const JsonValueSchema = z.union([
  z.record(z.string(), z.unknown()),
  z.array(z.unknown()),
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
]);

/**
 * Mirrors `AppRecord` (src/apps/store.ts). `definition` is free-form JSON: it's
 * either a validated `AppDefinition & { schemaVersion }` or — when
 * `definitionError` is set — the raw, possibly malformed, stored value (which
 * `decodeApp` leaves as the un-parsed JSON *string* when the column itself is
 * corrupt).
 */
const AppRecordSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  definition: JsonValueSchema,
  definitionError: z.array(AppValidationIssueSchema).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

/**
 * Mirrors what `listApps()` (src/apps/store.ts) actually builds. Its declared
 * return type is `Omit<AppRecord, "definition">`, but the row mapper also never
 * emits `definitionError` — so this is deliberately not derived from
 * `AppRecordSchema`.
 */
const AppSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  /** Projected from `definition.icon` (see `extractLooks` in `src/apps/store.ts`). */
  icon: AppIconSchema.optional(),
  /** Projected from `definition.title`: the name that the dashboard shows. */
  title: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  /** Whether the caller starred the app (an `app` favorite). */
  favorite: z.boolean(),
});

/**
 * Mirrors `AppVersion` (src/be/db.ts). `snapshot` is a free-form JSON blob —
 * normally an `AppSnapshot`, but `rollbackSnapshot()` proves historical rows can
 * hold anything. Unlike `AppRecord.definition` it stays `z.unknown()` rather
 * than `JsonValueSchema`: `AppVersion.snapshot` is declared `unknown` in db.ts,
 * so narrowing it would need an unsafe cast at both call sites. The cost is
 * that the generated spec lists `snapshot` as optional even though
 * `rowToAppVersion` always emits it.
 */
const AppVersionSchema = z.object({
  id: z.string(),
  appId: z.string(),
  version: z.number(),
  snapshot: z.unknown(),
  changedByAgentId: z.string().optional(),
  createdAt: z.string(),
});

/** Mirrors `AppRow` (src/apps/row-store.ts): fixed system columns plus arbitrary model-defined columns. */
const AppRowSchema = z.looseObject({
  id: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  createdBy: z.string().optional(),
  updatedBy: z.string().optional(),
});

/** Mirrors `SyncPassResult` (src/apps/sync.ts): one (model x source) sync pass outcome. */
const SyncPassResultSchema = z.object({
  model: z.string(),
  source: z.string(),
  connector: z.enum(["script", "swarm-tasks"]),
  pulled: z.number(),
  created: z.number(),
  updated: z.number(),
  refreshed: z.number(),
  unchanged: z.number(),
  markedStale: z.number(),
  staleSweepSkipped: z.boolean().optional(),
  warnings: z.array(z.string()),
  durationMs: z.number(),
  invokedBy: z.string().optional(),
  error: z.string().optional(),
  /** `too_many_runs`: the extension had no free run slot, so the package script did not start. */
  code: z.literal("too_many_runs").optional(),
  skipped: z.literal(true).optional(),
  alreadyRunning: z.literal(true).optional(),
});

/** Mirrors `AppSyncStatus` (src/apps/sync.ts): per-(model:source) pass freshness. */
const AppSyncStatusSchema = z.object({
  lastStartedAt: z.string(),
  lastFinishedAt: z.string(),
  ok: z.boolean(),
  created: z.number(),
  updated: z.number(),
  refreshed: z.number(),
  markedStale: z.number(),
  error: z.string().optional(),
});

/** Mirrors `UserConfigValues` (src/apps/user-config.ts). */
const UserConfigValuesSchema = z.record(
  z.string(),
  z.union([z.string(), z.number(), z.boolean(), z.null()]),
);

/**
 * Wire mirror of one `userConfig` field declaration (`UserConfigFieldSchema`,
 * src/apps/definition.ts). The definition module's own `UserConfigSchema` is
 * deliberately NOT reused here: its `required: z.never().optional()` guard has
 * no OpenAPI representation and makes the spec generator throw
 * (`Unknown zod object type … {type: "never"}`), which breaks both
 * `bun run docs:openapi` and `GET /openapi.json`. `required` is unobservable
 * on the wire anyway — the key can only ever be absent.
 */
const AppUserConfigFieldSchema = z.object({
  kind: ScalarColumnKindSchema,
  default: z.union([z.string(), z.number(), z.boolean()]).optional(),
  enum: z.array(z.string()).optional(),
  label: z.string().optional(),
});

/** Mirrors an app definition's `userConfig` declaration map. */
const AppUserConfigSchema = z.record(AppNameSchema, AppUserConfigFieldSchema);

const compatWarningsSchema = z
  .array(z.string())
  .optional()
  .describe(
    "Advisory findings: quickjs-executor compatibility of the app's scripts, and whether the app lost its generated script types to the type budget.",
  );
const appWriteResponseSchema = z.object({
  app: AppRecordSchema,
  migration: AppMigrationReportSchema,
  warnings: compatWarningsSchema,
});
const userConfigBodySchema = z.object({ values: z.record(z.string(), z.unknown()) }).strict();

const getUserConfigRoute = route({
  method: "get",
  path: "/api/apps/{id}/user-config",
  pattern: ["api", "apps", null, "user-config"],
  summary: "Get app user configuration",
  description:
    "Returns the current definition schema and this principal's tolerantly merged values.",
  tags: ["Apps"],
  params: appParamsSchema,
  responses: {
    200: {
      description: "Merged user configuration",
      schema: z.object({ values: UserConfigValuesSchema, schema: AppUserConfigSchema }),
    },
    403: { description: "Permission denied" },
    404: { description: "App not found" },
    409: { description: "App definition needs repair" },
  },
  rbac: { permission: "app.use", alsoAdmits: ["app.read"] },
});

const putUserConfigRoute = route({
  method: "put",
  path: "/api/apps/{id}/user-config",
  pattern: ["api", "apps", null, "user-config"],
  summary: "Set app user configuration",
  description:
    "Stores validated per-user values outside the versioned app definition. The reserved `$theme` key (a preset-theme slug) is accepted on every app, even one that declares no userConfig schema.",
  tags: ["Apps"],
  params: appParamsSchema,
  body: userConfigBodySchema,
  maxBodyBytes: MAX_USER_CONFIG_BODY_BYTES,
  responses: {
    200: {
      description: "Stored user configuration",
      schema: z.object({ values: UserConfigValuesSchema, schema: AppUserConfigSchema }),
    },
    400: { description: "Invalid user configuration" },
    403: { description: "Permission denied" },
    413: { description: "Request exceeds 64 KB or serialized values exceed 16 KB" },
    404: { description: "App not found" },
    409: { description: "App definition needs repair" },
  },
  rbac: { permission: "app.use" },
});

const listAppsRoute = route({
  method: "get",
  path: "/api/apps",
  pattern: ["api", "apps"],
  summary: "List apps",
  tags: ["Apps"],
  query: z.object({
    /** Matches the name or description anywhere, case-insensitive. */
    q: z.string().trim().min(1).max(200).optional(),
    limit: z.coerce.number().int().min(1).max(500).optional(),
  }),
  responses: {
    200: {
      description: "App summaries without definitions",
      schema: z.object({ apps: z.array(AppSummarySchema) }),
    },
  },
  // App summaries remain list-level until a future policy can filter them per app.
  rbac: { ungated: "app summaries are list-level; per-app filtering is future work" },
});

// Before getAppRoute: `/api/apps/catalog` must not read as an app id.
const appCatalogRoute = route({
  method: "get",
  path: "/api/apps/catalog",
  pattern: ["api", "apps", "catalog"],
  summary: "Read the app component catalog",
  description:
    "No query: every component (one line, child slots) and action type. `component` returns its props schema (`prop` drills into one prop), `action` an action step's params, `topic=expressions` the binding reference.",
  tags: ["Apps"],
  query: z.object({
    component: z.string().min(1).max(CLOSEST_NAME_MAX_LENGTH).optional(),
    prop: z.string().min(1).max(CLOSEST_NAME_MAX_LENGTH).optional(),
    action: z.string().min(1).max(CLOSEST_NAME_MAX_LENGTH).optional(),
    topic: z.enum(CATALOG_TOPICS).optional(),
  }),
  responses: {
    200: { description: "Catalog entry", schema: z.record(z.string(), z.unknown()) },
    400: { description: "More than one of component, action and topic, or prop without component" },
    404: { description: "Unknown component, prop or action; names the closest" },
  },
  rbac: { ungated: "static catalog of the app vocabulary; holds no app data" },
});

const createAppRoute = route({
  method: "post",
  path: "/api/apps",
  pattern: ["api", "apps"],
  summary: "Create an app",
  tags: ["Apps"],
  body: z.object({
    name: z.string().min(1),
    description: z.string().optional(),
    definition: z.unknown(),
    forceElementBreak: ForceElementBreakSchema.optional(),
  }),
  maxBodyBytes: MAX_APP_BODY_BYTES,
  responses: {
    201: {
      description: "Created app",
      schema: z.object({ app: AppRecordSchema, warnings: compatWarningsSchema }),
    },
    400: { description: "Invalid app definition" },
    403: { description: "Permission denied" },
  },
  rbac: { permission: "app.manage" },
});

const listAppVersionsRoute = route({
  method: "get",
  path: "/api/apps/{id}/versions",
  pattern: ["api", "apps", null, "versions"],
  summary: "List app definition versions",
  tags: ["Apps"],
  params: appParamsSchema,
  responses: {
    200: {
      description: "App definition versions",
      schema: z.object({ versions: z.array(AppVersionSchema) }),
    },
    404: { description: "App not found" },
  },
  rbac: { permission: "app.manage" },
});

const getAppVersionRoute = route({
  method: "get",
  path: "/api/apps/{id}/versions/{version}",
  pattern: ["api", "apps", null, "versions", null],
  summary: "Get an app definition version",
  tags: ["Apps"],
  params: appVersionParamsSchema,
  responses: {
    200: { description: "App definition version", schema: z.object({ version: AppVersionSchema }) },
    404: { description: "App or version not found" },
  },
  rbac: { permission: "app.manage" },
});

const rollbackAppRoute = route({
  method: "post",
  path: "/api/apps/{id}/rollback",
  pattern: ["api", "apps", null, "rollback"],
  summary: "Rollback an app definition",
  description:
    "Restores a snapshot through the ordinary schema migration engine. Lossy restores require migration directives.",
  tags: ["Apps"],
  params: appParamsSchema,
  body: z.object({
    version: z.number().int().positive(),
    migration: AppMigrationSchema.optional(),
    forceElementBreak: ForceElementBreakSchema.optional(),
  }),
  maxBodyBytes: MAX_APP_BODY_BYTES,
  responses: {
    200: { description: "Rolled back app", schema: appWriteResponseSchema },
    400: { description: "Invalid rollback definition or schema migration" },
    403: { description: "Permission denied" },
    404: { description: "App or app version not found" },
    409: { description: MANAGED_ASSET_CONFLICT },
  },
  rbac: { permission: "app.manage" },
});

const exportAppRoute = route({
  method: "get",
  path: "/api/apps/{id}/export",
  pattern: ["api", "apps", null, "export"],
  summary: "Export an app as a bundle",
  description:
    "The definition, every row of every model (no list cap) and the scripts the definition references. POST the response body to /api/apps/import to copy the app.",
  tags: ["Apps"],
  params: appParamsSchema,
  responses: {
    200: {
      description: "App bundle",
      schema: AppBundleSchema.extend({
        rows: z.record(z.string(), z.array(AppRowSchema)),
        warnings: z.array(z.string()).optional(),
      }),
    },
    403: { description: "Permission denied" },
    404: { description: "App not found" },
    409: { description: "App definition needs repair" },
    413: { description: "App has more rows than one export carries" },
  },
  rbac: { permission: "app.manage" },
});

const importAppRoute = route({
  method: "post",
  path: "/api/apps/import",
  pattern: ["api", "apps", "import"],
  summary: "Import an app bundle",
  description:
    "Creates a new app from a bundle that GET /api/apps/{id}/export produced: scripts first (reused by id or by name and source, created in the caller's scope otherwise), then the definition with script ids rewritten, then the rows with their ids. A warning names each script action or sync source that needs a connection, credential binding or config key this swarm lacks.",
  tags: ["Apps"],
  query: z.object({
    keepId: z
      .enum(["0", "1", "true", "false"])
      .optional()
      .describe(
        "Keep the bundle's app id instead of minting a new one (400 when it does not match [A-Za-z0-9_-]{1,64}, 409 when it exists)",
      ),
  }),
  body: AppBundleSchema,
  maxBodyBytes: MAX_APP_BUNDLE_BODY_BYTES,
  responses: {
    201: {
      description: "Imported app",
      schema: z.object({
        app: AppRecordSchema,
        scriptIds: z
          .record(z.string(), z.string())
          .describe("Bundle script id to the local script id"),
        rows: z.record(z.string(), z.number()).describe("Rows written per model"),
        warnings: z.array(z.string()),
      }),
    },
    400: { description: "Invalid bundle, definition, scripts or rows" },
    403: { description: "Permission denied" },
    409: { description: "App id or script name conflict" },
    413: { description: "Bundle too large" },
    429: { description: "This caller already has an import in flight" },
  },
  rbac: { permission: "app.manage" },
});

const getAppRoute = route({
  method: "get",
  path: "/api/apps/{id}",
  pattern: ["api", "apps", null],
  summary: "Get an app",
  tags: ["Apps"],
  params: appParamsSchema,
  responses: {
    200: {
      description: "App including its definition",
      schema: z.object({
        app: AppRecordSchema.extend({
          /** Present when an extension installed the app (src/be/resources/apps.ts lock). */
          managedBy: ManagedBySchema.optional(),
        }),
        // Present only once at least one declared source has completed a pass.
        syncStatus: z.record(z.string(), AppSyncStatusSchema).optional(),
      }),
    },
    403: { description: "Permission denied" },
    404: { description: "App not found" },
  },
  rbac: { permission: "app.use", alsoAdmits: ["app.read"] },
});

const updateAppRoute = route({
  method: "put",
  path: "/api/apps/{id}",
  pattern: ["api", "apps", null],
  summary: "Update an app",
  tags: ["Apps"],
  params: appParamsSchema,
  body: z.object({
    name: z.string().min(1).optional(),
    description: z.string().optional(),
    definition: z.unknown().optional(),
    migration: AppMigrationSchema.optional(),
    forceElementBreak: ForceElementBreakSchema.optional(),
  }),
  maxBodyBytes: MAX_APP_BODY_BYTES,
  responses: {
    200: { description: "Updated app", schema: appWriteResponseSchema },
    400: { description: "Invalid app definition" },
    403: { description: "Permission denied" },
    404: { description: "App not found" },
    409: { description: `Definition needs repair. ${MANAGED_ASSET_CONFLICT}` },
  },
  rbac: { permission: "app.manage" },
});

const patchAppRoute = route({
  method: "patch",
  path: "/api/apps/{id}",
  pattern: ["api", "apps", null],
  summary: "Patch an app",
  description:
    "Applies an RFC 7396 merge patch to the definition, with reusable elements, app actions, page elements, and model columns treated as atomic entries. `ops` applies JSON-pointer add/replace/remove/test ops instead; the first failing op stores nothing.",
  tags: ["Apps"],
  params: appParamsSchema,
  body: z.object({
    name: z.string().min(1).optional(),
    description: z.string().nullable().optional(),
    definition: z.record(z.string(), z.unknown()).optional(),
    ops: z.array(AppDefinitionOpSchema).min(1).max(200).optional(),
    migration: AppMigrationSchema.optional(),
    forceElementBreak: ForceElementBreakSchema.optional(),
  }),
  maxBodyBytes: MAX_APP_BODY_BYTES,
  responses: {
    200: { description: "Patched app", schema: appWriteResponseSchema },
    400: { description: "Invalid app definition" },
    403: { description: "Permission denied" },
    404: { description: "App not found" },
    409: { description: `Definition needs repair. ${MANAGED_ASSET_CONFLICT}` },
  },
  rbac: { permission: "app.manage" },
});

const deleteAppRoute = route({
  method: "delete",
  path: "/api/apps/{id}",
  pattern: ["api", "apps", null],
  summary: "Delete an app and all of its rows",
  tags: ["Apps"],
  params: appParamsSchema,
  responses: {
    200: { description: "App deleted", schema: z.object({ ok: z.literal(true) }) },
    403: { description: "Permission denied" },
    404: { description: "App not found" },
    409: { description: MANAGED_ASSET_CONFLICT },
  },
  rbac: { permission: "app.manage" },
});

const createRowRoute = route({
  method: "post",
  path: "/api/apps/{id}/models/{model}/rows",
  pattern: ["api", "apps", null, "models", null, "rows"],
  summary: "Create an app model row",
  tags: ["Apps"],
  params: modelParamsSchema,
  body: z.object({ values: valuesSchema }),
  maxBodyBytes: MAX_APP_ROW_BODY_BYTES,
  responses: {
    201: { description: "Created row", schema: z.object({ row: AppRowSchema }) },
    400: { description: "Invalid row values" },
    403: { description: "Permission denied" },
    404: { description: "App or model not found" },
  },
  rbac: { permission: "app.use" },
});

const bulkCreateRowsRoute = route({
  method: "post",
  path: "/api/apps/{id}/models/{model}/rows/bulk",
  pattern: ["api", "apps", null, "models", null, "rows", "bulk"],
  summary: "Bulk-create app model rows",
  tags: ["Apps"],
  params: modelParamsSchema,
  body: z.object({ rows: z.array(z.object({ values: valuesSchema })).max(500) }),
  maxBodyBytes: MAX_APP_BULK_ROWS_BODY_BYTES,
  responses: {
    200: { description: "Created rows", schema: z.object({ rows: z.array(AppRowSchema) }) },
    400: { description: "Invalid row values" },
    403: { description: "Permission denied" },
    404: { description: "App or model not found" },
  },
  rbac: { permission: "app.use" },
});

const listRowsRoute = route({
  method: "get",
  path: "/api/apps/{id}/models/{model}/rows",
  pattern: ["api", "apps", null, "models", null, "rows"],
  summary: "List app model rows",
  tags: ["Apps"],
  params: modelParamsSchema,
  query: z.looseObject({
    sort: z.string().optional(),
    limit: z.coerce.number().int().positive().max(1000).optional(),
    expand: z
      .string()
      .optional()
      .describe("Comma-separated ref columns; each row gets `$expand.<column>`."),
    backlinks: z
      .string()
      .optional()
      .describe(
        'Comma-separated `<model>.<via>[:<limit>]`; each row gets `$backlinks["<model>.<via>"]` as `{rows, hasMore}`.',
      ),
  }),
  responses: {
    200: {
      description: "Filtered app model rows",
      schema: z.object({ rows: z.array(AppRowSchema), total: z.number() }),
    },
    400: { description: "Invalid filter or sort" },
    403: { description: "Permission denied" },
    404: { description: "App or model not found" },
  },
  rbac: { permission: "app.use", alsoAdmits: ["app.read"] },
});

const getRowRoute = route({
  method: "get",
  path: "/api/apps/{id}/models/{model}/rows/{rowId}",
  pattern: ["api", "apps", null, "models", null, "rows", null],
  summary: "Get an app model row",
  tags: ["Apps"],
  params: rowParamsSchema,
  responses: {
    200: { description: "App model row", schema: z.object({ row: AppRowSchema }) },
    403: { description: "Permission denied" },
    404: { description: "App, model, or row not found" },
  },
  rbac: { permission: "app.use", alsoAdmits: ["app.read"] },
});

const patchRowRoute = route({
  method: "patch",
  path: "/api/apps/{id}/models/{model}/rows/{rowId}",
  pattern: ["api", "apps", null, "models", null, "rows", null],
  summary: "Patch an app model row",
  tags: ["Apps"],
  params: rowParamsSchema,
  body: z.object({ values: valuesSchema }),
  maxBodyBytes: MAX_APP_ROW_BODY_BYTES,
  responses: {
    200: { description: "Updated row", schema: z.object({ row: AppRowSchema }) },
    400: { description: "Invalid row values" },
    403: { description: "Permission denied" },
    404: { description: "App, model, or row not found" },
  },
  rbac: { permission: "app.use" },
});

const deleteRowRoute = route({
  method: "delete",
  path: "/api/apps/{id}/models/{model}/rows/{rowId}",
  pattern: ["api", "apps", null, "models", null, "rows", null],
  summary: "Delete an app model row",
  tags: ["Apps"],
  params: rowParamsSchema,
  responses: {
    200: { description: "Row deleted", schema: z.object({ ok: z.literal(true) }) },
    400: { description: "A ref with onDelete restrict still points at the row" },
    403: { description: "Permission denied" },
    404: { description: "App, model, or row not found" },
  },
  rbac: { permission: "app.use" },
});

const runNamedQueryRoute = route({
  method: "get",
  path: "/api/apps/{id}/queries/{name}",
  pattern: ["api", "apps", null, "queries", null],
  summary: "Run a named app query",
  tags: ["Apps"],
  params: z.object({ id: z.string().min(1), name: AppNameSchema }),
  responses: {
    200: { description: "Named query rows", schema: z.object({ rows: z.array(AppRowSchema) }) },
    400: { description: "Missing or invalid named query parameters" },
    403: { description: "Permission denied" },
    409: { description: "App definition needs repair" },
    404: { description: "App or query not found" },
  },
  rbac: { permission: "app.use", alsoAdmits: ["app.read"] },
});

/**
 * `runActionRoute`'s 200 shape branches on the action kind: script actions
 * echo the script's exit result, task actions echo the created task's id and
 * status.
 */
const runActionScriptResultSchema = z.object({
  ok: z.boolean(),
  result: z.unknown(),
  stdout: z.string(),
  error: z.string().optional(),
  durationMs: z.number(),
  /** The action's script run: read or wait on it with GET /api/apps/{id}/action-runs/{runId}. */
  run: z.object({ id: z.string() }).optional(),
});
const runActionTaskResultSchema = z.object({
  ok: z.literal(true),
  taskId: z.string(),
  status: AgentTaskStatusSchema,
  /** `run.id` is the task id, for GET /api/apps/{id}/action-runs/{runId}. */
  run: z.object({ id: z.string() }),
});
/**
 * Sync actions deliberately reuse the SCRIPT-action shape minus `stdout`/
 * `taskId` (see the handler comment): `result` carries the pass list instead
 * of a script's return value.
 */
const runActionSyncResultSchema = z.object({
  ok: z.boolean(),
  result: z.object({ passes: z.array(SyncPassResultSchema) }),
  error: z.string().optional(),
  durationMs: z.number(),
});
const runActionResultSchema = z.union([
  runActionScriptResultSchema,
  runActionTaskResultSchema,
  runActionSyncResultSchema,
]);

const runActionRoute = route({
  method: "post",
  path: "/api/apps/{id}/actions/{name}",
  pattern: ["api", "apps", null, "actions", null],
  // A task-kind action may chain under `body.parentTaskId`: a user caller needs
  // write access to that session, as for POST /api/tasks.
  session: bodyTask("parentTaskId"),
  summary: "Run a custom app action",
  description: "Runs the saved script, or creates the agent task, named by the app definition.",
  tags: ["Apps"],
  params: z.object({ id: z.string().min(1), name: AppNameSchema }),
  body: z.object({
    input: z.record(z.string(), z.unknown()).optional(),
    /** Chains the new task off an existing one. Task-kind actions only: a script or sync action rejects it (400). */
    parentTaskId: z.string().min(1).optional(),
    /**
     * `false`: no Lead follow-up (review) task when the created task finishes
     * (`followUpConfig.disabled`). A json-render `SessionThread` sends it, so
     * the chat stays one task per message. `true`: a follow-up even on a clean
     * completion (`followUpConfig.onCompleted`). Script and sync actions create no
     * task and ignore it, so a generic caller may always send it.
     */
    followUp: z.boolean().optional(),
    /**
     * The person the task is for, when the caller is the shared operator key
     * (the dashboard's picked identity). Resolved like `POST /api/tasks`: a
     * caller bound to a user always wins, and the hint is honored only when
     * the caller may assign requesters.
     */
    requestedByUserId: z.string().min(1).optional(),
    /**
     * A json-render `SessionThread` session. The server builds the task's
     * `contextKey` (`task:app:<appId>:<key>:user:<requester>`) from this
     * app's id, the key and the resolved requester; a raw `contextKey` is
     * never taken from the client. Scope `user` needs a requesting user.
     * Scope `shared` is reserved: it answers 400 until shared sessions land
     * (planned: an everyone:write `session_shares` row on the root). A
     * follow-up (`parentTaskId`) inherits its parent's key instead. Script
     * and sync actions ignore it.
     */
    session: z
      .object({
        key: z.string().regex(APP_SESSION_KEY_PATTERN),
        scope: z.enum(["user", "shared"]).optional(),
      })
      .optional(),
  }),
  maxBodyBytes: MAX_APP_ROW_BODY_BYTES,
  responses: {
    200: { description: "Action invoked", schema: runActionResultSchema },
    400: {
      description:
        "Invalid action input, stale script reference, or parentTaskId on a non-task action. `code: extension_script_not_runnable` when the action names a script of a principal-mode extension that cannot run as that extension",
    },
    403: { description: "Permission denied" },
    409: {
      description:
        "App definition needs repair, or the origin guard refused the call (the action is already in the caller's origin chain, or the chain is at its hop limit)",
    },
    404: { description: "App, action, or parent task not found" },
    429: {
      description:
        "`code: too_many_runs`: the action runs an extension script as its extension, and the extension has no free run slot. Nothing ran: try again later",
    },
  },
  rbac: { permission: "app.use" },
});

const getActionRunRoute = route({
  method: "get",
  path: "/api/apps/{id}/action-runs/{runId}",
  pattern: ["api", "apps", null, "action-runs", null],
  summary: "Read or wait on an app action run",
  description:
    "`runId` is the `run.id` an action returned. A script action's run settles when it and every run its script launched or called have finished; a task action's run settles with its task. `waitSeconds` (0-25) holds the request until the run settles or the wait ends.",
  tags: ["Apps"],
  params: z.object({ id: z.string().min(1), runId: z.string().min(1) }),
  query: z.object({
    waitSeconds: z.coerce.number().min(0).max(MAX_ACTION_RUN_WAIT_SECONDS).optional(),
  }),
  responses: {
    200: { description: "Action run state", schema: ActionRunStateSchema },
    403: { description: "Permission denied" },
    404: { description: "App or action run not found" },
  },
  rbac: { permission: "app.use" },
});

const syncAppRoute = route({
  method: "post",
  path: "/api/apps/{id}/sync",
  pattern: ["api", "apps", null, "sync"],
  summary: "Sync an app's declared sources",
  description:
    "Runs every (model x source) pair the body selects. Each pass pulls outside the row mutation lock and reconciles inside it.",
  tags: ["Apps"],
  params: appParamsSchema,
  body: z.object({ model: AppNameSchema.optional(), source: AppNameSchema.optional() }),
  maxBodyBytes: MAX_APP_ROW_BODY_BYTES,
  responses: {
    200: {
      description: "Sync passes",
      schema: z.object({ ok: z.boolean(), passes: z.array(SyncPassResultSchema) }),
    },
    400: {
      description:
        "Unknown model or source, or no model declares a source. `code: extension_script_not_runnable` when a selected source names a script of a principal-mode extension that cannot run as that extension (the app is not one that the extension manages, the extension is disabled, or the script changed)",
    },
    403: { description: "Permission denied" },
    409: { description: "App definition needs repair" },
    404: { description: "App not found" },
  },
  rbac: { permission: "app.use" },
});

/** The principal of an app request, and its server-verified identity for action input and row provenance. */
async function appCaller(
  req: IncomingMessage,
  myAgentId: string | undefined,
): Promise<{ principal: RbacPrincipal; actor: string; caller: AppActionCaller }> {
  const auth = getRequestAuth(req);
  const principal = await requestPrincipal(req, myAgentId, {
    unauthenticatedFallback: "anonymous-agent",
  });
  let actor: string;
  let caller: AppActionCaller;
  if (principal.kind === "operator") {
    // Page sessions never act as an agent, even if a header names one.
    const agent = myAgentId && !auth?.page ? await getAgentHeader(myAgentId) : null;
    actor = agent ? `agent:${agent.id}` : "operator";
    caller = agent
      ? { kind: "agent", id: agent.id, name: agent.name }
      : { kind: "operator", id: null };
  } else if (principal.kind === "user") {
    actor = `user:${principal.userId}`;
    caller = { kind: "user", id: principal.userId, name: authUser(auth)?.name };
  } else if (principal.kind === "guest") {
    actor = "guest";
    caller = { kind: "guest", id: null };
  } else {
    const agent = myAgentId ? await getAgentHeader(myAgentId) : null;
    actor = myAgentId ? `agent:${myAgentId}` : "agent";
    caller = { kind: "agent", id: myAgentId ?? null, name: agent?.name };
  }
  if (auth?.page) caller.pageId = auth.page.id;
  return { principal, actor, caller };
}

/**
 * Check app permissions and resolve the caller (`appCaller`). Return null after a 403
 * response when access is denied.
 */
async function authorizeAppCaller(
  req: IncomingMessage,
  res: ServerResponse,
  myAgentId: string | undefined,
  verb: "app.manage" | "app.use",
  resource: RbacResource,
  allowRead = false,
): Promise<{ actor: string; caller: AppActionCaller } | null> {
  const { principal, actor, caller } = await appCaller(req, myAgentId);
  const effectiveVerb =
    allowRead &&
    verb === "app.use" &&
    principal.kind === "user" &&
    principal.grant &&
    !principal.grant.grantsAll &&
    !principal.grant.verbs.has("app.use") &&
    principal.grant.verbs.has("app.read")
      ? "app.read"
      : verb;
  const decision = can({
    principal,
    verb: effectiveVerb,
    resource,
    source: "http",
  });
  if (decision.allow) return { actor, caller };
  jsonError(res, decision.reason, 403);
  return null;
}

async function authorizeApp(
  req: IncomingMessage,
  res: ServerResponse,
  myAgentId: string | undefined,
  verb: "app.manage" | "app.use",
  resource: RbacResource,
  allowRead = false,
): Promise<string | null> {
  return (await authorizeAppCaller(req, res, myAgentId, verb, resource, allowRead))?.actor ?? null;
}

async function authorizeAppManage(
  req: IncomingMessage,
  res: ServerResponse,
  myAgentId: string | undefined,
  appId?: string,
): Promise<string | null> {
  return await authorizeApp(
    req,
    res,
    myAgentId,
    "app.manage",
    appId ? { kind: "app", appId } : { kind: "none" },
  );
}

async function authorizeAppUse(
  req: IncomingMessage,
  res: ServerResponse,
  myAgentId: string | undefined,
  appId: string,
): Promise<string | null> {
  return await authorizeApp(req, res, myAgentId, "app.use", { kind: "app", appId });
}

async function authorizeAppRead(
  req: IncomingMessage,
  res: ServerResponse,
  myAgentId: string | undefined,
  appId: string,
): Promise<string | null> {
  return await authorizeApp(req, res, myAgentId, "app.use", { kind: "app", appId }, true);
}

function invalidDefinition(res: ServerResponse, issues: AppValidationIssue[]): void {
  json(res, { error: "invalid app definition", issues }, 400);
}

function definitionNeedsRepair(
  res: ServerResponse,
  app: Awaited<ReturnType<typeof getApp>>,
): boolean {
  if (!app || !appDefinitionNeedsRepair(app)) return false;
  json(res, { error: "definition needs repair", issues: app.definitionError }, 409);
  return true;
}

function snapshotFailure(res: ServerResponse): void {
  jsonError(res, "failed to snapshot app", 500);
}

function invalidMigration(res: ServerResponse, error: AppSchemaMigrationError): void {
  json(res, { error: error.message, issues: error.issues }, 400);
}

/**
 * The caller of an app definition write, after the `app.manage` pre-check of
 * src/be/resources/apps.ts on `appId` (none for a new app). Returns null after the 403.
 */
async function appManager(
  req: IncomingMessage,
  res: ServerResponse,
  myAgentId: string | undefined,
  appId?: string,
): Promise<{ principal: RbacPrincipal; caller: AppActionCaller; writer: AppWriter } | null> {
  const { principal, caller } = await appCaller(req, myAgentId);
  try {
    assertCanManageApp(principal, appId, "http");
  } catch (error) {
    if (respondResourceError(res, error)) return null;
    throw error;
  }
  const isUser = authUserId(getRequestAuth(req)) !== undefined;
  return { principal, caller, writer: { agentId: myAgentId, isUser } };
}

/** `write`, or null after the 409 of the managed lock (an extension manages the app). */
async function managedRefusal<T>(res: ServerResponse, write: () => Promise<T>): Promise<T | null> {
  try {
    return await write();
  } catch (error) {
    if (error instanceof ResourceManagedError) {
      respondResourceError(res, error);
      return null;
    }
    throw error;
  }
}

/** The answer to a definition write that stored nothing. */
function respondWriteFailure(
  res: ServerResponse,
  failure: AppWriteFailure & { message?: string },
): void {
  if (failure.reason === "not-found") jsonError(res, "app not found", 404);
  else if (failure.reason === "needs-repair") {
    json(res, { error: "definition needs repair", issues: failure.issues }, 409);
  } else if (failure.reason === "rejected") jsonError(res, failure.message ?? "", 400);
  else if (failure.reason === "invalid-definition") invalidDefinition(res, failure.issues ?? []);
  else if (failure.reason === "snapshot-failed") snapshotFailure(res);
  else if (failure.error instanceof AppSchemaMigrationError) invalidMigration(res, failure.error);
  else throw failure.error;
}

/** The script compatibility and typecheck warnings of a stored definition write. */
async function definitionWarnings(appId: string, definition: AppDefinition | undefined) {
  if (definition === undefined) return [];
  return [...(await scriptCompatWarnings(definition)), ...(await appWriteTypesWarnings(appId))];
}

function invalidRows(res: ServerResponse, error: unknown): boolean {
  if (error instanceof AppRowAppNotFoundError) {
    jsonError(res, "app not found", 404);
    return true;
  }
  if (!(error instanceof AppRowValidationError)) return false;
  json(res, { error: error.message, issues: error.issues }, 400);
  return true;
}

async function resolveModel(
  appId: string,
  modelName: string,
  res: ServerResponse,
): Promise<{ app: NonNullable<Awaited<ReturnType<typeof getApp>>>; model: ModelDef } | null> {
  const app = await getApp(appId);
  if (definitionNeedsRepair(res, app)) return null;
  if (!app || !Object.hasOwn(app.definition.models, modelName)) {
    jsonError(res, "app or model not found", 404);
    return null;
  }
  return { app, model: app.definition.models[modelName]! };
}

function parseFilterValue(raw: string, column: ModelDef["columns"][string]): unknown {
  if (column.kind === "json") throw new Error("json columns cannot be filtered");
  if (column.kind === "number") {
    if (!DECIMAL_NUMBER_PATTERN.test(raw)) throw new Error("must be a decimal number");
    const value = Number(raw);
    if (!Number.isFinite(value)) throw new Error("must be a finite decimal number");
    return value;
  }
  if (column.kind === "boolean") {
    if (raw === "true") return true;
    if (raw === "false") return false;
    throw new Error("must be true or false");
  }
  if (column.kind === "date" && !isIso8601Date(raw)) {
    throw new Error("must be an ISO-8601 date string");
  }
  if (column.kind === "enum" && !column.enum?.includes(raw)) {
    throw new Error(`must be one of: ${column.enum?.join(", ") ?? ""}`);
  }
  return raw;
}

type AppQueryParamValue = string | number | boolean;
export type AppQueryParams = Record<string, AppQueryParamValue>;

export class AppQueryParamsError extends Error {
  constructor(
    readonly issues: AppValidationIssue[],
    readonly missingNames: string[] = [],
  ) {
    super(
      missingNames.length > 0
        ? `missing query parameter(s): ${missingNames.join(", ")}`
        : "invalid query parameters",
    );
    this.name = "AppQueryParamsError";
  }
}

function isQueryParamRef(value: unknown): value is { $param: string } {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).length === 1 &&
    typeof (value as { $param?: unknown }).$param === "string"
  );
}

function coerceQueryParamValue(
  raw: AppQueryParamValue,
  column: ModelDef["columns"][string],
): unknown {
  if (column.kind === "number" && typeof raw === "number") {
    if (!Number.isFinite(raw)) throw new Error("must be a finite decimal number");
    return raw;
  }
  if (column.kind === "boolean" && typeof raw === "boolean") return raw;
  return parseFilterValue(String(raw), column);
}

function resolveQueryFilters(
  query: AppQueryDef,
  model: ModelDef,
  params: AppQueryParams,
  queryName: string,
): Array<[string, unknown]> {
  const filters = Object.entries(query.filter ?? {});
  const declaredNames = new Set(
    filters.flatMap(([, value]) => (isQueryParamRef(value) ? [value.$param] : [])),
  );
  const missingNames = [
    ...new Set([...declaredNames].filter((name) => !Object.hasOwn(params, name))),
  ].sort();
  const unknownNames = Object.keys(params)
    .filter((name) => !declaredNames.has(name))
    .sort();
  if (missingNames.length > 0 || unknownNames.length > 0) {
    throw new AppQueryParamsError(
      [
        ...missingNames.map((name) => ({
          path: `param.${name}`,
          message: "is required by a named query filter",
        })),
        ...unknownNames.map((name) => ({
          path: `param.${name}`,
          message: `not a declared $param of query "${queryName}"`,
        })),
      ],
      missingNames,
    );
  }

  const issues: AppValidationIssue[] = [];
  const resolved = filters.map(([columnName, value]): [string, unknown] => {
    if (!isQueryParamRef(value)) return [columnName, value];
    try {
      return [
        columnName,
        coerceQueryParamValue(params[value.$param]!, filterColumn(model, columnName)),
      ];
    } catch (error) {
      issues.push({
        path: `param.${value.$param}`,
        message: error instanceof Error ? error.message : String(error),
      });
      return [columnName, undefined];
    }
  });
  if (issues.length > 0) throw new AppQueryParamsError(issues);
  return resolved;
}

/**
 * The column definition a query filter targets: a declared model column, or a
 * synthetic def for the reserved system fields (`id`, `createdAt`, …) every
 * row carries — parse-time validation admits both.
 */
function filterColumn(model: ModelDef, columnName: string): ModelDef["columns"][string] {
  if (Object.hasOwn(model.columns, columnName)) return model.columns[columnName]!;
  return { kind: SYSTEM_COLUMN_KINDS[columnName] ?? "string" };
}

function appQueryParamsFromRequest(queryParams: URLSearchParams): AppQueryParams {
  const params: AppQueryParams = {};
  for (const [key, value] of queryParams.entries()) {
    if (key.startsWith("param.") && key.length > "param.".length) {
      params[key.slice("param.".length)] = value;
    }
  }
  return params;
}

interface RowFilter {
  column: string;
  value: unknown;
}

/**
 * Ad-hoc REST `filter.<col>` stays model-columns-only on purpose: system fields
 * (including the sync envelope) are filterable through named queries, which
 * validate kinds at definition-write time. Widening this loosely-typed
 * query-string path would give two filter vocabularies with different rules.
 */
function filtersFromQuery(
  queryParams: URLSearchParams,
  model: ModelDef,
): { filters: RowFilter[]; issues: AppValidationIssue[] } {
  const filters: RowFilter[] = [];
  const issues: AppValidationIssue[] = [];
  for (const [key, raw] of queryParams.entries()) {
    if (!key.startsWith("filter.")) continue;
    const columnName = key.slice("filter.".length);
    if (!Object.hasOwn(model.columns, columnName) || model.columns[columnName]!.hidden === true) {
      issues.push({ path: key, message: `unknown or hidden column "${columnName}"` });
      continue;
    }
    const column = model.columns[columnName]!;
    try {
      filters.push({ column: columnName, value: parseFilterValue(raw, column) });
    } catch (error) {
      issues.push({ path: key, message: error instanceof Error ? error.message : String(error) });
    }
  }
  return { filters, issues };
}

function compareValues(left: unknown, right: unknown, direction: "asc" | "desc"): number {
  if (left === right) return 0;
  if (left === undefined || left === null) return 1;
  if (right === undefined || right === null) return -1;
  let result: number;
  if (typeof left === "number" && typeof right === "number") {
    result = left - right;
  } else if (typeof left === "boolean" && typeof right === "boolean") {
    result = Number(left) - Number(right);
  } else {
    result = String(left).localeCompare(String(right));
  }
  return direction === "asc" ? result : -result;
}

function rowValue(row: AppRow, column: string): unknown {
  return Object.hasOwn(row, column) ? row[column] : undefined;
}

// Sorts like compareValues but parses each date string once, not twice per
// comparison: Date.parse inside the comparator froze the event loop for seconds
// on large tables. Order is identical (nulls last, NaN compares as a tie).
export function sortRowsByColumn(
  rows: AppRow[],
  column: string,
  dir: "asc" | "desc",
  dateValues: boolean,
): AppRow[] {
  const keyed = rows.map((row) => {
    const value = rowValue(row, column);
    return { row, value, ts: dateValues && typeof value === "string" ? Date.parse(value) : 0 };
  });
  keyed.sort((a, b) => {
    if (dateValues && typeof a.value === "string" && typeof b.value === "string") {
      if (a.value === b.value) return 0;
      const result = a.ts - b.ts;
      return dir === "asc" ? result : -result;
    }
    return compareValues(a.value, b.value, dir);
  });
  return keyed.map((k) => k.row);
}

export function rowMatchesFilters(row: AppRow, filters: RowFilter[]): boolean {
  return filters.every((filter) => rowValue(row, filter.column) === filter.value);
}

export function applyQuery(
  rows: AppRow[],
  query: AppQueryDef,
  model: ModelDef,
  params: AppQueryParams = {},
  queryName = "<unnamed>",
): AppRow[] {
  const filters = resolveQueryFilters(query, model, params, queryName);
  let selected = rows.filter((row) =>
    filters.every(([column, value]) => rowValue(row, column) === value),
  );
  const sort = query.sort;
  if (sort) {
    selected = sortRowsByColumn(
      selected,
      sort.column,
      sort.dir,
      SORTABLE_SYSTEM_DATE_COLUMNS.has(sort.column) ||
        (Object.hasOwn(model.columns, sort.column) && model.columns[sort.column]!.kind === "date"),
    );
  }
  return selected.slice(0, query.limit ?? 200);
}

/**
 * The filters `listAppRows` can narrow by. It matches them loosely, so callers
 * re-check the returned rows with `===`. A NUL byte is left to that re-check:
 * Postgres rejects it in a query parameter.
 */
function sqlEquals(filters: Array<[string, unknown]>) {
  return filters.flatMap(([column, value]) =>
    (typeof value === "string" && !value.includes("\0")) ||
    typeof value === "number" ||
    typeof value === "boolean"
      ? [{ column, value }]
      : [],
  );
}

/** Run a named query, reading only the rows its filters can narrow to. */
export async function selectQueryRows(
  appId: string,
  query: AppQueryDef,
  model: ModelDef,
  params: AppQueryParams = {},
  queryName = "<unnamed>",
): Promise<AppRow[]> {
  // Resolved first so a bad parameter fails before any row is read.
  const filters = resolveQueryFilters(query, model, params, queryName);
  const rows = await listAppRows(appId, query.model, sqlEquals(filters), model.columns);
  return applyQuery(rows, query, model, params, queryName);
}

export async function selectAppRows(
  appId: string,
  modelName: string,
  model: ModelDef,
  filters: RowFilter[],
  sortRaw?: string,
  limit = 200,
  systemColumns = false,
) {
  // Backstop for every caller: the REST route (`filter.<col>`) and the MCP
  // tools (`equals.<col>`) reject json filters with their own paths first.
  const jsonFilterIssues = filters.flatMap((filter) =>
    Object.hasOwn(model.columns, filter.column) && model.columns[filter.column]!.kind === "json"
      ? [{ path: `filter.${filter.column}`, message: "json columns cannot be filtered" }]
      : [],
  );
  if (jsonFilterIssues.length > 0) throw new AppRowValidationError(jsonFilterIssues);

  // SQL narrows the scan; the `===` re-check keeps the exact filter semantics.
  let rows = (
    await listAppRows(
      appId,
      modelName,
      sqlEquals(filters.map((filter) => [filter.column, filter.value])),
      model.columns,
    )
  ).filter((row) => rowMatchesFilters(row, filters));

  if (sortRaw) {
    const [column, dir, extra] = sortRaw.split(":");
    if (
      extra !== undefined ||
      !column ||
      (dir !== "asc" && dir !== "desc") ||
      (!SORTABLE_SYSTEM_DATE_COLUMNS.has(column) &&
        !(systemColumns && Object.hasOwn(SYSTEM_COLUMN_KINDS, column)) &&
        (!Object.hasOwn(model.columns, column) || model.columns[column]!.hidden === true))
    ) {
      throw new AppRowValidationError([
        { path: "sort", message: "must be <column>:<asc|desc> for a known column" },
      ]);
    }
    if (model.columns[column]?.kind === "json") {
      throw new AppRowValidationError([{ path: "sort", message: "json columns cannot be sorted" }]);
    }
    rows = sortRowsByColumn(
      rows,
      column,
      dir,
      SORTABLE_SYSTEM_DATE_COLUMNS.has(column) ||
        (Object.hasOwn(model.columns, column) && model.columns[column]!.kind === "date"),
    );
  }
  const total = rows.length;
  return { rows: rows.slice(0, limit), total };
}

/** `expand=a,b&backlinks=model.via:5,...` from a row-list query string. */
function rowLinksFromQuery(query: { expand?: string; backlinks?: string }): AppRowLinks {
  const split = (raw: string | undefined) => (raw ? raw.split(",").filter(Boolean) : undefined);
  const parsed = AppRowLinksSchema.safeParse({
    expand: split(query.expand),
    backlinks: split(query.backlinks)?.map((entry) => {
      const [path = "", limit] = entry.split(":");
      const [model, via] = path.split(".");
      return { model, via, ...(limit === undefined ? {} : { limit: Number(limit) }) };
    }),
  });
  if (parsed.success) return parsed.data;
  throw new AppRowValidationError(
    parsed.error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })),
  );
}

async function linkRows(
  req: IncomingMessage,
  myAgentId: string | undefined,
  app: { id: string; definition: AppDefinition },
  modelName: string,
  rows: AppRow[],
  links: AppRowLinks,
): Promise<AppRow[]> {
  if (!links.expand?.length && !links.backlinks?.length) return rows;
  const principal = await requestPrincipal(req, myAgentId, {
    unauthenticatedFallback: "anonymous-agent",
  });
  return attachRowLinks(
    app.id,
    app.definition.models,
    modelName,
    rows,
    links,
    taskReadCheck(principal, "http"),
  );
}

export async function handleApps(
  req: IncomingMessage,
  res: ServerResponse,
  pathSegments: string[],
  queryParams: URLSearchParams,
  myAgentId: string | undefined,
): Promise<boolean> {
  if (exportAppRoute.match(req.method, pathSegments)) {
    const parsed = await exportAppRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (!(await authorizeAppManage(req, res, myAgentId, parsed.params.id))) return true;
    const result = await exportAppBundle(parsed.params.id);
    if (!result.ok) {
      json(
        res,
        { error: result.error, ...(result.issues ? { issues: result.issues } : {}) },
        result.status,
      );
      return true;
    }
    exportAppRoute.respond(res, 200, {
      ...result.bundle,
      ...(result.warnings.length > 0 ? { warnings: result.warnings } : {}),
    });
    return true;
  }

  if (importAppRoute.match(req.method, pathSegments)) {
    if (enforceContentLengthCap(req, res, MAX_APP_BUNDLE_BODY_BYTES) === BODY_TOO_LARGE) {
      return true;
    }
    const parsed = await importAppRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    // A new app has no app resource to scope yet, as for create.
    const authorized = await appManager(req, res, myAgentId);
    if (!authorized) return true;
    const { caller } = authorized;
    const writer: AppImportWriter =
      caller.kind === "agent" && caller.id
        ? {
            kind: "agent",
            agentId: caller.id,
            writerIsUser: authUserId(getRequestAuth(req)) !== undefined,
          }
        : caller.kind === "operator"
          ? { kind: "operator" }
          : { kind: "other" };
    const keepId = parsed.query.keepId === "1" || parsed.query.keepId === "true";
    const flightKey = `${caller.kind}:${caller.id ?? ""}`;
    if (importsInFlight.has(flightKey)) {
      json(res, { error: "an import from this caller is already running" }, 429);
      return true;
    }
    importsInFlight.add(flightKey);
    let result: Awaited<ReturnType<typeof importAppFor>>;
    try {
      result = await importAppFor(authorized.principal, parsed.body, {
        source: "http",
        keepId,
        writer,
      });
    } finally {
      importsInFlight.delete(flightKey);
    }
    if (!result.ok) {
      json(
        res,
        { error: result.error, ...(result.issues ? { issues: result.issues } : {}) },
        result.status,
      );
      return true;
    }
    importAppRoute.respond(res, 201, {
      app: result.app,
      scriptIds: result.scriptIds,
      rows: result.rows,
      warnings: result.warnings,
    });
    return true;
  }

  if (createAppRoute.match(req.method, pathSegments)) {
    if (enforceContentLengthCap(req, res, MAX_APP_BODY_BYTES) === BODY_TOO_LARGE) return true;
    const parsed = await createAppRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    // App creation has no app resource to scope yet.
    const manager = await appManager(req, res, myAgentId);
    if (!manager) return true;
    if (parsed.body.forceElementBreak) {
      jsonError(
        res,
        "forceElementBreak requires an existing app; new apps have no consumers to break",
        400,
      );
      return true;
    }
    const created = await createAppFor(
      manager.principal,
      {
        name: parsed.body.name,
        description: parsed.body.description,
        definition: parsed.body.definition,
      },
      { source: "http", writer: manager.writer },
    );
    if (!created.ok) {
      invalidDefinition(res, created.issues);
      return true;
    }
    const warnings = await definitionWarnings(created.app.id, created.definition);
    createAppRoute.respond(res, 201, {
      app: created.app,
      ...(warnings.length > 0 ? { warnings } : {}),
    });
    return true;
  }

  if (appCatalogRoute.match(req.method, pathSegments)) {
    const parsed = await appCatalogRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const { component, prop, action, topic } = parsed.query;
    if ([component, action, topic].filter((value) => value !== undefined).length > 1) {
      jsonError(res, "give at most one of component, action or topic", 400);
      return true;
    }
    if (prop !== undefined && component === undefined) {
      jsonError(res, "prop needs component", 400);
      return true;
    }
    if (topic !== undefined) {
      appCatalogRoute.respond(res, 200, { topic, content: catalogTopic(topic) });
      return true;
    }
    const lookup =
      component !== undefined
        ? catalogComponent(component, prop)
        : action !== undefined
          ? catalogAction(action)
          : { ok: true as const, value: catalogIndex() };
    if (!lookup.ok) {
      json(res, { error: lookup.message, closest: lookup.closest }, 404);
      return true;
    }
    appCatalogRoute.respond(res, 200, lookup.value);
    return true;
  }

  if (listAppsRoute.match(req.method, pathSegments)) {
    const parsed = await listAppsRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const favoriteScope = (await resolveHttpFavoriteOwner(req, myAgentId))?.scope;
    listAppsRoute.respond(res, 200, {
      apps: await withFavoriteFlags(
        await listApps({ q: parsed.query.q, limit: parsed.query.limit }),
        { favoriteScope, itemType: "app" },
      ),
    });
    return true;
  }

  if (listAppVersionsRoute.match(req.method, pathSegments)) {
    const parsed = await listAppVersionsRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (!(await authorizeAppManage(req, res, myAgentId, parsed.params.id))) return true;
    if (!(await getApp(parsed.params.id))) {
      jsonError(res, "app not found", 404);
      return true;
    }
    listAppVersionsRoute.respond(res, 200, {
      versions: (await getAppVersions(parsed.params.id)).map(decodeAppVersion),
    });
    return true;
  }

  if (getAppVersionRoute.match(req.method, pathSegments)) {
    const parsed = await getAppVersionRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (!(await authorizeAppManage(req, res, myAgentId, parsed.params.id))) return true;
    if (!(await getApp(parsed.params.id))) {
      jsonError(res, "app not found", 404);
      return true;
    }
    const version = await getAppVersion(parsed.params.id, parsed.params.version);
    if (!version) {
      jsonError(res, "app version not found", 404);
      return true;
    }
    getAppVersionRoute.respond(res, 200, { version: decodeAppVersion(version) });
    return true;
  }

  if (rollbackAppRoute.match(req.method, pathSegments)) {
    if (enforceContentLengthCap(req, res, MAX_APP_BODY_BYTES) === BODY_TOO_LARGE) return true;
    const parsed = await rollbackAppRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const manager = await appManager(req, res, myAgentId, parsed.params.id);
    if (!manager) return true;
    try {
      const rolledBack = await rollbackAppFor(
        manager.principal,
        {
          appId: parsed.params.id,
          version: parsed.body.version,
          migration: parsed.body.migration,
          forceElementBreak: parsed.body.forceElementBreak,
        },
        { source: "http", writer: manager.writer },
      );
      rollbackAppRoute.respond(res, 200, { app: rolledBack.app, migration: rolledBack.migration });
    } catch (error) {
      if (error instanceof AppRollbackAppNotFoundError) {
        jsonError(res, "app not found", 404);
      } else if (error instanceof AppRollbackVersionNotFoundError) {
        jsonError(res, "app version not found", 404);
      } else if (error instanceof AppRollbackDefinitionError) {
        json(res, { error: error.message, issues: error.issues }, 400);
      } else if (error instanceof AppSchemaMigrationError) {
        invalidMigration(res, error);
      } else if (error instanceof AppSnapshotFailure) {
        snapshotFailure(res);
      } else if (!respondResourceError(res, error)) {
        throw error;
      }
    }
    return true;
  }

  if (bulkCreateRowsRoute.match(req.method, pathSegments)) {
    if (enforceContentLengthCap(req, res, MAX_APP_BULK_ROWS_BODY_BYTES) === BODY_TOO_LARGE)
      return true;
    const parsed = await bulkCreateRowsRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const actor = await authorizeAppUse(req, res, myAgentId, parsed.params.id);
    if (!actor) return true;
    const resolved = await resolveModel(parsed.params.id, parsed.params.model, res);
    if (!resolved) return true;
    try {
      const rows = await createAppRows(
        parsed.params.id,
        parsed.params.model,
        resolved.model,
        parsed.body.rows.map((row) => row.values),
        { actor },
      );
      bulkCreateRowsRoute.respond(res, 200, { rows });
    } catch (error) {
      if (!invalidRows(res, error)) throw error;
    }
    return true;
  }

  if (createRowRoute.match(req.method, pathSegments)) {
    if (enforceContentLengthCap(req, res, MAX_APP_ROW_BODY_BYTES) === BODY_TOO_LARGE) return true;
    const parsed = await createRowRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const actor = await authorizeAppUse(req, res, myAgentId, parsed.params.id);
    if (!actor) return true;
    const resolved = await resolveModel(parsed.params.id, parsed.params.model, res);
    if (!resolved) return true;
    try {
      const row = await createAppRow(
        parsed.params.id,
        parsed.params.model,
        resolved.model,
        parsed.body.values,
        { actor },
      );
      createRowRoute.respond(res, 201, { row });
    } catch (error) {
      if (!invalidRows(res, error)) throw error;
    }
    return true;
  }

  if (listRowsRoute.match(req.method, pathSegments)) {
    const parsed = await listRowsRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (!(await authorizeAppRead(req, res, myAgentId, parsed.params.id))) return true;
    const resolved = await resolveModel(parsed.params.id, parsed.params.model, res);
    if (!resolved) return true;
    const { filters, issues } = filtersFromQuery(queryParams, resolved.model);
    if (issues.length > 0) {
      json(res, { error: "invalid row query", issues }, 400);
      return true;
    }
    try {
      const links = rowLinksFromQuery(parsed.query);
      const selected = await selectAppRows(
        parsed.params.id,
        parsed.params.model,
        resolved.model,
        filters,
        parsed.query.sort,
        parsed.query.limit,
      );
      listRowsRoute.respond(res, 200, {
        ...selected,
        rows: await linkRows(
          req,
          myAgentId,
          resolved.app,
          parsed.params.model,
          selected.rows,
          links,
        ),
      });
    } catch (error) {
      if (!(error instanceof AppRowValidationError)) throw error;
      json(res, { error: "invalid row query", issues: error.issues }, 400);
    }
    return true;
  }

  if (getRowRoute.match(req.method, pathSegments)) {
    const parsed = await getRowRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (!(await authorizeAppRead(req, res, myAgentId, parsed.params.id))) return true;
    if (!(await resolveModel(parsed.params.id, parsed.params.model, res))) return true;
    const row = await getAppRow(parsed.params.id, parsed.params.model, parsed.params.rowId);
    if (!row) {
      jsonError(res, "row not found", 404);
      return true;
    }
    getRowRoute.respond(res, 200, { row });
    return true;
  }

  if (patchRowRoute.match(req.method, pathSegments)) {
    if (enforceContentLengthCap(req, res, MAX_APP_ROW_BODY_BYTES) === BODY_TOO_LARGE) return true;
    const parsed = await patchRowRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const actor = await authorizeAppUse(req, res, myAgentId, parsed.params.id);
    if (!actor) return true;
    const resolved = await resolveModel(parsed.params.id, parsed.params.model, res);
    if (!resolved) return true;
    try {
      const row = await patchAppRow(
        parsed.params.id,
        parsed.params.model,
        resolved.model,
        parsed.params.rowId,
        parsed.body.values,
        { actor },
      );
      if (!row) {
        jsonError(res, "row not found", 404);
        return true;
      }
      patchRowRoute.respond(res, 200, { row });
    } catch (error) {
      if (!invalidRows(res, error)) throw error;
    }
    return true;
  }

  if (deleteRowRoute.match(req.method, pathSegments)) {
    const parsed = await deleteRowRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const actor = await authorizeAppUse(req, res, myAgentId, parsed.params.id);
    if (!actor) return true;
    const resolved = await resolveModel(parsed.params.id, parsed.params.model, res);
    if (!resolved) return true;
    let deleted: boolean;
    try {
      deleted = await deleteAppRow(
        parsed.params.id,
        parsed.params.model,
        resolved.model,
        parsed.params.rowId,
        undefined,
        { actor },
      );
    } catch (error) {
      if (invalidRows(res, error)) return true;
      throw error;
    }
    if (!deleted) {
      jsonError(res, "row not found", 404);
      return true;
    }
    deleteRowRoute.respond(res, 200, { ok: true });
    return true;
  }

  if (runNamedQueryRoute.match(req.method, pathSegments)) {
    const parsed = await runNamedQueryRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (!(await authorizeAppRead(req, res, myAgentId, parsed.params.id))) return true;
    const app = await getApp(parsed.params.id);
    if (definitionNeedsRepair(res, app)) return true;
    const queries = app?.definition.queries;
    if (!app || !queries || !Object.hasOwn(queries, parsed.params.name)) {
      jsonError(res, "app or query not found", 404);
      return true;
    }
    const query = queries[parsed.params.name]!;
    if (!Object.hasOwn(app.definition.models, query.model)) {
      jsonError(res, "model not found", 404);
      return true;
    }
    const model = app.definition.models[query.model]!;
    try {
      const rows = await selectQueryRows(
        app.id,
        query,
        model,
        appQueryParamsFromRequest(queryParams),
        parsed.params.name,
      );
      runNamedQueryRoute.respond(res, 200, {
        rows: await linkRows(req, myAgentId, app, query.model, rows, query),
      });
    } catch (error) {
      if (invalidRows(res, error)) return true;
      if (!(error instanceof AppQueryParamsError)) throw error;
      json(
        res,
        { error: error.message, issues: error.issues, missingParams: error.missingNames },
        400,
      );
    }
    return true;
  }

  if (runActionRoute.match(req.method, pathSegments)) {
    if (enforceContentLengthCap(req, res, MAX_APP_ROW_BODY_BYTES) === BODY_TOO_LARGE) return true;
    const parsed = await runActionRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const identity = await authorizeAppCaller(req, res, myAgentId, "app.use", {
      kind: "app",
      appId: parsed.params.id,
    });
    if (!identity) return true;
    const { actor, caller } = identity;

    const app = await getApp(parsed.params.id);
    if (!app) {
      jsonError(res, "app not found", 404);
      return true;
    }
    if (definitionNeedsRepair(res, app)) return true;
    const actions = app.definition.actions;
    const action =
      actions && Object.hasOwn(actions, parsed.params.name)
        ? actions[parsed.params.name]
        : undefined;
    if (parsed.body.parentTaskId) {
      // `parentTaskId` only means something to a task-kind action: a script or
      // sync action rejects it rather than silently dropping it. An unknown
      // action keeps `runAppAction`'s 404.
      if (action && action.kind !== "task") {
        jsonError(res, "parentTaskId is only supported for task-kind actions", 400);
        return true;
      }
      if (action) {
        const parentTask = await getTaskById(parsed.body.parentTaskId);
        if (!parentTask) {
          jsonError(res, "parent task not found", 404);
          return true;
        }
        // The same gate as POST /api/tasks: without it an app action would
        // chain under any task past `task.parent.attach`.
        const principal = await agentFirstPrincipal(req, myAgentId);
        if (await denyParentAttach(req, res, myAgentId, parentTask, principal)) return true;
      }
    }
    // Only a task-kind action creates a task to attribute and key.
    const requestedByUserId =
      action?.kind === "task"
        ? await resolveTaskRequester(req, myAgentId, parsed.body.requestedByUserId)
        : undefined;
    let contextKey: string | undefined;
    const session = parsed.body.session;
    if (session && action?.kind === "task") {
      if (session.scope === "shared") {
        jsonError(res, 'session scope "shared" is not supported yet', 400);
        return true;
      }
      if (!requestedByUserId) {
        jsonError(
          res,
          "A user-scoped session needs a requesting user: sign in or pick an identity",
          400,
        );
        return true;
      }
      // A follow-up joins its parent's chain and inherits the parent's key.
      if (!parsed.body.parentTaskId) {
        contextKey = appSessionContextKey({
          appId: app.id,
          sessionKey: session.key,
          userId: requestedByUserId,
        });
      }
    }
    const output = await runAppAction({
      app,
      name: parsed.params.name,
      input: parsed.body.input,
      parentTaskId: parsed.body.parentTaskId,
      followUp: parsed.body.followUp,
      requestedByUserId,
      contextKey,
      caller,
      actor,
    });
    if (output.status === 200) runActionRoute.respond(res, 200, output.body);
    else json(res, output.body, output.status);
    return true;
  }

  if (getActionRunRoute.match(req.method, pathSegments)) {
    const parsed = await getActionRunRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (!(await authorizeAppUse(req, res, myAgentId, parsed.params.id))) return true;
    const state = await resolveActionRunState(
      parsed.params.id,
      parsed.params.runId,
      parsed.query.waitSeconds,
    );
    if (!state) {
      jsonError(res, "app action run not found", 404);
      return true;
    }
    getActionRunRoute.respond(res, 200, state);
    return true;
  }

  if (syncAppRoute.match(req.method, pathSegments)) {
    if (enforceContentLengthCap(req, res, MAX_APP_ROW_BODY_BYTES) === BODY_TOO_LARGE) return true;
    const parsed = await syncAppRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const actor = await authorizeAppUse(req, res, myAgentId, parsed.params.id);
    if (!actor) return true;

    const app = await getApp(parsed.params.id);
    if (!app) {
      jsonError(res, "app not found", 404);
      return true;
    }
    if (definitionNeedsRepair(res, app)) return true;

    const selection = {
      ...(parsed.body.model === undefined ? {} : { model: parsed.body.model }),
      ...(parsed.body.source === undefined ? {} : { source: parsed.body.source }),
    };
    const sync =
      (await packageScriptSyncRefusal(app, selection)) ??
      (await runAppSync({ appId: app.id, ...selection, invokedBy: actor }));
    if (sync.issues && sync.issues.length > 0) {
      json(
        res,
        sync.code
          ? { error: sync.issues[0]!.message, code: sync.code, issues: sync.issues }
          : { error: "nothing to sync", issues: sync.issues },
        400,
      );
      return true;
    }
    syncAppRoute.respond(res, 200, scrubObject({ ok: sync.ok, passes: sync.passes }));
    return true;
  }

  if (patchAppRoute.match(req.method, pathSegments)) {
    if (enforceContentLengthCap(req, res, MAX_APP_BODY_BYTES) === BODY_TOO_LARGE) return true;
    const parsed = await patchAppRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const manager = await appManager(req, res, myAgentId, parsed.params.id);
    if (!manager) return true;
    const { definition, ops } = parsed.body;
    const result = await managedRefusal(res, () =>
      patchAppFor(
        manager.principal,
        {
          appId: parsed.params.id,
          name: parsed.body.name,
          description: parsed.body.description,
          // Checked after the 404 and the 409, as before the resource layer.
          nextDefinition: (stored) =>
            definition !== undefined && ops !== undefined
              ? { success: false, error: "give definition or ops, not both" }
              : ops
                ? applyAppDefinitionOps(stored, ops)
                : applyAppDefinitionPatch(stored, definition ?? {}),
          migration: parsed.body.migration,
          forceElementBreak: parsed.body.forceElementBreak,
          touchesDefinition: definition !== undefined || ops !== undefined,
        },
        { source: "http", writer: manager.writer },
      ),
    );
    if (!result) return true;
    if (!result.ok) {
      respondWriteFailure(res, result);
      return true;
    }
    if (!result.app) {
      jsonError(res, "app not found", 404);
      return true;
    }
    const written = definition !== undefined || ops !== undefined ? result.definition : undefined;
    const warnings = await definitionWarnings(parsed.params.id, written);
    patchAppRoute.respond(res, 200, {
      app: result.app,
      migration: result.migration,
      ...(warnings.length > 0 ? { warnings } : {}),
    });
    return true;
  }

  if (updateAppRoute.match(req.method, pathSegments)) {
    if (enforceContentLengthCap(req, res, MAX_APP_BODY_BYTES) === BODY_TOO_LARGE) return true;
    const parsed = await updateAppRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const manager = await appManager(req, res, myAgentId, parsed.params.id);
    if (!manager) return true;
    const result = await managedRefusal(res, () =>
      replaceAppFor(
        manager.principal,
        parsed.params.id,
        {
          name: parsed.body.name,
          description: parsed.body.description,
          ...(parsed.body.definition === undefined
            ? {}
            : { definition: { value: parsed.body.definition } }),
          migration: parsed.body.migration,
          forceElementBreak: parsed.body.forceElementBreak,
        },
        { source: "http", writer: manager.writer },
      ),
    );
    if (!result) return true;
    if (!result.ok) {
      respondWriteFailure(res, result);
      return true;
    }
    if (!result.app) {
      jsonError(res, "app not found", 404);
      return true;
    }
    const warnings = await definitionWarnings(parsed.params.id, result.definition);
    updateAppRoute.respond(res, 200, {
      app: result.app,
      migration: result.migration,
      ...(warnings.length > 0 ? { warnings } : {}),
    });
    return true;
  }

  if (deleteAppRoute.match(req.method, pathSegments)) {
    const parsed = await deleteAppRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const manager = await appManager(req, res, myAgentId, parsed.params.id);
    if (!manager) return true;
    try {
      await deleteAppFor(manager.principal, parsed.params.id, { source: "http" });
    } catch (error) {
      if (respondResourceError(res, error)) return true;
      throw error;
    }
    deleteAppRoute.respond(res, 200, { ok: true });
    return true;
  }

  if (getAppRoute.match(req.method, pathSegments)) {
    const parsed = await getAppRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (!(await authorizeAppRead(req, res, myAgentId, parsed.params.id))) return true;
    const app = await getApp(parsed.params.id);
    if (!app) {
      jsonError(res, "app not found", 404);
      return true;
    }
    // Per-source freshness for the runtime payload — present only once a
    // declared source has completed at least one pass.
    const syncStatus = await collectAppSyncStatus(app.id);
    getAppRoute.respond(res, 200, {
      app: await oneWithManagedBy("app", app),
      ...(Object.keys(syncStatus).length > 0 ? { syncStatus } : {}),
    });
    return true;
  }

  if (getUserConfigRoute.match(req.method, pathSegments)) {
    const parsed = await getUserConfigRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (!(await authorizeAppRead(req, res, myAgentId, parsed.params.id))) return true;
    const app = await getApp(parsed.params.id);
    if (!app) {
      jsonError(res, "app not found", 404);
      return true;
    }
    if (definitionNeedsRepair(res, app)) return true;
    const schema = app.definition.userConfig ?? {};
    // App settings stay in the shared operator scope for dashboard tabs; only
    // favorites follow the picked dashboard user.
    const owner = await resolveHttpFavoriteOwner(req, myAgentId, { dashboardUser: false });
    const stored = owner ? await getAppUserConfigValues(app.id, owner.scope) : {};
    getUserConfigRoute.respond(res, 200, { values: mergeUserConfigValues(schema, stored), schema });
    return true;
  }

  if (putUserConfigRoute.match(req.method, pathSegments)) {
    if (enforceContentLengthCap(req, res, MAX_USER_CONFIG_BODY_BYTES) === BODY_TOO_LARGE)
      return true;
    const parsed = await putUserConfigRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (!(await authorizeAppUse(req, res, myAgentId, parsed.params.id))) return true;
    const app = await getApp(parsed.params.id);
    if (!app) {
      jsonError(res, "app not found", 404);
      return true;
    }
    if (definitionNeedsRepair(res, app)) return true;
    // Reserved system keys (`$theme`) are writable on EVERY app — the drawer
    // offers a theme override whether or not the author declared settings.
    // Author-namespace keys still require a declared schema, and a write that
    // carries nothing reserved keeps the historical 400.
    const schema = app.definition.userConfig ?? {};
    const valueKeys = Object.keys(parsed.body.values);
    if (
      !app.definition.userConfig &&
      (valueKeys.some((key) => !isReservedUserConfigKey(key)) ||
        !valueKeys.some(isReservedUserConfigKey))
    ) {
      jsonError(res, "app does not define userConfig", 400);
      return true;
    }
    const owner = await resolveHttpFavoriteOwner(req, myAgentId, { dashboardUser: false });
    if (!owner) {
      jsonError(res, "userConfig is per-user; agents have no user scope", 403);
      return true;
    }
    const serialized = JSON.stringify(parsed.body.values);
    if (new TextEncoder().encode(serialized).byteLength > MAX_USER_CONFIG_VALUES_BYTES) {
      jsonError(res, "userConfig values exceed the 16 KB serialized limit", 413);
      return true;
    }
    const issues = userConfigValueIssues(schema, parsed.body.values);
    if (issues.length > 0) {
      json(res, { error: "invalid userConfig values", issues }, 400);
      return true;
    }
    await upsertAppUserConfigValues(app.id, owner.scope, parsed.body.values);
    putUserConfigRoute.respond(res, 200, {
      values: mergeUserConfigValues(schema, parsed.body.values),
      schema,
    });
    return true;
  }

  return false;
}
