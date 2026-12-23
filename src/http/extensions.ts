import type { IncomingMessage, ServerResponse } from "node:http";
import { bundleContentHash, canonicalFiles, verifyBundleHash } from "@desplega/extensions/hashes";
import { ResolvedExtensionListingSchema } from "@desplega/extensions/listing";
import {
  type RegistryExtensionSummary,
  RegistryExtensionVersionSchema,
  RegistryListExtensionsQuerySchema,
} from "@desplega/extensions/registry";
import {
  EXTENSION_RUNTIME_OPERATIONS,
  MAX_RUNTIME_GRANTS,
  withReachReason,
} from "@desplega/extensions/runtime-operations";
import { scanRuntimeOperations } from "@desplega/extensions/runtime-scan";
import { ExtensionNameSchema } from "@desplega/extensions/schemas";
import { z } from "zod";
import { extensionSetupState, rerunExtensionSetup } from "@/extensions/setup-state";
import { resolveHttpAuditUserId } from "../be/audit-user";
import {
  ExtensionAppLocksChangedError,
  ExtensionAssetConflictError,
  listLiveAssets,
} from "../be/extensions/assets";
import { isBuiltinGroupName } from "../be/extensions/builtin-groups";
import {
  ExtensionOwnershipError,
  ExtensionSourceConflictError,
  getExtensionById,
  getExtensionByName,
  getExtensionFiles,
  getExtensionVersion,
  listExtensionRuns,
  listExtensions,
  listExtensionVersions,
  updateExtensionMeta,
} from "../be/extensions/db";
import {
  isReservedBuiltinName,
  parseStoredExtensionManifest,
} from "../be/extensions/install-policy";
import { validateBundle } from "../be/extensions/validate";
import { getUserGrant } from "../be/rbac-roles";
import { modifiedSeededMemoryReaderScripts } from "../be/seed-scripts";
import {
  type ExtensionCatalogEntry,
  getCatalogEntry,
  getExtensionCatalog,
} from "../extensions/catalog";
import { EXTENSION_TYPE_DEFINITIONS } from "../extensions/contract-types.generated";
import { ExtensionIdentityConflictError } from "../extensions/identity";
import {
  activateVersionWithGrants,
  disableExtension,
  ExtensionAssetsInvalidError,
  ExtensionGrantsMissingError,
  ExtensionLifecycleError,
  enableExtension,
  type InstallWithAssetsResult,
  installExtensionWithAssets,
  reloadExtension,
  uninstallExtension,
} from "../extensions/lifecycle";
import { ExtensionConfigError } from "../extensions/loader";
import {
  ExtensionRegistryError,
  getRegistryExtension,
  getRegistryExtensionVersion,
  listRegistryExtensions,
} from "../extensions/registry-client";
import { createHeldUpgradeTask } from "../extensions/repair-task";
import {
  activeRuntimeGrants,
  changeRuntimeGrants,
  extensionRuntimeOperations,
  type GrantConsent,
  gatedMemoryWriteOperations,
  grantConsent,
  grantedRuntimeOperations,
  keptRuntimeGrants,
  missingRuntimeGrants,
  plannedRuntimeGrants,
  RuntimeGrantError,
  replaceRuntimeGrants,
  revokeRuntimeGrants,
  seededMemoryScriptGateMessage,
  storedVersionWithContent,
  versionRuntimeOperations,
} from "../extensions/runtime-grants";
import { extensionSetup, pendingExtensionSetup } from "../extensions/setup-task";
import { trackExtensionChange, trackExtensionInstalled } from "../extensions/telemetry";
import {
  can,
  decide,
  isRbacEnabled,
  LEGACY_RULES,
  type PermissionVerb,
  type RbacPrincipal,
  type RbacResource,
} from "../rbac";
import {
  type Extension,
  ExtensionAssetKindSchema,
  type ExtensionInstallBody,
  ExtensionInstallBodySchema,
  type ExtensionManifest,
  ExtensionManifestSchema,
  ExtensionRunSchema,
  ExtensionSchema,
  ExtensionVersionSchema,
  StoredExtensionManifestSchema,
} from "../types";
import { getAppUrl } from "../utils/constants";
import { isEnvFlagEnabled } from "../utils/env-flag";
import { getRequestAuth } from "../utils/request-auth-context";
import { scrubSecrets } from "../utils/secret-scrubber";
import { resolveDashboardUser } from "./asset-key-write";
import { agentFirstPrincipal, refuseRestrictedWrite } from "./request-principal";
import { route } from "./route-def";
import { json, jsonError } from "./utils";

const idParamsSchema = z.object({ id: z.string().min(1) });

class InlineInstallDisabledError extends Error {}

