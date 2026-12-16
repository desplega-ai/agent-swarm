import { createHash } from "node:crypto";
import { canonicalBundleJson, legacyCanonicalJson } from "./canonical";
import { packageContent } from "./operator-fields";
import type { ParsedSkill } from "./skill-parser";
import type { ScheduleSpec, ScriptSpec, SkillFileSpec, SkillSpec, WorkflowContent } from "./specs";

export function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function hashOf(value: unknown): string {
  return sha256(legacyCanonicalJson(value));
}

export function scriptHash(spec: ScriptSpec): string {
  return hashOf({
    source: spec.source,
    description: spec.description,
    intent: spec.intent,
    signatureJson: spec.signatureJson,
    argsJsonSchema: spec.argsJsonSchema,
    fsMode: spec.fsMode,
  });
}

export function liveScriptSpec(script: ScriptSpec): ScriptSpec {
  return {
    source: script.source,
    description: script.description,
    intent: script.intent,
    signatureJson: script.signatureJson,
    argsJsonSchema: script.argsJsonSchema,
    fsMode: script.fsMode,
  };
}

// Keep the hashes of existing script schedules and workflows byte-compatible.
// Only new target types need a workflow name instead of the old null ID.
export function legacyScheduleHash(spec: ScheduleSpec): string {
  const { workflowName, taskType, tags, requires, requiredParams, ...target } = spec;
  return hashOf({
    ...target,
    ...(target.targetType === "script" && !workflowName ? { workflowId: null } : { workflowName }),
    taskType: taskType ?? undefined,
    tags: tags.length ? tags : undefined,
    requires: requires.length ? requires : undefined,
    requiredParams: requiredParams.length ? requiredParams : undefined,
  });
}

export function legacyWorkflowHash(spec: WorkflowContent): string {
  return hashOf({
    ...spec,
    requires: spec.requires.length ? spec.requires : undefined,
    requiredParams: spec.requiredParams.length ? spec.requiredParams : undefined,
  });
}

export function scheduleHash(spec: ScheduleSpec): string {
  return sha256(canonicalBundleJson(packageContent("schedule", spec)));
}

export function workflowHash(spec: WorkflowContent): string {
  return sha256(canonicalBundleJson(packageContent("workflow", spec)));
}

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

export function liveSkillSpec(skill: SkillSpec): SkillSpec {
  return {
    name: skill.name,
    description: skill.description,
    content: skill.content,
    scope: skill.scope,
    systemDefault: skill.systemDefault,
    allowedTools: skill.allowedTools,
    model: skill.model,
    effort: skill.effort,
    context: skill.context,
    agent: skill.agent,
    disableModelInvocation: skill.disableModelInvocation,
    userInvocable: skill.userInvocable,
    sourceUrl: skill.sourceUrl,
    sourceRepo: skill.sourceRepo,
    sourcePath: skill.sourcePath,
    sourceBranch: skill.sourceBranch,
    sourceHash: skill.sourceHash,
    isComplex: skill.isComplex,
  };
}

export function skillHash(spec: SkillSpec, files: SkillFileSpec[]): string {
  return hashOf({
    ...spec,
    files: [...files].sort((a, b) => a.path.localeCompare(b.path)).map((f) => [f.path, f.content]),
  });
}
