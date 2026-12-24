/**
 * In-memory composer for the built-in extension catalog.
 *
 * Builds one `BuiltinCatalogEntry` per group in `BUILTIN_EXTENSION_GROUPS` directly from
 * the embedded seed sources (`SEED_SCRIPTS`, `loadSeedSkills`, `loadSeedWorkflows`,
 * `loadSeedSchedules`), keeping script bytes identical and carrying built-in-only fields on
 * `BuiltinAssetMetadata` outside `ExtensionManifestSchema`.
 */
import type { ExtensionScheduleAsset } from "@desplega/extensions/schemas";
import type { ExtensionAssetKind } from "@desplega/extensions/specs";
import pkg from "../../../package.json";
import type { ExtensionCatalogEntry } from "../../extensions/catalog";
import type { ExtensionManifest, ExtensionWorkflowFile } from "../../types";
import { loadSeedSchedules, type SeedSchedule } from "../seed/schedules-seeder";
import { loadSeedWorkflows, type SeedWorkflow } from "../seed/workflows-seeder";
import { SEED_SCRIPTS, type SeedScript } from "../seed-scripts";
import { loadSeedSkills, type SeedSkill } from "../seed-skills";
import { renderDialectSections } from "../seed-skills/render";
import {
  BUILTIN_EXTENSION_GROUPS,
  BUILTIN_EXTERNAL_PREREQUISITES,
  BUILTIN_RETIRED_BY_KIND,
  type BuiltinExternalPrerequisite,
  type BuiltinGroupDefinition,
  type BuiltinGroupName,
  builtinAutomationMeta,
  isBuiltinGroupName,
} from "./builtin-groups";
import type {
  BuiltinAssetMetadata,
  BuiltinAutomationMeta,
  BuiltinScriptMeta,
  BuiltinSkillMeta,
} from "./install-policy";

export type BuiltinCatalogEntry = Omit<ExtensionCatalogEntry, "listing"> & {
  readonly required: boolean;
  readonly metadata: BuiltinAssetMetadata;
  readonly externalPrerequisites: readonly BuiltinExternalPrerequisite[];
};

export type ComposeBuiltinCatalogOptions = {
  /** Target DB dialect (`"sqlite"` or `"postgres"`). When set, dialect sections are rendered. */
  readonly dialect?: string;
  /** Active kind filter passed through to `BuiltinAssetMetadata` (never strips the manifest). */
  readonly enabledKinds?: ReadonlySet<ExtensionAssetKind>;
  /** Package version display metadata (defaults to `package.json`'s `version`). */
  readonly version?: string;
};

type SeedSources = {
  scripts: ReadonlyMap<string, SeedScript>;
  skills: ReadonlyMap<string, SeedSkill>;
  workflows: ReadonlyMap<string, SeedWorkflow>;
  schedules: ReadonlyMap<string, SeedSchedule>;
};

function requireAsset<T>(map: ReadonlyMap<string, T>, kind: string, name: string): T {
  const item = map.get(name);
  if (!item) throw new Error(`Built-in group references missing seeded ${kind} "${name}"`);
  return item;
}

function workflowBundleObject(workflow: SeedWorkflow): ExtensionWorkflowFile {
  return {
    name: workflow.name,
    description: workflow.description,
    definition: workflow.definition,
    ...(workflow.triggers.length > 0 ? { triggers: workflow.triggers } : {}),
    ...(workflow.cooldown !== undefined ? { cooldown: workflow.cooldown } : {}),
    ...(workflow.input !== undefined ? { input: workflow.input } : {}),
    ...(workflow.triggerSchema !== undefined ? { triggerSchema: workflow.triggerSchema } : {}),
    ...(workflow.requiredParams.length > 0 ? { placeholders: workflow.requiredParams } : {}),
    ...(workflow.requires.length > 0 ? { requires: workflow.requires } : {}),
  };
}

function scheduleManifestEntry(schedule: SeedSchedule, taskPath?: string): ExtensionScheduleAsset {
  const common = {
    name: schedule.name,
    description: schedule.description,
    ...(schedule.taskType ? { taskType: schedule.taskType } : {}),
    ...(schedule.tags.length > 0 ? { tags: schedule.tags } : {}),
    cronExpression: schedule.cronExpression,
    timezone: schedule.timezone,
    ...(schedule.requiredParams.length > 0 ? { placeholders: schedule.requiredParams } : {}),
    ...(schedule.requires.length > 0 ? { requires: schedule.requires } : {}),
  };
  if (schedule.targetType === "script") {
    return {
      ...common,
      script: schedule.scriptName,
      ...(Object.keys(schedule.scriptArgs).length > 0 ? { args: schedule.scriptArgs } : {}),
    };
  }
  if (schedule.targetType === "workflow") {
    return { ...common, workflow: schedule.workflow };
  }
  return { ...common, task: taskPath ?? `schedules/${schedule.name}.md` };
}

