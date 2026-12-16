import type { AssetForkKind, AutomationIntegrationId } from "./schemas";

export type ExtensionAssetKind = AssetForkKind;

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
  workflowName: string | null;
  taskTemplate: string | null;
  taskType: string | null;
  tags: string[];
  scriptName: string | null;
  requiredParams: string[];
  requires: AutomationIntegrationId[];

  cronExpression: string | null;
  intervalMs: number | null;
  timezone: string;
  scriptArgs: Record<string, unknown>;
};

export type SkillFileSpec = { path: string; content: string };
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

/** The host validates the workflow graph. Hashing only needs its JSON representation. */
export type WorkflowContent = {
  name: string;
  description: string | null;
  definition: object;
  triggers: unknown[];
  cooldown: object | null | undefined;
  input: object | null | undefined;
  triggerSchema: object | null | undefined;
  requiredParams: string[];
  requires: AutomationIntegrationId[];
};