/**
 * Inline extensions run arbitrary code with API-process privileges once enabled, so they stay off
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
      'Inline extension installs are disabled (EXTENSION_ALLOW_INLINE_INSTALL is off). Install a predefined extension by name: {"template": "<name>"} (see GET /api/extensions/catalog).',
    );
  }
  return body;
}

const ExtensionAssetRefSchema = z.object({
  kind: ExtensionAssetKindSchema,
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

const VersionRuntimeOperationsSchema = z
  .object({
    version: z.number().int(),
    contentHash: z.string(),
    used: z
      .array(z.string())
      .describe(
        "Grantable runtime operations that the version's hook and script code uses, from a syntax scan of its source: `ctx.swarm.<method>(` or `swarm.<method>(` calls, shared `kv-namespace:ext:<namespace>` arguments, and `task-content-read` when a task hook reads full task content or cannot be proven to read only reduced fields. Comments and strings name nothing. An install or activation with consent grants these operations. The grants decide each call and hook payload at run time.",
      ),
    granted: z.array(z.string()).describe("Operations granted to this version and content hash"),
    ungranted: z
      .array(z.string())
      .describe(
        "Used operations without a grant. In principal mode each call to one is denied, and the denial counts toward auto-disable. An install or activation with consent (an admin caller, or catalog content of this image) grants them in the same step. An admin can also grant them with PUT /api/extensions/{id}/runtime-grants, also before activating a version.",
      ),
    unsupported: z
      .array(z.string())
      .describe(
        "Operations that the code names and no grant allows. They are always denied in principal mode.",
      ),
    unmapped: z
      .array(z.string())
      .describe(
        "Uses of `ctx.swarm` that the scan cannot match to a grant, each with its code, place and reason: an aliased or computed call, a KV or memory call whose namespace or scope no grant covers or the code does not show, a `kv_get` or `config_get` call with options that an extension gets another answer for, and another API client of a script `ctx` (`ctx.sheets`). In principal mode they may be denied. A version with one stays staged without consent, and also with consent on the first upgrade of a legacy installation.",
      ),
  })
  .openapi("ExtensionVersionRuntimeOperations");

const AutoGrantedSchema = z
  .array(z.string())
  .describe(
    "Runtime operations that this call granted to the installed or activated version, sorted. Empty when it granted nothing. Install is consent: a caller who may grant (`extension.grant`: an admin user with RBAC on, the operator key or a dashboard user with RBAC off) grants the supported operations that the version's code uses. Content that is exactly the catalog entry of its name in this image gets them for any caller who may install or activate it. Grants that the version already has stay. Grants kept from the active version are in `carriedGrants`, not here.",
  );

const CarriedGrantsSchema = z
  .array(z.string())
  .describe(
    "Runtime operations that this upgrade kept without new consent, sorted: the version uses them, and the extension already had them. That means the active version held the grant, or its code used the operation while it ran as a legacy agent. A grant that an admin removed is never kept. Each one is in a `lifecycle.runtime-grants.carried` run with its reason. Empty when nothing was kept, for a rollback, and for a version that stays staged.",
  );

const WaitingOperationsSchema = z
  .array(z.string())
  .describe(
    "Runtime operations that keep the installed version staged until an admin acts, sorted: the ones its code uses that the extension does not have yet and nobody consented to, the unsupported ones, and the calls that the scan cannot match to a grant (`runtimeOperations.unmapped`) without consent, or on the first upgrade of a legacy installation. For a legacy installation, an operation that reaches less as an extension waits too, also when the active version uses it, and its entry is `name (reason)`. Operations that the upgrade would keep are not listed. Empty when the version is active or waits for no grant.",
  );

const AutoGrantSkippedSchema = z
  .string()
  .nullable()
  .describe(
    "Why this call did not add or keep grants that it could otherwise: the version would hold more runtime grants than the limit, or an edited copy of a seeded memory script blocks a memory write grant. The install or activation then goes on without them. Null otherwise.",
  );

const installRoute = route({
  method: "post",
  path: "/api/extensions/install",
  pattern: ["api", "extensions", "install"],
  operationId: "extensions_install",
  summary: "Install an extension from the catalog, the registry or inline",
  description:
    "Installs the named `template` from `GET /api/extensions/catalog`, one version of a `registry` extension from `GET /api/extensions/registry`, or an inline `manifest` plus `files`. Only an admin may install from the registry (the `extension.grant` rule): every other caller gets 403 `registry_install_requires_admin` with the marketplace link to give to an admin. The server fetches that version, computes its content hash again, and refuses another hash than the `contentHash` sent (409 `registry_content_mismatch`). Inline installs are rejected with `inline_install_disabled` unless `EXTENSION_ALLOW_INLINE_INSTALL` is on, and then only lead, operator, and dashboard-user callers may send them (workers get 403). Any authenticated agent can install a catalog draft owned by its agent ID. Workers can update only their own extensions. A new extension is always disabled; activation remains lead/operator-only. A new extension runs as itself (`identityMode: principal`), with only its runtime grants. Install is consent: when the caller may grant (`extension.grant`), or the content is exactly the catalog entry of its name in this image, the install grants the installed version the supported operations its code uses, in the same transaction (`autoGranted`). An installation from before the extension principal (`identityMode: legacy`) keeps acting through its `ext:` agent until a version stored since then becomes active. When the operator key, a dashboard user or a Lead that may activate installs a new version of an enabled extension, it becomes active at once. Without consent, it keeps the grants that the extension already has for the operations its code uses (`carriedGrants`). The new version stays staged instead, and the current version keeps running, when it uses an unsupported operation, or one that the extension does not have yet and nobody consented to, or when nobody consented and its code makes a call that the scan cannot match to a grant, or, on the first upgrade of a legacy installation, uses an operation that reaches less as an extension (`waitingOperations` names them all). On that first upgrade, a call that the scan cannot match keeps the version staged for an admin too, because no rollback undoes the move to `principal`. When someone other than a Lead installed it, the Lead gets one task to repair such calls and the unsupported ones. An admin can then grant the staged version, or activate it with `POST /api/extensions/{id}/activate-version`.",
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
        runtimeOperations: VersionRuntimeOperationsSchema.nullable().describe(
          "What the installed version uses and is granted (`runtimeOperations.version`): the stored version that holds the installed content. That is the newest one, or the active one when the install repeats its content after a rollback. Null when its snapshot is missing.",
        ),
        autoGranted: AutoGrantedSchema,
        carriedGrants: CarriedGrantsSchema,
        waitingOperations: WaitingOperationsSchema,
        autoGrantSkipped: AutoGrantSkippedSchema,
      }),
    },
    400: {
      description:
        "Inline install disabled, invalid body (template, registry and manifest/files are mutually exclusive), or extension validation failed",
    },
    403: {
      description:
        "Permission denied, including inline installs from workers and registry installs from anyone but an admin (`registry_install_requires_admin`)",
    },
    404: { description: "Template not found in the catalog, or version not found in the registry" },
    409: {
      description:
        "The name is reserved for or belongs to a built-in extension, a registry extension has the name of a catalog or built-in extension (`registry_name_reserved`), the registry content is not the content reviewed (`registry_content_mismatch`), an extension of that name is installed from another source than the registry (or from the registry, for another install), the ext:<name> agent name is held by an agent that is not an extension identity, or the apps of the extension changed while the install waited for their locks (retry)",
    },
    503: { description: "The registry is unavailable or turned off (registry installs only)" },
  },
  rbac: { permission: "extension.write" },
});

const ExtensionSetupSchema = z
  .object({
    script: z
      .object({ name: z.string() })
      .optional()
      .describe(
        "The script of the extension that runs once, as the extension, before the task. Absent when no script runs.",
      ),
    task: z
      .string()
      .nullable()
      .optional()
      .describe(
        "The prompt text of the Lead's task. Null when it could not be read. Absent when the Lead gets no task.",
      ),
  })
  .openapi("ExtensionSetup");

const ExtensionCatalogItemSchema = z
  .object({
    name: z.string(),
    description: z.string(),
    version: z.string(),
    manifestFile: z.string(),
    assets: z.record(z.string(), z.number().int()),
    readme: z.string().nullable(),
    installed: z
      .object({ id: z.string(), version: z.number().int(), enabled: z.boolean() })
      .nullable(),
    updateAvailable: z
      .boolean()
      .describe("The extension is installed from the catalog with an older version."),
    listing: ResolvedExtensionListingSchema,
    setup: ExtensionSetupSchema.nullable().describe(
      "What the first enable of this version does once: run a script, send a task to the Lead, or both. Null when it does neither.",
    ),
  })
  .openapi("ExtensionCatalogItem");

const ExtensionCatalogDetailSchema = ExtensionCatalogItemSchema.extend({
  manifest: ExtensionManifestSchema,
  files: z.record(z.string(), z.string()),
}).openapi("ExtensionCatalogDetail");

const catalogRoute = route({
  method: "get",
  path: "/api/extensions/catalog",
  pattern: ["api", "extensions", "catalog"],
  operationId: "extensions_catalog",
  summary: "List predefined extensions available to install",
  tags: ["Extensions"],
  responses: {
    200: {
      description: "Predefined extensions with their installed state and resolved listing",
      schema: z.object({ extensions: z.array(ExtensionCatalogItemSchema) }),
    },
  },
});

const catalogDetailRoute = route({
  method: "get",
  path: "/api/extensions/catalog/{name}",
  pattern: ["api", "extensions", "catalog", null],
  operationId: "extensions_catalog_get",
  summary: "Get one predefined extension from the catalog",
  description:
    "Returns one predefined catalog extension with its resolved listing, manifest, files, README, and installed state.",
  tags: ["Extensions"],
  params: z.object({ name: z.string().min(1) }),
  responses: {
    200: {
      description: "Predefined catalog extension details",
      schema: ExtensionCatalogDetailSchema,
    },
    404: { description: "Catalog extension not found" },
  },
});

const ExtensionRegistryItemSchema = ExtensionCatalogItemSchema.pick({
  name: true,
  description: true,
  version: true,
  installed: true,
  listing: true,
})
  .extend({
    updatedAt: z.string(),
    updateAvailable: z
      .boolean()
      .describe("The extension is installed from the registry with an older version."),
  })
  .openapi("ExtensionRegistryItem");

const registryRoute = route({
  method: "get",
  path: "/api/extensions/registry",
  pattern: ["api", "extensions", "registry"],
  operationId: "extensions_registry",
  summary: "List extensions of the remote registry",
  description:
    "Asks the registry at `EXTENSION_REGISTRY_URL`, and adds the installed state. It answers 200 also when the registry is down or off: `status` says so and `extensions` is empty. An extension with the name of a catalog or built-in extension is left out, because it cannot be installed.",
  tags: ["Extensions"],
  query: RegistryListExtensionsQuerySchema,
  responses: {
    200: {
      description: "Registry extensions, ranked by `listing.score` when `q` is set",
      schema: z.object({
        status: z.enum(["ok", "unavailable", "disabled"]),
        message: z.string().nullable().describe("Why the status is not `ok`. Null otherwise."),
        extensions: z.array(ExtensionRegistryItemSchema),
      }),
    },
  },
});

const registryDetailRoute = route({
  method: "get",
  path: "/api/extensions/registry/{name}",
  pattern: ["api", "extensions", "registry", null],
  operationId: "extensions_registry_get",
  summary: "Get one extension of the remote registry",
  tags: ["Extensions"],
  params: z.object({ name: ExtensionNameSchema }),
  responses: {
    200: {
      description: "Registry extension with its manifest, README and published versions",
      schema: ExtensionRegistryItemSchema.extend({
        manifest: ExtensionManifestSchema,
        readme: z.string().nullable(),
        versions: z.array(RegistryExtensionVersionSchema),
        setup: ExtensionSetupSchema.nullable().describe(
          "What the first enable of the latest version does once: run a script, send a task to the Lead, or both. The prompt comes from the files of that version after the content hash check. Null when it does neither.",
        ),
      }).openapi("ExtensionRegistryDetail"),
    },
    404: { description: "Registry extension not found" },
    503: { description: "The registry is unavailable or turned off" },
  },
});

const registryVersionRoute = route({
  method: "get",
  path: "/api/extensions/registry/{name}/versions/{version}",
  pattern: ["api", "extensions", "registry", null, "versions", null],
  operationId: "extensions_registry_version",
  summary: "Read the files of one registry extension version",
  description:
    "Returns the content that an install of this version stores, so that a person can read it first. The server computes its content hash again and refuses another hash than `contentHash`.",
  tags: ["Extensions"],
  params: z.object({ name: ExtensionNameSchema, version: z.string().min(1) }),
  query: z.object({
    contentHash: z.string().min(1).describe("`listing.contentHash` of the extension."),
  }),
  responses: {
    200: {
      description: "Manifest and files of the version",
      schema: ExtensionCatalogDetailSchema.pick({ manifest: true, files: true }),
    },
    404: { description: "Version not found in the registry" },
    409: {
      description:
        "The content has another hash (`registry_content_mismatch`), or the name belongs to an extension that ships with the server (`registry_name_reserved`)",
    },
    503: { description: "The registry is unavailable or turned off" },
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

const ExtensionLiveAssetSchema = z
  .object({
    kind: ExtensionAssetKindSchema,
    id: z.string(),
    name: z.string().describe("The live name"),
    state: z
      .enum(["managed", "replaced"])
      .describe(
        "`managed`: the extension owns the extension fields, and upgrades update them. `replaced`: detached, edited or renamed. The asset is the user's, and upgrades skip it.",
      ),
  })
  .openapi("ExtensionLiveAsset");

const getRoute = route({
  method: "get",
  path: "/api/extensions/{id}",
  pattern: ["api", "extensions", null],
  operationId: "extensions_get",
  summary: "Get an extension",
  tags: ["Extensions"],
  params: idParamsSchema,
  responses: {
    200: {
      description: "Extension",
      schema: z.object({
        extension: ExtensionSchema,
        manifest: StoredExtensionManifestSchema,
        files: z.record(z.string(), z.string()),
        assets: z
          .array(ExtensionLiveAssetSchema)
          .describe(
            "The live scripts, schedules, workflows, skills, agent profiles, pages and apps that the extension tracks, by kind and name. An asset that no longer exists is left out.",
          ),
        setup: ExtensionSetupSchema.nullable().describe(
          "What is left of the one-time setup of the active version: the next enable runs the script, sends the task to the Lead, or both. Null when there is no setup, or when it is done.",
        ),
        runtimeOperations: z
          .object({
            active: VersionRuntimeOperationsSchema.nullable(),
            staged: VersionRuntimeOperationsSchema.nullable().describe(
              "The newest version above the active one (installed, not active yet), or null",
            ),
          })
          .describe("What the active and a staged version use and are granted"),
        setupState: z
          .object({
            task: z.object({ id: z.string(), status: z.string() }).nullable(),
            approval: z
              .object({ id: z.string(), title: z.string(), status: z.string() })
              .nullable(),
            canRunAgain: z.boolean(),
          })
          .nullable()
          .describe(
            "Where the setup stands: its running or last task, its pending or newest approval request, and whether it can run again. The state of `setup.script` is `extension.setupScript`. Null when the extension declares no setup.",
          ),
      }),
    },
    404: { description: "Extension not found" },
  },
});

const setupRunRoute = route({
  method: "post",
  path: "/api/extensions/{id}/setup/run",
  pattern: ["api", "extensions", null, "setup", "run"],
  operationId: "extensions_setup_run",
  summary: "Run the setup of an extension again",
  description:
    "Runs what is left of a setup that nobody finished. A `setup.script` that has not completed runs again, unless it is running, and the Lead gets the setup task after it succeeds. Else a new setup task is created after a cancelled or timed-out approval, a failed or cancelled task, or when there is no task yet. Concurrent calls start one run. Available to everyone who may enable extensions.",
  tags: ["Extensions"],
  params: idParamsSchema,
  responses: {
    200: {
      description: "What started: a run of the setup script, or a new setup task",
      schema: z.object({ taskId: z.string().optional(), scriptRunId: z.string().optional() }),
    },
    403: { description: "Permission denied" },
    404: { description: "Extension not found" },
    409: {
      description:
        "The setup is still running or finished, the extension is off or declares none, or nothing started (see the run log)",
    },
  },
  rbac: { permission: "extension.activate" },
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
      schema: z.object({ versions: z.array(ExtensionVersionSchema) }),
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
    409: { description: "Built-in extensions cannot be modified" },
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
    409: {
      description:
        "Built-in extensions cannot be uninstalled, enabled extensions cannot be uninstalled, or the apps of the extension changed while the uninstall waited for their locks (retry)",
    },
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
    409: {
      description:
        "The ext:<name> agent name is held by an agent that is not an extension identity",
    },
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
    409: { description: "Required built-in extensions cannot be disabled" },
  },
  rbac: { permission: "extension.activate" },
});

const activateVersionRoute = route({
  method: "post",
  path: "/api/extensions/{id}/activate-version",
  pattern: ["api", "extensions", null, "activate-version"],
  operationId: "extensions_activate_version",
  summary: "Activate an extension version",
  description:
    "Activates a stored version. Available to leads, operators, and dashboard users. The version runs with only its own runtime grants (`runtimeOperations`), when the installation is in principal mode or becomes it: a legacy installation (`identityMode: legacy`) moves to principal mode when the version was stored since the extension principal (`identityMode: principal` in `GET /api/extensions/{id}/versions`), and its KV state moves with it. It never moves back, and activating an older legacy version keeps a legacy installation legacy. Activation is consent: without `force`, when the caller may grant (`extension.grant`), or the version is exactly the catalog entry of its name in this image, the version first gets the supported operations its code uses and is not granted, in the same transaction (`autoGranted`). Without consent, an upgrade (a version above the active one) keeps the grants that the extension already has for the operations its code uses (`carriedGrants`). A rollback keeps none. A version that would still run as the extension with operations it is not granted (an unsupported operation, or one that the extension does not have yet), or with a call that the scan cannot match to a grant (without consent, or when the activation moves a legacy installation to principal mode), is refused with 409 `runtime_grants_missing`, which lists them: an admin grants them to that version first with `PUT /api/extensions/{id}/runtime-grants`, or send `force: true` to activate it without them.",
  tags: ["Extensions"],
  params: idParamsSchema,
  body: z
    .object({
      version: z.number().int().min(1),
      force: z
        .boolean()
        .optional()
        .describe(
          "Activate even when the version would run as the extension without a grant for operations its code uses, and grant nothing. Each call to one is then denied.",
        ),
    })
    .strict(),
  responses: {
    200: {
      description: "Activated extension",
      schema: z.object({
        extension: ExtensionSchema,
        runtimeOperations: VersionRuntimeOperationsSchema.nullable().describe(
          "What the activated version uses and is granted",
        ),
        autoGranted: AutoGrantedSchema,
        carriedGrants: CarriedGrantsSchema,
        autoGrantSkipped: AutoGrantSkippedSchema,
      }),
    },
    400: { description: "Extension load or config validation failed" },
    403: { description: "Permission denied" },
    404: { description: "Extension or version not found" },
    409: {
      description:
        "`runtime_grants_missing`: the version would run as the extension without a grant for the listed `operations`, after the grants of this call, and `force` is not set. Nothing changed, and nothing was granted. Or the extension is built-in (versions cannot be activated manually), or activating a version that carries `memory-store` or `memory-edit` is blocked while edited copies of seeded memory scripts exist, or the ext:<name> agent name is held by an agent that is not an extension identity, or the apps of the extension changed while the activation waited for their locks (retry)",
      schema: z.object({
        error: z.string(),
        message: z.string().optional(),
        version: z.number().int().optional(),
        operations: z
          .array(z.string())
          .optional()
          .describe(
            "The operations that the version's code uses and that it would not be granted: the unsupported ones, the ungranted ones when nobody consents, and the calls that the scan cannot match to a grant (`runtimeOperations.unmapped`) when nobody consents or the activation moves a legacy installation to principal mode",
          ),
        granted: z
          .array(z.string())
          .optional()
          .describe(
            "The operations granted to the version now, to show them and to check the grant limit. Do not build a `PUT` list from them: another admin can change the grants meanwhile. Send the missing ones as `add` to `PATCH /api/extensions/{id}/runtime-grants`",
          ),
        ungranted: z
          .array(z.string())
          .optional()
          .describe(
            "The supported operations that the version's code uses and is not granted now, also those that this call would have granted. `force` grants none of them: add them with `PATCH /api/extensions/{id}/runtime-grants` first to keep those calls working",
          ),
      }),
    },
  },
  rbac: { permission: "extension.activate" },
});

const ExtensionRuntimeGrantsSchema = z
  .object({
    extensionId: z.string(),
    activeVersion: z.number().int(),
    activeContentHash: z
      .string()
      .nullable()
      .describe(
        "Content hash of the active version snapshot. Send it with `activeVersion` to grant. Null when the snapshot is missing.",
      ),
    operations: z
      .array(z.string())
      .describe("Granted operations of the active version and content hash, sorted"),
    grantedBy: z
      .string()
      .nullable()
      .describe("User who set the grants. Null for the operator key or without grants."),
    grantedAt: z.string().nullable().describe("When the grants were set. Null without grants."),
    staged: z
      .object({
        version: z.number().int(),
        contentHash: z.string(),
        operations: z.array(z.string()),
      })
      .nullable()
      .describe(
        "The newest version above the active one (installed, not active yet) and the grants prepared for it. They apply when it becomes active. Null without a staged version.",
      ),
  })
  .openapi("ExtensionRuntimeGrants");

const RUNTIME_GRANTS_NOTE = `Supported operations: ${EXTENSION_RUNTIME_OPERATIONS.map((op) => `\`${op}\``).join(", ")}, and \`kv-namespace:ext:<namespace>\` for one exact shared KV namespace. An extension in principal mode (\`identityMode: principal\`) gets exactly these operations, plus its own KV state, which needs no grant. A legacy installation still acts through its \`ext:\` agent and ignores them, until a version stored since the extension principal becomes active.`;

/** Who may change grants (the `extension.grant` rule in src/rbac/legacy-policy.ts). */
const RUNTIME_GRANTS_WRITERS =
  "With RBAC on, only a user with the admin role may call it: the operator key gets 403 (`requires an admin user`), so each change names a person. The dashboard on the operator key acts as the user picked in it (`X-Swarm-User-Id`, ignored with an `X-Agent-ID`) when that user is an active admin. With RBAC off, the operator key and dashboard users may call it. Agents, Leads included, always get 403.";

