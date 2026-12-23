import { isSafeBundlePath } from "./bundle-path";
import { z } from "./zod-openapi";

export const ExtensionNameSchema = z
  .string()
  .min(1)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "must be a lowercase slug");

export const SemverSchema = z
  .string()
  .regex(
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/,
    "must be a semantic version",
  );

export const ExtensionBundlePathSchema = z
  .string()
  .min(1)
  .refine(
    isSafeBundlePath,
    "Must be a relative POSIX file path without empty, dot, or parent segments, at most 256 characters",
  );

const ExtensionAssetNameSchema = z.string().min(1).max(200);

export const ExtensionScriptAssetSchema = z
  .object({
    name: ExtensionAssetNameSchema.describe(
      "Global script name. Must start with `<extension name>-`.",
    ),
    file: ExtensionBundlePathSchema.describe("Relative file path of the script source."),
    description: z.string().min(1),
    intent: z.string().min(1).optional().describe("Defaults to `description`."),
  })
  .strict();
export type ExtensionScriptAsset = z.infer<typeof ExtensionScriptAssetSchema>;

/** Integrations an automation can require. The same values as `AutomationIntegrationIdSchema` (src/types.ts). */
export const ExtensionIntegrationIdSchema = z.enum([
  "slack",
  "github",
  "linear",
  "jira",
  "gsc",
  "agentmail",
  "agentfs",
]);

/** Portable model tiers. The same values as `ModelTierSchema` (src/types.ts). */
export const ExtensionModelTierSchema = z.enum(["smol", "regular", "smart", "ultra"]);

/**
 * Task types that the swarm gives a meaning of its own (a defer-task wake-up, a resume, a
 * follow-up, ...). A package cannot declare them: a `deferred` schedule, for example, skips
 * every `pre.schedule.fire` gate.
 */
export const RESERVED_TASK_TYPES: readonly string[] = [
  "deferred",
  "resume",
  "follow-up",
  "hitl-follow-up",
  "reroute-decision",
  "script-run-step",
  "kapso-inbound",
];

/**
 * The task types that the agent-task schedule of a package may declare: plain labels that no
 * server code treats in a special way. An extension creates the task as itself, and `send-task`
 * refuses every task type for it. The special types live in many places (the runner's
 * continuation types, review prompts, the memory filters, the follow-up relays, `lead-session`),
 * so the rule is an allowlist: a type that a later release gives a meaning cannot slip in. The
 * install, the activation and each fire check it (src/be/extensions/assets.ts,
 * src/extensions/managed-run.ts). The schema keeps the slug rule, so stored manifests still parse.
 */
export const EXTENSION_TASK_TYPES: readonly string[] = [
  "audit",
  "check",
  "cleanup",
  "digest",
  "maintenance",
  "reminder",
  "report",
  "summary",
  "triage",
];

/** A required parameter name, as `{{NAME}}` renders it. */
export const ExtensionPlaceholderNameSchema = z
  .string()
  .regex(
    /^[A-Za-z][A-Za-z0-9_]{0,63}$/,
    "must start with a letter and hold only letters, digits and _ (at most 64 characters)",
  );

/** Required parameters: the operator sets each value in `params`, and runs wait until then. */
const PlaceholdersSchema = z
  .array(ExtensionPlaceholderNameSchema)
  .max(32)
  .readonly()
  .describe(
    "Names of the parameters an operator must set (in `params`) before it runs. `{{NAME}}` in the content renders the value.",
  );

/** Integrations that must be set up before it runs. */
const RequiresSchema = z
  .array(ExtensionIntegrationIdSchema)
  .readonly()
  .describe("Integrations that must be set up before it runs.");

