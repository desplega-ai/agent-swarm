/**
 * Installable agent profiles. A profile directory holds a template `config.json` (the format
 * of `templates/official/<name>/config.json`, see `templates/schema.ts`) and the files that
 * its `files` map names. The parser reads only those files and stores their text as is: it
 * never runs or fetches anything.
 */
import { z } from "zod";
import { isSafeBundlePath } from "./bundle-path";
import {
  AGENT_PROFILE_FILE_BUDGETS,
  type AgentProfilePayload,
  AgentProfilePayloadSchema,
} from "./schemas";

/** The profile file fields, in the order of the template format. */
export const PROFILE_FILE_KEYS = [
  "claudeMd",
  "soulMd",
  "identityMd",
  "toolsMd",
  "heartbeatMd",
  "setupScript",
] as const;
export type ProfileFileKey = (typeof PROFILE_FILE_KEYS)[number];

// The template format allows an omitted or null file key: the Coder config omits heartbeatMd.
const profileFilePath = z
  .string()
  .min(1)
  .refine(isSafeBundlePath, "must be a relative path inside the profile directory")
  .nullable()
  .optional();

const ProfileConfigSchema = z
  .object({
    name: z.string().min(1),
    displayName: z.string(),
    description: z.string(),
    version: z.string(),
    category: z.enum(["official", "community"]),
    icon: z.string(),
    author: z.string(),
    createdAt: z.string(),
    lastUpdatedAt: z.string(),
    agentDefaults: z
      .object({
        role: z.string().min(1),
        capabilities: z.array(z.string()),
        maxTasks: z.number().int().min(1).max(100),
        // A profile makes workers only. Lead status is the caller's explicit choice.
        isLead: z.literal(false).optional(),
      })
      .strict(),
    files: z
      .object(
        Object.fromEntries(PROFILE_FILE_KEYS.map((key) => [key, profileFilePath])) as Record<
          ProfileFileKey,
          typeof profileFilePath
        >,
      )
      .strict(),
  })
  .strict();
export type ProfileConfig = z.infer<typeof ProfileConfigSchema>;

export function parseProfileConfig(text: string): ProfileConfig {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Error(
      `config.json is not JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const parsed = ProfileConfigSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error(
      `config.json: ${parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "config"}: ${issue.message}`)
        .join("; ")}`,
    );
  }
  return parsed.data;
}

/** The bundle paths that a profile directory may hold: its config and the files it declares. */
export function profileFilePaths(dir: string, config: ProfileConfig): string[] {
  return [
    `${dir}/config.json`,
    ...PROFILE_FILE_KEYS.flatMap((key) => {
      const path = config.files[key];
      return path ? [`${dir}/${path}`] : [];
    }),
  ];
}

// ─── Heartbeat rule of a new worker ─────────────────────────────────────────
// Mirrors validateHeartbeatExpiry in src/utils/heartbeat-expiry.ts for an empty current value,
// which is what a new worker has. src/tests/extensions-agent-profiles.test.ts runs both on the
// same inputs.

const EXPIRY = /delete\s+(on\s+)?\d{2}-\d{2}/i;

function trackedLines(markdown: string): string[] {
  const marker = "## Tracked Items";
  const start = markdown.lastIndexOf(marker);
  if (start < 0) return [];
  const lineEnd = markdown.indexOf("\n", start);
  if (lineEnd < 0) return [];
  const section = markdown.slice(lineEnd + 1).split(/^#{1,2}\s/m)[0] ?? "";
  return section
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/^(?:[-*+]\s+|\d+[.)]\s+)(?:\[[ xX]\]\s*)?/, ""))
    .filter((line) => line && !line.startsWith("#") && !/^[-*_]{3,}$/.test(line));
}

/**
 * The first tracked item that a new worker refuses in this heartbeat text: an item under the
 * last `## Tracked Items` heading with no 📌 pin and no `DELETE <MM-DD>` date. Undefined when
 * every item has one.
 */
export function undatedTrackedItem(heartbeatMd: string): string | undefined {
  return trackedLines(heartbeatMd).find((line) => !line.startsWith("📌") && !EXPIRY.test(line));
}