const runtimeGrantsGetRoute = route({
  method: "get",
  path: "/api/extensions/{id}/runtime-grants",
  pattern: ["api", "extensions", null, "runtime-grants"],
  operationId: "extensions_runtime_grants_get",
  summary: "List the runtime grants of an extension",
  description: `Returns the operations granted to the active version and its content hash, and those prepared for a staged version. Readable like the other extension routes. ${RUNTIME_GRANTS_NOTE}`,
  tags: ["Extensions"],
  params: idParamsSchema,
  responses: {
    200: { description: "Runtime grants", schema: ExtensionRuntimeGrantsSchema },
    404: { description: "Extension not found" },
  },
});

const runtimeGrantsPutRoute = route({
  method: "put",
  path: "/api/extensions/{id}/runtime-grants",
  pattern: ["api", "extensions", null, "runtime-grants"],
  operationId: "extensions_runtime_grants_replace",
  summary: "Replace the runtime grants of an extension",
  description: `Replaces the grants of one stored version with \`operations\` (at most ${MAX_RUNTIME_GRANTS}). The list is complete: an operation that the version has or that its code uses, and that the list leaves out, counts as removed, so an upgrade does not keep it. For a staged version, a list without \`task-content-read\` always counts as its removal, and the active version keeps its own grant. An empty list revokes that version's grants. Send \`version\` and \`contentHash\` of the version you reviewed: \`activeVersion\` and \`activeContentHash\` of \`GET /api/extensions/{id}/runtime-grants\`, its \`staged\` version before an upgrade, or any other stored version from \`GET /api/extensions/{id}/versions\` before a rollback. The grants bind to that version and content. When another version becomes active, the grants of every other version are deleted, and the grants prepared for the newly active version apply. An upgrade without an admin also keeps the grants that the extension already has, except an operation that this call, \`PATCH\` or \`DELETE\` removed. An old version never gets its old grants back. ${RUNTIME_GRANTS_WRITERS} ${RUNTIME_GRANTS_NOTE}`,
  tags: ["Extensions"],
  params: idParamsSchema,
  body: z
    .object({
      version: z
        .number()
        .int()
        .min(1)
        .describe("The stored version that the caller reviewed: the active one or another one"),
      contentHash: z.string().min(1).describe("The content hash of that version"),
      operations: z
        .array(z.string())
        .max(MAX_RUNTIME_GRANTS)
        .describe("The complete new list of granted operations"),
    })
    .strict(),
  responses: {
    200: { description: "The stored runtime grants", schema: ExtensionRuntimeGrantsSchema },
    400: { description: "Invalid body or an unknown operation" },
    403: {
      description:
        "Permission denied: an agent, a user without the admin role, or the operator key while RBAC is on",
    },
    404: { description: "Extension not found" },
    409: {
      description:
        "Built-in extension grants cannot be changed, the version is not stored, the content hash is not its content hash, or granting memory-store or memory-edit is blocked while edited copies of seeded memory scripts exist",
    },
  },
  rbac: { permission: "extension.grant" },
});

