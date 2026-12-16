// The dashboard imports types only. Runtime imports register OpenAPI components.

import { isSafeBundlePath } from "./bundle-path";
import { MAX_PROFILE_FILE_LENGTH } from "./limits";
import { z } from "./zod-openapi";

export { MAX_PROFILE_FILE_LENGTH } from "./limits";

// ============================================================================
// Leaf enums
// ============================================================================

export const ModelTierSchema = z.enum(["smol", "regular", "smart", "ultra"]);
export type ModelTier = z.infer<typeof ModelTierSchema>;

export const ScriptScopeSchema = z.enum(["global", "agent"]);
export type ScriptScope = z.infer<typeof ScriptScopeSchema>;

export const AutomationIntegrationIdSchema = z.enum([
  "slack",
  "github",
  "linear",
  "jira",
  "gsc",
  "agentmail",
  "agentfs",
]);
export type AutomationIntegrationId = z.infer<typeof AutomationIntegrationIdSchema>;

// ============================================================================
// Asset forks and ownership
// ============================================================================

export const AssetForkKindSchema = z.enum([
  "script",
  "schedule",
  "workflow",
  "skill",
  "agent-profile",
]);
export type AssetForkKind = z.infer<typeof AssetForkKindSchema>;

export const AssetForkInputSchema = z
  .object({
    kind: AssetForkKindSchema,
    id: z.string().uuid(),
    name: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .regex(/^[^\r\n\0]+$/),
  })
  .strict();
export type AssetForkInput = z.infer<typeof AssetForkInputSchema>;

export const ForkPackageDependencySchema = z.object({
  reference: z.string(),
  targetKind: z.enum(["script", "workflow"]),
  targetId: z.string(),
  targetName: z.string(),
  scope: z.enum(["global", "agent", "swarm"]),
  scopeId: z.string().nullable(),
  extensionId: z.string(),
  extensionName: z.string(),
});
export type ForkPackageDependency = z.infer<typeof ForkPackageDependencySchema>;

export const AssetForkResultSchema = z
  .object({
    kind: AssetForkKindSchema,
    id: z.string().uuid(),
    name: z.string(),
    dependencies: z.array(ForkPackageDependencySchema),
  })
  .openapi("AssetForkResult");
export type AssetForkResult = z.infer<typeof AssetForkResultSchema>;

export const ManagedBySchema = z
  .object({
    extensionId: z.string(),
    extensionName: z.string(),
    operatorFields: z.array(z.string()),
  })
  .openapi("ManagedBy");
export type ManagedBy = z.infer<typeof ManagedBySchema>;

export const ReplacesSchema = ManagedBySchema.pick({
  extensionId: true,
  extensionName: true,
}).openapi("Replaces");
export type Replaces = z.infer<typeof ReplacesSchema>;

export const ReplacedAssetKindSchema = z.enum(["script", "skill", "workflow", "schedule"]);
export type ReplacedAssetKind = z.infer<typeof ReplacedAssetKindSchema>;

export const ReplacedAssetSchema = z
  .object({
    ...ReplacesSchema.shape,
    version: z.number().int().positive(),
    kind: ReplacedAssetKindSchema,
    assetId: z.string().uuid(),
    name: z.string(),
    differingFields: z.array(z.string()),
    reviewRevision: z.string().min(1).max(256),
  })
  .openapi("ReplacedAsset");
export type ReplacedAsset = z.infer<typeof ReplacedAssetSchema>;

export const RestoreAssetInputSchema = ReplacedAssetSchema.pick({
  kind: true,
  assetId: true,
  reviewRevision: true,
})
  .extend({
    extensionId: z.string().uuid(),
    approvalRequestId: z.string().uuid().optional(),
  })
  .strict();
export type RestoreAssetInput = z.infer<typeof RestoreAssetInputSchema>;

export const RestoreAssetResultSchema = z
  .object({
    asset: z.object({
      kind: ReplacedAssetKindSchema,
      id: z.string().uuid(),
      name: z.string(),
      managedBy: ManagedBySchema,
    }),
    recoveryCopyId: z.string().uuid(),
  })
  .openapi("RestoreAssetResult");
export type RestoreAssetResult = z.infer<typeof RestoreAssetResultSchema>;

// ============================================================================
// Extension Types
// ============================================================================

const ExtensionNameSchema = z
  .string()
  .min(1)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "must be a lowercase slug");

const SemverSchema = z
  .string()
  .regex(
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/,
    "must be a semantic version",
  );