export const ExtensionScheduleAssetSchema = z
  .object({
    name: ExtensionAssetNameSchema.describe("Schedule name. Must start with `<extension name>-`."),
    description: z.string().min(1).optional(),
    script: ExtensionAssetNameSchema.optional().describe(
      "Target: the name of a script declared in `assets.scripts`. Exactly one of `script`, `workflow` and `task`.",
    ),
    workflow: ExtensionAssetNameSchema.optional().describe(
      "Target: the `name` of a workflow file declared in `assets.workflows`.",
    ),
    task: ExtensionBundlePathSchema.optional().describe(
      "Target: the relative file path of a Markdown (`.md`) file that holds the prompt of the agent task the schedule creates.",
    ),
    taskType: z
      .string()
      .regex(/^[a-z][a-z0-9-]{0,49}$/, "must be a lowercase slug of at most 50 characters")
      .optional()
      .describe(
        "`task` targets only: the type of the task the schedule creates. One of audit, check, cleanup, digest, maintenance, reminder, report, summary, triage.",
      ),
    tags: z
      .array(z.string().min(1).max(100))
      .max(20)
      .readonly()
      .optional()
      .describe(
        "`task` targets only: the tags the schedule starts with. Its tasks carry them. The operator can change them.",
      ),
    modelTier: ExtensionModelTierSchema.optional().describe(
      "`task` targets only: the model tier the schedule starts with. The operator can change it, or pick a model, a profile or an agent.",
    ),
    cronExpression: z.string().min(1).optional(),
    intervalMs: z.number().int().positive().optional(),
    timezone: z.string().min(1).optional(),
    args: z
      .record(z.string(), z.unknown())
      .optional()
      .describe("`script` targets only: the script arguments."),
    placeholders: PlaceholdersSchema.optional(),
    requires: RequiresSchema.optional(),
  })
  .strict();
export type ExtensionScheduleAsset = z.infer<typeof ExtensionScheduleAssetSchema>;

/**
 * Built-in schedule entry schema used only for trusted built-in manifests and stored response
 * reads. Keeps the exact same strict keys as `ExtensionScheduleAssetSchema`, while permitting
 * legacy seeded human-readable `taskType` titles (still never a reserved task type).
 */
const BuiltinScheduleAssetSchema = ExtensionScheduleAssetSchema.extend({
  taskType: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .optional()
    .describe("Built-in schedule task type label (never a reserved swarm task type)."),
}).strict();

/** The schedule's one target. A manifest that passed `ExtensionManifestSchema` has exactly one. */
export function scheduleTargetOf(
  schedule: ExtensionScheduleAsset,
):
  | { type: "script"; script: string }
  | { type: "workflow"; workflow: string }
  | { type: "task"; task: string } {
  if (schedule.workflow !== undefined) return { type: "workflow", workflow: schedule.workflow };
  if (schedule.task !== undefined) return { type: "task", task: schedule.task };
  return { type: "script", script: schedule.script ?? "" };
}

export const ExtensionWorkflowAssetSchema = z
  .object({
    file: ExtensionBundlePathSchema.describe(
      "Relative file path of a YAML or JSON workflow file. Its `name` must start with `<extension name>-`.",
    ),
  })
  .strict();
export type ExtensionWorkflowAsset = z.infer<typeof ExtensionWorkflowAssetSchema>;

export const ExtensionSkillAssetSchema = z
  .object({
    dir: ExtensionBundlePathSchema.describe(
      "Relative directory path holding SKILL.md and optional files/**. The SKILL.md frontmatter `name` must start with `<extension name>-`.",
    ),
  })
  .strict();
export type ExtensionSkillAsset = z.infer<typeof ExtensionSkillAssetSchema>;

export const ExtensionAgentProfileAssetSchema = z
  .object({
    name: ExtensionAssetNameSchema.describe(
      "Agent profile name. Must start with `<extension name>-`. The swarm stores the profile under this name.",
    ),
    dir: ExtensionBundlePathSchema.describe(
      "Relative directory path holding the template `config.json` and the files that its `files` map declares.",
    ),
  })
  .strict();
export type ExtensionAgentProfileAsset = z.infer<typeof ExtensionAgentProfileAssetSchema>;

export const ExtensionAppAssetSchema = z
  .object({
    file: ExtensionBundlePathSchema.describe(
      "Relative file path of a Swarm App export (`swarm-app-bundle/v1`, the format of GET /api/apps/{id}/export) with empty `rows`. Its `app.name` must start with `<extension name>-`. Each entry of its `scripts` names a script of `assets.scripts`.",
    ),
  })
  .strict();
export type ExtensionAppAsset = z.infer<typeof ExtensionAppAssetSchema>;

/** The content types of a package page. A JSON page is not one: it runs calls with the viewer's key. */
export type ExtensionPageContentType = "text/html" | "image/svg+xml";

/** The content type of a page file, from its extension. Null when a page cannot be that file. */
export function pageContentTypeOf(file: string): ExtensionPageContentType | null {
  if (file.endsWith(".html")) return "text/html";
  if (file.endsWith(".svg")) return "image/svg+xml";
  return null;
}

