/**
 * Assets an extension ships: scripts, schedules, workflows, skills and agent profiles.
 *
 * Two stages, because script checks spawn processes and must not hold the write lock:
 * `preflightAssets` runs outside any transaction and returns a write plan;
 * `reconcileAssets` runs inside the caller's transaction and only writes.
 *
 * Every asset the extension created has an `extension_assets` row. Its `seededHash`
 * lets upgrades and uninstall tell pristine rows (safe to update or delete) from rows
 * a user edited (kept, and reported). The rule is the seed runner's (`src/be/seed/runner.ts`).
 *
 * Each kind is a small adapter (find, create, update, delete, and for the kinds that
 * run on their own, get/set enabled). Scripts have no enabled state: they run only
 * when called.
 */
import type { ExtensionAssetRow as StoredExtensionAssetRow } from "@desplega/storage";
import { parseAgentProfile } from "../../extensions/agent-profiles";
import { parseWorkflowText, skillDirs } from "../../extensions/manifest-format";
import { calculateNextRun } from "../../scheduler/scheduler";
import { extractScriptSignature } from "../../scripts-runtime/extract-signature";
import { validateScriptImports } from "../../scripts-runtime/import-allowlist";
import type {
  AgentProfilePayload,
  AutomationIntegrationId,
  ExtensionManifest,
  ExtensionWorkflowFile,
  ScheduledTask,
  ScriptRecord,
  Skill,
  Workflow,
} from "../../types";
import { ExtensionAssetStateSchema } from "../../types";
import { getExecutorRegistry } from "../../workflows";
import { validateDefinition } from "../../workflows/definition";
import { extensionWorkflowDefinitionProblems } from "../../workflows/extension-nodes";
import { disableForkDependents } from "../assets/fork-dependencies";
import { getAutomationSetupStates, preflightAutomation } from "../automation-preflight";
import {
  computeContentHash,
  createScheduledTask,
  createSkill,
  createWorkflow,
  deleteScheduledTask,
  deleteSkill,
  deleteSkillFile,
  deleteWorkflow,
  getScheduledTaskById,
  getScheduledTaskByName,
  getSkillById,
  getSkillFiles,
  getWorkflow,
  updateScheduledTask,
  updateSkill,
  updateWorkflow,
  upsertSkillFiles,
} from "../db";
import { getAgentHeader, isExtensionAgent, isRetiredExtensionAgent } from "../db/agents";
import { deleteScript, getScript, insertScriptIfAbsent, upsertScriptByName } from "../scripts/db";
import { embedScript } from "../scripts/embeddings";
import { extractArgsJsonSchema } from "../scripts/extract-schema";
import { typecheckScript } from "../scripts/typecheck";
import { type ParsedSkill, parseSkillContent } from "../skill-parser";
import { getStorage } from "../storage";
import { canonicalBundleJson } from "./db";
import { packageContent } from "./operator-fields";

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
  fsMode: ScriptRecord["fsMode"];
};

type ScriptPlan = ScriptSpec & { kind: "script"; name: string; hash: string };

export type ScheduleSpec = {
  name: string;
  description: string | null;
  /** The target: a user who points the schedule elsewhere has edited it. */
  targetType: ScheduledTask["targetType"];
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
type SchedulePlan = {
  kind: "schedule";
  name: string;
  spec: ScheduleSpec;
  modelTier?: ScheduledTask["modelTier"];
  hash: string;
};

export type WorkflowSpec = {
  name: string;
  description: string | null;
  definition: ExtensionWorkflowFile["definition"];
  triggers: NonNullable<ExtensionWorkflowFile["triggers"]>;
  cooldown: ExtensionWorkflowFile["cooldown"] | null;
  input: ExtensionWorkflowFile["input"] | null;
  triggerSchema: ExtensionWorkflowFile["triggerSchema"] | null;
};
type ExtensionWorkflowSpec = WorkflowSpec & {
  requiredParams: string[];
  requires: AutomationIntegrationId[];
};
type WorkflowPlan = { kind: "workflow"; name: string; spec: ExtensionWorkflowSpec; hash: string };

export type SkillFileSpec = { path: string; content: string };
/**
 * Every skill field `updateSkill` can change, except `isEnabled`. A user edit to any
 * of them (description, scope, model settings, ...) must mark the skill as edited.
 */
export type SkillSpec = {
  name: string;
  description: string;
  content: string;
  scope: Skill["scope"];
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
type SkillPlan = {
  kind: "skill";
  name: string;
  spec: SkillSpec;
  files: SkillFileSpec[];
  hash: string;
};

type AgentProfilePlan = {
  kind: "agent-profile";
  name: string;
  payload: AgentProfilePayload;
  hash: string;
};
export type Plan = ScriptPlan | SchedulePlan | WorkflowPlan | SkillPlan | AgentProfilePlan;

export type AssetPlan = {
  scripts: ScriptPlan[];
  schedules: SchedulePlan[];
  workflows: WorkflowPlan[];
  skills: SkillPlan[];
  agentProfiles: AgentProfilePlan[];
};

export type PreflightResult =
  | { ok: true; plan: AssetPlan }
  | { ok: false; diagnostics: string[]; historicalItems: Plan[] };

export type AssetRef = { kind: ExtensionAssetKind; name: string };

export type ReconcileResult = {
  created: AssetRef[];
  updated: AssetRef[];
  /** Edited by a user since install: left as is. */
  skipped: AssetRef[];
  /** Dropped from the manifest and pristine: deleted. */
  deleted: AssetRef[];
  /** Dropped from the manifest but edited: kept and no longer tracked. */
  detached: AssetRef[];
};

export type RemoveResult = { deleted: AssetRef[]; detached: AssetRef[] };

type ExtensionAssetRow = StoredExtensionAssetRow;

/** Raised inside the install transaction; rolls back every write. */
export class ExtensionAssetConflictError extends Error {
  constructor(readonly diagnostics: string[]) {
    super(diagnostics.join("\n"));
    this.name = "ExtensionAssetConflictError";
  }
}

// ─── Hashing (never includes enabled state) ─────────────────────────────────

function canonicalJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalJson);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, entry]) => entry !== undefined)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, entry]) => [key, canonicalJson(entry)]),
    );
  }
  return value;
}