const ExtensionBundlePathSchema = z
  .string()
  .min(1)
  .refine(
    isSafeBundlePath,
    "Must be a relative POSIX file path without empty, dot, or parent segments, at most 256 characters",
  );

export const ExtensionAssetStateSchema = z.enum(["managed", "replaced"]);
export type ExtensionAssetState = z.infer<typeof ExtensionAssetStateSchema>;

const ExtensionAssetNameSchema = z.string().min(1).max(200);

export const ExtensionScriptAssetSchema = z
  .object({
    name: ExtensionAssetNameSchema.describe(
      "Global script name. Must start with `<extension name>-`.",
    ),
    file: ExtensionBundlePathSchema.describe("Bundle path of the script source."),
    description: z.string().min(1),
    intent: z.string().min(1).optional().describe("Defaults to `description`."),
  })
  .strict();
export type ExtensionScriptAsset = z.infer<typeof ExtensionScriptAssetSchema>;

const BuiltinScheduleAssetSchema = z
  .object({
    name: ExtensionAssetNameSchema.describe("Schedule name. Must start with `<extension name>-`."),
    description: z.string().min(1).optional(),
    script: ExtensionAssetNameSchema.optional().describe(
      "Name of a script declared in assets.scripts.",
    ),
    workflow: ExtensionAssetNameSchema.optional().describe(
      "Name of a workflow declared in this bundle.",
    ),
    task: ExtensionBundlePathSchema.optional().describe("Bundle path of the Markdown task prompt."),
    taskType: z.string().max(50).optional(),
    tags: z.array(z.string()).readonly().optional(),
    modelTier: ModelTierSchema.optional(),
    requires: z.array(AutomationIntegrationIdSchema).readonly().optional(),
    placeholders: z.array(z.string().min(1)).readonly().optional(),
    cronExpression: z.string().min(1).optional(),
    intervalMs: z.number().int().positive().optional(),
    timezone: z.string().min(1).optional(),
    args: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()
  .superRefine((schedule, ctx) => {
    if (
      [schedule.script, schedule.workflow, schedule.task].filter((target) => target !== undefined)
        .length !== 1
    ) {
      ctx.addIssue({
        code: "custom",
        message: "A schedule needs exactly one target: script, workflow, or task",
      });
    }
    if ((schedule.cronExpression === undefined) === (schedule.intervalMs === undefined)) {
      ctx.addIssue({
        code: "custom",
        message: "A schedule needs exactly one timing mode: cronExpression or intervalMs",
      });
    }
    if (schedule.script === undefined && schedule.args !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["args"],
        message: "Only script schedules accept args",
      });
    }
    if (schedule.task === undefined && schedule.modelTier !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["modelTier"],
        message: "Only task schedules accept this field",
      });
    }
  });

// The embedded schedule templates also label script and workflow targets.
export const ExtensionScheduleAssetSchema = BuiltinScheduleAssetSchema.superRefine(
  (schedule, ctx) => {
    if (schedule.task !== undefined) return;
    for (const field of ["taskType", "tags"] as const) {
      if (schedule[field] !== undefined)
        ctx.addIssue({
          code: "custom",
          path: [field],
          message: "Only task schedules accept this field",
        });
    }
  },
);
export type ExtensionScheduleAsset = z.infer<typeof ExtensionScheduleAssetSchema>;

export const ExtensionWorkflowAssetSchema = z
  .object({
    file: ExtensionBundlePathSchema.describe(
      "Bundle path of a YAML or JSON workflow file. Its `name` must start with `<extension name>-`.",
    ),
  })
  .strict();
export type ExtensionWorkflowAsset = z.infer<typeof ExtensionWorkflowAssetSchema>;

export const ExtensionSkillAssetSchema = z
  .object({
    dir: ExtensionBundlePathSchema.describe(
      "Bundle directory holding SKILL.md and optional files/**. The SKILL.md frontmatter `name` must start with `<extension name>-`.",
    ),
  })
  .strict();
export type ExtensionSkillAsset = z.infer<typeof ExtensionSkillAssetSchema>;

export const ExtensionAgentProfileAssetSchema = z
  .object({
    name: ExtensionAssetNameSchema,
    dir: ExtensionBundlePathSchema,
  })
  .strict();
export type ExtensionAgentProfileAsset = z.infer<typeof ExtensionAgentProfileAssetSchema>;