export const ExtensionPageAssetSchema = z
  .object({
    name: ExtensionNameSchema.max(200).describe(
      "The slug of the page. Must start with `<extension name>-`. A page of an app of this extension names it as `page:<name>` in `PageFrame.pageId`.",
    ),
    title: z.string().min(1).max(200),
    file: ExtensionBundlePathSchema.describe(
      "Relative file path of the page: an HTML document (`.html`) or an SVG image (`.svg`).",
    ),
    description: z.string().min(1).optional(),
    theme: z
      .string()
      .min(1)
      .optional()
      .describe("Theme preset ID. Leave it out to follow the theme of the viewer."),
  })
  .strict();
export type ExtensionPageAsset = z.infer<typeof ExtensionPageAssetSchema>;

/** Largest profile file. Equal to MAX_PROFILE_FILE_LENGTH in src/utils/constants.ts. */
export const MAX_AGENT_PROFILE_FILE_LENGTH = 256 * 1024;

/**
 * The character budgets that a new worker enforces on these files. Equal to
 * IDENTITY_FIELD_BUDGETS in src/utils/identity-field-budget.ts (the src test
 * src/tests/extensions-agent-profiles.test.ts compares them). A longer file is refused: every
 * worker created from it would fail. Install also applies them to the text rendered for a new
 * worker (parseAgentProfile in agent-profiles.ts).
 */
export const AGENT_PROFILE_FILE_BUDGETS = {
  soulMd: 10_000,
  identityMd: 10_000,
  claudeMd: 20_000,
  toolsMd: 20_000,
} as const;

const profileFile = z.string().max(MAX_AGENT_PROFILE_FILE_LENGTH);

/** A file that a new worker budgets: at most its budget, which is below the file cap. */
const budgetedProfileFile = (field: keyof typeof AGENT_PROFILE_FILE_BUDGETS) =>
  z
    .string()
    .max(
      AGENT_PROFILE_FILE_BUDGETS[field],
      `at most ${AGENT_PROFILE_FILE_BUDGETS[field]} characters: a new worker refuses a longer ${field}`,
    );

/** Roles a profile may not give a worker: Lead status comes only from `isLead`. */
const RESERVED_PROFILE_ROLES = ["lead", "extension"];

/**
 * A reusable starting point for a new worker: defaults and inert file text. Installing it
 * creates no agent and runs nothing. Creating a worker from it copies these values once.
 */
export const AgentProfilePayloadSchema = z
  .object({
    sourceTemplateName: z.string().min(1).describe("The `name` of the template config."),
    description: z.string(),
    agentDefaults: z
      .object({
        role: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .refine(
            (role) => !RESERVED_PROFILE_ROLES.includes(role.toLowerCase()),
            "A profile must declare a worker role, not lead or extension",
          ),
        capabilities: z.array(z.string()),
        maxTasks: z.number().int().min(1).max(100),
      })
      .strict(),
    files: z
      .object({
        claudeMd: budgetedProfileFile("claudeMd"),
        soulMd: budgetedProfileFile("soulMd"),
        identityMd: budgetedProfileFile("identityMd"),
        toolsMd: budgetedProfileFile("toolsMd"),
        heartbeatMd: profileFile,
        setupScript: profileFile,
      })
      .strict(),
  })
  .strict()
  .openapi("AgentProfilePayload");
export type AgentProfilePayload = z.infer<typeof AgentProfilePayloadSchema>;

export type ManifestParseOptions = {
  /** Default true. Only the trusted built-in policy waives the `<extension name>-` prefix. */
  requireNamePrefix?: boolean;
  /**
   * Default false. Only the trusted built-in policy permits legacy seeded schedule metadata:
   * human-readable `taskType` titles (still never a reserved task type) and `tags`/`taskType`
   * on script or workflow schedules.
   */
  allowBuiltinScheduleMetadata?: boolean;
};

type ManifestRefineFlags = {
  requireNamePrefix: boolean;
  allowBuiltinScheduleMetadata: boolean;
};

