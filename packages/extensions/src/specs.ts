import type { AgentProfilePayload } from "./schemas";
import type { ParsedSkill } from "./skill-parser";

export type ExtensionAssetKind = "script" | "schedule" | "workflow" | "skill" | "agent-profile";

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
  workflowId: string | null;
  taskTemplate: string | null;
  scriptName: string;
  cronExpression: string | null;
  intervalMs: number | null;
  timezone: string;
  scriptArgs: Record<string, unknown>;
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

/**
 * `hasFiles`: the skill ships bundled files. Workers fetch `skill_files` only for
 * complex skills, so a skill with files stored as simple loses them on refresh.
 */
export function skillSpecOf(content: string, parsed: ParsedSkill, hasFiles: boolean): SkillSpec {
  return {
    name: parsed.name,
    description: parsed.description,
    content,
    // Global skills are visible only to subscribed agents.
    scope: "global",
    systemDefault: false,
    allowedTools: parsed.allowedTools ?? null,
    model: parsed.model ?? null,
    effort: parsed.effort ?? null,
    context: parsed.context ?? null,
    agent: parsed.agent ?? null,
    disableModelInvocation: parsed.disableModelInvocation === true,
    userInvocable: parsed.userInvocable !== false,
    sourceUrl: null,
    sourceRepo: null,
    sourcePath: null,
    sourceBranch: "main",
    sourceHash: null,
    isComplex: hasFiles,
  };
}