// ─── Rendering for a new worker ─────────────────────────────────────────────
// Worker creation renders each file with interpolate() (src/utils/template.ts) and an `agent`
// context (copyProfileFiles in src/be/runtime-pools/db.ts), then applies the budgets. Install
// checks the text rendered for the longest worker this profile can make. Role, description and
// capabilities come from the profile. The ID is a UUID and maxTasks is at most 100. Agent names
// have no length limit, so each {{agent.name}} reserves AGENT_PROFILE_NAME_RESERVE characters:
// a longer name can still exceed a budget, and that creation answers 400 and creates nothing.
// src/tests/extensions-agent-profiles.test.ts runs both renderers on the same inputs.

/** Characters that install reserves for each `{{agent.name}}` in a budgeted file. */
export const AGENT_PROFILE_NAME_RESERVE = 100;

const TOKEN = /\{\{([^}]+)\}\}/g;

/** The `agent` render context of the longest worker that this profile can make. */
export function longestAgentContext(payload: AgentProfilePayload) {
  return {
    id: "x".repeat(36),
    name: "x".repeat(AGENT_PROFILE_NAME_RESERVE),
    role: payload.agentDefaults.role,
    description: payload.description,
    capabilities: payload.agentDefaults.capabilities.join(", "),
    maxTasks: 100,
  };
}

/** Render `{{path}}` tokens against `{ agent }` exactly as interpolate() does. */
export function renderForWorker(text: string, agent: Record<string, unknown>): string {
  return text.replace(TOKEN, (_match, path: string) => {
    let value: unknown = { agent };
    for (const key of path.trim().split(".")) {
      if (value == null || typeof value !== "object") return "";
      value = (value as Record<string, unknown>)[key];
    }
    if (value == null) return "";
    return typeof value === "object" ? JSON.stringify(value) : String(value);
  });
}

/**
 * Parse the profile in bundle directory `dir`. Throws when the config is missing or
 * invalid, a declared file is missing, or a value breaks the payload limits or a rule that
 * worker creation enforces (the identity budgets and the heartbeat expiry dates). The budgets
 * apply to the text rendered for the longest worker (see above), the heartbeat rule to the
 * text before and after rendering.
 */
export function parseAgentProfile(
  dir: string,
  files: Readonly<Record<string, string>>,
): { payload: AgentProfilePayload; paths: string[] } {
  const configText = files[`${dir}/config.json`];
  if (configText === undefined) throw new Error(`${dir}/config.json is missing from files`);
  const config = parseProfileConfig(configText);
  const contents = {} as Record<ProfileFileKey, string>;
  for (const key of PROFILE_FILE_KEYS) {
    const path = config.files[key];
    if (!path) {
      contents[key] = "";
      continue;
    }
    const content = files[`${dir}/${path}`];
    if (content === undefined) throw new Error(`${dir}/${path} is missing from files`);
    contents[key] = content;
  }
  const { isLead: _isLead, ...agentDefaults } = config.agentDefaults;
  const parsed = AgentProfilePayloadSchema.safeParse({
    sourceTemplateName: config.name,
    description: config.description,
    agentDefaults,
    files: contents,
  });
  if (!parsed.success) {
    throw new Error(
      parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "profile"}: ${issue.message}`)
        .join("; "),
    );
  }
  const agent = longestAgentContext(parsed.data);
  for (const [field, budget] of Object.entries(AGENT_PROFILE_FILE_BUDGETS)) {
    const rendered = renderForWorker(parsed.data.files[field as ProfileFileKey], agent).length;
    if (rendered > budget) {
      throw new Error(
        `files.${field}: at most ${budget} characters once rendered for a new worker (each {{agent.name}} counts as ${AGENT_PROFILE_NAME_RESERVE}), got ${rendered}`,
      );
    }
  }
  const heartbeat = parsed.data.files.heartbeatMd;
  const undated =
    undatedTrackedItem(heartbeat) ?? undatedTrackedItem(renderForWorker(heartbeat, agent));
  if (undated !== undefined) {
    throw new Error(
      `files.heartbeatMd: a new worker requires DELETE <MM-DD> (or DELETE on <MM-DD>) on each tracked item: ${undated}`,
    );
  }
  return { payload: parsed.data, paths: profileFilePaths(dir, config) };
}