/** A reusable worker template. Installation never executes its files. */
export const AgentProfilePayloadSchema = z
  .object({
    sourceTemplateName: z.string().min(1),
    description: z.string(),
    agentDefaults: z
      .object({
        role: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .refine(
            (role) => !["lead", "extension"].includes(role.trim().toLowerCase()),
            "A profile must declare a worker role",
          ),
        capabilities: z.array(z.string()),
        maxTasks: z.number().int().min(1).max(100),
        isLead: z.literal(false),
      })
      .strict(),
    files: z
      .object({
        claudeMd: z.string().max(MAX_PROFILE_FILE_LENGTH),
        soulMd: z.string().max(MAX_PROFILE_FILE_LENGTH),
        identityMd: z.string().max(MAX_PROFILE_FILE_LENGTH),
        toolsMd: z.string().max(MAX_PROFILE_FILE_LENGTH),
        heartbeatMd: z.string().max(MAX_PROFILE_FILE_LENGTH),
        setupScript: z.string().max(MAX_PROFILE_FILE_LENGTH),
      })
      .strict(),
  })
  .strict();
export type AgentProfilePayload = z.infer<typeof AgentProfilePayloadSchema>;

export const AgentProfileUpdateSchema = AgentProfilePayloadSchema.partial()
  .extend({
    revision: z.number().int().positive(),
    name: z.string().trim().min(1).max(200).optional(),
    agentDefaults: AgentProfilePayloadSchema.shape.agentDefaults.partial().optional(),
    files: AgentProfilePayloadSchema.shape.files.partial().optional(),
  })
  .strict();
export type AgentProfileUpdate = z.infer<typeof AgentProfileUpdateSchema>;
export type AgentProfileUpdateInput = z.input<typeof AgentProfileUpdateSchema>;

export const AgentProfileDeleteSchema = z
  .object({ revision: z.number().int().positive() })
  .strict();

export const AgentProfileSummarySchema = z
  .object({
    id: z.string(),
    name: z.string(),
    description: z.string(),
    revision: z.number().int().positive(),
    available: z.boolean(),
    managedBy: ManagedBySchema.nullable().optional(),
    hasSetupScript: z.boolean(),
    canEdit: z.boolean(),
  })
  .openapi("AgentProfileSummary");
export type AgentProfileSummary = z.infer<typeof AgentProfileSummarySchema>;
export const AgentProfileSchema = AgentProfileSummarySchema.extend({
  sourceTemplateName: z.string(),
  agentDefaults: AgentProfilePayloadSchema.shape.agentDefaults,
  files: AgentProfilePayloadSchema.shape.files,
}).openapi("AgentProfile");
export type AgentProfile = z.infer<typeof AgentProfileSchema>;