function composeGroupEntry(
  group: BuiltinGroupDefinition,
  sources: SeedSources,
  options: ComposeBuiltinCatalogOptions,
): BuiltinCatalogEntry {
  const files: Record<string, string> = {};
  const dialect = options.dialect;

  const scripts = group.scripts.map((name) => {
    const script = requireAsset(sources.scripts, "script", name);
    const file = `scripts/${script.name}.ts`;
    files[file] = script.source;
    return { name: script.name, file, description: script.description, intent: script.intent };
  });

  const scriptMeta: Record<string, BuiltinScriptMeta> = {};
  for (const name of group.scripts) {
    const script = requireAsset(sources.scripts, "script", name);
    if (script.adoptHashes?.length) scriptMeta[script.name] = { adoptHashes: script.adoptHashes };
  }

  const workflows = group.workflows.map((name) => {
    const workflow = requireAsset(sources.workflows, "workflow", name);
    const file = `workflows/${workflow.name}.json`;
    files[file] = `${JSON.stringify(workflowBundleObject(workflow), null, 2)}\n`;
    return { file };
  });

  const workflowMeta: Record<string, BuiltinAutomationMeta> = {};
  for (const name of group.workflows) {
    workflowMeta[name] = builtinAutomationMeta("workflow", name);
  }

  const schedules = group.schedules.map((name) => {
    const schedule = requireAsset(sources.schedules, "schedule", name);
    if (!schedule.targetType) {
      const taskPath = `schedules/${schedule.name}.md`;
      files[taskPath] = dialect
        ? renderDialectSections(schedule.taskTemplate, dialect)
        : schedule.taskTemplate;
      return scheduleManifestEntry(schedule, taskPath);
    }
    return scheduleManifestEntry(schedule);
  });

  const scheduleMeta: Record<string, BuiltinAutomationMeta> = {};
  for (const name of group.schedules) {
    scheduleMeta[name] = builtinAutomationMeta("schedule", name);
  }

  const skills = group.skills.map((name) => {
    const skill = requireAsset(sources.skills, "skill", name);
    const dir = `skills/${skill.name}`;
    files[`${dir}/SKILL.md`] = dialect
      ? renderDialectSections(skill.content, dialect)
      : skill.content;
    for (const bundled of [...skill.files].sort((a, b) => a.path.localeCompare(b.path))) {
      files[`${dir}/files/${bundled.path}`] = bundled.content;
    }
    return { dir };
  });

  const skillMeta: Record<string, BuiltinSkillMeta> = {};
  for (const name of group.skills) {
    const skill = requireAsset(sources.skills, "skill", name);
    skillMeta[skill.name] = {
      systemDefault: skill.systemDefault,
      userInvocable: skill.userInvocable,
    };
  }

  const manifest: ExtensionManifest = {
    name: group.name,
    description: group.description,
    version: options.version ?? pkg.version,
    runtime: "api",
    assets: {
      ...(scripts.length > 0 ? { scripts } : {}),
      ...(schedules.length > 0 ? { schedules } : {}),
      ...(workflows.length > 0 ? { workflows } : {}),
      ...(skills.length > 0 ? { skills } : {}),
    },
  };

  const metadata: BuiltinAssetMetadata = {
    ...(Object.keys(skillMeta).length > 0 ? { skills: skillMeta } : {}),
    ...(Object.keys(workflowMeta).length > 0 ? { workflows: workflowMeta } : {}),
    ...(Object.keys(scheduleMeta).length > 0 ? { schedules: scheduleMeta } : {}),
    ...(Object.keys(scriptMeta).length > 0 ? { scripts: scriptMeta } : {}),
    ...(group.required ? { retired: BUILTIN_RETIRED_BY_KIND } : {}),
    ...(options.enabledKinds ? { enabledKinds: options.enabledKinds } : {}),
    ...(dialect !== undefined ? { dialect } : {}),
  };

  return {
    manifestFile: "manifest.json",
    manifest,
    files,
    readme: null,
    required: group.required,
    metadata,
    externalPrerequisites: BUILTIN_EXTERNAL_PREREQUISITES.filter(
      (prerequisite) => prerequisite.group === group.name,
    ),
  };
}

/** Compose all built-in extension catalog entries in memory from the embedded seed sources. */
export async function composeBuiltinCatalog(
  options: ComposeBuiltinCatalogOptions = {},
): Promise<Record<BuiltinGroupName, BuiltinCatalogEntry>> {
  const sources: SeedSources = {
    scripts: new Map(SEED_SCRIPTS.map((script) => [script.name, script])),
    skills: new Map((await loadSeedSkills()).map((skill) => [skill.name, skill])),
    workflows: new Map(loadSeedWorkflows().map((workflow) => [workflow.name, workflow])),
    schedules: new Map(loadSeedSchedules().map((schedule) => [schedule.name, schedule])),
  };

  const catalog = {} as Record<BuiltinGroupName, BuiltinCatalogEntry>;
  for (const group of BUILTIN_EXTENSION_GROUPS) {
    catalog[group.name] = composeGroupEntry(group, sources, options);
  }
  return catalog;
}

/**
 * Select catalog entries that contain at least one asset of `enabledKinds`, in canonical
 * group order (`swarm-core` first). Returns an empty list when every kind is disabled so
 * callers never construct an invalid empty manifest.
 */
export function selectBuiltinCatalogEntries(
  catalog: Readonly<Record<BuiltinGroupName, BuiltinCatalogEntry>>,
  enabledKinds?: ReadonlySet<ExtensionAssetKind>,
): BuiltinCatalogEntry[] {
  const entries = BUILTIN_EXTENSION_GROUPS.map((group) => catalog[group.name]);
  if (!enabledKinds) return entries;
  if (enabledKinds.size === 0) return [];
  return entries.filter((entry) => {
    const { assets } = entry.manifest;
    return (
      (enabledKinds.has("script") && (assets.scripts?.length ?? 0) > 0) ||
      (enabledKinds.has("skill") && (assets.skills?.length ?? 0) > 0) ||
      (enabledKinds.has("workflow") && (assets.workflows?.length ?? 0) > 0) ||
      (enabledKinds.has("schedule") && (assets.schedules?.length ?? 0) > 0)
    );
  });
}

export async function getBuiltinCatalogEntry(
  name: string,
  options: ComposeBuiltinCatalogOptions = {},
): Promise<BuiltinCatalogEntry | null> {
  if (!isBuiltinGroupName(name)) return null;
  const catalog = await composeBuiltinCatalog(options);
  return catalog[name] ?? null;
}