const runtimeGrantsPatchRoute = route({
  method: "patch",
  path: "/api/extensions/{id}/runtime-grants",
  pattern: ["api", "extensions", null, "runtime-grants"],
  operationId: "extensions_runtime_grants_change",
  summary: "Add or remove runtime grants of an extension version",
  description: `Adds \`add\` to and removes \`remove\` from the grants of one stored version, in one write under the extension row lock. A grant that the call does not name stays as it is, also one that another admin set or revoked since you read the grants: a client that grants what is missing sends only the additions. The version and content hash rules are those of \`PUT\`. The version holds at most ${MAX_RUNTIME_GRANTS} grants after the change: a larger result changes nothing (400). ${RUNTIME_GRANTS_WRITERS} ${RUNTIME_GRANTS_NOTE}`,
  tags: ["Extensions"],
  params: idParamsSchema,
  body: z
    .object({
      version: z
        .number()
        .int()
        .min(1)
        .describe("The stored version that the caller reviewed: the active one or another one"),
      contentHash: z.string().min(1).describe("The content hash of that version"),
      add: z
        .array(z.string())
        .max(MAX_RUNTIME_GRANTS)
        .optional()
        .describe("Operations to grant. A grant that exists keeps its row"),
      remove: z
        .array(z.string())
        .max(MAX_RUNTIME_GRANTS)
        .optional()
        .describe("Operations to revoke. Send each operation in add or in remove, not both"),
    })
    .strict(),
  responses: {
    200: { description: "The stored runtime grants", schema: ExtensionRuntimeGrantsSchema },
    400: {
      description:
        "Invalid body, an unknown operation, no operation, an operation in both lists, or more grants than the limit after the change",
    },
    403: {
      description:
        "Permission denied: an agent, a user without the admin role, or the operator key while RBAC is on",
    },
    404: { description: "Extension not found" },
    409: {
      description:
        "Built-in extension grants cannot be changed, the version is not stored, the content hash is not its content hash, or granting memory-store or memory-edit is blocked while edited copies of seeded memory scripts exist",
    },
  },
  rbac: { permission: "extension.grant" },
});