function createExtensionManifestSchema(trustedBuiltin: boolean) {
  return z
    .object({
      $schema: z.string().optional(),
      name: ExtensionNameSchema,
      description: z.string(),
      version: SemverSchema,
      runtime: z.enum(["api", "worker"]),
      assets: z
        .object({
          hooks: ExtensionBundlePathSchema.optional(),
          // Readonly so a hooks file's `const manifest = {...} as const` satisfies the type.
          scripts: z.array(ExtensionScriptAssetSchema).readonly().optional(),
          schedules: z
            .array(trustedBuiltin ? BuiltinScheduleAssetSchema : ExtensionScheduleAssetSchema)
            .readonly()
            .optional(),
          workflows: z.array(ExtensionWorkflowAssetSchema).readonly().optional(),
          skills: z.array(ExtensionSkillAssetSchema).readonly().optional(),
          agentProfiles: z.array(ExtensionAgentProfileAssetSchema).readonly().optional(),
        })
        .strict(),
      homepage: z.string().url().optional(),
      author: z.string().min(1).optional(),
      toolSources: z
        .array(z.enum(["mcp", "native"]))
        .min(1)
        .readonly()
        .optional()
        .describe(
          'Which tool calls reach this extension\'s `pre.tool.call` and `post.tool.call` handlers: `"mcp"` for swarm MCP tools, `"native"` for harness built-ins (bash, read, write, edit) reported through `POST /api/tool-hooks`. Default `["mcp"]`.',
        ),
    })
    .strict()
    .superRefine((manifest, ctx) => {
      if (trustedBuiltin) {
        if (manifest.runtime !== "api") {
          ctx.addIssue({
            code: "custom",
            path: ["runtime"],
            message: "Built-ins require the API runtime",
          });
        }
        if (manifest.assets.hooks !== undefined) {
          ctx.addIssue({
            code: "custom",
            path: ["assets", "hooks"],
            message: "Built-ins cannot contain hooks",
          });
        }
        if (manifest.assets.agentProfiles !== undefined) {
          ctx.addIssue({
            code: "custom",
            path: ["assets", "agentProfiles"],
            message: "Built-ins cannot contain agent profiles",
          });
        }
      }
      if (
        !manifest.assets.hooks &&
        !manifest.assets.scripts?.length &&
        !manifest.assets.schedules?.length &&
        !manifest.assets.workflows?.length &&
        !manifest.assets.skills?.length &&
        !manifest.assets.agentProfiles?.length
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["assets"],
          message: "An extension needs hooks or at least one asset",
        });
      }
      const prefix = `${manifest.name}-`;
      const scriptNames = new Set<string>();
      const seen = new Set<string>();
      const checkName = (kind: string, name: string, path: (string | number)[]) => {
        if (!trustedBuiltin && !name.startsWith(prefix)) {
          ctx.addIssue({
            code: "custom",
            path,
            message: `${kind} name must start with "${prefix}"`,
          });
        }
        const key = `${kind}:${name}`;
        if (seen.has(key)) {
          ctx.addIssue({ code: "custom", path, message: `duplicate ${kind} name "${name}"` });
        }
        seen.add(key);
      };
      for (const [index, script] of (manifest.assets.scripts ?? []).entries()) {
        checkName("script", script.name, ["assets", "scripts", index, "name"]);
        scriptNames.add(script.name);
      }
      for (const [index, profile] of (manifest.assets.agentProfiles ?? []).entries()) {
        checkName("agent-profile", profile.name, ["assets", "agentProfiles", index, "name"]);
      }
      for (const [index, schedule] of (manifest.assets.schedules ?? []).entries()) {
        checkName("schedule", schedule.name, ["assets", "schedules", index, "name"]);
        if (!trustedBuiltin && schedule.script !== undefined && !scriptNames.has(schedule.script)) {
          ctx.addIssue({
            code: "custom",
            path: ["assets", "schedules", index, "script"],
            message: `schedule script "${schedule.script}" is not declared in assets.scripts`,
          });
        }
        if ((schedule.cronExpression === undefined) === (schedule.intervalMs === undefined)) {
          ctx.addIssue({
            code: "custom",
            path: ["assets", "schedules", index],
            message: "schedule needs exactly one of cronExpression or intervalMs",
          });
        }
      }
    });
}

export const ExtensionManifestSchema =
  createExtensionManifestSchema(false).openapi("ExtensionManifest");
export const BuiltinExtensionManifestSchema = createExtensionManifestSchema(true).openapi(
  "BuiltinExtensionManifest",
);
export type ExtensionManifest = z.infer<typeof ExtensionManifestSchema>;

export const ExtensionStatusSchema = z.enum(["disabled", "enabled", "error", "auto-disabled"]);
export type ExtensionStatus = z.infer<typeof ExtensionStatusSchema>;

export const ExtensionSourceSchema = z.enum(["legacy", "builtin", "catalog", "inline"]);
export type ExtensionSource = z.infer<typeof ExtensionSourceSchema>;

