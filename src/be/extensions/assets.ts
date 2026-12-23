/**
 * Assets an extension ships: scripts, schedules, workflows, skills, agent profiles, pages and apps.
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
 *
 * A schedule has one target: a script, a workflow or an agent task. A workflow target names
 * the workflow; the hashes use that name, and the schedule row stores the ID of the installed
 * workflow. Workflows are written before schedules, so the ID exists when the schedule needs it.
 *
 * An app is written through src/be/resources/apps.ts. Its script references name package
 * scripts, and the install binds each one to the script that this extension tracks under that
 * name, never to another owner's script. An upgrade migrates its rows (`migrateAppSchema`), and
 * the caller holds its locks (`withTrackedAppLocks`). Removing it never deletes rows: an app
 * that holds data is released to the user instead (`detached`).
 *
 * A page is an HTML or SVG file, written through src/be/resources/pages.ts. Its slug is its
 * name. An app of the same package shows it with `PageFrame.pageId: "page:<name>"`, and the
 * install binds that to the ID of the installed page, so pages are written before apps. Removal
 * releases a page that holds user data, as for an app.
 */
import { parseAgentProfile } from "@desplega/extensions/agent-profiles";
import {
  agentProfileHash,
  appHash,
  appOrderHash,
  computeContentHash,
  hashOf,
  pageHash,
  scheduleHash,
  scriptHash,
  skillHash,
  workflowHash,
} from "@desplega/extensions/hashes";
import { parseStructuredText, skillDirs } from "@desplega/extensions/manifest-format";
import {
  changedFields,
  mergeSettings,
  type Settings,
  sameSettings,
  settingFields,
  TIMING_FIELDS,
} from "@desplega/extensions/operator-fields";
import {
  EXTENSION_TASK_TYPES,
  type ExtensionScheduleAsset,
  pageContentTypeOf,
  RESERVED_TASK_TYPES,
  scheduleTargetOf,
} from "@desplega/extensions/schemas";
import { type ParsedSkill, parseSkillContent } from "@desplega/extensions/skill-parser";
import {
  type AgentProfileSpec,
  type AppSpec,
  type ExtensionAssetKind,
  type PageSpec,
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
  type ExtensionSource,
  type ExtensionAssetRow as StoredExtensionAssetRow,
} from "@desplega/storage";
import { APP_BUNDLE_FORMAT, AppBundleSchema } from "../../apps/bundle";
import { AppDefinitionSchema, collectScriptReferences } from "../../apps/definition";
import { withAppLocks } from "../../apps/schema-migrate";
import { type AppRecord, getApp } from "../../apps/store";
import { type AssetKeyResource, defaultAssetKey } from "../../assets/key";
import { parseWorkflowText } from "../../extensions/manifest-format";
import { EXTENSION_SCRIPT_NOT_RUNNABLE } from "../../extensions/principal";
import { calculateNextRun, renderScheduledTaskParams } from "../../scheduler/scheduler";
import { extractScriptSignature } from "../../scripts-runtime/extract-signature";
import { validateScriptImports } from "../../scripts-runtime/import-allowlist";
import { readThemeFields } from "../../themes/page-fields";
import type {
  AutomationIntegrationId,
  ExtensionManifest,
  ExtensionWorkflowFile,
  ModelTier,
  Page,
  ScheduledTask,
  ScriptRecord,
  Skill,
  Workflow,
} from "../../types";
import { scrubSecrets } from "../../utils/secret-scrubber";
import { getExecutorRegistry } from "../../workflows";
import { validateDefinition } from "../../workflows/definition";
import {
  inlineScriptDiagnostic,
  inlineScriptNodeIds,
} from "../../workflows/extension-inline-script";
import {
  createScheduledTask,
  createSkill,
  createWorkflow,
  deleteScheduledTask,
  deleteSkill,
  deleteSkillFile,
  deleteWorkflow,
  getLatestPageBySlug,
  getPage,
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
import {
  createManagedApp,
  deleteManagedApp,
  type ManagedAppInput,
  type ManagedAppWrite,
  managedAppHoldsUserData,
  updateManagedApp,
} from "../resources/apps";
import {
  createManagedPage,
  deleteManagedPage,
  extensionPageOwner,
  managedPageHoldsUserData,
  updateManagedPage,
} from "../resources/pages";
import { deleteScript, getScript, getScriptById, upsertScriptByName } from "../scripts/db";
import { embedScript } from "../scripts/embeddings";
import { extractArgsJsonSchema } from "../scripts/extract-schema";
import { typecheckScript } from "../scripts/typecheck";
import { resolveSeededEnabled } from "../seed/automation-toggle";
import { ciCheckedScript } from "../seed-scripts/ci-checked";
import { renderDialectSections } from "../seed-skills/render";
import { getStorage } from "../storage";
import {
  type BuiltinAssetMetadata,
  builtinPolicy,
  defaultPolicy,
  type ExtensionInstallPolicy,
  parseStoredExtensionManifest,
  policyForSource,
} from "./install-policy";
import { managedOwner } from "./ownership";

type ScriptPlan = ScriptSpec & { kind: "script"; name: string; hash: string };

type SchedulePlan = {
  kind: "schedule";
  name: string;
  spec: ScheduleSpec;
  hash: string;
  /** Built-in script or workflow schedules may seed a display taskType outside package content. */
  initialTaskType?: string;
};

export type WorkflowSpec = {
  name: string;
  description: string | null;
  definition: ExtensionWorkflowFile["definition"];
  triggers: NonNullable<ExtensionWorkflowFile["triggers"]>;
  cooldown: ExtensionWorkflowFile["cooldown"] | null;
  input: ExtensionWorkflowFile["input"] | null;
  triggerSchema: ExtensionWorkflowFile["triggerSchema"] | null;
  /** Absent when empty, so a workflow from before these fields keeps its hash. */
  requiredParams?: string[];
  requires?: string[];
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

type PagePlan = { kind: "page"; name: string; spec: PageSpec; hash: string };

type AppPlan = {
  kind: "app";
  name: string;
  spec: AppSpec;
  hash: string;
  /** `appOrderHash`: compared only with the same app of the version that wrote it. */
  orderHash: string;
  /** The definition as the bundle has it: each script reference holds a bundle script ID. */
  definition: Record<string, unknown>;
  /** Bundle script ID to the name of the package script it stands for. */
  scripts: Record<string, string>;
};

type Plan =
  | ScriptPlan
  | SchedulePlan
  | WorkflowPlan
  | SkillPlan
  | AgentProfilePlan
  | PagePlan
  | AppPlan;

export type AssetPlan = {
  scripts: ScriptPlan[];
  schedules: SchedulePlan[];
  workflows: WorkflowPlan[];
  skills: SkillPlan[];
  agentProfiles: AgentProfilePlan[];
  pages: PagePlan[];
  apps: AppPlan[];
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
  /** Dropped from the manifest but edited, or an app or a page that holds user data: kept and no longer tracked. */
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

/** `values` when it holds one, else absent: an empty list hashes as a field nobody declared. */
function nonEmpty<T>(values: readonly T[] | null | undefined): T[] | undefined {
  return values && values.length > 0 ? [...values] : undefined;
}

async function liveScheduleSpec(schedule: ScheduledTask): Promise<ScheduleSpec> {
  const workflowTarget = schedule.targetType === "workflow";
  const taskTarget = schedule.targetType === "agent-task";
  return {
    name: schedule.name,
    // An update writes "" for a missing description; hash it as missing.
    description: schedule.description || null,
    targetType: schedule.targetType,
    // A workflow target hashes the name of its workflow, as the package declares it.
    workflowId: workflowTarget ? null : (schedule.workflowId ?? null),
    taskTemplate: schedule.taskTemplate ?? null,
    scriptName: schedule.scriptName ?? "",
    cronExpression: schedule.cronExpression ?? null,
    intervalMs: schedule.intervalMs ?? null,
    timezone: schedule.timezone,
    scriptArgs: schedule.scriptArgs ?? {},
    ...(workflowTarget
      ? {
          workflowName: schedule.workflowId
            ? ((await getWorkflow(schedule.workflowId))?.name ?? null)
            : null,
        }
      : {}),
    ...(taskTarget && schedule.taskType ? { taskType: schedule.taskType } : {}),
    ...(nonEmpty(schedule.requiredParams)
      ? { requiredParams: nonEmpty(schedule.requiredParams) }
      : {}),
    ...(nonEmpty(schedule.requires) ? { requires: nonEmpty(schedule.requires) } : {}),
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
    ...(nonEmpty(workflow.requiredParams)
      ? { requiredParams: nonEmpty(workflow.requiredParams) }
      : {}),
    ...(nonEmpty(workflow.requires) ? { requires: nonEmpty(workflow.requires) } : {}),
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

/** A copy of `definition` with each script reference (actions, model sources) mapped. */
function mapScriptRefs(
  definition: Record<string, unknown>,
  map: (scriptId: string) => string,
): Record<string, unknown> {
  const copy = structuredClone(definition);
  const record = (value: unknown): Record<string, unknown> =>
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const targets = [
    ...Object.values(record(copy.actions)),
    ...Object.values(record(copy.models)).flatMap((model) =>
      Object.values(record(record(model).sources)),
    ),
  ];
  for (const target of targets) {
    const ref = record(target);
    if (typeof ref.scriptId === "string") ref.scriptId = map(ref.scriptId);
  }
  return copy;
}

const scriptRef = (name: string) => `script:${name}`;

/** How a package app names a page of its package in `PageFrame.pageId`. */
const PAGE_REF = "page:";

/**
 * A copy of `definition` with the literal `pageId` of each `PageFrame` mapped. Elements sit at
 * several depths (pages, the shell, reusable elements), so it visits every object.
 */
function mapPageRefs(
  definition: Record<string, unknown>,
  map: (pageId: string) => string,
): Record<string, unknown> {
  const copy = structuredClone(definition);
  const visit = (value: unknown): void => {
    if (!value || typeof value !== "object") return;
    const { type, props } = value as { type?: unknown; props?: { pageId?: unknown } | null };
    if (type === "PageFrame" && props && typeof props.pageId === "string") {
      props.pageId = map(props.pageId);
    }
    for (const nested of Object.values(value)) visit(nested);
  };
  visit(copy);
  return copy;
}

/** The literal `PageFrame.pageId` values of `definition`. */
function pageRefsOf(definition: Record<string, unknown>): string[] {
  const ids = new Set<string>();
  mapPageRefs(definition, (id) => {
    ids.add(id);
    return id;
  });
  return [...ids];
}

/**
 * A stored app as a spec: script IDs become the names of the scripts they point at, and the IDs
 * of pages that an extension installed become `page:<slug>`. An ID with no script stays as it
 * is, so the hash differs from every package hash.
 */
async function liveAppSpec(app: AppRecord): Promise<AppSpec> {
  const names = new Map<string, string>();
  for (const id of collectScriptReferences(app.definition).keys()) {
    const script = await getScriptById(id);
    if (script) names.set(id, script.name);
  }
  const { schemaVersion: _version, ...definition } = app.definition;
  const slugs = new Map<string, string>();
  for (const id of pageRefsOf(definition)) {
    const page = await getPage(id);
    if (page && (await getStorage().repos.extensions.findAssetOwner("page", id, page.slug))) {
      slugs.set(id, page.slug);
    }
  }
  const named = mapScriptRefs(definition, (id) => {
    const name = names.get(id);
    return name === undefined ? id : scriptRef(name);
  });
  return {
    name: app.name,
    description: app.description ?? null,
    definition: mapPageRefs(named, (id) => {
      const slug = slugs.get(id);
      return slug === undefined ? id : `${PAGE_REF}${slug}`;
    }),
  };
}

/**
 * The plan of one app file: a `swarm-app-bundle/v1` with empty rows. Each bundle script names a
 * package script, each script reference of the definition names a bundle script, and each
 * `page:<name>` names a package page. The full `app-upsert` validation needs the installed
 * script and page IDs, so it runs when the install writes the app (`createManagedApp`,
 * `updateManagedApp`).
 */
function planApp(
  file: string,
  text: string,
  prefix: string,
  manifestAssets: Pick<ExtensionManifest["assets"], "scripts" | "pages">,
  requireNamePrefix = true,
): AppPlan {
  const packageScripts = new Set((manifestAssets.scripts ?? []).map((script) => script.name));
  const packagePages = new Set((manifestAssets.pages ?? []).map((page) => page.name));
  const bundle = AppBundleSchema.safeParse(parseStructuredText(file, text));
  if (!bundle.success) {
    const issues = bundle.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
    throw new Error(`not a ${APP_BUNDLE_FORMAT} bundle: ${issues.join("; ")}`);
  }
  const { app, rows, scripts } = bundle.data;
  if (requireNamePrefix && !app.name.startsWith(prefix)) {
    throw new Error(`app name "${app.name}" must start with "${prefix}"`);
  }
  if (Object.values(rows).some((list) => list.length > 0)) {
    throw new Error("a package app ships no rows: set rows to {}");
  }
  const names: Record<string, string> = {};
  for (const script of scripts) {
    if (!packageScripts.has(script.name)) {
      throw new Error(`bundle script "${script.name}" is not a script of assets.scripts`);
    }
    names[script.id] = script.name;
  }
  for (const [id, paths] of collectScriptReferences(app.definition)) {
    if (!Object.hasOwn(names, id)) {
      throw new Error(`${paths.join(", ")}: script "${id}" is not one of the bundle's scripts`);
    }
  }
  const { schemaVersion: _version, ...definition } = app.definition;
  for (const ref of pageRefsOf(definition)) {
    if (ref.startsWith(PAGE_REF) && !packagePages.has(ref.slice(PAGE_REF.length))) {
      throw new Error(
        `PageFrame pageId "${ref}": "${ref.slice(PAGE_REF.length)}" is not a page of assets.pages`,
      );
    }
  }
  const parsed = AppDefinitionSchema.safeParse(definition);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
    throw new Error(`invalid app definition: ${issues.join("; ")}`);
  }
  const spec: AppSpec = {
    name: app.name,
    description: app.description ?? null,
    definition: mapScriptRefs(parsed.data, (id) => scriptRef(names[id]!)),
  };
  return {
    kind: "app",
    name: app.name,
    spec,
    hash: appHash(spec),
    orderHash: appOrderHash(spec),
    definition,
    scripts: names,
  };
}

// ─── Preflight (outside any transaction) ────────────────────────────────────

export type PreflightAssetOptions = {
  runsAsExtension: boolean;
  policy?: ExtensionInstallPolicy;
  builtinMeta?: BuiltinAssetMetadata;
  /**
   * The installation that already holds exactly this content. Its scripts passed the checks when
   * they were installed, so preflight does not run them again (`scriptCheckedAtInstall`).
   */
  unchangedExtensionId?: string;
};

/**
 * The args schema of a script that passed its checks in an earlier install of the same content,
 * or null when the checks must run: the script has no tracking row, its live row is gone, has
 * another ID or source, or is not what the extension wrote. A `replaced` script is the
 * operator's: reconcile never writes it, so its package source needs no check.
 */
async function scriptCheckedAtInstall(
  row: ExtensionAssetRow | undefined,
  source: string,
): Promise<{ argsJsonSchema: string | null } | null> {
  if (!row) return null;
  if (row.state === "replaced") return { argsJsonSchema: null };
  const live = await getScript({ name: row.name, scope: "global" });
  if (
    live?.id !== row.assetId ||
    live.source !== source ||
    !live.typeChecked ||
    scriptHash(liveScriptSpec(live)) !== row.seededHash
  ) {
    return null;
  }
  // The extraction is best effort: a schema that failed then gets another try, as before.
  return { argsJsonSchema: live.argsJsonSchema ?? (await extractArgsJsonSchema(source)) };
}

function kindEnabled(
  policy: ExtensionInstallPolicy,
  builtinMeta: BuiltinAssetMetadata | undefined,
  kind: ExtensionAssetKind,
): boolean {
  return (
    !policy.filterDisabledKinds || !builtinMeta?.enabledKinds || builtinMeta.enabledKinds.has(kind)
  );
}

function effectiveDialect(
  policy: ExtensionInstallPolicy,
  builtinMeta: BuiltinAssetMetadata | undefined,
): string | null {
  if (!policy.renderDialectSections) return null;
  return builtinMeta?.dialect ?? getStorage().capabilities.dbQueryDialect;
}

function hasTimezonePlaceholder(spec: ScheduleSpec): boolean {
  return (spec.requiredParams ?? []).some((param) => spec.timezone.includes(`{{${param}}}`));
}

/**
 * `runsAsExtension`: the version runs as its extension once active (principal mode). Then a
 * workflow may not run an inline `script` node (src/workflows/extension-inline-script.ts) unless
 * the trusted policy permits it.
 */
export async function preflightAssets(
  manifest: ExtensionManifest,
  files: Record<string, string>,
  opts: PreflightAssetOptions = { runsAsExtension: true },
): Promise<PreflightResult> {
  const policy = opts.policy ?? defaultPolicy;
  const builtinMeta = policy.name === "builtin" ? opts.builtinMeta : undefined;
  const dialect = effectiveDialect(policy, builtinMeta);
  const diagnostics: string[] = [];
  const prefix = `${manifest.name}-`;

  const scripts: ScriptPlan[] = [];
  const enabledScripts = kindEnabled(policy, builtinMeta, "script")
    ? (manifest.assets.scripts ?? [])
    : [];
  const installedScripts = new Map(
    (opts.unchangedExtensionId ? await listAssetRows(opts.unchangedExtensionId) : [])
      .filter((row) => row.kind === "script")
      .map((row) => [row.name, row]),
  );
  for (const script of enabledScripts) {
    const source = files[script.file];
    if (source === undefined) {
      diagnostics.push(`script ${script.name}: file "${script.file}" is missing from the bundle`);
      continue;
    }
    const checkedInCi = ciCheckedScript(script.name, source);
    const imports = checkedInCi ? { ok: true as const } : validateScriptImports(source);
    if (!imports.ok) {
      diagnostics.push(`script ${script.name}: ${imports.diagnostic}`);
      continue;
    }
    const checked =
      checkedInCi ?? (await scriptCheckedAtInstall(installedScripts.get(script.name), source));
    const typecheck = checked ? { ok: true as const } : await typecheckScript(source);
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
      argsJsonSchema: checked ? checked.argsJsonSchema : await extractArgsJsonSchema(source),
      fsMode: "none",
    };
    scripts.push({ kind: "script", name: script.name, ...spec, hash: scriptHash(spec) });
  }

  const workflows: WorkflowPlan[] = [];
  const workflowNames = new Set<string>();
  const workflowsEnabled = kindEnabled(policy, builtinMeta, "workflow");
  const schedulesEnabled = kindEnabled(policy, builtinMeta, "schedule");
  const workflowEntries =
    workflowsEnabled || schedulesEnabled ? (manifest.assets.workflows ?? []) : [];
  for (const asset of workflowEntries) {
    const text = files[asset.file];
    if (text === undefined) {
      if (workflowsEnabled) {
        diagnostics.push(`workflow ${asset.file}: file is missing from the bundle`);
      }
      continue;
    }
    let parsed: ExtensionWorkflowFile;
    try {
      parsed = parseWorkflowText(asset.file, text, manifest.name, {
        requireNamePrefix: policy.requireNamePrefix,
      });
    } catch (error) {
      if (workflowsEnabled) diagnostics.push(errorText(error));
      continue;
    }
    if (!workflowsEnabled) {
      workflowNames.add(parsed.name);
      continue;
    }
    const validation = validateDefinition(parsed.definition, getExecutorRegistry());
    if (!validation.valid) {
      diagnostics.push(`workflow ${parsed.name}: ${validation.errors.join("; ")}`);
      continue;
    }
    // No `continue`: the workflow keeps its name for the schedule target check below.
    const inlineScripts =
      opts.runsAsExtension && !policy.allowInlineScriptNodes
        ? inlineScriptNodeIds(parsed.definition)
        : [];
    if (inlineScripts.length > 0) {
      diagnostics.push(inlineScriptDiagnostic(parsed.name, inlineScripts));
    }
    const spec = workflowSpecOf(parsed);
    workflowNames.add(parsed.name);
    workflows.push({ kind: "workflow", name: parsed.name, spec, hash: workflowHash(spec) });
  }

  const setupArgs = JSON.stringify(manifest.setup?.script?.args ?? {});
  if (scrubSecrets(setupArgs) !== setupArgs) {
    diagnostics.push("setup.script: args hold text that looks like a secret. Remove it.");
  }
  if (manifest.setup?.task !== undefined) {
    const { task } = manifest.setup;
    const prompt = files[task];
    if (!prompt?.trim()) {
      diagnostics.push(`setup.task: prompt "${task}" is empty or missing`);
    } else if (scrubSecrets(prompt) !== prompt) {
      diagnostics.push(
        `setup.task: prompt "${task}" holds text that looks like a secret. Remove it.`,
      );
    }
  }

  // After the workflows: a workflow target names a workflow file of this bundle.
  const schedules: SchedulePlan[] = [];
  for (const schedule of schedulesEnabled ? (manifest.assets.schedules ?? []) : []) {
    const target = scheduleTargetOf(schedule);
    if (target.type === "workflow" && !workflowNames.has(target.workflow)) {
      diagnostics.push(
        `schedule ${schedule.name}: workflow "${target.workflow}" is not a workflow of this bundle`,
      );
      continue;
    }
    if (
      schedule.taskType !== undefined &&
      RESERVED_TASK_TYPES.includes(schedule.taskType.toLowerCase())
    ) {
      diagnostics.push(
        `schedule ${schedule.name}: task type "${schedule.taskType}" is reserved for the swarm.`,
      );
      continue;
    }
    if (target.type === "task") {
      // The extension creates the task as itself: only a plain type, never one with a meaning.
      if (
        schedule.taskType !== undefined &&
        !policy.allowBuiltinScheduleMetadata &&
        !EXTENSION_TASK_TYPES.includes(schedule.taskType)
      ) {
        diagnostics.push(
          `schedule ${schedule.name}: task type "${schedule.taskType}" is not one that an extension may declare. Use one of ${EXTENSION_TASK_TYPES.join(", ")}.`,
        );
        continue;
      }
      const rawPrompt = files[target.task];
      const prompt =
        rawPrompt === undefined
          ? undefined
          : dialect
            ? renderDialectSections(rawPrompt, dialect)
            : rawPrompt;
      if (prompt === undefined || prompt.trim().length === 0) {
        diagnostics.push(
          `schedule ${schedule.name}: task prompt "${target.task}" is empty or missing`,
        );
        continue;
      }
      // The swarm stores a prompt with its secrets masked. A prompt that changes there would
      // never match the package again, so it is refused here.
      if (scrubSecrets(prompt) !== prompt) {
        diagnostics.push(
          `schedule ${schedule.name}: task prompt "${target.task}" holds text that looks like a secret. Remove it and use a placeholder.`,
        );
        continue;
      }
    }
    const spec = scheduleSpecOf(schedule, files, dialect);
    // Disabled built-in schedules can await a required timezone placeholder. Validate cron
    // in UTC until setup supplies a real zone, keeping the placeholder in the stored spec.
    const timing =
      policy.allowDisabledTimezonePlaceholder && hasTimezonePlaceholder(spec)
        ? timingOf({ ...spec, timezone: "UTC" })
        : timingOf(spec);
    try {
      calculateNextRun(timing);
    } catch (error) {
      diagnostics.push(`schedule ${schedule.name}: ${errorText(error)}`);
      continue;
    }
    schedules.push({
      kind: "schedule",
      name: schedule.name,
      spec,
      hash: scheduleHash(spec),
      ...(policy.allowBuiltinScheduleMetadata && target.type !== "task" && schedule.taskType
        ? { initialTaskType: schedule.taskType }
        : {}),
    });
  }

  const skills: SkillPlan[] = [];
  for (const dir of kindEnabled(policy, builtinMeta, "skill") ? skillDirs(manifest) : []) {
    const rawContent = files[`${dir}/SKILL.md`];
    if (rawContent === undefined) {
      diagnostics.push(`skill ${dir}: SKILL.md is missing from the bundle`);
      continue;
    }
    const content = dialect ? renderDialectSections(rawContent, dialect) : rawContent;
    let parsed: ParsedSkill;
    try {
      parsed = parseSkillContent(content);
    } catch (error) {
      diagnostics.push(`skill ${dir}: ${errorText(error)}`);
      continue;
    }
    if (policy.requireNamePrefix && !parsed.name.startsWith(prefix)) {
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
    const skillMeta =
      policy.skillScope === "swarm" ? builtinMeta?.skills?.[parsed.name] : undefined;
    const spec = skillSpecOf(
      content,
      parsed,
      skillFiles.length > 0,
      policy.skillScope === "swarm"
        ? {
            scope: "swarm",
            systemDefault: skillMeta?.systemDefault ?? false,
            userInvocable: skillMeta?.userInvocable ?? parsed.userInvocable !== false,
          }
        : undefined,
    );
    skills.push({
      kind: "skill",
      name: parsed.name,
      spec,
      files: skillFiles,
      hash: skillHash(spec, skillFiles),
    });
  }

  const agentProfiles: AgentProfilePlan[] = [];
  const enabledProfiles = kindEnabled(policy, builtinMeta, "agent-profile")
    ? (manifest.assets.agentProfiles ?? [])
    : [];
  for (const { name, dir } of enabledProfiles) {
    try {
      const { payload } = parseAgentProfile(dir, files);
      const spec: AgentProfileSpec = { name, description: payload.description, payload };
      agentProfiles.push({ kind: "agent-profile", name, spec, hash: agentProfileHash(spec) });
    } catch (error) {
      diagnostics.push(`agent-profile ${name}: ${errorText(error)}`);
    }
  }

  const pages: PagePlan[] = [];
  const pageAssets = kindEnabled(policy, builtinMeta, "page") ? (manifest.assets.pages ?? []) : [];
  for (const page of pageAssets) {
    const body = files[page.file];
    // The manifest schema refuses every other file type.
    const contentType = pageContentTypeOf(page.file);
    if (!body?.trim() || !contentType) {
      diagnostics.push(`page ${page.name}: file "${page.file}" is empty or missing`);
      continue;
    }
    const theme = readThemeFields({ theme: page.theme });
    if ("error" in theme) {
      diagnostics.push(`page ${page.name}: ${theme.error}`);
      continue;
    }
    const spec: PageSpec = {
      name: page.name,
      title: page.title,
      description: page.description ?? null,
      contentType,
      body,
      theme: page.theme ?? null,
    };
    pages.push({ kind: "page", name: page.name, spec, hash: pageHash(spec) });
  }

  const apps: AppPlan[] = [];
  for (const asset of kindEnabled(policy, builtinMeta, "app") ? (manifest.assets.apps ?? []) : []) {
    const text = files[asset.file];
    if (text === undefined) {
      diagnostics.push(`app ${asset.file}: file is missing from the bundle`);
      continue;
    }
    try {
      apps.push(planApp(asset.file, text, prefix, manifest.assets, policy.requireNamePrefix));
    } catch (error) {
      diagnostics.push(`app ${asset.file}: ${errorText(error)}`);
    }
  }

  const seen = new Set<string>();
  for (const item of [...workflows, ...skills, ...apps]) {
    const key = `${item.kind}:${item.name}`;
    if (seen.has(key)) diagnostics.push(`duplicate ${item.kind} name "${item.name}"`);
    seen.add(key);
  }

  return diagnostics.length > 0
    ? { ok: false, diagnostics }
    : { ok: true, plan: { scripts, schedules, workflows, skills, agentProfiles, pages, apps } };
}

/**
 * The spec a schedule entry declares. A field the entry does not declare stays absent, so an
 * entry in the shape from before targets, placeholders and requires hashes as it did.
 */
function scheduleSpecOf(
  schedule: ExtensionScheduleAsset,
  files: Record<string, string>,
  dialect: string | null = null,
): ScheduleSpec {
  const target = scheduleTargetOf(schedule);
  const declared = {
    ...(nonEmpty(schedule.placeholders) ? { requiredParams: nonEmpty(schedule.placeholders) } : {}),
    ...(nonEmpty(schedule.requires) ? { requires: nonEmpty(schedule.requires) } : {}),
  };
  const common = {
    name: schedule.name,
    description: schedule.description || null,
    workflowId: null,
    cronExpression: schedule.cronExpression ?? null,
    intervalMs: schedule.intervalMs ?? null,
    timezone: schedule.timezone ?? "UTC",
  };
  if (target.type === "workflow") {
    return {
      ...common,
      targetType: "workflow",
      taskTemplate: null,
      scriptName: "",
      scriptArgs: {},
      workflowName: target.workflow,
      ...(nonEmpty(schedule.tags) ? { tags: nonEmpty(schedule.tags) } : {}),
      ...declared,
    };
  }
  if (target.type === "task") {
    const rawPrompt = files[target.task] ?? "";
    return {
      ...common,
      targetType: "agent-task",
      taskTemplate: dialect ? renderDialectSections(rawPrompt, dialect) : rawPrompt,
      scriptName: "",
      scriptArgs: {},
      ...(schedule.taskType ? { taskType: schedule.taskType } : {}),
      ...(nonEmpty(schedule.tags) ? { tags: nonEmpty(schedule.tags) } : {}),
      ...declared,
      ...(schedule.modelTier ? { modelTier: schedule.modelTier } : {}),
    };
  }
  return {
    ...common,
    targetType: "script",
    taskTemplate: null,
    scriptName: target.script,
    scriptArgs: schedule.args ?? {},
    ...(nonEmpty(schedule.tags) ? { tags: nonEmpty(schedule.tags) } : {}),
    ...declared,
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
    ...(nonEmpty(parsed.placeholders) ? { requiredParams: nonEmpty(parsed.placeholders) } : {}),
    ...(nonEmpty(parsed.requires) ? { requires: nonEmpty(parsed.requires) } : {}),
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
  source: ExtensionSource = "legacy",
  dialectOverride?: string,
): VersionItem[] {
  const items: VersionItem[] = [];
  if (!snapshot) return items;
  try {
    const policy = policyForSource(source);
    const dialect = policy.renderDialectSections
      ? (dialectOverride ?? getStorage().capabilities.dbQueryDialect)
      : null;
    const manifest = parseStoredExtensionManifest(source, JSON.parse(snapshot.manifestJson));
    const files = JSON.parse(snapshot.filesJson) as Record<string, string>;
    for (const schedule of manifest.assets.schedules ?? []) {
      const spec = scheduleSpecOf(schedule, files, dialect);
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
        const spec = workflowSpecOf(
          parseWorkflowText(asset.file, text, manifest.name, {
            requireNamePrefix: policy.requireNamePrefix,
          }),
        );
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
const CREATED_SETTINGS: Settings = { params: {}, priority: 50, tags: [], authMode: "authed" };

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
  record: ScheduledTask | Workflow | ScriptRecord | Page,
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
  /** Scripts only: filesystem mode checked independently when adopting by hash. */
  fsMode?: ScriptRecord["fsMode"];
  /** Scripts only: scratch flag checked independently when adopting by hash. */
  isScratch?: boolean;
  /** Every setting of the kind (`settingFields`). */
  settings: Settings;
  /** Null for scripts, which have no enabled state. */
  enabled: boolean | null;
  /** Schedules only: the live target, so an update knows when the package changes it. */
  targetType?: ScheduledTask["targetType"];
  /** Schedules and workflows: what the live package content needs an operator to set up. */
  setup?: Setup;
};
type Setup = Pick<ScheduleSpec, "requiredParams" | "requires">;
type Actor = string | null;

type Adapter<P extends Plan> = {
  /**
   * The live row with this name, whoever owns it. `trackedId` is the asset ID of the tracking
   * row, when there is one: apps and skills resolve it first.
   */
  find(name: string, trackedId?: string, policy?: ExtensionInstallPolicy): Promise<Live | null>;
  /**
   * `agentId`: the `ext:` agent of a legacy installation; null in principal mode.
   * `extensionId`: the installation that writes it (an app binds its scripts through it).
   */
  create(
    plan: P,
    agentId: string | null,
    actor: Actor,
    extensionId: string,
    policy?: ExtensionInstallPolicy,
  ): Promise<string>;
  /** Write the new package content and the merged settings that change. */
  update(
    plan: P,
    live: Live,
    settings: Settings,
    agentId: string | null,
    actor: Actor,
    extensionId: string,
    policy?: ExtensionInstallPolicy,
  ): Promise<void>;
  remove(row: ExtensionAssetRow): Promise<void>;
  /**
   * Apps and pages: the asset holds user data (rows, stored values, user config, favorites):
   * removing it releases it.
   */
  holdsUserData?(row: ExtensionAssetRow): Promise<boolean>;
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
      fsMode: script.fsMode,
      isScratch: script.isScratch,
      settings,
      enabled: null,
    };
  },
  async create(plan, agentId, actor, _extensionId, policy) {
    return await writeScript(plan, agentId, actor, policy);
  },
  async update(plan, _live, _settings, agentId, actor, _extensionId, policy) {
    // upsertScriptByName keeps the original creator and records agentId on the new version.
    // The package declares no script setting, so the merge never changes one.
    await writeScript(plan, agentId, actor, policy);
  },
  async remove(row) {
    await deleteScript({ name: row.name, scope: "global" });
  },
};

async function writeScript(
  plan: ScriptPlan,
  agentId: string | null,
  actor: Actor,
  policy: ExtensionInstallPolicy = defaultPolicy,
) {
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
  // Embedding calls out to a provider; never inside the write lock. Built-ins skip inline
  // embedding and rely on the post-listen backfill path.
  const script = result.script;
  if (policy.scriptEmbeddingMode === "after-commit") {
    getStorage().afterCommit(async () => {
      await embedScript(script);
    });
  }
  return script.id;
}

/**
 * The columns of the schedule's target. A target change also clears the columns of the old
 * target. A script target keeps its task type: it is not its package content. Tags are an
 * operator setting: the settings merge writes them.
 */
function scheduleTargetColumns(
  spec: ScheduleSpec,
  retarget: boolean,
): Partial<UpdateScheduledTaskData> {
  const others = retarget
    ? {
        taskTemplate: null,
        workflowId: null,
        scriptName: null,
        scriptArgs: {},
        taskType: null,
      }
    : {};
  switch (spec.targetType) {
    case "workflow":
      return { ...others, targetType: "workflow", workflowId: spec.workflowId };
    case "agent-task":
      return {
        ...others,
        targetType: "agent-task",
        taskTemplate: spec.taskTemplate,
        taskType: spec.taskType ?? null,
      };
    default:
      return {
        ...others,
        ...(retarget ? { targetType: "script" as const } : {}),
        scriptName: spec.scriptName,
        scriptArgs: spec.scriptArgs,
      };
  }
}

const scheduleAdapter: Adapter<SchedulePlan> = {
  async find(name) {
    const schedule = await getScheduledTaskByName(name);
    if (!schedule) return null;
    const spec = await liveScheduleSpec(schedule);
    return {
      id: schedule.id,
      hash: scheduleHash(spec),
      legacyHash: hashOf(spec),
      settings: liveSettings("schedule", schedule, spec),
      enabled: schedule.enabled,
      targetType: schedule.targetType,
      setup: spec,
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
      ...(plan.spec.targetType === "script"
        ? { scriptName: plan.spec.scriptName, scriptArgs: plan.spec.scriptArgs }
        : {}),
      ...(plan.spec.targetType === "workflow"
        ? { workflowId: plan.spec.workflowId ?? undefined }
        : {}),
      ...(plan.spec.targetType === "agent-task"
        ? {
            taskTemplate: plan.spec.taskTemplate ?? undefined,
            taskType: plan.spec.taskType,
            tags: plan.spec.tags,
            modelTier: plan.spec.modelTier as ModelTier | undefined,
          }
        : {
            ...(plan.initialTaskType ? { taskType: plan.initialTaskType } : {}),
            ...(plan.spec.tags ? { tags: plan.spec.tags } : {}),
          }),
      requiredParams: plan.spec.requiredParams,
      requires: plan.spec.requires as AutomationIntegrationId[] | undefined,
      enabled: false,
      nextRunAt: undefined,
      createdByAgentId: agentId ?? undefined,
      createdBy: actor ?? undefined,
    });
    return schedule.id;
  },
  async update(plan, live, settings, agentId, actor, _extensionId, policy) {
    const spec = plan.spec;
    const timing = { ...live.settings, ...settings } as Parameters<typeof timingOf>[0];
    const retimed = TIMING_FIELDS.some((field) => Object.hasOwn(settings, field));
    // A time zone can be a parameter. The scheduler reads its value at each fire, so the next run
    // needs it too. Without a value there is no next run: turn the schedule off, where an operator
    // sees it, rather than leave it on and never due.
    const params = settings.params ?? live.settings.params ?? {};
    const timed = renderScheduledTaskParams({ ...timingOf(timing), params } as ScheduledTask);
    const timezonePending =
      policy?.allowDisabledTimezonePlaceholder === true &&
      hasTimezonePlaceholder({ ...spec, timezone: timed.timezone });
    await updateScheduledTask(live.id, {
      description: spec.description ?? "",
      ...scheduleTargetColumns(spec, live.targetType !== spec.targetType),
      requiredParams: spec.requiredParams ?? [],
      requires: (spec.requires ?? []) as AutomationIntegrationId[],
      ...(settings as Partial<UpdateScheduledTaskData>),
      // Same rule as PUT /api/schedules: new timing on an enabled schedule moves its next run.
      ...(live.enabled && retimed
        ? timezonePending
          ? { enabled: false, nextRunAt: null }
          : { nextRunAt: calculateNextRun(timed) }
        : {}),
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
      setup: spec,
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
      requiredParams: plan.spec.requiredParams,
      requires: plan.spec.requires as AutomationIntegrationId[] | undefined,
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
      requiredParams: plan.spec.requiredParams ?? [],
      requires: (plan.spec.requires ?? []) as AutomationIntegrationId[],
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

async function findSkillByName(name: string, skillScope: ExtensionInstallPolicy["skillScope"]) {
  // External extension skills use global scope and must not shadow a same-named skill anywhere.
  // Built-in swarm skills match only ownerless swarm skills so personal agent skills do not collide.
  const id =
    skillScope === "swarm"
      ? await getStorage().repos.skills.findOwnerlessSkillId(name, "swarm")
      : await getStorage().repos.skills.findOldestSkillIdByName(name);
  return id ? await getSkillById(id) : null;
}

const skillAdapter: Adapter<SkillPlan> = {
  async find(name, trackedId, policy = defaultPolicy) {
    const tracked = trackedId ? await getSkillById(trackedId) : null;
    const skill = tracked?.name === name ? tracked : await findSkillByName(name, policy.skillScope);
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
    const ownerless = spec.scope === "swarm";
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
      // Principal mode and built-in swarm skills have no owner.
      ownerAgentId: ownerless ? undefined : (agentId ?? undefined),
      isEnabled: false,
      createdByAgentId: ownerless ? undefined : (agentId ?? undefined),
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

/** A page as a spec. An update writes "" for a missing description: hash it as missing. */
export function livePageSpec(page: Page): PageSpec {
  return {
    name: page.slug,
    title: page.title,
    description: page.description || null,
    contentType: page.contentType as PageSpec["contentType"],
    body: page.body,
    theme: page.theme,
  };
}

/**
 * A page has no enabled flag. While an extension manages it, the lock in
 * src/be/resources/pages.ts refuses every write but its operator settings, and the page proxy
 * limits what its code may call (src/http/page-proxy.ts).
 */
const pageAdapter: Adapter<PagePlan> = {
  async find(name, trackedId) {
    // The tracked page first. A slug is unique for one owner only, so any other page with the
    // slug decides only an untracked name: `/pages/<slug>` could not tell the two apart.
    const tracked = trackedId ? await getPage(trackedId) : null;
    const page = tracked?.slug === name ? tracked : await getLatestPageBySlug(name);
    if (!page) return null;
    const hash = pageHash(livePageSpec(page));
    return {
      id: page.id,
      hash,
      legacyHash: hash,
      settings: liveSettings("page", page),
      enabled: null,
    };
  },
  async create(plan, agentId, _actor, extensionId) {
    return await createManagedPage(plan.spec, agentId ?? (await packagePageOwner(extensionId)));
  },
  async update(plan, live, _settings, agentId) {
    // The package declares no page setting, so the merge never changes one.
    await updateManagedPage(live.id, plan.spec, agentId);
  },
  async remove(row) {
    await deleteManagedPage(row.assetId);
  },
  async holdsUserData(row) {
    return await managedPageHoldsUserData(row.assetId);
  },
};

async function packagePageOwner(extensionId: string): Promise<string> {
  const extension = await getStorage().repos.extensions.findById(extensionId);
  if (!extension) throw new Error(`Extension ${extensionId} not found`);
  return extensionPageOwner(extension.name);
}

/**
 * Track a page again that this extension released: a version dropped it, or an uninstall kept it
 * for its user data. A rollback or a reinstall that ships the same content then keeps the stored
 * values. Without this the slug stays taken, because no route renames a page. Edited content is
 * a collision, as for every kind. So is the page of an extension with another name: extension
 * `foo` may name a page `foo-bar-board`, and must not get the stored values of extension `foo-bar`.
 */
async function readoptReleasedPage(
  plan: PagePlan,
  extensionId: string,
  actor: Actor,
): Promise<void> {
  const page = await getLatestPageBySlug(plan.name);
  if (!page || page.agentId !== (await packagePageOwner(extensionId))) return;
  if (pageHash(livePageSpec(page)) !== plan.hash) return;
  if (await getStorage().repos.extensions.findAssetOwner("page", page.id, page.slug)) return;
  await upsertAssetRow({
    extensionId,
    kind: "page",
    name: plan.name,
    assetId: page.id,
    seededHash: plan.hash,
    state: "managed",
    enabledBefore: null,
    actor,
  });
}

/**
 * The definition with each bundle script ID bound to the script that this extension manages
 * under the package name, and each `page:<name>` bound to the page that it installed. Throws when
 * the package script is not installed or was detached. A detached page still binds: the app only
 * shows it.
 */
async function appInput(plan: AppPlan, extensionId: string): Promise<ManagedAppInput> {
  const rows = await listAssetRows(extensionId);
  const tracked = rows.filter((row) => row.kind === "script");
  const ids: Record<string, string> = {};
  const missing: string[] = [];
  for (const [bundleId, name] of Object.entries(plan.scripts)) {
    const row = tracked.find((candidate) => candidate.name === name);
    // A detached script is the user's now: the package never binds its app to it.
    if (row?.state === "replaced") {
      missing.push(
        `app "${plan.name}": the package script "${name}" is detached from the extension, so the app cannot use it. Remove the reference, or install a version whose script has another name`,
      );
      continue;
    }
    const script = row ? await getScriptById(row.assetId) : null;
    if (script?.name === name) ids[bundleId] = script.id;
    else missing.push(`app "${plan.name}": the package script "${name}" is not installed`);
  }
  const pageIds = new Map(
    rows.filter((row) => row.kind === "page").map((row) => [`${PAGE_REF}${row.name}`, row.assetId]),
  );
  for (const ref of pageRefsOf(plan.definition)) {
    if (ref.startsWith(PAGE_REF) && !pageIds.has(ref)) {
      missing.push(
        `app "${plan.name}": the package page "${ref.slice(PAGE_REF.length)}" is not installed`,
      );
    }
  }
  if (missing.length > 0) throw new ExtensionAssetConflictError(missing);
  return {
    name: plan.spec.name,
    description: plan.spec.description,
    definition: mapPageRefs(
      mapScriptRefs(plan.definition, (id) => ids[id] ?? id),
      (id) => pageIds.get(id) ?? id,
    ),
  };
}

/**
 * A principal-mode installation (no `ext:` agent) refuses an app whose sync source names a
 * connection. Its sources run the package script as the extension (`appScriptBinding`), and an
 * extension holds no script connection. A legacy installation's sources run as its `ext:` agent.
 */
function refuseScriptSources(plan: AppPlan, agentId: string | null): void {
  if (agentId !== null) return;
  const models = (plan.definition.models ?? {}) as Record<string, { sources?: object }>;
  const sources = Object.entries(models).flatMap(([model, def]) =>
    Object.entries(def?.sources ?? {})
      .filter(([, source]) => (source as { connection?: unknown })?.connection !== undefined)
      .map(([source]) => `models.${model}.sources.${source}`),
  );
  if (sources.length === 0) return;
  throw new ExtensionAssetConflictError(
    sources.map(
      (path) =>
        `app "${plan.name}": ${path}: ${EXTENSION_SCRIPT_NOT_RUNNABLE}: a sync source of a principal-mode extension runs its package script as the extension, which holds no script connection. Remove "connection"`,
    ),
  );
}

/** The written app ID. A refused definition or migration rolls the install back. */
function appWritten(plan: AppPlan, written: ManagedAppWrite): string {
  if (written.ok) return written.appId;
  throw new ExtensionAssetConflictError(
    written.issues.map((issue) => `app "${plan.name}": ${issue.path}: ${issue.message}`),
  );
}

/**
 * An app has no enabled flag and no setting. While an extension manages it, the lock in
 * src/be/resources/apps.ts refuses every definition write, and a detach makes it the user's.
 */
const appAdapter: Adapter<AppPlan> = {
  async find(name, trackedId) {
    // The tracked app while it keeps the name. App names are not unique, so the oldest app with
    // the name decides only an untracked name (a first install, a collision).
    const tracked = trackedId ? await getApp(trackedId) : null;
    const id =
      tracked?.name === name
        ? tracked.id
        : await getStorage().repos.pages.findOldestAppIdByName(name);
    const app = tracked?.id === id ? tracked : id ? await getApp(id) : null;
    if (!app) return null;
    const hash = appHash(await liveAppSpec(app));
    return { id: app.id, hash, legacyHash: hash, settings: {}, enabled: null };
  },
  async create(plan, agentId, _actor, extensionId) {
    refuseScriptSources(plan, agentId);
    return appWritten(plan, await createManagedApp(await appInput(plan, extensionId), agentId));
  },
  async update(plan, live, _settings, agentId, _actor, extensionId) {
    refuseScriptSources(plan, agentId);
    const input = await appInput(plan, extensionId);
    appWritten(plan, await updateManagedApp(live.id, input, agentId));
  },
  async remove(row) {
    await deleteManagedApp(row.assetId);
  },
  async holdsUserData(row) {
    return await managedAppHoldsUserData(row.assetId);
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
  page: pageAdapter,
  app: appAdapter,
};

function adapterFor(kind: ExtensionAssetKind): Adapter<Plan> {
  return ADAPTERS[kind] as Adapter<Plan>;
}

/**
 * Scripts first (schedules, swarm-script nodes and app actions call them), workflows before the
 * schedules that target them, then skills, profiles, pages, and the apps that show those pages.
 * Removal runs in the reverse order.
 */
const KIND_ORDER: ExtensionAssetKind[] = [
  "script",
  "workflow",
  "schedule",
  "skill",
  "agent-profile",
  "page",
  "app",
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

/**
 * Track an asset that the seeders wrote, with no change to it (`builtin-adopt.ts`). `managed`: its
 * live content becomes the baseline, so the next update sees no edit. `replaced`: it stays the
 * user's. With no live asset, a `replaced` row only reserves the name: no install creates it.
 * `enabledBefore` stays null, so an enable of the extension leaves the live on/off state.
 */
export async function trackSeededAsset(
  extensionId: string,
  { kind, name, id }: AssetRef & { id: string | null },
  state: ExtensionAssetState,
): Promise<void> {
  const live = id ? await adapterFor(kind).find(name, id, builtinPolicy) : null;
  if (live?.id !== (id ?? undefined)) throw new Error(`${kind} "${name}" changed its ID`);
  await upsertAssetRow({
    extensionId,
    kind,
    name,
    assetId: live?.id ?? crypto.randomUUID(),
    seededHash: live?.hash ?? "",
    state,
    enabledBefore: null,
    actor: null,
  });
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
 * Scripts and skills have no run identity of their own, so nothing changes for them. A page
 * changes owner only in an explicit detach (`takeOverPage`): its owner decides what its code may
 * call. Call it in the transaction that ends the management.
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
/**
 * The `orderHash` of each app in the stored version `version`, by app name: the package content
 * with its key order. A version that only reorders pages or columns has the same `appHash`
 * (sorted keys, the only hash that matches content read back from `jsonb`), so the upgrade
 * compares this package with that one to see the change. Unreadable files yield no entry.
 */
function previousAppOrders(
  extensionId: string,
  version: number | null,
): (name: string) => Promise<string | undefined> {
  let orders: Promise<Map<string, string>> | undefined;
  const load = async () => {
    const found = new Map<string, string>();
    const snapshot =
      version === null
        ? null
        : await getStorage().repos.extensions.getVersion(extensionId, version);
    if (!snapshot) return found;
    try {
      const extension = await getStorage().repos.extensions.findById(extensionId);
      const source = extension?.source ?? "legacy";
      const manifest = parseStoredExtensionManifest(source, JSON.parse(snapshot.manifestJson));
      const requireNamePrefix = policyForSource(source).requireNamePrefix;
      const files = JSON.parse(snapshot.filesJson) as Record<string, string>;
      for (const asset of manifest.assets.apps ?? []) {
        const text = files[asset.file];
        if (text === undefined) continue;
        try {
          const plan = planApp(
            asset.file,
            text,
            `${manifest.name}-`,
            manifest.assets,
            requireNamePrefix,
          );
          found.set(plan.name, plan.orderHash);
        } catch {
          // An unreadable app file yields no entry.
        }
      }
    } catch {
      // An unreadable snapshot yields no entry.
    }
    return found;
  };
  return async (name) => {
    orders ??= load();
    return (await orders).get(name);
  };
}

export function baselineFinder(
  extensionId: string,
  preferred: number | null,
  dialectOverride?: string,
): (row: ExtensionAssetRow) => Promise<VersionItem | undefined> {
  const { extensions } = getStorage().repos;
  let source: ExtensionSource | undefined;
  let preferredItems: VersionItem[] | undefined;
  let allItems: VersionItem[] | undefined;
  return async (row) => {
    if (row.kind !== "schedule" && row.kind !== "workflow") return undefined;
    source ??= (await extensions.findById(extensionId))?.source ?? "legacy";
    const wrote = (item: VersionItem) =>
      item.kind === row.kind &&
      item.name === row.name &&
      (item.hash === row.seededHash || item.legacyHash === row.seededHash);
    preferredItems ??=
      preferred === null
        ? []
        : versionItems(
            await extensions.getVersion(extensionId, preferred),
            source,
            dialectOverride,
          );
    const found = preferredItems.find(wrote);
    if (found) return found;
    allItems ??= (await extensions.listVersions(extensionId)).flatMap((v) =>
      versionItems(v, source, dialectOverride),
    );
    return allItems.find(wrote);
  };
}

/**
 * True when the stored version `snapshot` ships the content of `live` under the row's name. It
 * reads the snapshot, not the row's `seededHash`: a row can still hold the content of an older
 * version. False for an unreadable snapshot and for a kind that runs nothing.
 */
export function versionShips(
  snapshot: { manifestJson: string; filesJson: string } | null,
  source: ExtensionSource,
  row: Pick<ExtensionAssetRow, "kind" | "name">,
  live: Live,
): boolean {
  if (!snapshot) return false;
  if (row.kind !== "script") {
    return versionItems(snapshot, source).some(
      (item) => item.kind === row.kind && item.name === row.name && item.hash === live.hash,
    );
  }
  try {
    const manifest = parseStoredExtensionManifest(source, JSON.parse(snapshot.manifestJson));
    const files = JSON.parse(snapshot.filesJson) as Record<string, string>;
    const file = manifest.assets.scripts?.find((script) => script.name === row.name)?.file;
    const text = file === undefined ? undefined : files[file];
    return text !== undefined && computeContentHash(text) === live.contentHash;
  } catch {
    return false;
  }
}

/** The live asset under the row's name, only while it is still the tracked asset ID. */
export async function trackedAssetLive(row: ExtensionAssetRow): Promise<Live | null> {
  const live = await adapterFor(row.kind).find(row.name, row.assetId);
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
  page: async (id) => {
    const page = await getPage(id);
    return page && { id: page.id, name: page.slug };
  },
  app: (id) => getStorage().repos.pages.findApp(id),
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

/** The app locks that a lifecycle call holds: app ID to the models it locked. */
export type AppLockSet = ReadonlyMap<string, ReadonlySet<string>>;

/** Raised inside the transaction: the extension's apps changed after their locks were taken. */
export class ExtensionAppLocksChangedError extends Error {
  readonly status = 409;
  constructor() {
    super(
      "The apps of this extension changed while the request waited for their locks (another install, upgrade or uninstall ran). Nothing changed: try again.",
    );
    this.name = "ExtensionAppLocksChangedError";
  }
}

/** The managed apps of the extension and the models of each: the stored ones and the plan's. */
async function appLockNeeds(
  extensionId: string | null | undefined,
  plan: AssetPlan | null,
): Promise<Map<string, Set<string>>> {
  const rows = extensionId
    ? (await listAssetRows(extensionId)).filter(
        (row) => row.kind === "app" && row.state === "managed",
      )
    : [];
  const modelsOf = (definition: unknown) =>
    Object.keys(((definition as { models?: unknown } | null)?.models ?? {}) as object);
  const needs = new Map<string, Set<string>>();
  for (const row of rows) {
    needs.set(
      row.assetId,
      new Set([
        ...modelsOf((await getApp(row.assetId))?.definition),
        ...modelsOf(plan?.apps.find((app) => app.name === row.name)?.definition),
      ]),
    );
  }
  return needs;
}

/**
 * Throws ExtensionAppLocksChangedError when `locked` does not cover every managed app of the
 * extension and each of its models. Call it inside the transaction, before any app write.
 */
export async function assertAppLocksCover(
  extensionId: string | null | undefined,
  plan: AssetPlan | null,
  locked: AppLockSet,
): Promise<void> {
  for (const [appId, models] of await appLockNeeds(extensionId, plan)) {
    const held = locked.get(appId);
    if (!held || [...models].some((model) => !held.has(model))) {
      throw new ExtensionAppLocksChangedError();
    }
  }
}

/**
 * Run `run` while holding the definition and model locks of every app that the extension
 * manages (`withAppLocks`), in app ID order. Call it before the transaction that reconciles or
 * removes the extension's assets opens: an app write takes its locks before the transaction,
 * never inside it. The models are those of the stored definition and of the app in `plan`.
 * The set is read before the locks, so `run` gets `assertLocked`: call it first inside the
 * transaction, with the extension ID it reads there. It throws ExtensionAppLocksChangedError
 * (409) when another lifecycle call changed the managed apps in between. An extension that
 * manages no app takes no lock.
 */
export async function withTrackedAppLocks<T>(
  extensionId: string | null | undefined,
  plan: AssetPlan | null,
  run: (assertLocked: (extensionId: string | null | undefined) => Promise<void>) => Promise<T>,
): Promise<T> {
  const needs = await appLockNeeds(extensionId, plan);
  const assertLocked = (id: string | null | undefined) => assertAppLocksCover(id, plan, needs);
  const locks = [...needs].sort(([a], [b]) => a.localeCompare(b));
  const acquire = (index: number): Promise<T> =>
    index >= locks.length
      ? run(assertLocked)
      : withAppLocks(locks[index]![0], locks[index]![1], () => acquire(index + 1));
  return await acquire(0);
}

// ─── Reconcile (inside the caller's transaction) ────────────────────────────

function matchesAdoptHash(
  item: Plan,
  live: Live,
  builtinMeta: BuiltinAssetMetadata | undefined,
): boolean {
  if (item.kind !== "script" || !live.contentHash) return false;
  const hashes = builtinMeta?.scripts?.[item.name]?.adoptHashes;
  if (!hashes?.includes(live.contentHash)) return false;
  return live.fsMode === item.fsMode && live.isScratch === false;
}

function initialEnabledBefore(
  item: Plan,
  hasEnabled: boolean,
  policy: ExtensionInstallPolicy,
  builtinMeta: BuiltinAssetMetadata | undefined,
): number | null {
  if (!hasEnabled) return null;
  if (policy.initialAutomationEnablement === "four-gates") {
    if (item.kind === "skill") return 1;
    if (item.kind === "workflow" || item.kind === "schedule") {
      const meta =
        item.kind === "workflow"
          ? builtinMeta?.workflows?.[item.name]
          : builtinMeta?.schedules?.[item.name];
      const eligible = resolveSeededEnabled({
        requires: (item.spec.requires ?? []) as AutomationIntegrationId[],
        requiredParams: item.spec.requiredParams ?? [],
        autoEnableCandidate: meta?.autoEnableCandidate === true,
        templateRecommendsEnabled: meta?.templateRecommendsEnabled !== false,
      });
      return eligible ? 1 : null;
    }
  }
  return needsSetup(item) ? null : 1;
}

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
  policy?: ExtensionInstallPolicy;
  builtinMeta?: BuiltinAssetMetadata;
}): Promise<ReconcileResult> {
  const policy = args.policy ?? defaultPolicy;
  const builtinMeta = policy.name === "builtin" ? args.builtinMeta : undefined;
  const actor = args.actor ?? null;
  const takeOver = (row: ExtensionAssetRow) =>
    takeOverAsset(row.kind, row.assetId, args.actorAgentId);
  const baseOf = baselineFinder(
    args.extensionId,
    args.previousVersion ?? null,
    builtinMeta?.dialect,
  );
  const previousOrderOf = previousAppOrders(args.extensionId, args.previousVersion ?? null);
  const result: ReconcileResult = {
    created: [],
    updated: [],
    skipped: [],
    deleted: [],
    detached: [],
  };
  const enabled = (kind: ExtensionAssetKind) => kindEnabled(policy, builtinMeta, kind);
  for (const page of enabled("page") ? args.plan.pages : []) {
    await readoptReleasedPage(page, args.extensionId, actor);
  }
  // Omit disabled kinds from `tracked` so prior tracking stays intact without detaching or deleting.
  const rows = await listAssetRows(args.extensionId);
  const tracked = new Map(
    rows.filter((row) => enabled(row.kind)).map((row) => [`${row.kind}:${row.name}`, row]),
  );
  // A schedule whose target kind is off waits until the extension has the target.
  const waiting = new Set(
    args.plan.schedules.filter(({ spec }) => {
      if (spec.targetType === "agent-task") return false;
      const [kind, name] =
        spec.targetType === "workflow"
          ? (["workflow", spec.workflowName] as const)
          : (["script", spec.scriptName] as const);
      return !enabled(kind) && !rows.some((row) => row.kind === kind && row.name === name);
    }),
  );
  for (const { name } of waiting) tracked.delete(`schedule:${name}`);

  // In KIND_ORDER: a schedule finds the workflow it targets already written.
  const desired: Plan[] = [
    ...(enabled("script") ? args.plan.scripts : []),
    ...(enabled("workflow") ? args.plan.workflows : []),
    ...(enabled("schedule") ? args.plan.schedules.filter((item) => !waiting.has(item)) : []),
    ...(enabled("skill") ? args.plan.skills : []),
    ...(enabled("agent-profile") ? args.plan.agentProfiles : []),
    ...(enabled("page") ? args.plan.pages : []),
    ...(enabled("app") ? args.plan.apps : []),
  ];
  const conflicts: string[] = [];
  for (const item of desired) {
    const row = tracked.get(`${item.kind}:${item.name}`);
    // A replaced name is the user's: the package never writes it, so it cannot collide.
    if (row?.state === "replaced") continue;
    const live = await adapterFor(item.kind).find(item.name, row?.assetId, policy);
    // A tracked name whose live row has another id was deleted and recreated by
    // someone else: that row is not ours, same as an untracked name.
    if (live && (!row || live.id !== row.assetId)) {
      if (policy.onNewNameCollision === "preserve-as-replaced" && !neverUserChanged(item.kind)) {
        const owner = await managedOwner(item.kind, { id: live.id, name: item.name });
        if (owner && owner.extensionId !== args.extensionId) {
          conflicts.push(
            `${item.kind} "${item.name}" is already managed by extension "${owner.extensionName}"`,
          );
        }
        continue;
      }
      const taken = `${item.kind} "${item.name}" already exists and does not belong to this extension`;
      conflicts.push(
        item.kind === "page"
          ? `${taken}. A page keeps its slug, so delete page ${live.id} first`
          : taken,
      );
    } else if (
      live &&
      item.kind === "schedule" &&
      item.spec.targetType === "workflow" &&
      (await danglingWorkflowTarget(live.id))
    ) {
      conflicts.push(
        `schedule "${item.name}" targets a workflow ID that no longer exists. Delete or detach the schedule, then try again`,
      );
    }
  }
  if (conflicts.length > 0) throw new ExtensionAssetConflictError(conflicts);

  // A skipped asset is the user's and stays as it is. For a schedule, the removal at the end
  // still checks that its workflow target was not deleted.
  const skippedSchedules: string[] = [];
  const skip = (row: Pick<ExtensionAssetRow, "kind" | "name" | "assetId">) => {
    result.skipped.push({ kind: row.kind, name: row.name });
    if (row.kind === "schedule") skippedSchedules.push(row.assetId);
  };

  for (const item of desired) {
    const adapter = adapterFor(item.kind);
    const ref = { kind: item.kind, name: item.name };
    const row = tracked.get(`${item.kind}:${item.name}`);
    tracked.delete(`${item.kind}:${item.name}`);
    if (row?.state === "replaced") {
      skip(row);
      continue;
    }
    const live = await adapter.find(item.name, row?.assetId, policy);
    if (row && live && live.id === row.assetId) {
      const base = await baseOf(row);
      // An app also changes when only its package order changed (pages, columns): `appHash`
      // sorts keys, so compare the order with the package version that wrote it.
      const previousOrder = item.kind === "app" ? await previousOrderOf(item.name) : undefined;
      const contentChanged =
        live.hash !== item.hash ||
        (item.kind === "app" && previousOrder !== undefined && previousOrder !== item.orderHash);
      // A managed app cannot change: its lock refuses every definition write.
      if (
        contentChanged &&
        !neverUserChanged(item.kind) &&
        item.kind !== "app" &&
        !isPristine(row, live, base)
      ) {
        // A user edited the package content: keep it, now and on every later update.
        await markAssetReplaced(row, actor);
        await takeOver(row);
        skip(row);
        continue;
      }
      // Already this version's content (possibly a user's identical edit) is adopted.
      // Without a base, every live setting stays, except what a seeder's update writes too.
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
        : contentChanged && policy.name === "builtin"
          ? settingsWithoutBase(item, live)
          : {};
      if (contentChanged || Object.keys(settings).length > 0) {
        const written = await withWorkflowTarget(args.extensionId, item);
        await adapter.update(
          written,
          live,
          settings,
          args.agentId,
          actor,
          args.extensionId,
          policy,
        );
        result.updated.push(ref);
      }
      // A version that adds a parameter or an integration to set up turns the asset off, as a
      // created one: NULL makes extension enable leave it off until an operator turns it on.
      // That holds when the previous version needed setup too: the new entry is not set up.
      let baseline = row;
      // Without a base, the unedited live content is what the previous version declared.
      if (contentChanged && addsSetup(item, base?.spec ?? live.setup)) {
        if (live.enabled) await adapter.enabled?.set(live.id, false, actor);
        if (row.enabledBefore !== null) await setEnabledBefore(row, null, actor);
        baseline = { ...row, enabledBefore: null };
      }
      if (row.seededHash !== item.hash) await setAssetBaseline(baseline, item.hash, actor);
      continue;
    }

    if (live) {
      // Only reachable under preserve-as-replaced when an unowned row holds the name.
      if (policy.onNewNameCollision !== "preserve-as-replaced" || neverUserChanged(item.kind)) {
        throw new ExtensionAssetConflictError([
          `${item.kind} "${item.name}" already exists and does not belong to this extension`,
        ]);
      }
      if (row && row.state === "managed" && (await liveAssetById(item.kind, row.assetId))) {
        await takeOver(row);
      }
      if (matchesAdoptHash(item, live, builtinMeta)) {
        if (live.hash !== item.hash) {
          await adapter.update(item, live, {}, args.agentId, actor, args.extensionId, policy);
          result.updated.push(ref);
        }
        await upsertAssetRow({
          extensionId: args.extensionId,
          kind: item.kind,
          name: item.name,
          assetId: live.id,
          seededHash: item.hash,
          state: "managed",
          enabledBefore: null,
          actor,
        });
        continue;
      }
      await upsertAssetRow({
        extensionId: args.extensionId,
        kind: item.kind,
        name: item.name,
        assetId: live.id,
        seededHash: item.hash,
        state: "replaced",
        enabledBefore: null,
        actor,
      });
      skip({ kind: item.kind, name: item.name, assetId: live.id });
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
        skip(row);
        continue;
      }
    }
    const assetId = await adapter.create(
      await withWorkflowTarget(args.extensionId, item),
      args.agentId,
      actor,
      args.extensionId,
      policy,
    );
    await upsertAssetRow({
      extensionId: args.extensionId,
      kind: item.kind,
      name: item.name,
      assetId,
      seededHash: item.hash,
      state: "managed",
      enabledBefore: initialEnabledBefore(item, Boolean(adapter.enabled), policy, builtinMeta),
      actor,
    });
    result.created.push(ref);
  }

  // Rows the manifest no longer declares, dependents first. A skipped schedule stays too: the
  // removal pauses it when it still targets a workflow that the removal deletes.
  await removeTrackedAssets(
    [...tracked.values()],
    baseOf,
    args.actorAgentId,
    result,
    actor,
    skippedSchedules,
    policy,
    builtinMeta?.retired,
  );
  return result;
}

/** It declares required parameters or integrations. */
function needsSetup(item: Plan | VersionItem): boolean {
  if (item.kind !== "schedule" && item.kind !== "workflow") return false;
  return (item.spec.requiredParams?.length ?? 0) > 0 || (item.spec.requires?.length ?? 0) > 0;
}

/** `item` declares a required parameter or integration that the version before it does not. */
function addsSetup(item: Plan, before: Setup | undefined): boolean {
  if (item.kind !== "schedule" && item.kind !== "workflow") return false;
  const added = (next: readonly string[] | undefined, old: readonly string[] | undefined) =>
    (next ?? []).some((entry) => !(old ?? []).includes(entry));
  return (
    added(item.spec.requiredParams, before?.requiredParams) ||
    added(item.spec.requires, before?.requires)
  );
}

/**
 * The settings that the first update of an adopted asset writes, when the seeders of an older
 * release wrote its content: no stored version holds that release, so there is no merge base. It
 * does what the seeders do. New keys of a workflow input arrive, because new nodes read them, and
 * the live values win. The tags follow the package: the seed hash covers them, so the operator did
 * not change them. Every other setting stays.
 */
function settingsWithoutBase(item: Plan, live: Live): Settings {
  const next: Settings =
    item.kind === "schedule"
      ? { tags: item.spec.tags ?? [] }
      : item.kind === "workflow" && item.spec.input
        ? { input: { ...item.spec.input, ...(live.settings.input as object | null) } }
        : {};
  const changed = changedFields(Object.keys(next), live.settings, next);
  return Object.fromEntries(changed.map((field) => [field, next[field]]));
}

/** The live schedule is a workflow target whose workflow ID resolves to no workflow. */
async function danglingWorkflowTarget(scheduleId: string): Promise<boolean> {
  const schedule = await getScheduledTaskById(scheduleId);
  if (schedule?.targetType !== "workflow") return false;
  return !schedule.workflowId || !(await getWorkflow(schedule.workflowId));
}

/**
 * A workflow-target schedule with the ID of the workflow it names, for a create or an update.
 * That workflow is one of this extension (written earlier in the same reconcile, or kept as the
 * user's under its name). Throws a conflict when none is found, so the install rolls back.
 */
async function withWorkflowTarget(extensionId: string, item: Plan): Promise<Plan> {
  if (item.kind !== "schedule" || item.spec.targetType !== "workflow") return item;
  const name = item.spec.workflowName ?? "";
  const workflow = await findWorkflowByName(name);
  const rows = workflow ? await listAssetRows(extensionId) : [];
  if (
    !workflow ||
    !rows.some((row) => row.kind === "workflow" && row.name === name && row.assetId === workflow.id)
  ) {
    throw new ExtensionAssetConflictError([
      `schedule "${item.name}" targets workflow "${name}", which is not a workflow of this extension`,
    ]);
  }
  return { ...item, spec: { ...item.spec, workflowId: workflow.id } };
}

function sortForRemoval(rows: ExtensionAssetRow[]): ExtensionAssetRow[] {
  return [...rows].sort(
    (a, b) =>
      KIND_ORDER.indexOf(b.kind) - KIND_ORDER.indexOf(a.kind) || a.name.localeCompare(b.name),
  );
}

/**
 * Remove `rows`, dependents first, and record each outcome in `result`. Schedules go before
 * workflows, so a schedule that stays (changed, or the user's) can still target a workflow
 * that is deleted after it: every fire would then fail with "Workflow not found". Each such
 * schedule is paused, with no next run. Its takeover (`takeOverAsset`) stays as it is.
 * `staying`: the IDs of other schedules of the extension that stay (an upgrade skipped them),
 * which get the same check.
 */
async function removeTrackedAssets(
  rows: ExtensionAssetRow[],
  baseOf: ReturnType<typeof baselineFinder>,
  actorAgentId: string | null | undefined,
  result: RemoveResult,
  actor: Actor,
  staying: readonly string[] = [],
  policy: ExtensionInstallPolicy = defaultPolicy,
  retired?: BuiltinAssetMetadata["retired"],
): Promise<void> {
  const keptSchedules = [...staying];
  const deletedWorkflows = new Set<string>();
  for (const row of sortForRemoval(rows)) {
    const outcome = await removeTrackedAsset(row, baseOf, actorAgentId, policy, retired);
    if (outcome) result[outcome].push({ kind: row.kind, name: row.name });
    if (row.kind === "schedule" && outcome !== "deleted") keptSchedules.push(row.assetId);
    if (row.kind === "workflow" && outcome === "deleted") deletedWorkflows.add(row.assetId);
  }
  // No workflow went, so no schedule can target one that is gone.
  if (deletedWorkflows.size === 0) return;
  for (const id of keptSchedules) {
    const schedule = await getScheduledTaskById(id);
    if (
      schedule?.enabled &&
      schedule.targetType === "workflow" &&
      schedule.workflowId &&
      deletedWorkflows.has(schedule.workflowId)
    ) {
      await scheduleAdapter.enabled?.set(id, false, actor);
    }
  }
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
  policy: ExtensionInstallPolicy = defaultPolicy,
  retired?: BuiltinAssetMetadata["retired"],
): Promise<"deleted" | "detached" | null> {
  const live = await adapterFor(row.kind).find(row.name, row.assetId, policy);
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
  if (
    policy.onMissingCatalogAsset === "detach-unless-retired" &&
    !retired?.[row.kind]?.includes(row.name)
  ) {
    await keep();
    return "detached";
  }
  // Delete only what is unchanged in every field: package content and every setting.
  const base = await baseOf(row);
  if (
    !isPristine(row, live, base) ||
    !sameSettings(row.kind, live.settings, seededSettings(row.kind, live.id, base?.spec))
  ) {
    await keep();
    return "detached";
  }
  // An app or a page that holds user data stays, released to the user.
  if (await adapterFor(row.kind).holdsUserData?.(row)) {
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
  const policy = policyForSource(extension?.source ?? "legacy");
  const baseOf = baselineFinder(extensionId, extension?.activeVersion ?? null);
  await removeTrackedAssets(
    await listAssetRows(extensionId),
    baseOf,
    actorAgentId,
    result,
    null,
    [],
    policy,
  );
  return result;
}
