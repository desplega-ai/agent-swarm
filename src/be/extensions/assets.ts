/**
 * Assets an extension ships: scripts, schedules, workflows, skills and agent profiles.
 *
 * Two stages, because script checks spawn processes and must not hold the write lock:
 * `preflightAssets` runs outside any transaction and returns a write plan;
 * `reconcileAssets` runs inside the caller's transaction and only writes.
 *
 * Every asset the extension created has an `extension_assets` row. Its `seededHash`
 * covers package content only (`@desplega/extensions/operator-fields`), so an operator
 * change (a schedule's timing, enabling) keeps the asset pristine. An update merges each
 * setting against the stored version that wrote the row. A content edit marks the row
 * `replaced`: the package never writes or deletes that asset again. Deleting (uninstall, a
 * dropped asset) needs every field unchanged, settings included.
 *
 * Each kind is a small adapter (find, create, update, delete, and for the kinds that
 * run on their own, get/set enabled). Scripts have no enabled state: they run only
 * when called. An agent profile has none either: it is inert text that a person copies into a
 * new worker, and it is available while its extension is enabled
 * (src/be/resources/agent-profiles.ts). Installing, updating or removing a profile never
 * creates, changes or deletes an agent.
 */
import { parseAgentProfile } from "@desplega/extensions/agent-profiles";
import {
  agentProfileHash,
  hashOf,
  scheduleHash,
  scriptHash,
  skillHash,
  workflowHash,
} from "@desplega/extensions/hashes";
import { skillDirs } from "@desplega/extensions/manifest-format";
import {
  mergeSettings,
  type Settings,
  sameSettings,
  settingFields,
  TIMING_FIELDS,
} from "@desplega/extensions/operator-fields";
import { type ParsedSkill, parseSkillContent } from "@desplega/extensions/skill-parser";
import {
  type AgentProfileSpec,
  type ExtensionAssetKind,
  type ScheduleSpec,
  type ScriptSpec,
  type SkillFileSpec,
  type SkillSpec,
  skillSpecOf,
} from "@desplega/extensions/specs";
import {
  type AgentProfileRow,
  EXTENSION_ASSET_STATES,
  type ExtensionAssetState,
  type ExtensionAssetRow as StoredExtensionAssetRow,
} from "@desplega/storage";
import { type AssetKeyResource, defaultAssetKey } from "../../assets/key";
import { parseWorkflowText } from "../../extensions/manifest-format";
import { calculateNextRun } from "../../scheduler/scheduler";
import { extractScriptSignature } from "../../scripts-runtime/extract-signature";
import { validateScriptImports } from "../../scripts-runtime/import-allowlist";
import {
  type ExtensionManifest,
  ExtensionManifestSchema,
  type ExtensionWorkflowFile,
  type ScheduledTask,
  type ScriptRecord,
  type Skill,
  type Workflow,
} from "../../types";
import { getExecutorRegistry } from "../../workflows";
import { validateDefinition } from "../../workflows/definition";
import {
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
  setScheduledTaskCreator,
  setWorkflowCreator,
  type UpdateScheduledTaskData,
  updateScheduledTask,
  updateSkill,
  updateWorkflow,
  upsertSkillFiles,
} from "../db";
import { deleteScript, getScript, getScriptById, upsertScriptByName } from "../scripts/db";
import { embedScript } from "../scripts/embeddings";
import { extractArgsJsonSchema } from "../scripts/extract-schema";
import { typecheckScript } from "../scripts/typecheck";
import { getStorage } from "../storage";

type ScriptPlan = ScriptSpec & { kind: "script"; name: string; hash: string };

type SchedulePlan = { kind: "schedule"; name: string; spec: ScheduleSpec; hash: string };

export type WorkflowSpec = {
  name: string;
  description: string | null;
  definition: ExtensionWorkflowFile["definition"];
  triggers: NonNullable<ExtensionWorkflowFile["triggers"]>;
  cooldown: ExtensionWorkflowFile["cooldown"] | null;
  input: ExtensionWorkflowFile["input"] | null;
  triggerSchema: ExtensionWorkflowFile["triggerSchema"] | null;
};
type WorkflowPlan = { kind: "workflow"; name: string; spec: WorkflowSpec; hash: string };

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
  spec: AgentProfileSpec;
  hash: string;
};

type Plan = ScriptPlan | SchedulePlan | WorkflowPlan | SkillPlan | AgentProfilePlan;

