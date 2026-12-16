import { BUILTIN_GROUPS, type BuiltinGroup } from "./builtin-groups";
import type { BuiltinAssetMetadata, SeededAssetKind, TrustedBuiltinEntry } from "./install-policy";
import type { ExtensionManifest } from "./schemas";

type ManifestAssets = ExtensionManifest["assets"];
type ScheduleAsset = NonNullable<ManifestAssets["schedules"]>[number];

/** The two template gates that the installer reads at first install. */
interface AutomationTemplate {
  autoEnableCandidate: boolean;
  templateRecommendsEnabled: boolean;
}

export interface BuiltinScriptSource {
  name: string;
  description: string;
  intent: string;
  source: string;
  adoptHashes?: readonly string[];
  adoptionMetadataSource?: string;
}

/** The workflow fields that the bundle file carries. The host owns their exact types. */
export interface BuiltinWorkflowSource {
  name: string;
  description: string;
  definition: unknown;
  triggers: unknown;
  cooldown?: unknown;
  input?: unknown;
  triggerSchema?: unknown;
  requires: unknown;
  requiredParams: unknown;
}

export interface BuiltinSkillSource {
  name: string;
  content: string;
  systemDefault: boolean;
  userInvocable: boolean;
  files: readonly { path: string; content: string }[];
}

/** Embedded sources that the host loads. The composer does not read a database or the environment. */
export interface BuiltinSources<W extends BuiltinWorkflowSource, S extends { name: string }> {
  /** The release label of the running build. */
  version: string;
  scripts: readonly BuiltinScriptSource[];
  workflows: readonly (AutomationTemplate & { workflow: W })[];
  schedules: readonly (AutomationTemplate & { schedule: S })[];
  skills: readonly BuiltinSkillSource[];
  /** Names of skills that a release removed from the catalog. */
  retiredSkills: readonly string[];
  /** Returns the manifest asset. It adds the task prompt file to `files` when it has one. */
  scheduleAsset(schedule: S, files: Record<string, string>): ScheduleAsset;
}

/** The JSON payload of a built-in workflow file. The host keeps the field types. */
export interface BuiltinWorkflowFile<W extends BuiltinWorkflowSource> {
  name: W["name"];
  description: W["description"];
  definition: W["definition"];
  triggers: W["triggers"];
  cooldown?: W["cooldown"];
  input?: W["input"];
  triggerSchema?: W["triggerSchema"];
  requires: W["requires"];
  placeholders: W["requiredParams"];
}

/** The key order of this object is part of the content hash. */
export function builtinWorkflowFile<W extends BuiltinWorkflowSource>(
  workflow: W,
): BuiltinWorkflowFile<W> {
  return {
    name: workflow.name,
    description: workflow.description,
    definition: workflow.definition,
    triggers: workflow.triggers,
    cooldown: workflow.cooldown,
    input: workflow.input,
    triggerSchema: workflow.triggerSchema,
    requires: workflow.requires,
    placeholders: workflow.requiredParams,
  };
}

function sourceByName<T>(sources: ReadonlyMap<string, T>, kind: string, name: string): T {
  const source = sources.get(name);
  if (!source) throw new Error(`The built-in ${kind} source "${name}" does not exist`);
  return source;
}

/** Compose embedded sources without database reads or environment-dependent filtering. */
export function composeBuiltinCatalog<W extends BuiltinWorkflowSource, S extends { name: string }>(
  sources: BuiltinSources<W, S>,
  groups: readonly BuiltinGroup[] = BUILTIN_GROUPS,
): TrustedBuiltinEntry[] {
  const scripts = new Map(sources.scripts.map((script) => [script.name, script]));
  const workflows = new Map(
    sources.workflows.map((template) => [template.workflow.name, template]),
  );
  const schedules = new Map(
    sources.schedules.map((template) => [template.schedule.name, template]),
  );
  const skills = new Map(sources.skills.map((skill) => [skill.name, skill]));

  return groups.map((group): TrustedBuiltinEntry => {
    const files: Record<string, string> = {};
    const metadata: Record<SeededAssetKind, Record<string, BuiltinAssetMetadata>> = {
      script: {},
      workflow: {},
      schedule: {},
      skill: {},
    };
    const assets: ManifestAssets = {};

    if (group.scripts.length) {
      assets.scripts = group.scripts.map((name) => {
        const script = sourceByName(scripts, "script", name);
        const file = `scripts/${name}.ts`;
        files[file] = script.source;
        metadata.script[name] = script.adoptHashes
          ? {
              adoptHashes: [...script.adoptHashes],
              adoptionMetadataSource: script.adoptionMetadataSource,
            }
          : {};
        return { name, file, description: script.description, intent: script.intent };
      });
    }

    if (group.workflows.length) {
      assets.workflows = group.workflows.map((name) => {
        const { workflow, autoEnableCandidate, templateRecommendsEnabled } = sourceByName(
          workflows,
          "workflow",
          name,
        );
        const file = `workflows/${name}.json`;
        files[file] = JSON.stringify(builtinWorkflowFile(workflow));
        metadata.workflow[name] = { autoEnableCandidate, templateRecommendsEnabled };
        return { file };
      });
    }

    if (group.schedules.length) {
      assets.schedules = group.schedules.map((name) => {
        const { schedule, autoEnableCandidate, templateRecommendsEnabled } = sourceByName(
          schedules,
          "schedule",
          name,
        );
        metadata.schedule[name] = { autoEnableCandidate, templateRecommendsEnabled };
        return sources.scheduleAsset(schedule, files);
      });
    }

    if (group.skills.length) {
      assets.skills = group.skills.map((name) => {
        const skill = sourceByName(skills, "skill", name);
        const dir = `skills/${name}`;
        files[`${dir}/SKILL.md`] = skill.content;
        for (const file of skill.files) files[`${dir}/files/${file.path}`] = file.content;
        metadata.skill[name] = {
          systemDefault: skill.systemDefault,
          userInvocable: skill.userInvocable,
          initialEnabled: true,
        };
        return { dir };
      });
    }

    return {
      manifestFile: "manifest.json",
      manifest: {
        name: group.name,
        description: group.description,
        version: sources.version,
        runtime: "api",
        assets,
      },
      files,
      readme: null,
      builtin: {
        name: group.name,
        required: group.required,
        assets: metadata,
        // Retired sources are absent. Empty proofs preserve every uncertain live copy.
        retired:
          group.name === "swarm-core"
            ? sources.retiredSkills.map((name) => ({
                kind: "skill" as const,
                name,
                hashes: [],
                metadata: {},
              }))
            : [],
        ...(group.externalPrerequisites
          ? { externalPrerequisites: group.externalPrerequisites }
          : {}),
      },
    };
  });
}
