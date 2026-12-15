import type { AgentProfilePayload } from "../../types";
import type {
  ExtensionAssetKind,
  ScheduleSpec,
  ScriptSpec,
  SkillSpec,
  WorkflowSpec,
} from "./assets";

type PackageDefinition =
  | ScriptSpec
  | ScheduleSpec
  | WorkflowSpec
  | SkillSpec
  | { payload: AgentProfilePayload; description: string | null };

export const SCRIPT_OPERATOR_FIELDS = ["key"] as const;
export const SCHEDULE_OPERATOR_FIELDS = [
  "enabled",
  "cronExpression",
  "intervalMs",
  "timezone",
  "params",
  "nextRunAt",
  "priority",
  "targetAgentId",
  "model",
  "modelTier",
  "profile",
  "modelGroup",
  "key",
] as const;
export const WORKFLOW_OPERATOR_FIELDS = [
  "enabled",
  "params",
  "input",
  "cooldown",
  "triggers",
  "description",
  "dir",
  "vcsRepo",
  "key",
] as const;
export const SKILL_OPERATOR_FIELDS = ["isEnabled"] as const;
export const AGENT_PROFILE_OPERATOR_FIELDS = [] as const;

export const OPERATOR_FIELDS = {
  script: SCRIPT_OPERATOR_FIELDS,
  schedule: SCHEDULE_OPERATOR_FIELDS,
  workflow: WORKFLOW_OPERATOR_FIELDS,
  skill: SKILL_OPERATOR_FIELDS,
  "agent-profile": AGENT_PROFILE_OPERATOR_FIELDS,
} as const;

const PACKAGE_FIELDS = {
  script: ["source", "description", "intent", "signatureJson", "argsJsonSchema", "fsMode"],
  schedule: [
    "name",
    "description",
    "targetType",
    "workflowName",
    "taskTemplate",
    "taskType",
    "tags",
    "scriptName",
    "scriptArgs",
    "requiredParams",
    "requires",
  ],
  workflow: ["name", "definition", "triggerSchema", "requiredParams", "requires"],
  skill: [
    "name",
    "description",
    "content",
    "scope",
    "systemDefault",
    "allowedTools",
    "model",
    "effort",
    "context",
    "agent",
    "disableModelInvocation",
    "userInvocable",
    "sourceUrl",
    "sourceRepo",
    "sourcePath",
    "sourceBranch",
    "sourceHash",
    "isComplex",
    "files",
  ],
  "agent-profile": ["payload", "description"],
} as const;

export function isOperatorField(kind: ExtensionAssetKind, field: string): boolean {
  return (OPERATOR_FIELDS[kind] as readonly string[]).includes(field);
}

/** Select package content. Runtime counters and operator settings cannot enter this projection. */
export function packageContent(
  kind: ExtensionAssetKind,
  value: PackageDefinition,
): Record<string, unknown> {
  const record = Object.fromEntries(Object.entries(value));
  return Object.fromEntries(PACKAGE_FIELDS[kind].map((field) => [field, record[field]]));
}

/** Validate stored fields before a user mutation. Request flags need separate validation. */
export function assertKnownAssetFields(kind: ExtensionAssetKind, fields: readonly string[]): void {
  for (const field of fields) {
    if (
      !isOperatorField(kind, field) &&
      !(PACKAGE_FIELDS[kind] as readonly string[]).includes(field)
    )
      throw new Error(`Unknown ${kind} field: ${field}`);
  }
}
