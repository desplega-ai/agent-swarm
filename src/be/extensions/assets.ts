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

import { parseAgentProfile } from "@desplega/extensions/agent-profiles";
import { BUILTIN_GROUPS } from "@desplega/extensions/builtin-groups";
import { canonicalBundleJson, legacyCanonicalJson } from "@desplega/extensions/canonical";
import {
  hashOf,
  legacyScheduleHash,
  legacyWorkflowHash,
  liveScriptSpec,
  liveSkillSpec,
  scheduleHash,
  scriptHash,
  skillHash,
  skillSpecOf,
  workflowHash,
} from "@desplega/extensions/hashes";
import {
  assertBuiltinEntry,
  builtinAssetMetadata,
  builtinInitialEnabled,
  builtinPolicy,
  effectiveBuiltinBundle,
  type InstallPolicyOptions,
  installPolicy,
  isBuiltinExtensionName,
  isBuiltinPolicy,
  SEEDED_ASSET_KINDS,
  type SeededAssetKind,
  selectedBuiltinKinds,
} from "@desplega/extensions/install-policy";
import { skillDirs } from "@desplega/extensions/manifest-format";
import { packageContent } from "@desplega/extensions/operator-fields";
import {
  type AssetContent,
  assetContentDigest,
  changedOperatorFields,
  operatorValues,
  reviewRevisionOf,
  stableOperatorValues,
} from "@desplega/extensions/replacement-policy";
import type { ReplacedAssetKind } from "@desplega/extensions/schemas";
import { type ParsedSkill, parseSkillContent } from "@desplega/extensions/skill-parser";
import type {
  ExtensionAssetKind,
  ScheduleSpec,
  ScriptSpec,
  SkillFileSpec,
  SkillSpec,
} from "@desplega/extensions/specs";
import { bundleContentHash, verifyExtensionSnapshot } from "@desplega/extensions/store";
import {
  extensionWorkflowDefinitionProblems,
  workflowExecutionNodes,
} from "@desplega/extensions/workflow-nodes";
import {
  ConflictingAssetOwnersError,
  type ExtensionAssetRelationships,
  type ExtensionRow,
  type ExtensionAssetRow as StoredExtensionAssetRow,
} from "@desplega/storage";
import { parseWorkflowText } from "../../extensions/manifest-format";
import { calculateNextRun } from "../../scheduler/scheduler";
import { extractScriptSignature } from "../../scripts-runtime/extract-signature";
import { validateScriptImports } from "../../scripts-runtime/import-allowlist";
import type {
  AgentProfilePayload,
  AutomationIntegrationId,
  ExtensionManifest,
  ExtensionWorkflowFile,
  ScheduledTask,
  Workflow,
} from "../../types";
import { ExtensionAssetStateSchema } from "../../types";
import { isValidTimezone } from "../../utils/deferral-time";
import { getExecutorRegistry } from "../../workflows";
import { validateDefinition } from "../../workflows/definition";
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
  getWorkflowVersions,
  updateScheduledTask,
  updateSkill,
  updateWorkflow,
  upsertSkillFiles,
} from "../db";
import { getAgentHeader, isExtensionAgent, isRetiredExtensionAgent } from "../db/agents";
import {
  deleteScript,
  getScript,
  getScriptById,
  insertScriptIfAbsent,
  upsertScriptByName,
} from "../scripts/db";
import { embedScript } from "../scripts/embeddings";
import { extractArgsJsonSchema } from "../scripts/extract-schema";
import { typecheckBuiltinScript, typecheckScript } from "../scripts/typecheck";
import { getSeedState } from "../seed/state-db";
import { getStorage } from "../storage";
import {
  isUnclaimedLegacyRow,
  matchesLegacySeed,
  matchesReleasedScriptMetadata,
  matchesRetiredSkill,
} from "./builtin-adopt";

export {
  hashOf,
  legacyScheduleHash,
  legacyWorkflowHash,
  liveScriptSpec,
  liveSkillSpec,
  scheduleHash,
  scriptHash,
  skillHash,
  skillSpecOf,
  workflowHash,
} from "@desplega/extensions/hashes";
export type {
  ExtensionAssetKind,
  ScheduleSpec,
  ScriptSpec,
  SkillFileSpec,
  SkillSpec,
} from "@desplega/extensions/specs";

type ScriptPlan = ScriptSpec & { kind: "script"; name: string; hash: string };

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
  installPolicy?: InstallPolicyOptions;
  deferred?: AssetRef[];
};

export type PreflightResult =
  | { ok: true; plan: AssetPlan }
  | { ok: false; diagnostics: string[]; historicalItems: Plan[] };

export type AssetRef = { kind: ExtensionAssetKind; name: string };

export type BuiltinAssetCounts = Record<
  SeededAssetKind,
  {
    created: number;
    updated: number;
    unchanged: number;
    replaced: number;
    retired: number;
    deferred: number;
    failed: number;
  }
>;

export function emptyBuiltinAssetCounts(): BuiltinAssetCounts {
  return Object.fromEntries(
    SEEDED_ASSET_KINDS.map((kind) => [
      kind,
      { created: 0, updated: 0, unchanged: 0, replaced: 0, retired: 0, deferred: 0, failed: 0 },
    ]),
  ) as BuiltinAssetCounts;
}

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

// ─── Preflight (outside any transaction) ────────────────────────────────────