const runtimeGrantsDeleteRoute = route({
  method: "delete",
  path: "/api/extensions/{id}/runtime-grants",
  pattern: ["api", "extensions", null, "runtime-grants"],
  operationId: "extensions_runtime_grants_revoke",
  summary: "Revoke the runtime grants of an extension",
  description: `Deletes every grant of the installation, for all versions. ${RUNTIME_GRANTS_WRITERS}`,
  tags: ["Extensions"],
  params: idParamsSchema,
  responses: {
    200: {
      description: "The runtime grants after the revoke",
      schema: ExtensionRuntimeGrantsSchema,
    },
    403: {
      description:
        "Permission denied: an agent, a user without the admin role, or the operator key while RBAC is on",
    },
    404: { description: "Extension not found" },
    409: { description: "Built-in extension grants cannot be changed" },
  },
  rbac: { permission: "extension.grant" },
});

/** Operator-supplied config may carry tokens; scrub before it leaves the API. */
function redactExtension<T extends { configJson: string }>(extension: T): T {
  return { ...extension, configJson: scrubSecrets(extension.configJson) };
}

/** The newest stored version is older than `version`, the one on offer. */
function isOlder(row: Extension, version: string): boolean {
  return Bun.semver.order(JSON.parse(row.manifestJson).version, version) < 0;
}

function catalogItemResponse(entry: ExtensionCatalogEntry, row: Extension | undefined) {
  const { hooks: _hooks, ...declared } = entry.manifest.assets;
  return {
    name: entry.manifest.name,
    description: entry.manifest.description,
    version: entry.manifest.version,
    manifestFile: entry.manifestFile,
    assets: Object.fromEntries(
      Object.entries(declared).map(([kind, list]) => [kind, list?.length ?? 0]),
    ),
    readme: entry.readme,
    installed: row ? { id: row.id, version: row.version, enabled: row.enabled } : null,
    // An inline or registry install of the same name is not the catalog extension.
    updateAvailable:
      row !== undefined &&
      row.source !== "inline" &&
      row.source !== "registry" &&
      isOlder(row, entry.manifest.version),
    listing: entry.listing,
    setup: extensionSetup(entry.manifest.setup ?? {}, entry.files),
  };
}

function registryItemResponse(summary: RegistryExtensionSummary, row: Extension | undefined) {
  const { updatedAt, ...listing } = summary;
  return {
    name: listing.name,
    description: listing.description,
    version: listing.version,
    installed: row ? { id: row.id, version: row.version, enabled: row.enabled } : null,
    // The registry does not decide its own origin.
    listing: { ...listing, source: "registry" as const },
    updatedAt,
    updateAvailable: row?.source === "registry" && isOlder(row, listing.version),
  };
}

/** A registry extension may not take the name of an extension that ships in this image. */
function isShippedExtensionName(name: string): boolean {
  return getCatalogEntry(name) !== null || isBuiltinGroupName(name);
}

function respondRegistryError(res: ServerResponse, error: unknown): null {
  if (!(error instanceof ExtensionRegistryError)) throw error;
  json(res, { error: error.code, message: error.message }, error.status);
  return null;
}

/**
 * Only an admin may install from the registry. The person who asked an agent for the install does
 * not count, and neither does the viewer of a page: an agent can write the code of a page.
 */
async function refuseRegistryInstall(
  req: IncomingMessage,
  res: ServerResponse,
  agentId: string | undefined,
  name: string,
): Promise<boolean> {
  const isAdmin = can({
    principal: await extensionPrincipal(req, agentId),
    verb: "extension.grant",
    resource: { kind: "none" },
    source: "http",
  }).allow;
  if (isAdmin && !getRequestAuth(req)?.page) return false;
  json(
    res,
    {
      error: "registry_install_requires_admin",
      message: `Only an admin can install an extension from the registry. Ask an admin to install it here: ${getAppUrl()}/marketplace/${name}`,
    },
    403,
  );
  return true;
}

/** Fetch and verify the content of one registry version, to install it or to show it. */
async function registryInstallSource(registry: NonNullable<ExtensionInstallBody["registry"]>) {
  const { name, version, contentHash } = registry;
  if (isShippedExtensionName(name)) {
    throw new ExtensionRegistryError(
      "registry_name_reserved",
      `"${name}" is the name of an extension that ships with Agent Swarm. A registry extension cannot use it.`,
      409,
    );
  }
  const fetched = await getRegistryExtensionVersion(name, version);
  const verified = verifyBundleHash(fetched, contentHash);
  if (verified.ok) return { manifest: verified.manifest, files: fetched.files };
  throw new ExtensionRegistryError(
    "registry_content_mismatch",
    `The registry content of "${name}" ${version} is not the content that its page describes. Reload the extension page and review it again. ${verified.diagnostics.join(" ")}`,
    409,
  );
}