export const ExtensionSchema = z
  .object({
    id: z.string(),
    name: ExtensionNameSchema,
    description: z.string(),
    runtime: z.enum(["api", "worker"]),
    source: ExtensionSourceSchema,
    required: z.boolean(),
    manifestJson: z.string(),
    contentHash: z.string(),
    version: z.number().int().min(1),
    activeVersion: z.number().int().min(1),
    enabled: z.boolean(),
    priority: z.number().int(),
    configJson: z.string(),
    status: ExtensionStatusSchema,
    consecutiveFailures: z.number().int().min(0),
    lastError: z.string().nullable(),
    agentId: z.string().nullable(),
    createdByAgentId: z.string().nullable(),
    createdBy: z.string().nullable().optional(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .openapi("Extension");
export type Extension = z.infer<typeof ExtensionSchema>;

export const ExtensionManagedAssetSchema = z.object({
  kind: z.enum(["script", "schedule", "workflow", "skill", "agent-profile"]),
  id: z.string(),
  name: z.string(),
  scope: ScriptScopeSchema.optional(),
  scopeId: z.string().nullable().optional(),
});
export type ExtensionManagedAsset = z.infer<typeof ExtensionManagedAssetSchema>;

export const ExtensionCatalogItemSchema = z
  .object({
    name: z.string(),
    description: z.string(),
    version: z.string(),
    manifestFile: z.string(),
    hasHooks: z.boolean(),
    operations: z.array(z.string()),
    assets: z.record(z.string(), z.number().int()),
    readme: z.string().nullable(),
    installed: z
      .object({ id: z.string(), version: z.number().int(), enabled: z.boolean() })
      .nullable(),
  })
  .openapi("ExtensionCatalogItem");
export type ExtensionCatalogItem = z.infer<typeof ExtensionCatalogItemSchema>;

export const ExtensionDetailSchema = z.object({
  extension: ExtensionSchema,
  manifest: z.union([ExtensionManifestSchema, BuiltinExtensionManifestSchema]),
  operations: z.array(z.string()),
  activeOperations: z.array(z.string()),
  files: z.record(z.string(), z.string()),
  assets: z.array(ExtensionManagedAssetSchema),
  dependentCopies: z.array(
    z.object({
      kind: z.enum(["schedule", "workflow"]),
      id: z.string(),
      name: z.string(),
    }),
  ),
});

export const ExtensionFileSchema = z
  .object({
    id: z.string(),
    extensionId: z.string(),
    path: z.string(),
    content: z.string(),
    contentHash: z.string(),
  })
  .openapi("ExtensionFile");
export type ExtensionFile = z.infer<typeof ExtensionFileSchema>;

export const ExtensionVersionSchema = z
  .object({
    id: z.string(),
    extensionId: z.string(),
    version: z.number().int().min(1),
    manifestJson: z.string(),
    filesJson: z.string(),
    contentHash: z.string(),
    changedByAgentId: z.string().nullable(),
    changedAt: z.string(),
    changeReason: z.string().nullable(),
  })
  .openapi("ExtensionVersion");
export type ExtensionVersion = z.infer<typeof ExtensionVersionSchema>;

export const ExtensionRunSchema = z
  .object({
    id: z.string(),
    extensionId: z.string(),
    version: z.number().int().min(1),
    event: z.string(),
    action: z.enum(["continue", "modify", "block", "error", "timeout", "load-error"]),
    durationMs: z.number().int().nullable(),
    message: z.string().nullable(),
    agentId: z.string().nullable(),
    subject: z.string().nullable(),
    createdAt: z.string(),
  })
  .openapi("ExtensionRun");
export type ExtensionRun = z.infer<typeof ExtensionRunSchema>;

/**
 * An extension install names exactly one source: a catalog `template`, or an inline
 * `manifest` with its `files`. Shared by the HTTP body and the `extension-install` tool input.
 */
export function checkExtensionInstallSource(
  body: { template?: unknown; manifest?: unknown; files?: unknown },
  ctx: z.RefinementCtx,
): void {
  const inline = body.manifest !== undefined || body.files !== undefined;
  if (body.template !== undefined && inline) {
    ctx.addIssue({
      code: "custom",
      message: "template is mutually exclusive with manifest and files",
    });
  } else if (body.template === undefined && !inline) {
    ctx.addIssue({ code: "custom", message: "provide either template, or manifest with files" });
  } else if (inline && body.manifest === undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["manifest"],
      message: "manifest is required with files",
    });
  } else if (inline && body.files === undefined) {
    ctx.addIssue({ code: "custom", path: ["files"], message: "files is required with manifest" });
  }
}

export const ExtensionInstallBodySchema = z
  .object({
    template: ExtensionNameSchema.optional().describe(
      "Name of a predefined extension in the catalog (`GET /api/extensions/catalog`). Mutually exclusive with `manifest` and `files`.",
    ),
    manifest: ExtensionManifestSchema.optional().describe(
      "Inline bundle manifest. Requires `files`. Accepted only when `EXTENSION_ALLOW_INLINE_INSTALL` is on and the caller is a lead, operator, or dashboard user.",
    ),
    files: z
      .record(z.string(), z.string())
      .optional()
      .describe("Inline bundle files keyed by relative path. Requires `manifest`."),
    priority: z.number().int().optional().describe("Handler priority. Lower values run first."),
    config: z.record(z.string(), z.unknown()).optional().describe("Extension configuration."),
  })
  .strict()
  .superRefine(checkExtensionInstallSource)
  .openapi("ExtensionInstallBody");
export type ExtensionInstallBody = z.infer<typeof ExtensionInstallBodySchema>;