export async function preflightAssets(
  manifest: ExtensionManifest,
  files: Record<string, string>,
  options: InstallPolicyOptions & {
    validateScripts?: boolean;
    /** Plan only these assets. A restore must not typecheck unrelated scripts. */
    only?: readonly AssetRef[];
  } = {},
): Promise<PreflightResult> {
  const { only, ...planOptions } = options;
  const wanted = (kind: ExtensionAssetKind, name: string) =>
    !only || only.some((item) => item.kind === kind && item.name === name);
  const diagnostics: string[] = [];
  const prefix = `${manifest.name}-`;
  const policy = installPolicy(options);
  const builtin = isBuiltinPolicy(options);
  if (builtin) {
    try {
      if (!options.builtinEntry) throw new Error("The trusted built-in entry is missing");
      assertBuiltinEntry(options.builtinEntry);
      const effective = effectiveBuiltinBundle(options.builtinEntry, options);
      if (canonicalBundleJson({ manifest, files }) !== canonicalBundleJson(effective))
        throw new Error("The bundle does not match the trusted built-in entry");
    } catch (error) {
      return { ok: false, diagnostics: [errorText(error)], historicalItems: [] };
    }
  }
  const selectedKinds = builtin ? selectedBuiltinKinds(options) : null;
  const selected = (kind: SeededAssetKind) => !selectedKinds || selectedKinds.includes(kind);
  const skipScripts =
    options.validateScripts === false && (!builtin || options.completedBuiltin === true);

  const scripts: ScriptPlan[] = [];
  for (const script of selected("script") ? (manifest.assets.scripts ?? []) : []) {
    if (!wanted("script", script.name)) continue;
    const source = files[script.file];
    if (source === undefined) {
      diagnostics.push(`script ${script.name}: file "${script.file}" is missing from the bundle`);
      continue;
    }
    const imports = skipScripts ? { ok: true as const } : validateScriptImports(source);
    if (!imports.ok) {
      diagnostics.push(`script ${script.name}: ${imports.diagnostic}`);
      continue;
    }
    const typecheck = skipScripts
      ? { ok: true as const }
      : await (builtin ? typecheckBuiltinScript : typecheckScript)(source);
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
      argsJsonSchema:
        builtin && skipScripts
          ? ((await getScript({ name: script.name, scope: "global" }))?.argsJsonSchema ?? null)
          : await extractArgsJsonSchema(source),
      fsMode: "none",
    };
    scripts.push({ kind: "script", name: script.name, ...spec, hash: scriptHash(spec) });
  }

  const workflows: WorkflowPlan[] = [];
  for (const asset of selected("workflow") ? (manifest.assets.workflows ?? []) : []) {
    const text = files[asset.file];
    if (text === undefined) {
      diagnostics.push(`workflow ${asset.file}: file is missing from the bundle`);
      continue;
    }
    let parsed: ExtensionWorkflowFile;
    try {
      parsed = parseWorkflowText(
        asset.file,
        text,
        manifest.name,
        builtin ? { source: "builtin", name: manifest.name } : {},
      );
    } catch (error) {
      diagnostics.push(errorText(error));
      continue;
    }
    if (!wanted("workflow", parsed.name)) continue;
    const validation = validateDefinition(parsed.definition, getExecutorRegistry());
    if (!validation.valid) {
      diagnostics.push(`workflow ${parsed.name}: ${validation.errors.join("; ")}`);
      continue;
    }
    const runtimeProblems = extensionWorkflowDefinitionProblems(parsed.definition, builtin);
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
  const deferred: AssetRef[] = [];
  for (const schedule of selected("schedule") ? (manifest.assets.schedules ?? []) : []) {
    if (!wanted("schedule", schedule.name)) continue;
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
    if (
      schedule.workflow &&
      !workflows.some((workflow) => workflow.name === schedule.workflow) &&
      !(builtin && (await builtinDependencyAvailable(options, "workflow", schedule.workflow)))
    ) {
      if (
        builtin &&
        !selected("workflow") &&
        manifest.assets.workflows?.some((asset) => {
          try {
            return (
              parseWorkflowText(asset.file, files[asset.file]!, manifest.name, {
                source: "builtin",
                name: manifest.name,
              }).name === schedule.workflow
            );
          } catch {
            return false;
          }
        })
      ) {
        deferred.push({ kind: "schedule", name: schedule.name });
        continue;
      }
      diagnostics.push(
        `schedule ${schedule.name}: workflow "${schedule.workflow}" is not declared in this bundle`,
      );
      continue;
    }
    if (
      builtin &&
      schedule.script &&
      !scripts.some((script) => script.name === schedule.script) &&
      !(await builtinDependencyAvailable(options, "script", schedule.script))
    ) {
      if (
        !selected("script") &&
        manifest.assets.scripts?.some((script) => script.name === schedule.script)
      ) {
        deferred.push({ kind: "schedule", name: schedule.name });
        continue;
      }
      diagnostics.push(
        `schedule ${schedule.name}: script "${schedule.script}" is unavailable at its declared scope`,
      );
      continue;
    }
    try {
      if (
        builtin &&
        spec.requiredParams.some((key) => spec.timezone === `{{${key}}}`) &&
        !builtinInitialEnabled(
          options,
          "schedule",
          schedule.name,
          spec.requires,
          spec.requiredParams,
        )
      ) {
        // A disabled template can retain its timezone placeholder. Its cron still needs validation.
        calculateNextRun(timingOf({ ...spec, timezone: "UTC" }));
      } else {
        if (!isValidTimezone(spec.timezone)) throw new Error("Invalid schedule timezone");
        calculateNextRun(timingOf(spec));
      }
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
  for (const dir of selected("skill") ? skillDirs(manifest) : []) {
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
    if (!wanted("skill", parsed.name)) continue;
    if (policy.enforceNamePrefix && !parsed.name.startsWith(prefix)) {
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
    spec.scope = policy.skillScope;
    if (builtin) {
      const metadata = builtinAssetMetadata(options, "skill", parsed.name);
      spec.systemDefault = metadata.systemDefault === true;
      spec.userInvocable = metadata.userInvocable ?? spec.userInvocable;
    }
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
    if (!wanted("agent-profile", profile.name)) continue;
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

  const plan: AssetPlan = {
    scripts,
    schedules,
    workflows,
    skills,
    agentProfiles,
    ...(builtin
      ? {
          installPolicy: {
            ...planOptions,
            selectedKinds: selectedKinds!,
            dialect: options.dialect ?? "sqlite",
          },
          deferred,
        }
      : {}),
  };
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

/** A filtered target can satisfy a dependency only at its declared identity and scope. */
async function builtinDependencyAvailable(
  options: InstallPolicyOptions,
  kind: "script" | "workflow",
  name: string,
): Promise<boolean> {
  const entry = options.builtinEntry;
  if (!entry) return false;
  const declared =
    kind === "script"
      ? entry.manifest.assets.scripts?.some((script) => script.name === name)
      : entry.manifest.assets.workflows?.some((workflow) => {
          try {
            return (
              parseWorkflowText(workflow.file, entry.files[workflow.file]!, entry.manifest.name, {
                source: "builtin",
                name: entry.manifest.name,
              }).name === name
            );
          } catch {
            return false;
          }
        });
  // External workflow prerequisites never qualify as a schedule target.
  if (!declared) return false;
  return kind === "workflow"
    ? !!(await findWorkflowByName(name))
    : !!(await getScript({ name, scope: "global" }));
}

/** Stored provenance is mandatory for each trusted write, including lifecycle changes. */
export async function checkedAssetPolicy(
  extensionId: string,
  options: InstallPolicyOptions = {},
): Promise<InstallPolicyOptions> {
  const extension = await getStorage().repos.extensions.findById(extensionId);
  const trusted = extension?.source === "builtin";
  if (isBuiltinPolicy(options) && !trusted)
    throw new ExtensionAssetConflictError(["The installation is not a trusted built-in"]);
  if (!trusted) return {};
  if (!isBuiltinExtensionName(extension.name))
    throw new ExtensionAssetConflictError(["The built-in installation name is invalid"]);
  if (options.builtinEntry) {
    assertBuiltinEntry(options.builtinEntry);
    if (options.builtinEntry.builtin.name !== extension.name)
      throw new ExtensionAssetConflictError([
        "The built-in catalog does not match the installation",
      ]);
  }
  return { ...options, policy: builtinPolicy };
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
  find(name: string, options?: InstallPolicyOptions): Promise<Live | null>;
  create(
    plan: P,
    agentId: string | undefined,
    actor: Actor,
    options?: InstallPolicyOptions,
  ): Promise<string>;
  update(
    plan: P,
    id: string,
    agentId: string | undefined,
    actor: Actor,
    options?: InstallPolicyOptions,
  ): Promise<void>;
  remove(row: ExtensionAssetRow): Promise<void>;
  /** Kinds that run on their own; scripts have no enabled state. */
  enabled?: {
    get(id: string): Promise<boolean | null>;
    /** Return false if the asset still needs setup before it can run. */
    set(id: string, on: boolean, actor: Actor): Promise<boolean>;
  };
};

const scriptAdapter: Adapter<ScriptPlan> = {
  async find(name) {
    const script = await getScript({ name, scope: "global" });
    return script ? { id: script.id, hash: scriptHash(liveScriptSpec(script)) } : null;
  },
  async create(plan, agentId, actor, options) {
    return await writeScript(plan, agentId, actor, undefined, options);
  },
  async update(plan, id, agentId, actor, options) {
    // upsertScriptByName keeps the original creator and records agentId on the new version.
    await writeScript(plan, agentId, actor, id, options);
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
  options: InstallPolicyOptions = {},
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
  if (installPolicy(options).embedScripts)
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
      if (!schedule || (on && !(await scheduleReady(schedule)))) return false;
      await updateScheduledTask(id, {
        enabled: on,
        // Disable must null nextRunAt; enable recomputes it (same rule as PUT /api/schedules).
        nextRunAt: on ? calculateNextRun(schedule) : null,
        ...(actor ? { updatedBy: actor } : {}),
      });
      return true;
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
        return false;
      await updateWorkflow(id, { enabled: on, ...(actor ? { updatedBy: actor } : {}) });
      return true;
    },
  },
};

async function findSkillByName(name: string) {
  // Any scope: an extension skill must not shadow a same-named skill anywhere.
  const id = await getStorage().repos.skills.findOldestSkillIdByName(name);
  return id ? await getSkillById(id) : null;
}

const skillAdapter: Adapter<SkillPlan> = {
  async find(name, options = {}) {
    const builtinId = isBuiltinPolicy(options)
      ? await getStorage().repos.skills.findOwnerlessSkillId(name, "swarm")
      : null;
    const skill = isBuiltinPolicy(options)
      ? builtinId
        ? await getSkillById(builtinId)
        : null
      : await findSkillByName(name);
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
      return true;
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
  return scheduleTargetReady(schedule);
}

async function scheduleTargetReady(schedule: ScheduledTask): Promise<boolean> {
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
      payload: legacyCanonicalJson(plan.payload),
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
        payload: legacyCanonicalJson(plan.payload),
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
async function writableAssetRows(
  extensionId: string,
  options: InstallPolicyOptions = {},
): Promise<ExtensionAssetRow[]> {
  const selected = isBuiltinPolicy(options) ? selectedBuiltinKinds(options) : null;
  const rows = (await listAssetRows(extensionId)).filter(
    (row) => !selected || selected.includes(row.kind as SeededAssetKind),
  );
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

export async function namedAssetLive(
  kind: ExtensionAssetKind,
  name: string,
  options: InstallPolicyOptions = {},
): Promise<Live | null> {
  return adapterFor(kind).find(name, options);
}

/** The original ID and scope must match before an automatic write. */
export async function trackedAssetLive(
  row: ExtensionAssetRow,
  options?: InstallPolicyOptions,
): Promise<Live | null> {
  const policy = options ?? (await checkedAssetPolicy(row.extensionId));
  const live = await adapterFor(row.kind).find(row.name, policy);
  if (!live || live.id !== row.assetId) return null;
  if (row.kind === "skill") {
    const skill = await getSkillById(row.assetId);
    if (isBuiltinPolicy(policy))
      return skill?.scope === "swarm" && !skill.ownerAgentId && skill.type === "personal"
        ? live
        : null;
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

/**
 * Preserve the original ID when package ownership no longer supplies its caller.
 * A collision has no asset row, so the package never supplied the caller of a
 * creator-less row. That row keeps its independent rules. The runtime still blocks
 * its caller-less scripts. An extension creator and an earlier marker still apply.
 */
async function retainCallerReview(
  row: Pick<ExtensionAssetRow, "extensionId" | "kind" | "assetId">,
  collision = false,
): Promise<void> {
  if (row.kind !== "schedule" && row.kind !== "workflow") return;
  const live =
    row.kind === "schedule"
      ? await getScheduledTaskById(row.assetId)
      : await getWorkflow(row.assetId);
  const creatorId = live?.createdByAgentId;
  if (collision && live && !creatorId) return;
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

function initialEnabledForPlan(item: Plan, options: InstallPolicyOptions): boolean {
  if (item.kind === "agent-profile") return false;
  return builtinInitialEnabled(
    options,
    item.kind,
    item.name,
    item.kind === "workflow" || item.kind === "schedule" ? item.spec.requires : [],
    item.kind === "workflow" || item.kind === "schedule" ? item.spec.requiredParams : [],
  );
}

async function conflictingLiveOwner(
  extensionId: string,
  kind: ExtensionAssetKind,
  assetId: string,
): Promise<boolean> {
  const { extensions, assets } = getStorage().repos;
  const [links] = await extensions.listAssetRelationships(kind, [assetId]);
  return (
    !!links?.managedBy ||
    (!!links?.replaces && links.replaces.extensionId !== extensionId) ||
    (await assets.isImportedEntity(kind, assetId))
  );
}

/** Return metadata independently of historical content. Scope and owner need separate checks. */
export async function builtinLiveMetadata(
  kind: ExtensionAssetKind,
  id: string,
): Promise<Record<string, unknown> | null> {
  switch (kind) {
    case "script": {
      const live = await getStorage().repos.scripts.findScriptById(id);
      if (!live || live.scope !== "global" || live.scopeId) return null;
      const script = await getScript({ name: live.name, scope: "global" });
      if (!script || script.id !== id) return null;
      const { source: _content, ...metadata } = liveScriptSpec(script);
      return metadata;
    }
    case "skill": {
      const skill = await getSkillById(id);
      if (
        !skill ||
        skill.scope !== "swarm" ||
        skill.ownerAgentId ||
        skill.type !== "personal" ||
        skill.lastFetchedAt
      )
        return null;
      const { content: _content, ...metadata } = liveSkillSpec(skill);
      return metadata;
    }
    case "workflow": {
      const workflow = await getWorkflow(id);
      if (!workflow) return null;
      const { definition: _content, ...metadata } = packageContent("workflow", {
        ...liveWorkflowSpec(workflow),
        requiredParams: workflow.requiredParams ?? [],
        requires: workflow.requires ?? [],
      });
      return metadata;
    }
    case "schedule": {
      const schedule = await getScheduledTaskById(id);
      const spec = schedule && (await liveScheduleSpec(schedule));
      if (!spec) return null;
      const { taskTemplate: _content, ...metadata } = packageContent("schedule", spec);
      return metadata;
    }
    case "agent-profile":
      return null;
  }
}

async function verifiedBuiltinAdoption(
  item: Plan,
  live: Live,
  options: InstallPolicyOptions,
): Promise<boolean> {
  if (item.kind === "agent-profile" || live.hash === null) return false;
  const trusted = builtinAssetMetadata(options, item.kind, item.name);
  if (!trusted.adoptHashes?.length) return false;
  const script =
    item.kind === "script" ? await getScript({ name: item.name, scope: "global" }) : null;
  if (item.kind === "script" && script?.id !== live.id) return false;
  const digest = script ? computeContentHash(script.source) : live.hash;
  if (!trusted.adoptHashes.includes(digest) || !(await isUnclaimedLegacyRow(item.kind, live.id)))
    return false;
  const expected = trusted.adoptionMetadata?.[digest];
  if (!expected)
    return !!(
      script &&
      trusted.adoptionMetadataSource &&
      matchesReleasedScriptMetadata(script, trusted.adoptionMetadataSource)
    );
  const metadata = await builtinLiveMetadata(item.kind, live.id);
  return metadata !== null && canonicalBundleJson(metadata) === canonicalBundleJson(expected);
}

/** Resolve a filtered target by name, but never start a new timer on that evidence alone. */
async function ownsScheduleTarget(extensionId: string, schedule: ScheduledTask): Promise<boolean> {
  if (schedule.targetType === "agent-task") return true;
  const targetId =
    schedule.targetType === "workflow"
      ? schedule.workflowId
      : schedule.scriptName &&
        (await getScript({ name: schedule.scriptName, scope: "global" }))?.id;
  if (!targetId) return false;
  const owners = await getStorage().repos.extensions.findAssetsById(schedule.targetType, targetId);
  return owners.length === 1 && owners[0]!.extensionId === extensionId;
}

async function builtinScheduleReady(id: string): Promise<boolean> {
  const schedule = await getScheduledTaskById(id);
  // An operator can leave a schedule enabled while setup is incomplete or its workflow
  // is disabled. Dispatch checks both on each run. Only pause an existing timer if its
  // target disappears or cannot run.
  if (schedule?.targetType === "workflow")
    return !!schedule.workflowId && (await builtinWorkflowReady(schedule.workflowId));
  return !!schedule && (await scheduleTargetReady(schedule));
}

async function builtinWorkflowReady(id: string): Promise<boolean> {
  const workflow = await getWorkflow(id);
  if (!workflow) return false;
  for (const node of workflow.definition.nodes.flatMap(workflowExecutionNodes)) {
    if (node.type === "swarm-script") {
      const { scriptName, scope, scopeId } = node.config;
      if (
        typeof scriptName !== "string" ||
        (scope !== undefined && scope !== "global" && scope !== "agent")
      )
        return false;
      if (scope === "agent" && typeof scopeId !== "string") {
        // Only the actual caller can resolve this declared prerequisite. Enable and
        // dispatch check that caller's private scope. Boot must preserve the choice.
        const owners = await getStorage().repos.extensions.findAssetsById("workflow", id);
        const owner =
          owners.length === 1
            ? await getStorage().repos.extensions.findById(owners[0]!.extensionId)
            : null;
        const group =
          owner?.source === "builtin" && BUILTIN_GROUPS.find((g) => g.name === owner.name);
        if (
          !group ||
          !group.externalPrerequisites?.some(
            (p) =>
              p.consumer === workflow.name &&
              p.scope === "agent" &&
              p.name === scriptName &&
              !p.scopeId,
          )
        )
          return false;
        continue;
      }
      if (
        !(await getScript({
          name: scriptName,
          scope: scope === "agent" ? "agent" : "global",
          scopeId: typeof scopeId === "string" ? scopeId : undefined,
        }))
      )
        return false;
    }
    if (node.type === "sub-workflow") {
      const { workflowId, workflowName } = node.config;
      const target =
        typeof workflowId === "string"
          ? await getWorkflow(workflowId)
          : typeof workflowName === "string"
            ? await findWorkflowByName(workflowName)
            : null;
      if (!target) return false;
    }
  }
  return true;
}

/** Count persisted outcomes, including the completion-marker path and missing prerequisites. */
export async function summarizeBuiltinInstall(
  extensionId: string,
  plan: AssetPlan,
  result: ReconcileResult | null,
  previousReplacements?: Set<string>,
): Promise<{ counts: BuiltinAssetCounts; deferred: AssetRef[]; replacements: AssetRef[] }> {
  const counts = emptyBuiltinAssetCounts();
  const rows = new Map(
    (await listAssetRows(extensionId)).map((row) => [`${row.kind}:${row.name}`, row]),
  );
  const deferred = [...(plan.deferred ?? [])];
  const changed = new Map<string, "created" | "updated">();
  for (const action of ["created", "updated"] as const)
    for (const item of result?.[action] ?? []) changed.set(`${item.kind}:${item.name}`, action);
  for (const item of planItems(plan)) {
    if (item.kind === "agent-profile") continue;
    const key = `${item.kind}:${item.name}`;
    const row = rows.get(key);
    const action = changed.get(key) ?? (row?.state === "replaced" ? "replaced" : "unchanged");
    counts[item.kind][action]++;
    // A replacement can still supply required content. A reservation alone cannot.
    if (
      row?.state === "replaced" &&
      plan.installPolicy?.builtinEntry?.builtin.required &&
      !(await trackedAssetLive(row, plan.installPolicy))
    )
      deferred.push({ kind: item.kind, name: item.name });
    if (
      item.kind === "workflow" &&
      row?.state === "managed" &&
      !(await builtinWorkflowReady(row.assetId))
    )
      deferred.push({ kind: item.kind, name: item.name });
  }
  for (const item of [...(result?.deleted ?? []), ...(result?.detached ?? [])])
    if (item.kind !== "agent-profile") counts[item.kind].retired++;
  for (const item of deferred) if (item.kind !== "agent-profile") counts[item.kind].deferred++;
  const replacements = [...rows.values()]
    .filter(
      (row) =>
        previousReplacements &&
        row.state === "replaced" &&
        !previousReplacements.has(`${row.kind}:${row.name}`),
    )
    .map(({ kind, name }) => ({ kind, name }));
  return { counts, deferred, replacements };
}

/** Check only persisted identities and package projections. This function never calls a provider. */
export async function checkBuiltinAssetState(
  extensionId: string,
  plan: AssetPlan,
): Promise<"reconcile" | "toggle" | "unchanged"> {
  if (!isBuiltinPolicy(plan.installPolicy ?? {}) || plan.deferred?.length) return "reconcile";
  const options = await checkedAssetPolicy(extensionId, plan.installPolicy);
  const extension = await getStorage().repos.extensions.findById(extensionId);
  if (
    !extension ||
    extension.agentId ||
    extension.activeVersion < 1 ||
    extension.activeVersion !== extension.version
  )
    return "reconcile";
  const rows = new Map(
    (await writableAssetRows(extensionId, options)).map((row) => [`${row.kind}:${row.name}`, row]),
  );
  let pending = false;
  for (const item of planItems(plan)) {
    const key = `${item.kind}:${item.name}`;
    const row = rows.get(key);
    if (!row) return "reconcile";
    rows.delete(key);
    if (row.state === "replaced") continue;
    const live = await trackedAssetLive(row, options);
    if (!live || live.hash !== row.seededHash || live.hash !== item.hash) return "reconcile";
    const toggle = adapterFor(item.kind).enabled;
    if (toggle) {
      if (extension.enabled) pending ||= row.enabledBefore !== null;
      else pending ||= row.enabledBefore === null || (await toggle.get(row.assetId)) === true;
      if (extension.enabled && (await toggle.get(row.assetId))) {
        if (row.kind === "workflow") pending ||= !(await builtinWorkflowReady(row.assetId));
        if (row.kind === "schedule") {
          pending ||= !(await builtinScheduleReady(row.assetId));
        }
      }
    }
  }
  if ([...rows.values()].some((row) => row.state !== "replaced")) return "reconcile";
  return pending ? "toggle" : "unchanged";
}

/** Classify before any package update. Later boots must not reclaim a new row from old evidence. */
async function classifyBuiltinCollision(
  extensionId: string,
  item: Plan,
  live: Live,
  options: InstallPolicyOptions,
  pending: readonly SeededAssetKind[],
): Promise<void> {
  if (item.kind === "agent-profile") throw new Error("Profiles cannot be built-in assets");
  // Legacy digests expire after this kind completes. A later catalog can still
  // prove an explicitly listed version with independently verified metadata.
  const managed =
    live.hash !== null &&
    ((pending.includes(item.kind) &&
      (await matchesLegacySeed(
        item.kind,
        item.name,
        live.id,
        item.kind === "script" ? item : undefined,
      ))) ||
      (await verifiedBuiltinAdoption(item, live, options)));
  await upsertAssetRow({
    extensionId,
    kind: item.kind,
    name: item.name,
    assetId: live.id,
    seededHash: managed ? live.hash! : item.hash,
    enabledBefore: null,
    state: managed ? "managed" : "replaced",
    actor: null,
  });
  if (!managed) await retainCallerReview({ extensionId, kind: item.kind, assetId: live.id }, true);
  if (managed && item.kind === "schedule") {
    // Older toggles could leave a disabled timer due, or an enabled timer without
    // an occurrence. Preserve every consistent timestamp, including overdue ones.
    const schedule = await getScheduledTaskById(live.id);
    if (schedule && schedule.enabled !== Boolean(schedule.nextRunAt))
      await updateScheduledTask(live.id, {
        nextRunAt: schedule.enabled ? calculateNextRun(schedule) : null,
      });
  }
}

/** Retain the old seed record for rollback, including after a proven retirement. */
async function retireLegacySkills(
  extensionId: string,
  options: InstallPolicyOptions,
  tracked: ReadonlyMap<string, ExtensionAssetRow>,
  result: ReconcileResult,
): Promise<void> {
  for (const { kind, name } of options.builtinEntry?.builtin.retired ?? []) {
    if (kind !== "skill" || tracked.has(`skill:${name}`)) continue;
    const seed = await getSeedState(kind, name);
    if (!seed) continue;
    const live = await skillAdapter.find(name, options);
    if (!live) continue;
    if (await conflictingLiveOwner(extensionId, kind, live.id))
      throw new ExtensionAssetConflictError([`Conflicting owners for retired skill "${name}"`]);
    if (await matchesRetiredSkill(name, live.id)) {
      await deleteSkill(live.id);
      result.deleted.push({ kind, name });
    } else {
      await upsertAssetRow({
        extensionId,
        kind,
        name,
        assetId: live.id,
        seededHash: seed.seededHash,
        enabledBefore: null,
        state: "replaced",
        actor: null,
      });
      result.skipped.push({ kind, name });
    }
  }
}

// ─── Reconcile (inside the caller's transaction) ────────────────────────────

/**
 * Bring the extension's assets in line with `plan`. Must run inside a transaction:
 * a name collision throws `ExtensionAssetConflictError` and the caller's rollback
 * discards everything written so far, including the extension row.
 */
export async function reconcileAssets(args: {
  pendingSeedKinds?: readonly SeededAssetKind[];
  extensionId: string;
  actorAgentId?: string;
  plan: AssetPlan;
  actor?: string | null;
}): Promise<ReconcileResult> {
  const actor = args.actor ?? null;
  const options = await checkedAssetPolicy(args.extensionId, args.plan.installPolicy);
  const builtin = isBuiltinPolicy(options);
  if (builtin && !options.builtinEntry)
    throw new ExtensionAssetConflictError([
      "The trusted built-in entry is missing from the write plan",
    ]);
  const result: ReconcileResult = {
    created: [],
    updated: [],
    skipped: [],
    deleted: [],
    detached: [],
  };
  const tracked = new Map(
    (await writableAssetRows(args.extensionId, options)).map((row) => [
      `${row.kind}:${row.name}`,
      row,
    ]),
  );

  const desired = planItems(args.plan);
  const collisions: { item: Plan; live: Live }[] = [];
  const conflicts: string[] = [];
  for (const item of desired) {
    const row = tracked.get(`${item.kind}:${item.name}`);
    if (row?.state === "replaced") continue;
    const live = await adapterFor(item.kind).find(item.name, options);
    if (row && (!live || live.id !== row.assetId)) {
      if (live || (await assetExists(row.kind, row.assetId))) {
        await markAssetReplaced(row, actor);
        row.state = "replaced";
      }
      continue;
    }
    if (live?.hash === null && !(builtin && !row)) {
      conflicts.push(`Schedule "${item.name}" has a missing workflow target`);
      continue;
    }
    if (live && !row) {
      if (installPolicy(options).preserveCollisions) {
        if (await conflictingLiveOwner(args.extensionId, item.kind, live.id))
          conflicts.push(`Conflicting owners for ${item.kind} "${item.name}"`);
        else collisions.push({ item, live });
        continue;
      }
      conflicts.push(
        `${item.kind} "${item.name}" already exists and does not belong to this extension`,
      );
    }
  }
  if (conflicts.length > 0) throw new ExtensionAssetConflictError(conflicts);

  if (builtin) {
    const pending = args.pendingSeedKinds ?? [];
    for (const { item, live } of collisions)
      await classifyBuiltinCollision(args.extensionId, item, live, options, pending);
    if (pending.includes("skill"))
      await retireLegacySkills(args.extensionId, options, tracked, result);
    if (collisions.length)
      for (const row of await writableAssetRows(args.extensionId, options))
        tracked.set(`${row.kind}:${row.name}`, row);
  }

  for (const item of desired) {
    const adapter = adapterFor(item.kind);
    const ref = { kind: item.kind, name: item.name };
    const row = tracked.get(`${item.kind}:${item.name}`);
    tracked.delete(`${item.kind}:${item.name}`);
    if (row?.state === "replaced") {
      result.skipped.push(ref);
      continue;
    }
    const live = row
      ? await trackedAssetLive(row, options)
      : await adapter.find(item.name, options);
    if (live && !row)
      throw new ExtensionAssetConflictError([`The target of ${item.kind} "${item.name}" changed`]);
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
    if (live && live.hash === item.hash) {
      // Input defaults can change without a package-content hash change.
      if (item.kind === "workflow")
        await workflowAdapter.update(item, live.id, args.actorAgentId, actor, options);
      continue;
    }

    let assetId: string;
    if (live) {
      await adapter.update(item, live.id, args.actorAgentId, actor, options);
      assetId = live.id;
    } else {
      assetId = await adapter.create(item, args.actorAgentId, actor, options);
    }
    await upsertAssetRow({
      extensionId: args.extensionId,
      kind: item.kind,
      name: item.name,
      assetId,
      seededHash: item.hash,
      enabledBefore: adapter.enabled
        ? live
          ? (row?.enabledBefore ?? null)
          : builtin
            ? initialEnabledForPlan(item, options)
              ? 1
              : 0
            : 1
        : null,
      actor,
    });
    (live ? result.updated : result.created).push(ref);
  }

  // Rows the manifest no longer declares, dependents first.
  for (const row of sortForRemoval([...tracked.values()])) {
    if (args.plan.deferred?.some((item) => item.kind === row.kind && item.name === row.name))
      continue;
    const outcome = await removeTrackedAsset(row, options);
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

async function removeTrackedAsset(
  row: ExtensionAssetRow,
  options: InstallPolicyOptions = {},
): Promise<"deleted" | "detached" | null> {
  if (isBuiltinPolicy(options) && row.state === "replaced") return null;
  await retainCallerReview(row);
  if (row.state === "replaced") {
    await deleteAssetRow(row.id);
    return (await assetExists(row.kind, row.assetId)) ? "detached" : null;
  }
  const live = await trackedAssetLive(row, options);
  await deleteAssetRow(row.id);
  // Another row under the same name (the tracked one was deleted) is not ours to touch.
  if (!live || live.id !== row.assetId)
    return isBuiltinPolicy(options) && (await assetExists(row.kind, row.assetId))
      ? "detached"
      : null;
  if (live.hash !== row.seededHash) return "detached";
  if (installPolicy(options).preserveRemoved) {
    const retired = options.builtinEntry?.builtin.retired.find(
      (item) => item.kind === row.kind && item.name === row.name,
    );
    if (
      !retired ||
      !retired.hashes.includes(live.hash!) ||
      canonicalBundleJson(await builtinLiveMetadata(row.kind, live.id)) !==
        canonicalBundleJson(retired.metadata)
    )
      return "detached";
  }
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
  policyOptions: InstallPolicyOptions = {},
): Promise<void> {
  const by = actor ?? null;
  await getStorage().transaction(async () => {
    const options = await checkedAssetPolicy(extensionId, policyOptions);
    const builtin = isBuiltinPolicy(options);
    const rows = await writableAssetRows(extensionId, options);
    rows.sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind));
    if (!on) rows.reverse();
    for (const row of rows) {
      if (row.state === "replaced") continue;
      const live = await trackedAssetLive(row, options);
      if (
        !live &&
        !(await assetExists(row.kind, row.assetId)) &&
        !(await namedAssetLive(row.kind, row.name, options))
      ) {
        if (!builtin) await deleteAssetRow(row.id);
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
        // A missing dependency pauses automatic execution until a later boot can restore it.
        if (
          builtin &&
          current &&
          ((row.kind === "workflow" && !(await builtinWorkflowReady(row.assetId))) ||
            (row.kind === "schedule" && !(await builtinScheduleReady(row.assetId))))
        ) {
          if (row.enabledBefore === null) await setEnabledBefore(row, 1, by);
          await toggle.set(row.assetId, false, by);
          continue;
        }
        // NULL: never paused by us, the live state is the user's. Leave it.
        if (row.enabledBefore === null) continue;
        const restore = row.enabledBefore === 1;
        if (restore && builtin && row.kind === "schedule") {
          const schedule = await getScheduledTaskById(row.assetId);
          if (
            !schedule ||
            !isValidTimezone(schedule.timezone) ||
            !(await ownsScheduleTarget(extensionId, schedule))
          )
            continue;
          try {
            calculateNextRun(schedule);
          } catch {
            continue;
          }
        }
        if (
          restore &&
          builtin &&
          row.kind === "workflow" &&
          !(await builtinWorkflowReady(row.assetId))
        )
          continue;
        if (restore !== current) {
          const applied = await toggle.set(row.assetId, restore, by);
          // Built-in dependencies can become ready on a later boot. Ordinary packages
          // need explicit enablement after a failed setup check.
          if (!applied && builtin) continue;
        }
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
export async function removeAssets(
  extensionId: string,
  policyOptions: InstallPolicyOptions = {},
): Promise<RemoveResult> {
  const options = await checkedAssetPolicy(extensionId, policyOptions);
  const result: RemoveResult = { deleted: [], detached: [] };
  for (const row of sortForRemoval(await writableAssetRows(extensionId, options))) {
    const outcome = await removeTrackedAsset(row, options);
    if (outcome) result[outcome].push({ kind: row.kind, name: row.name });
  }
  return result;
}

// ─── Review and restore of built-in replacements ────────────────────────────

const REPLACEABLE_KINDS: readonly ReplacedAssetKind[] = ["script", "skill", "workflow", "schedule"];

export function isReplaceableKind(kind: string): kind is ReplacedAssetKind {
  return (REPLACEABLE_KINDS as readonly string[]).includes(kind);
}

export type VerifiedBuiltinSnapshot = {
  snapshotHash: string;
  bundle: { manifest: ExtensionManifest; files: Record<string, string> };
};

/** Recompute the digest of the active snapshot. A stored digest alone proves nothing. */
export async function verifiedActiveSnapshot(
  extension: ExtensionRow,
): Promise<VerifiedBuiltinSnapshot | null> {
  if (
    extension.source !== "builtin" ||
    !isBuiltinExtensionName(extension.name) ||
    extension.agentId ||
    extension.activeVersion < 1 ||
    extension.activeVersion !== extension.version
  )
    return null;
  const snapshot = await getStorage().repos.extensions.getVersion(
    extension.id,
    extension.activeVersion,
  );
  if (
    !snapshot ||
    snapshot.extensionId !== extension.id ||
    snapshot.version !== extension.activeVersion ||
    !verifyExtensionSnapshot(snapshot, {
      id: extension.id,
      source: "builtin",
      name: extension.name,
    })
  )
    return null;
  try {
    const bundle = {
      manifest: JSON.parse(snapshot.manifestJson) as ExtensionManifest,
      files: JSON.parse(snapshot.filesJson) as Record<string, string>,
    };
    const snapshotHash = bundleContentHash(bundle.manifest, bundle.files);
    if (snapshotHash !== snapshot.contentHash || snapshotHash !== extension.contentHash)
      return null;
    return { snapshotHash, bundle };
  } catch {
    return null;
  }
}

function sortedSkillFiles(files: readonly { path: string; content: string }[]) {
  return [...files]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((file) => [file.path, file.content]);
}

/** Include stable operator settings in the review, excluding automatic timer updates. */
export async function replacementContent(
  kind: ReplacedAssetKind,
  id: string,
): Promise<AssetContent | null> {
  switch (kind) {
    case "script": {
      const script = await getScriptById(id);
      if (!script) return null;
      return {
        identity: {
          scope: script.scope,
          scopeId: script.scopeId,
          isScratch: script.isScratch,
          executor: script.executor,
          createdAt: script.createdAt,
        },
        package: { name: script.name, ...liveScriptSpec(script) },
        operator: stableOperatorValues(kind, { ...script }),
        markers: { version: script.version },
      };
    }
    case "skill": {
      const skill = await getSkillById(id);
      if (!skill) return null;
      return {
        identity: {
          type: skill.type,
          ownerAgentId: skill.ownerAgentId,
          lastFetchedAt: skill.lastFetchedAt,
          createdAt: skill.createdAt,
        },
        package: {
          ...liveSkillSpec(skill),
          files: sortedSkillFiles(await getSkillFiles(id)),
        },
        operator: stableOperatorValues(kind, { ...skill }),
        markers: { version: skill.version },
      };
    }
    case "workflow": {
      const workflow = await getWorkflow(id);
      if (!workflow) return null;
      const [latest] = await getWorkflowVersions(id);
      return {
        identity: { createdAt: workflow.createdAt },
        package: packageContent("workflow", {
          ...liveWorkflowSpec(workflow),
          requiredParams: workflow.requiredParams ?? [],
          requires: workflow.requires ?? [],
        }),
        operator: stableOperatorValues(kind, { ...workflow }),
        markers: { version: latest?.version ?? 0 },
      };
    }
    case "schedule": {
      const schedule = await getScheduledTaskById(id);
      const spec = schedule && (await liveScheduleSpec(schedule));
      if (!schedule || !spec) return null;
      // The scheduler writes run timestamps, so a schedule has no durable edit marker.
      return {
        identity: { scheduleType: schedule.scheduleType, createdAt: schedule.createdAt },
        package: { ...packageContent("schedule", spec), workflowId: schedule.workflowId ?? null },
        operator: stableOperatorValues(kind, { ...schedule }),
        markers: {},
      };
    }
  }
}

/** Project a trusted plan item onto the same package fields as `replacementContent`. */
export function plannedPackage(item: Plan): Record<string, unknown> {
  switch (item.kind) {
    case "script":
      return { name: item.name, ...liveScriptSpec(item) };
    case "skill":
      return { ...item.spec, files: sortedSkillFiles(item.files) };
    case "workflow":
      return packageContent("workflow", item.spec);
    case "schedule":
      return packageContent("schedule", item.spec);
    case "agent-profile":
      throw new Error("Agent profiles have no built-in restore");
  }
}

export type BuiltinReplacement = {
  extension: ExtensionRow;
  snapshot: VerifiedBuiltinSnapshot;
  row: ExtensionAssetRow;
  content: AssetContent;
  revision: string;
};

/** Share one installation read across a batch in the same transaction. Writes bypass this map. */
export type SnapshotMemo = Map<
  string,
  { extension: ExtensionRow; snapshot: VerifiedBuiltinSnapshot; rows: ExtensionAssetRow[] } | null
>;

/**
 * Read one live built-in replacement by its original ID. Return null when any proof is
 * missing: a single replacement link, a verified active package, the exact tracked ID
 * at its declared scope, and no import ownership. `lock` locks the installation row.
 */
export async function readBuiltinReplacement(
  kind: ReplacedAssetKind,
  assetId: string,
  options: { lock?: boolean; snapshots?: SnapshotMemo } = {},
): Promise<BuiltinReplacement | null> {
  const { extensions, assets } = getStorage().repos;
  let links: ExtensionAssetRelationships | undefined;
  try {
    [links] = await extensions.listAssetRelationships(kind, [assetId]);
  } catch (error) {
    if (error instanceof ConflictingAssetOwnersError) return null;
    throw error;
  }
  if (!links?.replaces || links.managedBy) return null;
  const { extensionId, extensionName } = links.replaces;
  const memo = options.lock ? undefined : options.snapshots;
  let installation = memo?.get(extensionId);
  if (installation === undefined) {
    const extension = await extensions.findByName(extensionName, options.lock);
    if (!extension || extension.id !== extensionId) return null;
    const snapshot = await verifiedActiveSnapshot(extension);
    installation = snapshot
      ? { extension, snapshot, rows: await listAssetRows(extensionId) }
      : null;
    memo?.set(extensionId, installation);
  }
  if (!installation) return null;
  const { extension, snapshot } = installation;
  const rows = installation.rows.filter((row) => row.kind === kind && row.assetId === assetId);
  const row = rows.length === 1 ? rows[0]! : null;
  if (!row || row.state !== "replaced" || (await assets.isImportedEntity(kind, assetId)))
    return null;
  // verifiedActiveSnapshot checked the stored source, reserved name and exact content.
  if (!(await trackedAssetLive(row, { policy: builtinPolicy }))) return null;
  const content = await replacementContent(kind, assetId);
  if (!content) return null;
  const revision = reviewRevisionOf({
    extension: {
      id: extension.id,
      name: extension.name,
      version: extension.activeVersion,
      snapshotHash: snapshot.snapshotHash,
    },
    asset: { kind, id: assetId, name: row.name, trackingId: row.id },
    content,
  });
  return { extension, snapshot, row, content, revision };
}

/** Record that a new fork preserves a live built-in replacement at its current revision. */
export async function recordReplacementCopy(
  kind: ExtensionAssetKind,
  sourceId: string,
  copyId: string,
  source?: BuiltinReplacement,
): Promise<void> {
  if (!isReplaceableKind(kind)) return;
  const replacement = source ?? (await readBuiltinReplacement(kind, sourceId));
  if (!replacement) return;
  const copy = await replacementContent(kind, copyId);
  if (!copy) throw new ExtensionAssetConflictError(["The recovery copy does not exist"]);
  await getStorage().repos.extensions.insertRecoveryCopy({
    reviewRevision: replacement.revision,
    kind,
    assetId: sourceId,
    copyId,
    copyHash: assetContentDigest(copy),
    createdAt: new Date().toISOString(),
  });
}

async function liveOperatorValues(
  kind: ReplacedAssetKind,
  id: string,
): Promise<Record<string, unknown> | null> {
  const live =
    kind === "script"
      ? await getScriptById(id)
      : kind === "skill"
        ? await getSkillById(id)
        : kind === "workflow"
          ? await getWorkflow(id)
          : await getScheduledTaskById(id);
  return live ? operatorValues(kind, { ...live }) : null;
}

/** Write package fields only. Keep every operator value, including target-specific ones. */
async function writeRestoredPackage(
  item: Exclude<Plan, AgentProfilePlan>,
  id: string,
  audit: { agentId: string | null; userId: string | null },
  options: InstallPolicyOptions,
): Promise<void> {
  const updatedBy = audit.userId;
  const updatedByAgentId = audit.agentId;
  switch (item.kind) {
    case "script": {
      await writeScript(item, audit.agentId ?? undefined, audit.userId, id, options);
      const script = await getScriptById(id);
      // Search must describe the restored source. Provider work waits for the commit.
      if (script)
        getStorage().afterCommit(async () => {
          await embedScript(script);
        });
      return;
    }
    case "schedule": {
      const { spec } = item;
      await updateScheduledTask(id, {
        description: spec.description ?? "",
        targetType: spec.targetType,
        workflowId: (await scheduleWorkflowId(item)) ?? null,
        taskTemplate: spec.taskTemplate,
        taskType: spec.taskType,
        tags: spec.tags,
        requiredParams: spec.requiredParams,
        requires: spec.requires,
        scriptName: spec.scriptName,
        scriptArgs: spec.scriptArgs,
        updatedBy,
        updatedByAgentId,
      });
      return;
    }
    case "workflow": {
      const live = await getWorkflow(id);
      if (!live) throw new ExtensionAssetConflictError([`Missing workflow "${item.name}"`]);
      const input = { ...item.spec.input, ...live.input };
      await updateWorkflow(id, {
        definition: item.spec.definition,
        input: Object.keys(input).length ? input : null,
        triggerSchema: item.spec.triggerSchema ?? null,
        requiredParams: item.spec.requiredParams,
        requires: item.spec.requires,
        updatedBy,
        updatedByAgentId,
      });
      return;
    }
    case "skill": {
      await updateSkill(id, { ...item.spec, updatedBy, updatedByAgentId });
      const wanted = new Set(item.files.map((file) => file.path));
      for (const file of await getSkillFiles(id)) {
        if (!wanted.has(file.path)) await deleteSkillFile(id, file.path);
      }
      await upsertSkillFiles(id, item.files);
      return;
    }
  }
}

/**
 * Apply the trusted package fields to a verified replacement and take ownership.
 * Call inside the restore transaction after the recovery copy exists. Keep the
 * original ID and every operator value. Under a disabled parent, pause the asset
 * and record its prior enabled state for the next enable.
 */
export async function restoreReplacedPackage(args: {
  replacement: BuiltinReplacement;
  item: Plan;
  audit: { agentId: string | null; userId: string | null };
}): Promise<void> {
  const storage = getStorage();
  if (!storage.inTransaction()) throw new Error("A restore requires a transaction");
  const { replacement, item, audit } = args;
  const { row, extension } = replacement;
  if (
    item.kind === "agent-profile" ||
    !isReplaceableKind(row.kind) ||
    item.kind !== row.kind ||
    item.name !== row.name ||
    row.state !== "replaced"
  )
    throw new ExtensionAssetConflictError(["The restore target does not match the package"]);
  const kind = row.kind;
  const options = await checkedAssetPolicy(extension.id);
  const before = await liveOperatorValues(kind, row.assetId);
  if (!before) throw new ExtensionAssetConflictError(["The restore target disappeared"]);

  await writeRestoredPackage(item, row.assetId, audit, options);

  const live = await trackedAssetLive(row, options);
  const after = await liveOperatorValues(kind, row.assetId);
  if (!live || live.hash !== item.hash || !after)
    throw new ExtensionAssetConflictError(["The restored content does not match the package"]);
  if (changedOperatorFields(kind, before, after).length)
    throw new ExtensionAssetConflictError(["The restore would change operator settings"]);

  let enabledBefore: number | null = null;
  const toggle = adapterFor(kind).enabled;
  if (toggle && !extension.enabled) {
    const current = await toggle.get(row.assetId);
    enabledBefore = current ? 1 : 0;
    if (current) await toggle.set(row.assetId, false, audit.userId);
  }
  await upsertAssetRow({
    extensionId: extension.id,
    kind,
    name: row.name,
    assetId: row.assetId,
    seededHash: item.hash,
    enabledBefore,
    state: "managed",
    actor: audit.userId,
  });
  const owner = await storage.repos.extensions.findAssetOwner(kind, row.assetId);
  if (owner?.extensionId !== extension.id)
    throw new ExtensionAssetConflictError(["The restored asset has another owner"]);
}