/** The detail answer of the registry has no files: read the prompt from the content that an install takes. */
async function registrySetup(
  setup: NonNullable<ExtensionManifest["setup"]>,
  { name, version, contentHash }: RegistryExtensionSummary,
) {
  if (setup.task === undefined) return extensionSetup(setup, {});
  try {
    const { manifest, files } = await registryInstallSource({ name, version, contentHash });
    return extensionSetup(manifest.setup ?? {}, files);
  } catch (error) {
    if (!(error instanceof ExtensionRegistryError)) throw error;
    return extensionSetup(setup, {});
  }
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
 *
 * A dashboard on the operator key acts as the user it picked (`X-Swarm-User-Id`) when that user
 * is an admin (with RBAC off: any active user), so a grant names a person. Any other picked user
 * leaves the request the operator's.
 */
async function extensionPrincipal(
  req: IncomingMessage,
  callerAgentId: string | undefined,
): Promise<RbacPrincipal> {
  const picked = await resolveDashboardUser(req, callerAgentId);
  if (picked) {
    const principal: RbacPrincipal = {
      kind: "user",
      userId: picked.id,
      grant: isRbacEnabled() ? await getUserGrant(picked.id) : undefined,
      viaOperatorKey: true,
    };
    if (decide({ principal, verb: "extension.grant", source: "http" }).allow) return principal;
  }
  return agentFirstPrincipal(req, callerAgentId, { unauthenticatedFallback: "anonymous-agent" });
}

/** The person to record for a change that `principal` may make. */
async function auditUserId(req: IncomingMessage, principal: RbacPrincipal): Promise<string | null> {
  if (principal.kind === "user") return principal.userId;
  return resolveHttpAuditUserId(req, principal.kind === "agent" ? principal.agentId : undefined);
}

/**
 * The operations that the version of an install over `existing` uses and is not granted now,
 * and those that no grant allows. The caller subtracts what the install grants or keeps. When
 * some are left, the install stays staged, and the current version keeps running meanwhile (a
 * legacy installation through its `ext:` agent) until an admin grants and activates the staged
 * version. Empty when the install activates nothing new.
 */
async function installGrantsMissing(
  existing: Extension,
  contentHash: string,
  scanned: ReturnType<typeof scanRuntimeOperations>,
): Promise<string[]> {
  // Same content as the newest stored version: the install activates that version (see
  // installExtension), with the grants prepared for it and those of this install.
  if (contentHash === existing.contentHash) {
    if (existing.version === existing.activeVersion) return [];
    // After a rollback the row holds the content of the active version: the install activates
    // nothing new (installExtension keeps the active version).
    const newest = await getExtensionVersion(existing.id, existing.version);
    if (newest?.contentHash !== contentHash) return [];
    return (await missingRuntimeGrants(existing, existing.version)) ?? [];
  }
  // New content becomes a new version, stored since the extension principal: it runs as the
  // extension, with only the grants of this install.
  return [...scanned.used, ...scanned.unsupported, ...scanned.unmapped].sort();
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
    "extension.write" | "extension.activate" | "extension.install.inline" | "extension.grant"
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
  if (error instanceof ExtensionGrantsMissingError) {
    json(
      res,
      {
        error: "runtime_grants_missing",
        message: error.message,
        version: error.version,
        operations: error.operations,
        granted: error.granted,
        ungranted: error.ungranted,
      },
      409,
    );
    return;
  }
  if (
    error instanceof ExtensionAssetsInvalidError ||
    error instanceof ExtensionAssetConflictError
  ) {
    json(res, { error: "extension_validation_failed", diagnostics: error.diagnostics }, 400);
    return;
  }
  if (error instanceof RuntimeGrantError) {
    jsonError(res, error.message, error.status);
    return;
  }
  const status =
    error instanceof ExtensionOwnershipError
      ? 403
      : error instanceof ExtensionIdentityConflictError ||
          error instanceof ExtensionAppLocksChangedError ||
          error instanceof ExtensionSourceConflictError
        ? 409
        : error instanceof ExtensionConfigError
          ? 400
          : error instanceof ExtensionLifecycleError
            ? error.status
            : 500;
  jsonError(res, scrubSecrets(error instanceof Error ? error.message : String(error)), status);
}

function reservedOrBuiltinInstallMessage(
  name: string,
  existing: Extension | null,
  installSource: "catalog" | "registry" | "inline",
): string {
  if (existing?.source === "builtin") {
    return `Extension "${name}" is a built-in extension and cannot be overwritten by a ${installSource} install`;
  }
  return `Extension name "${name}" is reserved for a built-in extension`;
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
    const { template: templateName, registry } = parsed.body;
    const { manifest: inlineManifest, files: inlineFiles } = parsed.body;
    if (registry && (await refuseRegistryInstall(req, res, agentId, registry.name))) return true;
    // An install creates the extension's workflow, schedule and skill.
    if (await refuseRestrictedWrite(req, res, agentId, "workflow.write.any")) return true;
    let source: { manifest: ExtensionManifest; files: Record<string, string> };
    let installSource: "catalog" | "registry" | "inline";
    if (inlineManifest !== undefined && inlineFiles !== undefined) {
      // The flag was checked while parsing; the caller's role is checked here.
      if (!(await requirePermission(req, res, agentId, "extension.install.inline"))) return true;
      source = { manifest: inlineManifest, files: inlineFiles };
      installSource = "inline";
    } else if (registry) {
      const fetched = await registryInstallSource(registry).catch((error) =>
        respondRegistryError(res, error),
      );
      if (!fetched) return true;
      source = fetched;
      installSource = "registry";
    } else {
      // The body schema guarantees a template here.
      const name = templateName ?? "";
      const template = getCatalogEntry(name);
      if (!template) {
        if (isReservedBuiltinName(name)) {
          const existing = await getExtensionByName(name);
          const principal = await requirePermission(req, res, agentId, "extension.write", {
            kind: "extension",
            extensionId: existing?.id,
            createdByAgentId: existing?.createdByAgentId,
          });
          if (!principal) return true;
          if (!existing || existing.source === "builtin") {
            jsonError(res, reservedOrBuiltinInstallMessage(name, existing, "catalog"), 409);
            return true;
          }
        }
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
      installSource = "catalog";
    }
    const existing = await getExtensionByName(source.manifest.name);
    const extensionResource: RbacResource = {
      kind: "extension",
      extensionId: existing?.id,
      createdByAgentId: existing?.createdByAgentId,
    };
    const principal = await requirePermission(
      req,
      res,
      agentId,
      "extension.write",
      extensionResource,
    );
    if (!principal) return true;
    if (
      existing?.source === "builtin" ||
      (!existing && isReservedBuiltinName(source.manifest.name))
    ) {
      jsonError(
        res,
        reservedOrBuiltinInstallMessage(source.manifest.name, existing, installSource),
        409,
      );
      return true;
    }
    const validation = await validateBundle(source);
    if (!validation.ok) {
      json(res, { error: "extension_validation_failed", diagnostics: validation.diagnostics }, 400);
      return true;
    }
    const writerAgentId = principal.kind === "agent" ? principal.agentId : undefined;
    const updatedBy = await auditUserId(req, principal);
    const contentHash = bundleContentHash(validation.manifest, canonicalFiles(source.files));
    const scanned = scanRuntimeOperations(source.files, validation.manifest.assets.hooks);
    // Install is consent: a caller who may grant, or catalog content of this image, grants the
    // operations the code uses. The grants are written in the install transaction.
    const consent: GrantConsent | null =
      scanned.used.length + scanned.unmapped.length > 0
        ? grantConsent(
            validation.manifest.name,
            contentHash,
            () =>
              can({
                principal,
                verb: "extension.grant",
                resource: extensionResource,
                source: "http",
              }).allow,
          )
        : null;
    // Only a deduplicated install (the content of the row: the newest version, or the active
    // one after a rollback) writes to a stored version, which keeps its grants: add only what it
    // lacks. Any other content becomes a new version with no grants, also when an older version
    // holds the same content. Over the grant limit, nothing is granted automatically and the
    // install goes on as without consent.
    const storedTarget =
      existing && contentHash === existing.contentHash
        ? await storedVersionWithContent(existing, contentHash)
        : null;
    const existingTargetGrants =
      existing && storedTarget !== null
        ? await grantedRuntimeOperations(existing.id, storedTarget, contentHash)
        : [];
    const carriedGated =
      existing?.enabled === true && storedTarget !== null && storedTarget !== existing.activeVersion
        ? gatedMemoryWriteOperations(existingTargetGrants)
        : [];
    // Without consent, an upgrade keeps the grants that the extension already has. Only an
    // operation that it does not have waits for an admin.
    const missing = existing ? await installGrantsMissing(existing, contentHash, scanned) : [];
    const lacking = consent ? [] : missing;
    const keepable =
      existing && lacking.length > 0
        ? (await keptRuntimeGrants(existing, lacking))
            .map((grant) => grant.operation)
            .filter((operation) => lacking.includes(operation))
        : [];
    const automatic = consent ? scanned.used : keepable;
    const needsScriptGateCheck =
      gatedMemoryWriteOperations(automatic).length > 0 || carriedGated.length > 0;
    const modifiedMemoryScripts = needsScriptGateCheck
      ? await modifiedSeededMemoryReaderScripts()
      : [];
    // A gated memory write is not kept while an edited copy of a seeded memory script exists.
    const blockedKeeps =
      !consent && modifiedMemoryScripts.length > 0 ? gatedMemoryWriteOperations(keepable) : [];
    const plan = plannedRuntimeGrants(
      storedTarget ?? (existing ? existing.version + 1 : 1),
      existingTargetGrants,
      automatic.filter((operation) => !blockedKeeps.includes(operation)),
      modifiedMemoryScripts,
    );
    const blockedOperations = [...new Set([...carriedGated, ...blockedKeeps])].sort();
    const gateSkipped =
      blockedOperations.length > 0 && modifiedMemoryScripts.length > 0
        ? seededMemoryScriptGateMessage(blockedOperations, modifiedMemoryScripts)
        : null;
    // A call that the scan cannot match to a grant may be denied: only consent lets it pass. On
    // the first upgrade of a legacy installation consent does not: no rollback undoes that move.
    const isFirstUpgrade = existing?.identityMode === "legacy";
    const settled =
      consent && !isFirstUpgrade ? [...plan.operations, ...scanned.unmapped] : plan.operations;
    const waitingOperations = missing
      .filter((operation) => !settled.includes(operation))
      .map((name) => (isFirstUpgrade ? withReachReason(name) : name));
    // The operator key, dashboard users and an agent that may activate (a Lead) activate an
    // upgrade of an enabled extension that waits for no grant.
    const mayActivate = () =>
      principal.kind !== "agent" ||
      can({ principal, verb: "extension.activate", source: "http" }).allow;
    const shouldActivate =
      existing?.enabled === true &&
      !(carriedGated.length > 0 && modifiedMemoryScripts.length > 0) &&
      waitingOperations.length === 0 &&
      mayActivate();
    // Enforce ownership again inside the upsert transaction: validation can yield
    // while another agent installs the same name.
    const ownerOnly = ownerOnlyAgentId(principal);
    let result: InstallWithAssetsResult;
    try {
      result = await installExtensionWithAssets({
        manifest: validation.manifest,
        files: source.files,
        source: installSource,
        priority: parsed.body.priority,
        config: parsed.body.config,
        agentId: writerAgentId,
        createdBy: updatedBy,
        activate: shouldActivate,
        ownerOnly,
        grant:
          consent && plan.operations.length > 0
            ? { consent, operations: plan.operations, actor: updatedBy, agentId: writerAgentId }
            : undefined,
        keep: !consent && shouldActivate ? plan.operations : undefined,
      });
    } catch (error) {
      if (
        error instanceof ExtensionAssetsInvalidError ||
        error instanceof ExtensionAssetConflictError
      ) {
        json(res, { error: "extension_validation_failed", diagnostics: error.diagnostics }, 400);
        return true;
      }
      if (error instanceof RuntimeGrantError) {
        jsonError(res, error.message, error.status);
        return true;
      }
      if (
        error instanceof ExtensionIdentityConflictError ||
        error instanceof ExtensionAppLocksChangedError ||
        error instanceof ExtensionSourceConflictError
      ) {
        jsonError(res, error.message, 409);
        return true;
      }
      if (!(error instanceof ExtensionOwnershipError)) throw error;
      jsonError(res, error.message, 403);
      return true;
    }
    let extension = result.extension;
    if (shouldActivate) {
      try {
        extension = await reloadExtension(extension.id, { by: updatedBy });
      } catch (error) {
        respondLifecycleError(res, error);
        return true;
      }
    }
    // A repeated install of the same content changes nothing.
    if (!existing || !result.contentDeduped) trackExtensionInstalled(extension, existing !== null);
    // The version that holds the installed content: the newest one, or the active one when the
    // install repeats its content after a rollback. Not a newer stored version.
    const installedVersion =
      (await storedVersionWithContent(extension, contentHash)) ?? extension.version;
    const isStaged = extension.activeVersion !== installedVersion;
    const needsRepair = [...scanned.unsupported, ...scanned.unmapped].some((call) =>
      waitingOperations.includes(call),
    );
    if (extension.identityMode === "legacy" && isStaged && extension.enabled && needsRepair) {
      await createHeldUpgradeTask({
        extension,
        version: installedVersion,
        installedByAgentId: principal.kind === "agent" ? principal.agentId : undefined,
        requestedByUserId: principal.kind === "user" ? principal.userId : undefined,
      });
    }
    installRoute.respond(res, 200, {
      extension: redactExtension(extension),
      manifest: validation.manifest,
      contentDeduped: result.contentDeduped,
      assets: result.assets,
      runtimeOperations: await versionRuntimeOperations(extension.id, installedVersion),
      autoGranted: result.autoGranted,
      carriedGrants: result.carriedGrants,
      waitingOperations: isStaged ? waitingOperations : [],
      autoGrantSkipped: plan.skipped ?? gateSkipped,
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
    const extensions = Object.values(getExtensionCatalog()).map((entry) =>
      catalogItemResponse(entry, installed.get(entry.manifest.name)),
    );
    catalogRoute.respond(res, 200, { extensions });
    return true;
  }

  if (catalogDetailRoute.match(req.method, pathSegments)) {
    const parsed = await catalogDetailRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const entry = getCatalogEntry(parsed.params.name);
    if (!entry) {
      jsonError(res, "Catalog extension not found", 404);
      return true;
    }
    const row = (await getExtensionByName(entry.manifest.name)) ?? undefined;
    catalogDetailRoute.respond(res, 200, {
      ...catalogItemResponse(entry, row),
      manifest: entry.manifest,
      files: entry.files,
    });
    return true;
  }

  if (registryRoute.match(req.method, pathSegments)) {
    const parsed = await registryRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    try {
      const summaries = await listRegistryExtensions(parsed.query);
      const installed = new Map((await listExtensions()).map((row) => [row.name, row]));
      registryRoute.respond(res, 200, {
        status: "ok",
        message: null,
        extensions: summaries
          .filter((summary) => !isShippedExtensionName(summary.name))
          .map((summary) => registryItemResponse(summary, installed.get(summary.name))),
      });
    } catch (error) {
      if (!(error instanceof ExtensionRegistryError)) throw error;
      registryRoute.respond(res, 200, {
        status: error.code === "registry_disabled" ? "disabled" : "unavailable",
        message: error.message,
        extensions: [],
      });
    }
    return true;
  }

  if (registryDetailRoute.match(req.method, pathSegments)) {
    const parsed = await registryDetailRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const { name } = parsed.params;
    if (isShippedExtensionName(name)) {
      jsonError(res, "Registry extension not found", 404);
      return true;
    }
    try {
      const { manifest, readme, versions, ...summary } = await getRegistryExtension(name);
      const row = (await getExtensionByName(name)) ?? undefined;
      registryDetailRoute.respond(res, 200, {
        ...registryItemResponse(summary, row),
        manifest,
        readme,
        versions,
        setup: manifest.setup ? await registrySetup(manifest.setup, summary) : null,
      });
    } catch (error) {
      respondRegistryError(res, error);
    }
    return true;
  }

  if (registryVersionRoute.match(req.method, pathSegments)) {
    const parsed = await registryVersionRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const content = await registryInstallSource({ ...parsed.params, ...parsed.query }).catch(
      (error) => respondRegistryError(res, error),
    );
    if (content) registryVersionRoute.respond(res, 200, content);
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
      versions: await listExtensionVersions(parsed.params.id),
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
      manifest: parseStoredExtensionManifest(extension.source, JSON.parse(extension.manifestJson)),
      files: await getExtensionFiles(extension.id),
      assets: await listLiveAssets(extension.id),
      setup: await pendingExtensionSetup(extension),
      runtimeOperations: await extensionRuntimeOperations(extension),
      setupState: await extensionSetupState(extension),
    });
    return true;
  }

  if (runtimeGrantsGetRoute.match(req.method, pathSegments)) {
    const parsed = await runtimeGrantsGetRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const extension = await getExtensionById(parsed.params.id);
    if (!extension) {
      jsonError(res, "Extension not found", 404);
      return true;
    }
    runtimeGrantsGetRoute.respond(res, 200, await activeRuntimeGrants(extension));
    return true;
  }

  if (runtimeGrantsPutRoute.match(req.method, pathSegments)) {
    const parsed = await runtimeGrantsPutRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    // The permission check runs before the lookup, so an agent learns nothing about ids.
    const resource: RbacResource = { kind: "extension", extensionId: parsed.params.id };
    const principal = await requirePermission(req, res, agentId, "extension.grant", resource);
    if (!principal) return true;
    try {
      const grants = await replaceRuntimeGrants({
        extensionId: parsed.params.id,
        version: parsed.body.version,
        contentHash: parsed.body.contentHash,
        operations: parsed.body.operations,
        actor: await auditUserId(req, principal),
      });
      runtimeGrantsPutRoute.respond(res, 200, grants);
    } catch (error) {
      if (!(error instanceof RuntimeGrantError)) throw error;
      jsonError(res, error.message, error.status);
    }
    return true;
  }

  if (runtimeGrantsPatchRoute.match(req.method, pathSegments)) {
    const parsed = await runtimeGrantsPatchRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const resource: RbacResource = { kind: "extension", extensionId: parsed.params.id };
    const principal = await requirePermission(req, res, agentId, "extension.grant", resource);
    if (!principal) return true;
    try {
      const grants = await changeRuntimeGrants({
        extensionId: parsed.params.id,
        version: parsed.body.version,
        contentHash: parsed.body.contentHash,
        add: parsed.body.add ?? [],
        remove: parsed.body.remove ?? [],
        actor: await auditUserId(req, principal),
      });
      runtimeGrantsPatchRoute.respond(res, 200, grants);
    } catch (error) {
      if (!(error instanceof RuntimeGrantError)) throw error;
      jsonError(res, error.message, error.status);
    }
    return true;
  }

  if (runtimeGrantsDeleteRoute.match(req.method, pathSegments)) {
    const parsed = await runtimeGrantsDeleteRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const resource: RbacResource = { kind: "extension", extensionId: parsed.params.id };
    if (!(await requirePermission(req, res, agentId, "extension.grant", resource))) return true;
    try {
      runtimeGrantsDeleteRoute.respond(res, 200, await revokeRuntimeGrants(parsed.params.id));
    } catch (error) {
      if (!(error instanceof RuntimeGrantError)) throw error;
      jsonError(res, error.message, error.status);
    }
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
    if (stored.source === "builtin") {
      jsonError(
        res,
        `Built-in extension "${stored.name}" is managed by the swarm and cannot be modified`,
        409,
      );
      return true;
    }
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
      extension = await updateExtensionMeta(parsed.params.id, {
        ...parsed.body,
        ...(config === undefined ? {} : { config }),
        updatedBy: await auditUserId(req, principal),
        ownerOnly,
      });
    } catch (error) {
      respondLifecycleError(res, error);
      return true;
    }
    if (!extension) {
      jsonError(res, "Extension not found", 404);
      return true;
    }
    if (extension.enabled) {
      try {
        extension = await reloadExtension(extension.id);
      } catch (error) {
        respondLifecycleError(res, error);
        return true;
      }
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
    const extension = stored;
    if (extension.source === "builtin") {
      jsonError(res, `Built-in extension "${extension.name}" cannot be uninstalled`, 409);
      return true;
    }
    if (extension.enabled) {
      jsonError(res, "Disable the extension before uninstalling it", 409);
      return true;
    }
    let assets: Awaited<ReturnType<typeof uninstallExtension>>;
    try {
      assets = await uninstallExtension(extension.id, {
        ownerOnly: ownerOnlyAgentId(principal),
        agentId: principal.kind === "agent" ? principal.agentId : null,
      });
    } catch (error) {
      respondLifecycleError(res, error);
      return true;
    }
    trackExtensionChange("uninstalled", extension);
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
      const before = await getExtensionById(parsed.params.id);
      const extension = await enableExtension(parsed.params.id, {
        by: await auditUserId(req, principal),
        agentId: writerAgentId,
      });
      if (!before?.enabled) trackExtensionChange("enabled", extension);
      enableRoute.respond(res, 200, { extension: redactExtension(extension) });
    } catch (error) {
      respondLifecycleError(res, error);
    }
    return true;
  }

  if (setupRunRoute.match(req.method, pathSegments)) {
    const parsed = await setupRunRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (!(await requirePermission(req, res, agentId, "extension.activate"))) return true;
    if (!(await getExtensionById(parsed.params.id))) {
      jsonError(res, "Extension not found", 404);
      return true;
    }
    const started = await rerunExtensionSetup(parsed.params.id);
    if (!started) {
      jsonError(res, "The setup was not started. Reload the page to see where it stands.", 409);
      return true;
    }
    setupRunRoute.respond(res, 200, started);
    return true;
  }

  if (disableRoute.match(req.method, pathSegments)) {
    const parsed = await disableRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const principal = await requirePermission(req, res, agentId, "extension.activate");
    if (!principal) return true;
    const writerAgentId = principal.kind === "agent" ? principal.agentId : undefined;
    try {
      const before = await getExtensionById(parsed.params.id);
      const extension = await disableExtension(parsed.params.id, {
        by: await auditUserId(req, principal),
        agentId: writerAgentId,
      });
      if (before?.enabled) trackExtensionChange("disabled", extension);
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
    const by = await auditUserId(req, principal);
    try {
      // Activation is consent too: a caller who may grant, or catalog content of this image.
      const { extension, ...grants } = await activateVersionWithGrants(
        parsed.params.id,
        parsed.body.version,
        {
          by,
          agentId: writerAgentId,
          force: parsed.body.force,
          grant: {
            actor: by,
            agentId: writerAgentId,
            callerMayGrant: () =>
              can({
                principal,
                verb: "extension.grant",
                resource: { kind: "extension", extensionId: parsed.params.id },
                source: "http",
              }).allow,
          },
        },
      );
      activateVersionRoute.respond(res, 200, {
        extension: redactExtension(extension),
        runtimeOperations: await versionRuntimeOperations(extension.id, extension.activeVersion),
        ...grants,
      });
    } catch (error) {
      respondLifecycleError(res, error);
    }
    return true;
  }

  return false;
}