export function hashOf(value: unknown): string {
  return computeContentHash(JSON.stringify(canonicalJson(value)));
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

export function liveScriptSpec(script: ScriptRecord): ScriptSpec {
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

export function legacyWorkflowHash(spec: ExtensionWorkflowSpec): string {
  return hashOf({
    ...spec,
    requires: spec.requires.length ? spec.requires : undefined,
    requiredParams: spec.requiredParams.length ? spec.requiredParams : undefined,
  });
}

export function scheduleHash(spec: ScheduleSpec): string {
  return computeContentHash(canonicalBundleJson(packageContent("schedule", spec)));
}

export function workflowHash(spec: ExtensionWorkflowSpec): string {
  return computeContentHash(canonicalBundleJson(packageContent("workflow", spec)));
}

export function planItems(plan: AssetPlan): Plan[] {
  return [
    ...plan.scripts,
    ...plan.workflows,
    ...plan.schedules,
    ...plan.skills,
    ...plan.agentProfiles,
  ];
}

export function legacyPlanHash(plan: Plan): string {
  if (plan.kind === "schedule") return legacyScheduleHash(plan.spec);
  if (plan.kind === "workflow") return legacyWorkflowHash(plan.spec);
  return plan.hash;
}

export async function liveScheduleSpec(schedule: ScheduledTask): Promise<ScheduleSpec | null> {
  const workflow = schedule.workflowId ? await getWorkflow(schedule.workflowId) : null;
  if (schedule.targetType === "workflow" && !workflow) return null;
  return {
    name: schedule.name,
    // An update writes "" for a missing description; hash it as missing.
    description: schedule.description || null,
    targetType: schedule.targetType,
    workflowName: workflow?.name ?? null,
    taskTemplate: schedule.taskTemplate ?? null,
    scriptName: schedule.scriptName ?? null,
    taskType: schedule.taskType ?? null,
    tags: [...(schedule.tags ?? [])],
    requiredParams: schedule.requiredParams ?? [],
    requires: [...(schedule.requires ?? [])],
    cronExpression: schedule.cronExpression ?? null,
    intervalMs: schedule.intervalMs ?? null,
    timezone: schedule.timezone,
    scriptArgs: schedule.scriptArgs ?? {},
  };
}

export function liveWorkflowSpec(workflow: Workflow): WorkflowSpec {
  return {
    name: workflow.name,
    // An update writes "" for a missing description; hash it as missing.
    description: workflow.description || null,
    definition: workflow.definition,
    triggers: workflow.triggers ?? [],
    cooldown: workflow.cooldown ?? null,
    input: workflow.input ?? null,
    triggerSchema: workflow.triggerSchema ?? null,
  };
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
    // Global, not swarm: visible only to agents it is installed on.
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

export function liveSkillSpec(skill: Skill): SkillSpec {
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

// ─── Preflight (outside any transaction) ────────────────────────────────────

export async function preflightAssets(
  manifest: ExtensionManifest,
  files: Record<string, string>,
  options: { validateScripts?: boolean } = {},
): Promise<PreflightResult> {
  const diagnostics: string[] = [];
  const prefix = `${manifest.name}-`;

  const scripts: ScriptPlan[] = [];
  for (const script of manifest.assets.scripts ?? []) {
    const source = files[script.file];
    if (source === undefined) {
      diagnostics.push(`script ${script.name}: file "${script.file}" is missing from the bundle`);
      continue;
    }
    const imports =
      options.validateScripts === false ? { ok: true as const } : validateScriptImports(source);
    if (!imports.ok) {
      diagnostics.push(`script ${script.name}: ${imports.diagnostic}`);
      continue;
    }
    const typecheck =
      options.validateScripts === false ? { ok: true as const } : await typecheckScript(source);
    if (!typecheck.ok) {
      diagnostics.push(
        ...typecheck.diagnostics.map((line) => `script ${script.name} (${script.file}): ${line}`),
      );
      continue;
    }
    const spec: ScriptSpec = {
      source,
      description: script.description,
      intent: script.intent ?? script.description,
      signatureJson: JSON.stringify(extractScriptSignature(source)),
      argsJsonSchema: await extractArgsJsonSchema(source),
      fsMode: "none",
    };
    scripts.push({ kind: "script", name: script.name, ...spec, hash: scriptHash(spec) });
  }

  const workflows: WorkflowPlan[] = [];
  for (const asset of manifest.assets.workflows ?? []) {
    const text = files[asset.file];
    if (text === undefined) {
      diagnostics.push(`workflow ${asset.file}: file is missing from the bundle`);
      continue;
    }
    let parsed: ExtensionWorkflowFile;
    try {
      parsed = parseWorkflowText(asset.file, text, manifest.name);
    } catch (error) {
      diagnostics.push(errorText(error));
      continue;
    }
    const validation = validateDefinition(parsed.definition, getExecutorRegistry());
    if (!validation.valid) {
      diagnostics.push(`workflow ${parsed.name}: ${validation.errors.join("; ")}`);
      continue;
    }
    const runtimeProblems = extensionWorkflowDefinitionProblems(parsed.definition);
    if (runtimeProblems.length > 0) {
      diagnostics.push(...runtimeProblems.map((problem) => `workflow ${parsed.name}: ${problem}`));
      continue;
    }
    const spec: ExtensionWorkflowSpec = {
      name: parsed.name,
      description: parsed.description || null,
      definition: parsed.definition,
      triggers: parsed.triggers ?? [],
      cooldown: parsed.cooldown ?? null,
      input: parsed.input ?? null,
      triggerSchema: parsed.triggerSchema ?? null,
      requiredParams: parsed.placeholders ?? [],
      requires: parsed.requires ?? [],
    };
    workflows.push({ kind: "workflow", name: parsed.name, spec, hash: workflowHash(spec) });
  }

  const schedules: SchedulePlan[] = [];
  for (const schedule of manifest.assets.schedules ?? []) {
    const spec: ScheduleSpec = {
      name: schedule.name,
      description: schedule.description || null,
      targetType: schedule.script ? "script" : schedule.workflow ? "workflow" : "agent-task",
      workflowName: schedule.workflow ?? null,
      taskTemplate: schedule.task ? (files[schedule.task] ?? null) : null,
      taskType: schedule.taskType ?? null,
      tags: [...(schedule.tags ?? [])],
      scriptName: schedule.script ?? null,
      requiredParams: [...(schedule.placeholders ?? [])],
      requires: [...(schedule.requires ?? [])],
      cronExpression: schedule.cronExpression ?? null,
      intervalMs: schedule.intervalMs ?? null,
      timezone: schedule.timezone ?? "UTC",
      scriptArgs: schedule.args ?? {},
    };
    if (schedule.task && !spec.taskTemplate?.trim()) {
      diagnostics.push(`schedule ${schedule.name}: task prompt is missing or empty`);
      continue;
    }
    if (schedule.workflow && !workflows.some((workflow) => workflow.name === schedule.workflow)) {
      diagnostics.push(
        `schedule ${schedule.name}: workflow "${schedule.workflow}" is not declared in this bundle`,
      );
      continue;
    }
    try {
      calculateNextRun(timingOf(spec));
    } catch (error) {
      diagnostics.push(`schedule ${schedule.name}: ${errorText(error)}`);
      continue;
    }
    schedules.push({
      kind: "schedule",
      name: schedule.name,
      spec,
      modelTier: schedule.modelTier,
      hash: scheduleHash(spec),
    });
  }

  const skills: SkillPlan[] = [];
  for (const dir of skillDirs(manifest)) {
    const content = files[`${dir}/SKILL.md`];
    if (content === undefined) {
      diagnostics.push(`skill ${dir}: SKILL.md is missing from the bundle`);
      continue;
    }
    let parsed: ParsedSkill;
    try {
      parsed = parseSkillContent(content);
    } catch (error) {
      diagnostics.push(`skill ${dir}: ${errorText(error)}`);
      continue;
    }
    if (!parsed.name.startsWith(prefix)) {
      diagnostics.push(`skill ${dir}: name "${parsed.name}" must start with "${prefix}"`);
      continue;
    }
    const filesPrefix = `${dir}/files/`;
    const skillFiles = Object.entries(files)
      .filter(([path]) => path.startsWith(filesPrefix))
      .map(([path, fileContent]) => ({
        path: path.slice(filesPrefix.length),
        content: fileContent,
      }))
      .sort((a, b) => a.path.localeCompare(b.path));
    const spec = skillSpecOf(content, parsed, skillFiles.length > 0);
    skills.push({
      kind: "skill",
      name: parsed.name,
      spec,
      files: skillFiles,
      hash: skillHash(spec, skillFiles),
    });
  }

  const agentProfiles: AgentProfilePlan[] = [];
  for (const profile of manifest.assets.agentProfiles ?? []) {
    try {
      const { payload } = parseAgentProfile(profile.dir, files);
      agentProfiles.push({
        kind: "agent-profile",
        name: profile.name,
        payload,
        hash: hashOf({ payload, description: payload.description }),
      });
    } catch (error) {
      diagnostics.push(`agent-profile ${profile.name}: ${errorText(error)}`);
    }
  }
  const seen = new Set<string>();
  const ambiguous = new Set<string>();
  for (const item of [...workflows, ...skills]) {
    const key = `${item.kind}:${item.name}`;
    if (seen.has(key)) {
      ambiguous.add(key);
      diagnostics.push(`duplicate ${item.kind} name "${item.name}"`);
    }
    seen.add(key);
  }

  const plan = { scripts, schedules, workflows, skills, agentProfiles };
  if (!diagnostics.length) return { ok: true, plan };
  // A failed install has no executable plan. Migration can still prove unaffected historical rows.
  const historicalItems = planItems(plan).filter(
    (item) => !ambiguous.has(`${item.kind}:${item.name}`),
  );
  return { ok: false, diagnostics, historicalItems };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function timingOf(spec: {
  cronExpression: string | null;
  intervalMs: number | null;
  timezone: string;
}): ScheduledTask {
  return {
    cronExpression: spec.cronExpression ?? undefined,
    intervalMs: spec.intervalMs ?? undefined,
    timezone: spec.timezone,
  } as ScheduledTask;
}

// ─── Adapters ───────────────────────────────────────────────────────────────

// A missing dependency prevents comparison. Never adopt or delete an unverifiable asset.
type Live = { id: string; hash: string | null };
type Actor = string | null;

type Adapter<P extends Plan> = {
  /** The live row with this name, whoever owns it. */
  find(name: string): Promise<Live | null>;
  create(plan: P, agentId: string | undefined, actor: Actor): Promise<string>;
  update(plan: P, id: string, agentId: string | undefined, actor: Actor): Promise<void>;
  remove(row: ExtensionAssetRow): Promise<void>;
  /** Kinds that run on their own; scripts have no enabled state. */
  enabled?: {
    get(id: string): Promise<boolean | null>;
    set(id: string, on: boolean, actor: Actor): Promise<void>;
  };
};

const scriptAdapter: Adapter<ScriptPlan> = {
  async find(name) {
    const script = await getScript({ name, scope: "global" });
    return script ? { id: script.id, hash: scriptHash(liveScriptSpec(script)) } : null;
  },
  async create(plan, agentId, actor) {
    return await writeScript(plan, agentId, actor);
  },
  async update(plan, id, agentId, actor) {
    // upsertScriptByName keeps the original creator and records agentId on the new version.
    await writeScript(plan, agentId, actor, id);
  },
  async remove(row) {
    await disableForkDependents("script", row.assetId);
    await deleteScript({ name: row.name, scope: "global" });
  },
};

async function writeScript(
  plan: ScriptPlan,
  agentId: string | undefined,
  actor: Actor,
  expectedId?: string,
) {
  const write = {
    name: plan.name,
    scope: "global",
    scopeId: null,
    source: plan.source,
    description: plan.description,
    intent: plan.intent,
    signatureJson: plan.signatureJson,
    argsJsonSchema: plan.argsJsonSchema,
    fsMode: plan.fsMode,
    agentId,
    isScratch: false,
    typeChecked: true,
    changeReason: "Installed by extension",
    embeddingMode: "skip",
    createdBy: actor,
  } as const;
  const script = expectedId
    ? (await upsertScriptByName(write)).script
    : await insertScriptIfAbsent(write);
  if (!script || (expectedId && script.id !== expectedId))
    throw new ExtensionAssetConflictError([
      `The global script "${plan.name}" changed during installation`,
    ]);
  // Defer provider work until the transaction commits.
  getStorage().afterCommit(async () => {
    await embedScript(script);
  });
  return script.id;
}

const scheduleAdapter: Adapter<SchedulePlan> = {
  async find(name) {
    const schedule = await getScheduledTaskByName(name);
    if (!schedule) return null;
    const spec = await liveScheduleSpec(schedule);
    return { id: schedule.id, hash: spec && scheduleHash(spec) };
  },
  async create(plan, agentId, actor) {
    const workflowId = await scheduleWorkflowId(plan);
    const schedule = await createScheduledTask({
      name: plan.spec.name,
      description: plan.spec.description ?? undefined,
      cronExpression: plan.spec.cronExpression ?? undefined,
      intervalMs: plan.spec.intervalMs ?? undefined,
      timezone: plan.spec.timezone,
      targetType: plan.spec.targetType,
      workflowId,
      taskTemplate: plan.spec.taskTemplate ?? undefined,
      taskType: plan.spec.taskType ?? undefined,
      tags: plan.spec.tags,
      modelTier: plan.modelTier,
      requiredParams: plan.spec.requiredParams,
      requires: plan.spec.requires,
      params: {},
      scriptName: plan.spec.scriptName ?? undefined,
      scriptArgs: plan.spec.scriptArgs,
      enabled: false,
      nextRunAt: undefined,
      createdByAgentId: agentId,
      createdBy: actor ?? undefined,
    });
    return schedule.id;
  },
  async update(plan, id, agentId, actor) {
    const live = await getScheduledTaskById(id);
    if (!live) return;
    const spec = plan.spec;
    await updateScheduledTask(id, {
      description: spec.description ?? "",
      targetType: spec.targetType,
      workflowId: (await scheduleWorkflowId(plan)) ?? null,
      taskTemplate: spec.taskTemplate,
      taskType: spec.taskType,
      tags: spec.tags,
      requiredParams: spec.requiredParams,
      requires: spec.requires,
      // Model selection and worker assignment remain operator settings.
      ...(spec.targetType !== "agent-task"
        ? { model: null, modelTier: null, profile: null, modelGroup: null, targetAgentId: null }
        : {}),
      scriptName: spec.scriptName,
      scriptArgs: spec.scriptArgs,
      updatedBy: actor,
      updatedByAgentId: agentId,
    });
  },
  async remove(row) {
    await deleteScheduledTask(row.assetId);
  },
  enabled: {
    async get(id) {
      return (await getScheduledTaskById(id))?.enabled ?? null;
    },
    async set(id, on, actor) {
      const schedule = await getScheduledTaskById(id);
      if (!schedule) return;
      if (on && !(await scheduleReady(schedule))) return;
      await updateScheduledTask(id, {
        enabled: on,
        // Disable must null nextRunAt; enable recomputes it (same rule as PUT /api/schedules).
        nextRunAt: on ? calculateNextRun(schedule) : null,
        ...(actor ? { updatedBy: actor } : {}),
      });
    },
  },
};

async function findWorkflowByName(name: string): Promise<Workflow | null> {
  const id = await getStorage().repos.workflows.findWorkflowIdByName(name);
  return id ? await getWorkflow(id) : null;
}

const workflowAdapter: Adapter<WorkflowPlan> = {
  async find(name) {
    const workflow = await findWorkflowByName(name);
    return workflow
      ? {
          id: workflow.id,
          hash: workflowHash({
            ...liveWorkflowSpec(workflow),
            requiredParams: workflow.requiredParams ?? [],
            requires: workflow.requires ?? [],
          }),
        }
      : null;
  },
  async create(plan, agentId, actor) {
    const workflow = await createWorkflow({
      name: plan.spec.name,
      description: plan.spec.description ?? undefined,
      definition: plan.spec.definition,
      triggers: plan.spec.triggers,
      cooldown: plan.spec.cooldown ?? undefined,
      input: plan.spec.input ?? undefined,
      triggerSchema: plan.spec.triggerSchema ?? undefined,
      requiredParams: plan.spec.requiredParams,
      requires: plan.spec.requires,
      params: {},
      createdByAgentId: agentId,
      createdBy: actor ?? undefined,
      enabled: false,
    });
    return workflow.id;
  },
  async update(plan, id, agentId, actor) {
    const live = await getWorkflow(id);
    if (!live) throw new ExtensionAssetConflictError([`Missing workflow "${plan.name}"`]);
    const input = { ...plan.spec.input, ...live.input };
    const update = {
      definition: plan.spec.definition,
      input: Object.keys(input).length ? input : null,
      triggerSchema: plan.spec.triggerSchema ?? null,
      requiredParams: plan.spec.requiredParams,
      requires: plan.spec.requires,
    };
    if (
      canonicalBundleJson(update) ===
      canonicalBundleJson({
        definition: live.definition,
        input: live.input ?? null,
        triggerSchema: live.triggerSchema ?? null,
        requiredParams: live.requiredParams ?? [],
        requires: live.requires ?? [],
      })
    )
      return;
    await updateWorkflow(id, {
      ...update,
      updatedBy: actor,
      updatedByAgentId: agentId,
    });
  },
  async remove(row) {
    // Keep local schedules and their target IDs. Never transfer package code to a local owner.
    await disableForkDependents("workflow", row.assetId);
    const dependents = await getStorage().repos.schedules.listScheduledTasks({
      targetType: "workflow",
      workflowId: row.assetId,
      hideCompleted: true,
    });
    for (const schedule of dependents) {
      await updateScheduledTask(schedule.id, {
        enabled: false,
        nextRunAt: null,
        lastErrorAt: new Date().toISOString(),
        lastErrorMessage: `Missing workflow "${row.name}". Choose another workflow before enabling this schedule.`,
      });
    }
    await deleteWorkflow(row.assetId);
  },
  enabled: {
    async get(id) {
      return (await getWorkflow(id))?.enabled ?? null;
    },
    async set(id, on, actor) {
      const workflow = await getWorkflow(id);
      if (
        on &&
        (!workflow ||
          preflightAutomation({ ...workflow, kind: "workflow" }, await getAutomationSetupStates())
            .state === "needs_setup")
      )
        return;
      await updateWorkflow(id, { enabled: on, ...(actor ? { updatedBy: actor } : {}) });
    },
  },
};

async function findSkillByName(name: string) {
  // Any scope: an extension skill must not shadow a same-named skill anywhere.
  const id = await getStorage().repos.skills.findOldestSkillIdByName(name);
  return id ? await getSkillById(id) : null;
}

const skillAdapter: Adapter<SkillPlan> = {
  async find(name) {
    const skill = await findSkillByName(name);
    if (!skill) return null;
    const files = (await getSkillFiles(skill.id)).map((file) => ({
      path: file.path,
      content: file.content,
    }));
    return { id: skill.id, hash: skillHash(liveSkillSpec(skill), files) };
  },
  async create(plan, agentId, actor) {
    const { spec } = plan;
    const skill = await createSkill({
      ...spec,
      allowedTools: spec.allowedTools ?? undefined,
      model: spec.model ?? undefined,
      effort: spec.effort ?? undefined,
      context: spec.context ?? undefined,
      agent: spec.agent ?? undefined,
      sourceUrl: spec.sourceUrl ?? undefined,
      sourceRepo: spec.sourceRepo ?? undefined,
      sourcePath: spec.sourcePath ?? undefined,
      sourceHash: spec.sourceHash ?? undefined,
      type: "personal",
      ownerAgentId: undefined,
      isEnabled: false,
      createdByAgentId: agentId,
      createdBy: actor,
    });
    await upsertSkillFiles(skill.id, plan.files);
    return skill.id;
  },
  async update(plan, id, agentId, actor) {
    // The full spec, so a field the new version drops is cleared, not kept.
    await updateSkill(id, { ...plan.spec, updatedBy: actor, updatedByAgentId: agentId });
    const wanted = new Set(plan.files.map((file) => file.path));
    for (const file of await getSkillFiles(id)) {
      if (!wanted.has(file.path)) await deleteSkillFile(id, file.path);
    }
    await upsertSkillFiles(id, plan.files);
  },
  async remove(row) {
    await deleteSkill(row.assetId);
  },
  enabled: {
    async get(id) {
      return (await getSkillById(id))?.isEnabled ?? null;
    },
    async set(id, on) {
      await updateSkill(id, { isEnabled: on });
    },
  },
};

async function scheduleWorkflowId(plan: SchedulePlan): Promise<string | undefined> {
  if (!plan.spec.workflowName) return undefined;
  const workflow = await findWorkflowByName(plan.spec.workflowName);
  if (!workflow)
    throw new ExtensionAssetConflictError([`Missing workflow "${plan.spec.workflowName}"`]);
  return workflow.id;
}

async function scheduleReady(schedule: ScheduledTask): Promise<boolean> {
  if (
    preflightAutomation({ ...schedule, kind: "schedule" }, await getAutomationSetupStates())
      .state === "needs_setup"
  )
    return false;
  if (schedule.targetType === "workflow")
    return !!schedule.workflowId && (await getWorkflow(schedule.workflowId))?.enabled === true;
  if (schedule.targetType === "script")
    return (
      !!schedule.scriptName && !!(await getScript({ name: schedule.scriptName, scope: "global" }))
    );
  return !!schedule.taskTemplate;
}

const agentProfileAdapter: Adapter<AgentProfilePlan> = {
  async find(name) {
    const profile = await getStorage().repos.agentProfiles.findByName(name);
    return profile
      ? {
          id: profile.id,
          hash: hashOf({ payload: JSON.parse(profile.payload), description: profile.description }),
        }
      : null;
  },
  async create(plan, _agentId, actor) {
    const id = crypto.randomUUID();
    await getStorage().repos.agentProfiles.insert(id, {
      name: plan.name,
      description: plan.payload.description,
      payload: JSON.stringify(canonicalJson(plan.payload)),
      actor,
      now: new Date().toISOString(),
    });
    return id;
  },
  async update(plan, id, _agentId, actor) {
    const repo = getStorage().repos.agentProfiles;
    const live = await repo.findById(id);
    if (
      !live ||
      !(await repo.update(id, live.revision, {
        name: plan.name,
        description: plan.payload.description,
        payload: JSON.stringify(canonicalJson(plan.payload)),
        actor,
        now: new Date().toISOString(),
      }))
    )
      throw new ExtensionAssetConflictError([
        `Profile "${plan.name}" changed during reconciliation`,
      ]);
  },
  async remove(row) {
    await getStorage().repos.agentProfiles.delete(row.assetId);
  },
};

const ADAPTERS: { [K in ExtensionAssetKind]: Adapter<Extract<Plan, { kind: K }>> } = {
  script: scriptAdapter,
  schedule: scheduleAdapter,
  workflow: workflowAdapter,
  skill: skillAdapter,
  "agent-profile": agentProfileAdapter,
};

function adapterFor(kind: ExtensionAssetKind): Adapter<Plan> {
  return ADAPTERS[kind] as Adapter<Plan>;
}

/** Write dependencies before schedules, then skills and agent profiles. */
const KIND_ORDER: ExtensionAssetKind[] = [
  "script",
  "workflow",
  "schedule",
  "skill",
  "agent-profile",
];

// ─── Provenance ─────────────────────────────────────────────────────────────

export async function listAssetRows(extensionId: string): Promise<ExtensionAssetRow[]> {
  const rows = await getStorage().repos.extensions.listAssets(extensionId);
  for (const row of rows) ExtensionAssetStateSchema.parse(row.state);
  return rows;
}

/** An inconsistent import or second installation must never grant the installer write access. */
async function writableAssetRows(extensionId: string): Promise<ExtensionAssetRow[]> {
  const rows = await listAssetRows(extensionId);
  const { assets, extensions } = getStorage().repos;
  for (const row of rows) {
    if (row.state !== "managed") continue;
    const owner = await extensions.findAssetOwner(row.kind, row.assetId);
    if (
      owner?.extensionId !== extensionId ||
      (await assets.isImportedEntity(row.kind, row.assetId))
    ) {
      throw new ExtensionAssetConflictError([`Conflicting owners for ${row.kind} "${row.name}"`]);
    }
  }
  return rows;
}

async function upsertAssetRow(args: {
  extensionId: string;
  kind: ExtensionAssetKind;
  name: string;
  assetId: string;
  seededHash: string;
  enabledBefore: number | null;
  actor: Actor;
  state?: "managed" | "replaced";
}): Promise<void> {
  await getStorage().repos.extensions.upsertAsset({
    id: crypto.randomUUID(),
    extensionId: args.extensionId,
    kind: args.kind,
    assetId: args.assetId,
    name: args.name,
    seededHash: args.seededHash,
    state: args.state,
    enabledBefore: args.enabledBefore,
    actor: args.actor,
    now: new Date().toISOString(),
  });
}

async function setEnabledBefore(row: ExtensionAssetRow, value: number | null, actor: Actor) {
  await getStorage().repos.extensions.setAssetEnabledBefore(
    row.id,
    value,
    actor,
    new Date().toISOString(),
  );
}

async function deleteAssetRow(id: string): Promise<void> {
  await getStorage().repos.extensions.deleteAsset(id);
}

/** Read the original identity, even after a user rename. Never adopt another ID by name. */
export async function assetExists(kind: ExtensionAssetKind, id: string): Promise<boolean> {
  const repos = getStorage().repos;
  switch (kind) {
    case "script":
      return !!(await repos.scripts.findScriptById(id));
    case "schedule":
      return !!(await getScheduledTaskById(id));
    case "workflow":
      return !!(await getWorkflow(id));
    case "skill":
      return !!(await getSkillById(id));
    case "agent-profile":
      return !!(await repos.agentProfiles.findById(id));
  }
}

export async function namedAssetLive(kind: ExtensionAssetKind, name: string): Promise<Live | null> {
  return adapterFor(kind).find(name);
}

/** The original ID and scope must match before an automatic write. */
export async function trackedAssetLive(row: ExtensionAssetRow): Promise<Live | null> {
  const live = await adapterFor(row.kind).find(row.name);
  if (!live || live.id !== row.assetId) return null;
  if (row.kind === "skill") {
    const skill = await getSkillById(row.assetId);
    if (skill?.scope !== "global" || skill.systemDefault) return null;
    if (skill.ownerAgentId) {
      const owner = await getStorage().repos.agents.findLegacyExtensionIdentity(skill.ownerAgentId);
      if (owner?.extensionId !== row.extensionId) return null;
    }
  }
  return live;
}

export async function markAssetReplaced(row: ExtensionAssetRow, actor: Actor): Promise<void> {
  await retainCallerReview(row);
  await upsertAssetRow({ ...row, state: "replaced", enabledBefore: null, actor });
}

/** Preserve the original ID when package ownership no longer supplies its caller. */
async function retainCallerReview(row: ExtensionAssetRow): Promise<void> {
  if (row.kind !== "schedule" && row.kind !== "workflow") return;
  const live =
    row.kind === "schedule"
      ? await getScheduledTaskById(row.assetId)
      : await getWorkflow(row.assetId);
  const creatorId = live?.createdByAgentId;
  const creator = creatorId ? await getAgentHeader(creatorId) : null;
  if (creator && !isExtensionAgent(creator) && !(await isRetiredExtensionAgent(creator.id))) return;
  const extension = await getStorage().repos.extensions.findById(row.extensionId);
  await getStorage().repos.extensions.recordOrigin(
    `extension-caller-review:${row.kind}`,
    row.assetId,
    {
      extensionId: row.extensionId,
      version: extension?.activeVersion ?? 0,
    },
  );
}

// ─── Reconcile (inside the caller's transaction) ────────────────────────────

/**
 * Bring the extension's assets in line with `plan`. Must run inside a transaction:
 * a name collision throws `ExtensionAssetConflictError` and the caller's rollback
 * discards everything written so far, including the extension row.
 */
export async function reconcileAssets(args: {
  extensionId: string;
  actorAgentId?: string;
  plan: AssetPlan;
  actor?: string | null;
}): Promise<ReconcileResult> {
  const actor = args.actor ?? null;
  const result: ReconcileResult = {
    created: [],
    updated: [],
    skipped: [],
    deleted: [],
    detached: [],
  };
  const tracked = new Map(
    (await writableAssetRows(args.extensionId)).map((row) => [`${row.kind}:${row.name}`, row]),
  );

  const desired = planItems(args.plan);
  const conflicts: string[] = [];
  for (const item of desired) {
    const row = tracked.get(`${item.kind}:${item.name}`);
    if (row?.state === "replaced") continue;
    const live = await adapterFor(item.kind).find(item.name);
    if (row && (!live || live.id !== row.assetId)) {
      if (live || (await assetExists(row.kind, row.assetId))) {
        await markAssetReplaced(row, actor);
        row.state = "replaced";
      }
      continue;
    }
    if (live?.hash === null) {
      conflicts.push(`Schedule "${item.name}" has a missing workflow target`);
      continue;
    }
    if (live && !row) {
      conflicts.push(
        `${item.kind} "${item.name}" already exists and does not belong to this extension`,
      );
    }
  }
  if (conflicts.length > 0) throw new ExtensionAssetConflictError(conflicts);

  for (const item of desired) {
    const adapter = adapterFor(item.kind);
    const ref = { kind: item.kind, name: item.name };
    const row = tracked.get(`${item.kind}:${item.name}`);
    tracked.delete(`${item.kind}:${item.name}`);
    if (row?.state === "replaced") {
      result.skipped.push(ref);
      continue;
    }
    const live = row ? await trackedAssetLive(row) : await adapter.find(item.name);
    if (row && live && live.hash !== row.seededHash) {
      await markAssetReplaced(row, actor);
      result.skipped.push(ref);
      continue;
    }
    if (row && !live && (await assetExists(row.kind, row.assetId))) {
      await markAssetReplaced(row, actor);
      result.skipped.push(ref);
      continue;
    }
    if (row && live && live.hash === item.hash) {
      // Input defaults can change without a package-content hash change.
      if (item.kind === "workflow")
        await workflowAdapter.update(item, live.id, args.actorAgentId, actor);
      continue;
    }

    let assetId: string;
    if (live) {
      await adapter.update(item, live.id, args.actorAgentId, actor);
      assetId = live.id;
    } else {
      assetId = await adapter.create(item, args.actorAgentId, actor);
    }
    await upsertAssetRow({
      extensionId: args.extensionId,
      kind: item.kind,
      name: item.name,
      assetId,
      seededHash: item.hash,
      enabledBefore: adapter.enabled ? (live ? (row?.enabledBefore ?? null) : 1) : null,
      actor,
    });
    (live ? result.updated : result.created).push(ref);
  }

  // Rows the manifest no longer declares, dependents first.
  for (const row of sortForRemoval([...tracked.values()])) {
    const outcome = await removeTrackedAsset(row);
    if (outcome) result[outcome].push({ kind: row.kind, name: row.name });
  }
  return result;
}

function sortForRemoval(rows: ExtensionAssetRow[]): ExtensionAssetRow[] {
  return [...rows].sort(
    (a, b) =>
      KIND_ORDER.indexOf(b.kind) - KIND_ORDER.indexOf(a.kind) || a.name.localeCompare(b.name),
  );
}

async function removeTrackedAsset(row: ExtensionAssetRow): Promise<"deleted" | "detached" | null> {
  await retainCallerReview(row);
  if (row.state === "replaced") {
    await deleteAssetRow(row.id);
    return (await assetExists(row.kind, row.assetId)) ? "detached" : null;
  }
  const live = await trackedAssetLive(row);
  await deleteAssetRow(row.id);
  // Another row under the same name (the tracked one was deleted) is not ours to touch.
  if (!live || live.id !== row.assetId) return null;
  if (live.hash !== row.seededHash) return "detached";
  await adapterFor(row.kind).remove(row);
  return "deleted";
}

// ─── Enable / disable / uninstall ───────────────────────────────────────────

/**
 * Pause or resume the extension's schedules, workflows and skills. Disable records each
 * asset's live state, so one a user turned off stays off after the next enable. Scripts
 * have no enabled state and are skipped.
 */
export async function setAssetsEnabled(
  extensionId: string,
  on: boolean,
  actor?: string | null,
): Promise<void> {
  const by = actor ?? null;
  await getStorage().transaction(async () => {
    const rows = await writableAssetRows(extensionId);
    rows.sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind));
    if (!on) rows.reverse();
    for (const row of rows) {
      if (row.state === "replaced") continue;
      const live = await trackedAssetLive(row);
      if (
        !live &&
        !(await assetExists(row.kind, row.assetId)) &&
        !(await namedAssetLive(row.kind, row.name))
      ) {
        await deleteAssetRow(row.id);
        continue;
      }
      if (!live || live.hash !== row.seededHash) {
        await markAssetReplaced(row, by);
        continue;
      }
      const toggle = adapterFor(row.kind).enabled;
      if (!toggle) continue;
      const current = await toggle.get(row.assetId);
      if (current === null) continue;
      if (on) {
        // NULL: never paused by us, the live state is the user's. Leave it.
        if (row.enabledBefore === null) continue;
        const restore = row.enabledBefore === 1;
        if (restore !== current) await toggle.set(row.assetId, restore, by);
        // A failed setup check leaves the asset off. Only an explicit enable may start it later.
        await setEnabledBefore(row, null, by);
      } else {
        // Already paused by us: keep the first recorded state.
        if (row.enabledBefore === null) await setEnabledBefore(row, current ? 1 : 0, by);
        if (current) await toggle.set(row.assetId, false, by);
      }
    }
  });
}

/** Uninstall: delete pristine assets, detach edited ones. Call inside the delete transaction. */
export async function removeAssets(extensionId: string): Promise<RemoveResult> {
  const result: RemoveResult = { deleted: [], detached: [] };
  for (const row of sortForRemoval(await writableAssetRows(extensionId))) {
    const outcome = await removeTrackedAsset(row);
    if (outcome) result[outcome].push({ kind: row.kind, name: row.name });
  }
  return result;
}