export type AssetPlan = {
  scripts: ScriptPlan[];
  schedules: SchedulePlan[];
  workflows: WorkflowPlan[];
  skills: SkillPlan[];
  agentProfiles: AgentProfilePlan[];
};

export type PreflightResult = { ok: true; plan: AssetPlan } | { ok: false; diagnostics: string[] };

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

// ─── Live specs (never include enabled state) ───────────────────────────────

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

function liveScheduleSpec(schedule: ScheduledTask): ScheduleSpec {
  return {
    name: schedule.name,
    // An update writes "" for a missing description; hash it as missing.
    description: schedule.description || null,
    targetType: schedule.targetType,
    workflowId: schedule.workflowId ?? null,
    taskTemplate: schedule.taskTemplate ?? null,
    scriptName: schedule.scriptName ?? "",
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

/**
 * A stored profile as a spec. Payload text that is not JSON stays a string: its hash then
 * differs from every package hash, so the row reads as edited, never as pristine.
 */
export function liveAgentProfileSpec(profile: AgentProfileRow): AgentProfileSpec {
  let payload: unknown;
  try {
    payload = JSON.parse(profile.payload);
  } catch {
    payload = profile.payload;
  }
  return {
    name: profile.name,
    description: profile.description,
    payload: payload as AgentProfileSpec["payload"],
  };
}

// ─── Preflight (outside any transaction) ────────────────────────────────────

export async function preflightAssets(
  manifest: ExtensionManifest,
  files: Record<string, string>,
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
    const imports = validateScriptImports(source);
    if (!imports.ok) {
      diagnostics.push(`script ${script.name}: ${imports.diagnostic}`);
      continue;
    }
    const typecheck = await typecheckScript(source);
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

  const schedules: SchedulePlan[] = [];
  for (const schedule of manifest.assets.schedules ?? []) {
    const spec = scheduleSpecOf(schedule);
    try {
      calculateNextRun(timingOf(spec));
    } catch (error) {
      diagnostics.push(`schedule ${schedule.name}: ${errorText(error)}`);
      continue;
    }
    schedules.push({ kind: "schedule", name: schedule.name, spec, hash: scheduleHash(spec) });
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
    const spec = workflowSpecOf(parsed);
    workflows.push({ kind: "workflow", name: parsed.name, spec, hash: workflowHash(spec) });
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
  for (const { name, dir } of manifest.assets.agentProfiles ?? []) {
    try {
      const { payload } = parseAgentProfile(dir, files);
      const spec: AgentProfileSpec = { name, description: payload.description, payload };
      agentProfiles.push({ kind: "agent-profile", name, spec, hash: agentProfileHash(spec) });
    } catch (error) {
      diagnostics.push(`agent-profile ${name}: ${errorText(error)}`);
    }
  }

  const seen = new Set<string>();
  for (const item of [...workflows, ...skills]) {
    const key = `${item.kind}:${item.name}`;
    if (seen.has(key)) diagnostics.push(`duplicate ${item.kind} name "${item.name}"`);
    seen.add(key);
  }

  return diagnostics.length > 0
    ? { ok: false, diagnostics }
    : { ok: true, plan: { scripts, schedules, workflows, skills, agentProfiles } };
}

function scheduleSpecOf(
  schedule: NonNullable<ExtensionManifest["assets"]["schedules"]>[number],
): ScheduleSpec {
  return {
    name: schedule.name,
    description: schedule.description || null,
    targetType: "script",
    workflowId: null,
    taskTemplate: null,
    scriptName: schedule.script,
    cronExpression: schedule.cronExpression ?? null,
    intervalMs: schedule.intervalMs ?? null,
    timezone: schedule.timezone ?? "UTC",
    scriptArgs: schedule.args ?? {},
  };
}

function workflowSpecOf(parsed: ExtensionWorkflowFile): WorkflowSpec {
  return {
    name: parsed.name,
    description: parsed.description || null,
    definition: parsed.definition,
    triggers: parsed.triggers ?? [],
    cooldown: parsed.cooldown ?? null,
    input: parsed.input ?? null,
    triggerSchema: parsed.triggerSchema ?? null,
  };
}

/** A schedule or workflow as a stored version declares it, with its hashes in both formats. */
export type VersionItem = (
  | { kind: "schedule"; name: string; spec: ScheduleSpec }
  | { kind: "workflow"; name: string; spec: WorkflowSpec }
) & { hash: string; legacyHash: string };

/**
 * The schedules and workflows of a stored version: the package and operator values that
 * version wrote, for the upgrade merge, uninstall and the legacy conversion. Reads the
 * snapshot only: no script checks, no definition validation. An unreadable snapshot or
 * file yields no item.
 */
function versionItems(
  snapshot: { manifestJson: string; filesJson: string } | null | undefined,
): VersionItem[] {
  const items: VersionItem[] = [];
  if (!snapshot) return items;
  try {
    const manifest = ExtensionManifestSchema.parse(JSON.parse(snapshot.manifestJson));
    const files = JSON.parse(snapshot.filesJson) as Record<string, string>;
    for (const schedule of manifest.assets.schedules ?? []) {
      const spec = scheduleSpecOf(schedule);
      items.push({
        kind: "schedule",
        name: spec.name,
        spec,
        hash: scheduleHash(spec),
        legacyHash: hashOf(spec),
      });
    }
    for (const asset of manifest.assets.workflows ?? []) {
      const text = files[asset.file];
      if (text === undefined) continue;
      try {
        const spec = workflowSpecOf(parseWorkflowText(asset.file, text, manifest.name));
        items.push({
          kind: "workflow",
          name: spec.name,
          spec,
          hash: workflowHash(spec),
          legacyHash: hashOf(spec),
        });
      } catch {
        // An unparsable file yields no item.
      }
    }
  } catch {
    // An unreadable snapshot yields no item.
  }
  return items;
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

// ─── Settings ───────────────────────────────────────────────────────────────

/** What `create` leaves in a setting the package does not declare (besides `key`). */
const CREATED_SETTINGS: Settings = { params: {}, priority: 50 };

/**
 * What the package seeds into each setting: the value `spec` declares, else what `create`
 * leaves (the default key, `CREATED_SETTINGS`, or null).
 */
function seededSettings(
  kind: ExtensionAssetKind,
  assetId: string,
  spec?: ScheduleSpec | WorkflowSpec,
): Settings {
  return Object.fromEntries(
    settingFields(kind).map((field) => [
      field,
      spec && Object.hasOwn(spec, field)
        ? Reflect.get(spec, field)
        : field === "key"
          ? defaultAssetKey(kind as AssetKeyResource, assetId)
          : (CREATED_SETTINGS[field] ?? null),
    ]),
  );
}

/** The live settings of a record. `spec` supplies the normalized declared values. */
function liveSettings(
  kind: ExtensionAssetKind,
  record: ScheduledTask | Workflow | ScriptRecord,
  spec?: ScheduleSpec | WorkflowSpec,
): Settings {
  return Object.fromEntries(
    settingFields(kind).map((field) => [
      field,
      (spec && Object.hasOwn(spec, field)
        ? Reflect.get(spec, field)
        : Reflect.get(record, field)) ?? null,
    ]),
  );
}

// ─── Adapters ───────────────────────────────────────────────────────────────

/**
 * `hash`: the package-content hash. `legacyHash`: the hash in the format before operator
 * fields (every spec field). Rows written before the conversion still hold it. Scripts and
 * skills never hashed an operator field, so both are equal for them.
 */
export type Live = {
  id: string;
  hash: string;
  legacyHash: string;
  /** Scripts only: the content hash of the live source, the version a run of it executes. */
  contentHash?: string;
  /** Every setting of the kind (`settingFields`). */
  settings: Settings;
  /** Null for scripts, which have no enabled state. */
  enabled: boolean | null;
};
type Actor = string | null;

type Adapter<P extends Plan> = {
  /** The live row with this name, whoever owns it. */
  find(name: string): Promise<Live | null>;
  /** `agentId`: the `ext:` agent of a legacy installation; null in principal mode. */
  create(plan: P, agentId: string | null, actor: Actor): Promise<string>;
  /** Write the new package content and the merged settings that change. */
  update(
    plan: P,
    live: Live,
    settings: Settings,
    agentId: string | null,
    actor: Actor,
  ): Promise<void>;
  remove(row: ExtensionAssetRow): Promise<void>;
  /**
   * Schedules and workflows: give the asset `agentId` as its creator when it has none
   * (`takeOverAsset`).
   */
  takeOver?(id: string, agentId: string): Promise<void>;
  /** Kinds that run on their own; scripts have no enabled state. */
  enabled?: {
    get(id: string): Promise<boolean | null>;
    set(id: string, on: boolean, actor: Actor): Promise<void>;
  };
};

const scriptAdapter: Adapter<ScriptPlan> = {
  async find(name) {
    const script = await getScript({ name, scope: "global" });
    if (!script) return null;
    const hash = scriptHash(liveScriptSpec(script));
    const settings = liveSettings("script", script);
    return {
      id: script.id,
      hash,
      legacyHash: hash,
      contentHash: script.contentHash,
      settings,
      enabled: null,
    };
  },
  async create(plan, agentId, actor) {
    return await writeScript(plan, agentId, actor);
  },
  async update(plan, _live, _settings, agentId, actor) {
    // upsertScriptByName keeps the original creator and records agentId on the new version.
    // The package declares no script setting, so the merge never changes one.
    await writeScript(plan, agentId, actor);
  },
  async remove(row) {
    await deleteScript({ name: row.name, scope: "global" });
  },
};

async function writeScript(plan: ScriptPlan, agentId: string | null, actor: Actor) {
  const result = await upsertScriptByName({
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
  });
  // Embedding calls out to a provider; never inside the write lock.
  const script = result.script;
  getStorage().afterCommit(async () => {
    await embedScript(script);
  });
  return script.id;
}

const scheduleAdapter: Adapter<SchedulePlan> = {
  async find(name) {
    const schedule = await getScheduledTaskByName(name);
    if (!schedule) return null;
    const spec = liveScheduleSpec(schedule);
    return {
      id: schedule.id,
      hash: scheduleHash(spec),
      legacyHash: hashOf(spec),
      settings: liveSettings("schedule", schedule, spec),
      enabled: schedule.enabled,
    };
  },
  async create(plan, agentId, actor) {
    const schedule = await createScheduledTask({
      name: plan.spec.name,
      description: plan.spec.description ?? undefined,
      cronExpression: plan.spec.cronExpression ?? undefined,
      intervalMs: plan.spec.intervalMs ?? undefined,
      timezone: plan.spec.timezone,
      targetType: plan.spec.targetType,
      scriptName: plan.spec.scriptName,
      scriptArgs: plan.spec.scriptArgs,
      enabled: false,
      nextRunAt: undefined,
      createdByAgentId: agentId ?? undefined,
      createdBy: actor ?? undefined,
    });
    return schedule.id;
  },
  async update(plan, live, settings, agentId, actor) {
    const spec = plan.spec;
    const timing = { ...live.settings, ...settings } as Parameters<typeof timingOf>[0];
    const retimed = TIMING_FIELDS.some((field) => Object.hasOwn(settings, field));
    await updateScheduledTask(live.id, {
      description: spec.description ?? "",
      scriptName: spec.scriptName,
      scriptArgs: spec.scriptArgs,
      ...(settings as Partial<UpdateScheduledTaskData>),
      // Same rule as PUT /api/schedules: new timing on an enabled schedule moves its next run.
      ...(live.enabled && retimed ? { nextRunAt: calculateNextRun(timingOf(timing)) } : {}),
      updatedBy: actor,
      updatedByAgentId: agentId,
    });
  },
  async remove(row) {
    await deleteScheduledTask(row.assetId);
  },
  async takeOver(id, agentId) {
    const schedule = await getScheduledTaskById(id);
    if (schedule && !schedule.createdByAgentId) await setScheduledTaskCreator(id, agentId);
  },
  enabled: {
    async get(id) {
      return (await getScheduledTaskById(id))?.enabled ?? null;
    },
    async set(id, on, actor) {
      const schedule = await getScheduledTaskById(id);
      if (!schedule) return;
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
    if (!workflow) return null;
    const spec = liveWorkflowSpec(workflow);
    return {
      id: workflow.id,
      hash: workflowHash(spec),
      legacyHash: hashOf(spec),
      settings: liveSettings("workflow", workflow, spec),
      enabled: workflow.enabled,
    };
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
      createdByAgentId: agentId ?? undefined,
      createdBy: actor ?? undefined,
      enabled: false,
    });
    return workflow.id;
  },
  async update(plan, live, settings, agentId, actor) {
    await updateWorkflow(live.id, {
      definition: plan.spec.definition,
      triggerSchema: plan.spec.triggerSchema ?? null,
      ...(settings as Parameters<typeof updateWorkflow>[1]),
      // An update writes "" for a missing description, as create leaves it.
      ...(Object.hasOwn(settings, "description")
        ? { description: (settings.description as string | null) ?? "" }
        : {}),
      updatedBy: actor,
      updatedByAgentId: agentId,
    });
  },
  async remove(row) {
    await deleteWorkflow(row.assetId);
  },
  async takeOver(id, agentId) {
    const workflow = await getWorkflow(id);
    if (workflow && !workflow.createdByAgentId) await setWorkflowCreator(id, agentId);
  },
  enabled: {
    async get(id) {
      return (await getWorkflow(id))?.enabled ?? null;
    },
    async set(id, on, actor) {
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
    const hash = skillHash(liveSkillSpec(skill), files);
    return { id: skill.id, hash, legacyHash: hash, settings: {}, enabled: skill.isEnabled };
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
      // Principal mode: no owner, so the skill stays visible only where it is installed.
      ownerAgentId: agentId ?? undefined,
      isEnabled: false,
      createdByAgentId: agentId ?? undefined,
      createdBy: actor,
    });
    await upsertSkillFiles(skill.id, plan.files);
    return skill.id;
  },
  async update(plan, live, _settings, agentId, actor) {
    // The full spec, so a field the new version drops is cleared, not kept.
    const id = live.id;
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

/**
 * The installer is the only writer of a managed profile (no HTTP or MCP route edits one).
 * A future profile edit route goes through src/be/resources/ and calls the managed lock
 * (`lockPackageFields` in src/be/resources/gates.ts), as the other kinds do. A profile has no
 * operator field, so every field is locked. Detach refuses this kind
 * (src/be/resources/asset-detach.ts).
 */
const agentProfileAdapter: Adapter<AgentProfilePlan> = {
  async find(name) {
    const profile = await getStorage().repos.agentProfiles.findByName(name);
    if (!profile) return null;
    const hash = agentProfileHash(liveAgentProfileSpec(profile));
    return { id: profile.id, hash, legacyHash: hash, settings: {}, enabled: null };
  },
  async create(plan, _agentId, actor) {
    const id = crypto.randomUUID();
    const row = await getStorage().repos.agentProfiles.insertProfile(id, {
      ...profileContent(plan),
      actor,
      now: new Date().toISOString(),
    });
    if (!row) throw new Error(`Failed to store agent profile "${plan.name}"`);
    return id;
  },
  async update(plan, live, _settings, _agentId, actor) {
    // A new revision only when the content changes. Workers made from the old revision keep it.
    await getStorage().repos.agentProfiles.updateProfileContent(live.id, {
      ...profileContent(plan),
      actor,
      now: new Date().toISOString(),
    });
  },
  async remove(row) {
    // Workers made from the profile keep their copy and their source fields.
    await getStorage().repos.agentProfiles.deleteProfile(row.assetId);
  },
};

function profileContent(plan: AgentProfilePlan) {
  return {
    name: plan.spec.name,
    description: plan.spec.description,
    payload: JSON.stringify(plan.spec.payload),
  };
}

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

/** Scripts first (schedules and swarm-script nodes call them), then skills and profiles. */
const KIND_ORDER: ExtensionAssetKind[] = [
  "script",
  "schedule",
  "workflow",
  "skill",
  "agent-profile",
];

// ─── Provenance ─────────────────────────────────────────────────────────────

export async function listAssetRows(extensionId: string): Promise<ExtensionAssetRow[]> {
  const rows = await getStorage().repos.extensions.listAssets(extensionId);
  for (const row of rows) {
    if (!EXTENSION_ASSET_STATES.includes(row.state))
      throw new Error(`extension_assets ${row.id} has an unknown state "${row.state}"`);
  }
  return rows;
}

async function upsertAssetRow(args: {
  extensionId: string;
  kind: ExtensionAssetKind;
  name: string;
  assetId: string;
  seededHash: string;
  state: ExtensionAssetState;
  enabledBefore: number | null;
  actor: Actor;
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

/**
 * No route edits, renames or detaches an agent profile (asset-detach.ts refuses it), so its
 * extension owns it to the end. A changed profile is overwritten on upgrade and deleted on
 * uninstall, never kept as the user's: a profile out of management has no owner, reads as
 * available forever, and no route deletes it.
 */
export function neverUserChanged(kind: ExtensionAssetKind): boolean {
  return kind === "agent-profile";
}

/** A user edited the package content. Keep the asset, its ID and its pause bookkeeping. */
export async function markAssetReplaced(row: ExtensionAssetRow, actor: Actor): Promise<void> {
  await upsertAssetRow({ ...row, state: "replaced", actor });
}

/**
 * Give a schedule or workflow that leaves extension management to the agent that takes it over.
 *
 * A principal-mode installation writes its schedules and workflows with no creator. While they
 * are managed, they run as the extension (src/extensions/managed-run.ts). After a detach, an
 * upgrade that finds an edit or a rename, or an uninstall or upgrade that keeps a changed asset,
 * they run as every creator-less asset runs: a scheduled script, and a workflow run that no agent
 * started, get the operator key. So when an agent ends the management, the asset gets that agent
 * as its creator, and from then on it runs as that agent. With no agent (a person or the operator
 * key), it stays creator-less: it is then the same as an asset that a person makes in the
 * dashboard. An asset that has a creator (the `ext:` agent of a legacy installation) keeps it.
 * Scripts and skills have no run identity of their own, so nothing changes for them. Call it in
 * the transaction that ends the management.
 */
export async function takeOverAsset(
  kind: ExtensionAssetKind,
  assetId: string,
  agentId: string | null | undefined,
): Promise<void> {
  if (!agentId) return;
  await adapterFor(kind).takeOver?.(assetId, agentId);
}

/** Record a verified package-content baseline for a managed row. */
export async function setAssetBaseline(
  row: ExtensionAssetRow,
  seededHash: string,
  actor: Actor,
): Promise<void> {
  await upsertAssetRow({ ...row, seededHash, state: "managed", actor });
}

/**
 * The package content of `live` is what the package wrote. The stored hash matches it in
 * either format, or `base` (the stored version item that wrote the row) has the same
 * package content: an old-format hash also covered settings that changed since.
 */
export function isPristine(row: ExtensionAssetRow, live: Live, base?: VersionItem): boolean {
  return (
    live.hash === row.seededHash || live.legacyHash === row.seededHash || base?.hash === live.hash
  );
}

/**
 * Finds the stored version item that wrote a schedule or workflow row: the item whose hash,
 * in either format, is the row's `seededHash`. Versions that differ only in settings share
 * a package hash, so `preferred` (the version active when the row was last written) wins.
 */
export function baselineFinder(
  extensionId: string,
  preferred: number | null,
): (row: ExtensionAssetRow) => Promise<VersionItem | undefined> {
  const { extensions } = getStorage().repos;
  let preferredItems: VersionItem[] | undefined;
  let allItems: VersionItem[] | undefined;
  return async (row) => {
    if (row.kind !== "schedule" && row.kind !== "workflow") return undefined;
    const wrote = (item: VersionItem) =>
      item.kind === row.kind &&
      item.name === row.name &&
      (item.hash === row.seededHash || item.legacyHash === row.seededHash);
    preferredItems ??=
      preferred === null ? [] : versionItems(await extensions.getVersion(extensionId, preferred));
    const found = preferredItems.find(wrote);
    if (found) return found;
    allItems ??= (await extensions.listVersions(extensionId)).flatMap((v) => versionItems(v));
    return allItems.find(wrote);
  };
}

/** The live asset under the row's name, only while it is still the tracked asset ID. */
export async function trackedAssetLive(row: ExtensionAssetRow): Promise<Live | null> {
  const live = await adapterFor(row.kind).find(row.name);
  return live && live.id === row.assetId ? live : null;
}

const BY_ID: Record<
  ExtensionAssetKind,
  (id: string) => Promise<{ id: string; name: string } | null>
> = {
  script: getScriptById,
  schedule: getScheduledTaskById,
  workflow: getWorkflow,
  skill: getSkillById,
  "agent-profile": (id) => getStorage().repos.agentProfiles.findById(id),
};

/** The live asset with this ID, under any name. */
export async function liveAssetById(
  kind: ExtensionAssetKind,
  id: string,
): Promise<{ id: string; name: string } | null> {
  return BY_ID[kind](id);
}

/** One live asset that an extension tracks, as `GET /api/extensions/{id}` lists it. */
export type ExtensionLiveAsset = {
  kind: ExtensionAssetKind;
  id: string;
  name: string;
  state: ExtensionAssetState;
};

/**
 * The live assets that an extension tracks, by kind and name. An asset that no longer exists
 * is left out. A renamed asset has no owner (`ownership.ts`), so it counts as `replaced`.
 */
export async function listLiveAssets(extensionId: string): Promise<ExtensionLiveAsset[]> {
  const rows = await listAssetRows(extensionId);
  const lives = await Promise.all(rows.map((row) => liveAssetById(row.kind, row.assetId)));
  const assets: ExtensionLiveAsset[] = [];
  rows.forEach((row, index) => {
    const live = lives[index];
    if (!live) return;
    const state = row.state === "managed" && live.name === row.name ? "managed" : "replaced";
    assets.push({ kind: row.kind, id: live.id, name: live.name, state });
  });
  return assets;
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

// ─── Reconcile (inside the caller's transaction) ────────────────────────────

/**
 * Bring the extension's assets in line with `plan`. Must run inside a transaction:
 * a name collision throws `ExtensionAssetConflictError` and the caller's rollback
 * discards everything written so far, including the extension row.
 */
export async function reconcileAssets(args: {
  extensionId: string;
  /** The `ext:` agent of a legacy installation. Null in principal mode: assets record no agent. */
  agentId: string | null;
  plan: AssetPlan;
  /** The version active before this one: it wrote the rows, so it wins as merge base. */
  previousVersion?: number | null;
  actor?: string | null;
  /**
   * The agent that runs this install or activation, if any. A schedule or workflow that leaves
   * management here becomes its asset (`takeOverAsset`).
   */
  actorAgentId?: string | null;
}): Promise<ReconcileResult> {
  const actor = args.actor ?? null;
  const takeOver = (row: ExtensionAssetRow) =>
    takeOverAsset(row.kind, row.assetId, args.actorAgentId);
  const baseOf = baselineFinder(args.extensionId, args.previousVersion ?? null);
  const result: ReconcileResult = {
    created: [],
    updated: [],
    skipped: [],
    deleted: [],
    detached: [],
  };
  const tracked = new Map(
    (await listAssetRows(args.extensionId)).map((row) => [`${row.kind}:${row.name}`, row]),
  );

  const desired: Plan[] = [
    ...args.plan.scripts,
    ...args.plan.schedules,
    ...args.plan.workflows,
    ...args.plan.skills,
    ...args.plan.agentProfiles,
  ];
  const conflicts: string[] = [];
  for (const item of desired) {
    const row = tracked.get(`${item.kind}:${item.name}`);
    // A replaced name is the user's: the package never writes it, so it cannot collide.
    if (row?.state === "replaced") continue;
    const live = await adapterFor(item.kind).find(item.name);
    // A tracked name whose live row has another id was deleted and recreated by
    // someone else: that row is not ours, same as an untracked name.
    if (live && (!row || live.id !== row.assetId)) {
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
    // The pre-check above leaves a live asset only under its own tracked row.
    const live = await adapter.find(item.name);
    if (row && live) {
      const base = await baseOf(row);
      const contentChanged = live.hash !== item.hash;
      if (contentChanged && !neverUserChanged(item.kind) && !isPristine(row, live, base)) {
        // A user edited the package content: keep it, now and on every later update.
        await markAssetReplaced(row, actor);
        await takeOver(row);
        result.skipped.push(ref);
        continue;
      }
      // Already this version's content (possibly a user's identical edit) is adopted.
      // Without a base, every live setting stays.
      const settings = base
        ? mergeSettings(
            item.kind,
            seededSettings(item.kind, live.id, base.spec),
            live.settings,
            seededSettings(
              item.kind,
              live.id,
              item.kind === "schedule" || item.kind === "workflow" ? item.spec : undefined,
            ),
          )
        : {};
      if (contentChanged || Object.keys(settings).length > 0) {
        await adapter.update(item, live, settings, args.agentId, actor);
        result.updated.push(ref);
      }
      if (row.seededHash !== item.hash) await setAssetBaseline(row, item.hash, actor);
      continue;
    }

    // A user renamed the managed asset: it is theirs now. Recreating the old name would run
    // two copies. A renamed profile is not the user's: delete it, and create it again below.
    if (row && (await liveAssetById(item.kind, row.assetId))) {
      if (neverUserChanged(item.kind)) {
        await adapter.remove(row);
      } else {
        await markAssetReplaced(row, actor);
        await takeOver(row);
        result.skipped.push(ref);
        continue;
      }
    }
    const assetId = await adapter.create(item, args.agentId, actor);
    await upsertAssetRow({
      extensionId: args.extensionId,
      kind: item.kind,
      name: item.name,
      assetId,
      seededHash: item.hash,
      state: "managed",
      // A (re)created asset starts disabled and turns on at the next enable. Scripts have none.
      enabledBefore: adapter.enabled ? 1 : null,
      actor,
    });
    result.created.push(ref);
  }

  // Rows the manifest no longer declares, dependents first.
  for (const row of sortForRemoval([...tracked.values()])) {
    const outcome = await removeTrackedAsset(row, baseOf, args.actorAgentId);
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

/**
 * Drop the tracking row and delete the asset only when it is unchanged. A managed asset that
 * stays leaves the extension here, so `actorAgentId` takes it over (`takeOverAsset`). A replaced
 * asset left the extension at its detach or upgrade, which gave it to the actor of that call.
 */
async function removeTrackedAsset(
  row: ExtensionAssetRow,
  baseOf: ReturnType<typeof baselineFinder>,
  actorAgentId: string | null | undefined,
): Promise<"deleted" | "detached" | null> {
  const live = await adapterFor(row.kind).find(row.name);
  await deleteAssetRow(row.id);
  if (neverUserChanged(row.kind)) {
    // Changed or renamed, it goes with its extension.
    if (!(await liveAssetById(row.kind, row.assetId))) return null;
    await adapterFor(row.kind).remove(row);
    return "deleted";
  }
  const keep = async () => {
    if (row.state === "managed") await takeOverAsset(row.kind, row.assetId, actorAgentId);
  };
  // Another row under the same name (the tracked one was deleted) is not ours to touch. The
  // tracked asset, if it lives on under another name, stays and leaves the extension.
  if (!live || live.id !== row.assetId) {
    await keep();
    return null;
  }
  if (row.state === "replaced") return "detached";
  // Delete only what is unchanged in every field: package content and every setting.
  const base = await baseOf(row);
  if (
    !isPristine(row, live, base) ||
    !sameSettings(row.kind, live.settings, seededSettings(row.kind, live.id, base?.spec))
  ) {
    await keep();
    return "detached";
  }
  await adapterFor(row.kind).remove(row);
  return "deleted";
}

// ─── Enable / disable / uninstall ───────────────────────────────────────────

/**
 * Pause or resume the extension's schedules, workflows and skills. Disable records each
 * asset's live state, so one a user turned off stays off after the next enable. Scripts
 * have no enabled state and are skipped. A replaced or renamed asset is the user's: it is
 * skipped too.
 */
export async function setAssetsEnabled(
  extensionId: string,
  on: boolean,
  actor?: string | null,
): Promise<void> {
  const by = actor ?? null;
  await getStorage().transaction(async () => {
    for (const row of await listAssetRows(extensionId)) {
      const toggle = adapterFor(row.kind).enabled;
      if (!toggle || row.state === "replaced") continue;
      // Renamed since install: the user's too, though no upgrade has marked it replaced yet.
      if ((await liveAssetById(row.kind, row.assetId))?.name !== row.name) continue;
      const current = await toggle.get(row.assetId);
      if (current === null) continue;
      if (on) {
        // NULL: never paused by us, the live state is the user's. Leave it.
        if (row.enabledBefore === null) continue;
        const restore = row.enabledBefore === 1;
        if (restore !== current) await toggle.set(row.assetId, restore, by);
        await setEnabledBefore(row, null, by);
      } else {
        // Already paused by us: keep the first recorded state.
        if (row.enabledBefore === null) await setEnabledBefore(row, current ? 1 : 0, by);
        if (current) await toggle.set(row.assetId, false, by);
      }
    }
  });
}

/**
 * Uninstall: delete unchanged assets, detach changed ones. Call inside the delete transaction.
 * `actorAgentId` is the agent that uninstalls, if any: it takes over each schedule and workflow
 * that stays (`takeOverAsset`).
 */
export async function removeAssets(
  extensionId: string,
  actorAgentId?: string | null,
): Promise<RemoveResult> {
  const result: RemoveResult = { deleted: [], detached: [] };
  const extension = await getStorage().repos.extensions.findById(extensionId);
  const baseOf = baselineFinder(extensionId, extension?.activeVersion ?? null);
  for (const row of sortForRemoval(await listAssetRows(extensionId))) {
    const outcome = await removeTrackedAsset(row, baseOf, actorAgentId);
    if (outcome) result[outcome].push({ kind: row.kind, name: row.name });
  }
  return result;
}
