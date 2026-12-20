import { isSafeBundlePath } from "./bundle-path";
import { z } from "./zod-openapi";

export const ExtensionNameSchema = z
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

export const ExtensionScheduleAssetSchema = z
  .object({
    name: ExtensionAssetNameSchema.describe("Schedule name. Must start with `<extension name>-`."),
    description: z.string().min(1).optional(),
    script: ExtensionAssetNameSchema.describe("Name of a script declared in `assets.scripts`."),
    cronExpression: z.string().min(1).optional(),
    intervalMs: z.number().int().positive().optional(),
    timezone: z.string().min(1).optional(),
    args: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();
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
    name: ExtensionAssetNameSchema.describe(
      "Agent profile name. Must start with `<extension name>-`. The swarm stores the profile under this name.",
    ),
    dir: ExtensionBundlePathSchema.describe(
      "Bundle directory holding the template `config.json` and the files that its `files` map declares.",
    ),
  })
  .strict();
export type ExtensionAgentProfileAsset = z.infer<typeof ExtensionAgentProfileAssetSchema>;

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

export const ExtensionManifestSchema = z
  .object({
    $schema: z.string().optional(),
    name: ExtensionNameSchema,
    description: z.string(),
    version: SemverSchema,
    runtime: z.enum(["api", "worker"]),
    assets: z
      .object({
        hooks: ExtensionBundlePathSchema.optional().describe(
          "Bundle path of the hooks file. Optional: a package can ship only assets.",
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
    // Every list besides `hooks` is an asset kind, so a new kind counts here too.
    const { hooks, ...assetLists } = manifest.assets;
    if (hooks === undefined && !Object.values(assetLists).some((list) => list?.length)) {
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
      if (!name.startsWith(prefix)) {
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
    for (const [index, profile] of (manifest.assets.agentProfiles ?? []).entries()) {
      checkName("agent-profile", profile.name, ["assets", "agentProfiles", index, "name"]);
    }
    for (const [index, schedule] of (manifest.assets.schedules ?? []).entries()) {
      checkName("schedule", schedule.name, ["assets", "schedules", index, "name"]);
      if (!scriptNames.has(schedule.script)) {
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
  })
  .openapi("ExtensionManifest");
export type ExtensionManifest = z.infer<typeof ExtensionManifestSchema>;
