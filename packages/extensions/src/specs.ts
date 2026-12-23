import type { AgentProfilePayload, ExtensionPageContentType } from "./schemas";
import type { ParsedSkill } from "./skill-parser";

export type ExtensionAssetKind =
  | "script"
  | "schedule"
  | "workflow"
  | "skill"
  | "agent-profile"
  | "app"
  | "page";

/** Every page field the install writes. `name` is the slug of the page. */
export type PageSpec = {
  name: string;
  title: string;
  description: string | null;
  contentType: ExtensionPageContentType;
  body: string;
  /** A theme preset ID, or null to follow the theme of the viewer. */
  theme: string | null;
};

/**
 * Every app field the install writes. `definition` is the parsed definition with each script
 * reference written as `script:<package script name>`: the stored IDs differ per install, the
 * names do not.
 */
export type AppSpec = {
  name: string;
  description: string | null;
  definition: Record<string, unknown>;
};

/**
 * Every script field the install writes. A user edit to any of them (the source, or
 * only the description) must mark the script as edited.
 */
export type ScriptSpec = {
  source: string;
  description: string;
  intent: string;
  signatureJson: string;
  argsJsonSchema: string | null;
  fsMode: "none" | "workspace-rw";
};

export type ScheduleSpec = {
  name: string;
  description: string | null;
  /** The target: a user who points the schedule elsewhere has edited it. */
  targetType: "agent-task" | "workflow" | "script";
  /**
   * Null for a workflow target: a package names its workflow by `workflowName`, and the ID of
   * the installed workflow differs per deployment. The installer writes the resolved ID.
   */
  workflowId: string | null;
  taskTemplate: string | null;
  scriptName: string;
  cronExpression: string | null;
  intervalMs: number | null;
  timezone: string;
  scriptArgs: Record<string, unknown>;
  // The fields below are absent (never null or empty) when the schedule does not declare them,
  // so a schedule in the shape from before them keeps its hash.
  /**
   * A workflow target: the name of the workflow. On a live schedule, the name of the workflow
   * its ID points at, or null when no workflow has that ID.
   */
  workflowName?: string | null;
  /** An agent-task target: the type of its tasks. */
  taskType?: string;
  /** An agent-task target: the tags of its tasks. */
  tags?: string[];
  /** The parameters an operator must set before it runs (`placeholders` in the manifest). */
  requiredParams?: string[];
  /** The integrations that must be set up before it runs. */
  requires?: string[];
  /**
   * An agent-task target: the model tier the package starts it with. An operator setting, so it
   * is never package content and never in the hash.
   */
  modelTier?: string;
};

export type SkillFileSpec = { path: string; content: string };

/**
 * Every agent profile field the install writes. A profile has no operator setting, so a
 * change to any of them is a user edit.
 */
export type AgentProfileSpec = {
  name: string;
  description: string;
  payload: AgentProfilePayload;
};

/**
 * Every skill field `updateSkill` can change, except `isEnabled`. A user edit to any
 * of them (description, scope, model settings, ...) must mark the skill as edited.
 */
export type SkillSpec = {
  name: string;
  description: string;
  content: string;
  scope: "global" | "swarm" | "agent";
  systemDefault: boolean;
  allowedTools: string | null;
  model: string | null;
  effort: string | null;
  context: string | null;
  agent: string | null;
  disableModelInvocation: boolean;
  userInvocable: boolean;
  sourceUrl: string | null;
  sourceRepo: string | null;
  sourcePath: string | null;
  sourceBranch: string;
  sourceHash: string | null;
  isComplex: boolean;
};

export type SkillSpecOverrides = {
  scope?: "global" | "swarm";
  systemDefault?: boolean;
  userInvocable?: boolean;
};

/**
 * `hasFiles`: the skill ships bundled files. Workers fetch `skill_files` only for
 * complex skills, so a skill with files stored as simple loses them on refresh.
 */
export function skillSpecOf(
  content: string,
  parsed: ParsedSkill,
  hasFiles: boolean,
  overrides?: SkillSpecOverrides,
): SkillSpec {
  return {
    name: parsed.name,
    description: parsed.description,
    content,
    // Global skills are visible only to subscribed agents; built-in packages use swarm scope.
    scope: overrides?.scope ?? "global",
    systemDefault: overrides?.systemDefault ?? false,
    allowedTools: parsed.allowedTools ?? null,
    model: parsed.model ?? null,
    effort: parsed.effort ?? null,
    context: parsed.context ?? null,
    agent: parsed.agent ?? null,
    disableModelInvocation: parsed.disableModelInvocation === true,
    userInvocable: overrides?.userInvocable ?? parsed.userInvocable !== false,
    sourceUrl: null,
    sourceRepo: null,
    sourcePath: null,
    sourceBranch: "main",
    sourceHash: null,
    isComplex: hasFiles,
  };
}