const ExtensionManifestBaseSchema = z
  .object({
    $schema: z.string().optional(),
    name: ExtensionNameSchema,
    description: z.string(),
    version: SemverSchema,
    runtime: z.enum(["api", "worker"]),
    assets: z
      .object({
        hooks: ExtensionBundlePathSchema.optional().describe(
          "Relative file path of the hooks file. Optional: an extension can ship only assets.",
        ),
        // Readonly so a hooks file's `const manifest = {...} as const` satisfies the type.
        scripts: z.array(ExtensionScriptAssetSchema).readonly().optional(),
        schedules: z.array(ExtensionScheduleAssetSchema).readonly().optional(),
        workflows: z.array(ExtensionWorkflowAssetSchema).readonly().optional(),
        skills: z.array(ExtensionSkillAssetSchema).readonly().optional(),
        agentProfiles: z
          .array(ExtensionAgentProfileAssetSchema)
          .readonly()
          .optional()
          .describe(
            "Reusable worker profiles. Installing one creates no agent and runs no setup script.",
          ),
        apps: z
          .array(ExtensionAppAssetSchema)
          .readonly()
          .optional()
          .describe(
            "Swarm Apps. Install creates each app, an upgrade migrates its definition and keeps its rows.",
          ),
        pages: z
          .array(ExtensionPageAssetSchema)
          .readonly()
          .optional()
          .describe(
            "HTML and SVG pages. Install creates each page for signed-in viewers (`authMode: authed`). Calls of a page are limited to its own key-value store. The limit is a guardrail, not a security boundary: all pages share one origin, so install only page code that you trust.",
          ),
      })
      .strict(),
    // An object, not a list of steps: a later key needs no order or partial-failure rules.
    setup: z
      .object({
        script: z
          .object({
            name: z.string().min(1).describe("The name of a script in `assets.scripts`."),
            args: z.record(z.string(), z.unknown()).optional().describe("Fixed arguments."),
          })
          .strict()
          .optional()
          .describe(
            "A script of the extension that runs once, as the extension, before the setup task. A crash can run it twice, so it must be safe to repeat.",
          ),
        task: ExtensionBundlePathSchema.optional().describe(
          "Relative file path of a Markdown (`.md`) prompt. The first time the extension is enabled, the Lead gets one task with this text.",
        ),
      })
      .strict()
      .optional()
      .describe(
        "One-time setup of an installation, run at its first enable. Needs `script`, `task` or both.",
      ),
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
  .strict();

type ExtensionManifestBase = z.infer<typeof ExtensionManifestBaseSchema>;

function refineExtensionManifest(
  manifest: ExtensionManifestBase,
  ctx: z.RefinementCtx,
  flags: ManifestRefineFlags,
): void {
  // Every list besides `hooks` is an asset kind, so a new kind counts here too.
  const { hooks, ...assetLists } = manifest.assets;
  if (hooks === undefined && !Object.values(assetLists).some((list) => list?.length)) {
    ctx.addIssue({
      code: "custom",
      path: ["assets"],
      message: "An extension needs hooks or at least one asset",
    });
  }
  if (manifest.setup && !manifest.setup.script && manifest.setup.task === undefined) {
    ctx.addIssue({ code: "custom", path: ["setup"], message: "setup needs a script or a task" });
  }
  if (manifest.setup?.task !== undefined && !manifest.setup.task.endsWith(".md")) {
    ctx.addIssue({
      code: "custom",
      path: ["setup", "task"],
      message: "setup.task must be the path of a Markdown (.md) file",
    });
  }
  const prefix = `${manifest.name}-`;
  const scriptNames = new Set<string>();
  const seen = new Set<string>();
  const checkName = (kind: string, name: string, path: (string | number)[]) => {
    if (flags.requireNamePrefix && !name.startsWith(prefix)) {
      ctx.addIssue({ code: "custom", path, message: `${kind} name must start with "${prefix}"` });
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
  const setupScript = manifest.setup?.script?.name;
  if (setupScript !== undefined && !scriptNames.has(setupScript)) {
    ctx.addIssue({
      code: "custom",
      path: ["setup", "script", "name"],
      message: `setup script "${setupScript}" is not declared in assets.scripts`,
    });
  }
  for (const [index, profile] of (manifest.assets.agentProfiles ?? []).entries()) {
    checkName("agent-profile", profile.name, ["assets", "agentProfiles", index, "name"]);
  }
  for (const [index, page] of (manifest.assets.pages ?? []).entries()) {
    checkName("page", page.name, ["assets", "pages", index, "name"]);
    if (pageContentTypeOf(page.file) === null) {
      ctx.addIssue({
        code: "custom",
        path: ["assets", "pages", index, "file"],
        message:
          "page file must be an HTML (.html) or SVG (.svg) file. For an interactive JSON interface, ship a Swarm App in assets.apps",
      });
    }
  }
  for (const [index, schedule] of (manifest.assets.schedules ?? []).entries()) {
    const at = ["assets", "schedules", index];
    checkName("schedule", schedule.name, [...at, "name"]);
    const targets = (["script", "workflow", "task"] as const).filter(
      (target) => schedule[target] !== undefined,
    );
    if (targets.length !== 1) {
      ctx.addIssue({
        code: "custom",
        path: at,
        message: "schedule needs exactly one target: script, workflow or task",
      });
    }
    if (schedule.script !== undefined && !scriptNames.has(schedule.script)) {
      ctx.addIssue({
        code: "custom",
        path: [...at, "script"],
        message: `schedule script "${schedule.script}" is not declared in assets.scripts`,
      });
    }
    if (
      flags.requireNamePrefix &&
      schedule.workflow !== undefined &&
      !schedule.workflow.startsWith(prefix)
    ) {
      ctx.addIssue({
        code: "custom",
        path: [...at, "workflow"],
        message: `schedule workflow must start with "${prefix}"`,
      });
    }
    if (schedule.task !== undefined && !schedule.task.endsWith(".md")) {
      ctx.addIssue({
        code: "custom",
        path: [...at, "task"],
        message: "schedule task must be the path of a Markdown (.md) file",
      });
    }
    // A field of another target: the schedule would silently ignore it.
    const taskOnlyFields: readonly ("taskType" | "tags" | "modelTier")[] =
      flags.allowBuiltinScheduleMetadata ? ["modelTier"] : ["taskType", "tags", "modelTier"];
    const strays = [
      ...(schedule.script === undefined && schedule.args !== undefined ? ["args"] : []),
      ...(schedule.task === undefined
        ? taskOnlyFields.filter((field) => schedule[field] !== undefined)
        : []),
    ];
    for (const field of strays) {
      ctx.addIssue({
        code: "custom",
        path: [...at, field],
        message: `schedule field "${field}" belongs to another target`,
      });
    }
    if (
      schedule.taskType !== undefined &&
      RESERVED_TASK_TYPES.includes(schedule.taskType.toLowerCase())
    ) {
      ctx.addIssue({
        code: "custom",
        path: [...at, "taskType"],
        message: `task type "${schedule.taskType}" is reserved for the swarm`,
      });
    }
    for (const field of ["tags", "placeholders", "requires"] as const) {
      const values = schedule[field] ?? [];
      if (new Set(values).size !== values.length) {
        ctx.addIssue({
          code: "custom",
          path: [...at, field],
          message: `schedule ${field} must not repeat a value`,
        });
      }
    }
    if ((schedule.cronExpression === undefined) === (schedule.intervalMs === undefined)) {
      ctx.addIssue({
        code: "custom",
        path: at,
        message: "schedule needs exactly one of cronExpression or intervalMs",
      });
    }
  }
}

const BuiltinExtensionManifestBaseSchema = ExtensionManifestBaseSchema.extend({
  assets: ExtensionManifestBaseSchema.shape.assets
    .extend({
      schedules: z.array(BuiltinScheduleAssetSchema).readonly().optional(),
    })
    .strict(),
}).strict();

export const ExtensionManifestSchema = ExtensionManifestBaseSchema.superRefine((manifest, ctx) =>
  refineExtensionManifest(manifest, ctx, {
    requireNamePrefix: true,
    allowBuiltinScheduleMetadata: false,
  }),
).openapi("ExtensionManifest");
export type ExtensionManifest = z.infer<typeof ExtensionManifestSchema>;

/** Stored manifest response schema (GET /api/extensions/{id}); never for external install input. */
export const StoredExtensionManifestSchema = BuiltinExtensionManifestBaseSchema.superRefine(
  (manifest, ctx) =>
    refineExtensionManifest(manifest, ctx, {
      requireNamePrefix: false,
      allowBuiltinScheduleMetadata: true,
    }),
).openapi("StoredExtensionManifest");

/** Parse a manifest under trusted policy options (strict by default; unknown keys always refused). */
export function parseExtensionManifest(
  input: unknown,
  options: ManifestParseOptions = {},
): z.ZodSafeParseResult<ExtensionManifest> {
  const requireNamePrefix = options.requireNamePrefix ?? true;
  const allowBuiltinScheduleMetadata = options.allowBuiltinScheduleMetadata ?? false;
  if (requireNamePrefix && !allowBuiltinScheduleMetadata) {
    return ExtensionManifestSchema.safeParse(input);
  }
  if (!requireNamePrefix && allowBuiltinScheduleMetadata) {
    return StoredExtensionManifestSchema.safeParse(input);
  }
  const base = allowBuiltinScheduleMetadata
    ? BuiltinExtensionManifestBaseSchema
    : ExtensionManifestBaseSchema;
  return base
    .superRefine((manifest, ctx) =>
      refineExtensionManifest(manifest, ctx, { requireNamePrefix, allowBuiltinScheduleMetadata }),
    )
    .safeParse(input);
}
