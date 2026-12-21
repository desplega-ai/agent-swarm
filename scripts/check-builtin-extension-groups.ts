#!/usr/bin/env bun
/**
 * CI check for built-in extension groups and composed catalog entries.
 *
 * Enforces:
 * - Every seeded script, skill, workflow, and schedule belongs to exactly one group.
 * - No group references a missing or unseeded asset.
 * - Hard-coded core skills and scripts stay in `swarm-core` (required).
 * - Every schedule lives with its target; workflow script nodes live in the same group,
 *   in `swarm-core`, or in `BUILTIN_EXTERNAL_PREREQUISITES` (disabled on fresh installs).
 * - Retired assets do not overlap live groups and match `RETIRED_SEED_SKILLS`.
 * - Automation gate metadata matches the template files on disk.
 * - Every composed entry passes `validateBundle(..., builtinPolicy)` and built-in asset
 *   preflight checks (script imports + typecheck, workflow definition, schedule target/cron,
 *   skill parsing, dialect rendering, byte-identical script sources, and no hooks).
 *
 * Usage:
 *   bun run check:builtin-extension-groups
 *   bun scripts/check-builtin-extension-groups.ts --print
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { RESERVED_TASK_TYPES, scheduleTargetOf } from "@desplega/extensions/schemas";
import { parseSkillContent } from "@desplega/extensions/skill-parser";
import { CronExpressionParser } from "cron-parser";
import {
  type BuiltinCatalogEntry,
  composeBuiltinCatalog,
  selectBuiltinCatalogEntries,
} from "../src/be/extensions/builtin-catalog";
import {
  BUILTIN_CORE_REQUIRED_ASSETS,
  BUILTIN_EXTENSION_GROUPS,
  BUILTIN_EXTERNAL_PREREQUISITES,
  BUILTIN_REFERENCE_ALLOWLIST,
  BUILTIN_RETIRED_ASSETS,
  type BuiltinExternalPrerequisite,
  type BuiltinGroupDefinition,
  type BuiltinReferenceAllowlistEntry,
  type BuiltinRetiredAsset,
  type BuiltinSeedKind,
  builtinAutomationMeta,
} from "../src/be/extensions/builtin-groups";
import { builtinPolicy } from "../src/be/extensions/install-policy";
import { validateBundle } from "../src/be/extensions/validate";
import {
  SCRIPT_SDK_TYPES,
  SCRIPT_STDLIB_MODULE_TYPES,
  typecheckWithAmbient,
} from "../src/be/scripts/typecheck";
import { resolveSeededEnabled } from "../src/be/seed/automation-toggle";
import { loadSeedSchedules, type SeedSchedule } from "../src/be/seed/schedules-seeder";
import { loadSeedWorkflows, type SeedWorkflow } from "../src/be/seed/workflows-seeder";
import { SEED_SCRIPTS, type SeedScript } from "../src/be/seed-scripts";
import { loadSeedSkills, type SeedSkill } from "../src/be/seed-skills";
import { parseWorkflowText } from "../src/extensions/manifest-format";
import { validateScriptImports } from "../src/scripts-runtime/import-allowlist";
import { scrubSecrets } from "../src/utils/secret-scrubber";
import { getExecutorRegistry } from "../src/workflows";
import { validateDefinition } from "../src/workflows/definition";

const REPO_ROOT = join(import.meta.dir, "..");
const DIALECT_MARKER_RE = /<!--\s*\/?dialect(?::[a-z]+)?\s*-->/;
const SCRIPT_CHECK_FILE = `/// <reference path="./runtime-globals.d.ts" />
import run from "./user-script";
import type { ScriptMain, DurableObject } from "swarm-sdk";
const _scriptMain: ScriptMain | (abstract new (id: string) => DurableObject<any>) = run;
void _scriptMain;
`;

export type PromptSourceFile = { path: string; content: string };

export type GroupCheckInput = {
  groups?: readonly BuiltinGroupDefinition[];
  externalPrerequisites?: readonly BuiltinExternalPrerequisite[];
  retiredAssets?: readonly BuiltinRetiredAsset[];
  coreRequired?: Readonly<{ scripts: readonly string[]; skills: readonly string[] }>;
  referenceAllowlist?: readonly BuiltinReferenceAllowlistEntry[];
  promptFiles?: readonly PromptSourceFile[];
  scripts?: readonly SeedScript[];
  skills?: readonly SeedSkill[];
  workflows?: readonly SeedWorkflow[];
  schedules?: readonly SeedSchedule[];
  /** Skip per-script TypeScript compilation (fast mode for structural tests). */
  skipTypecheck?: boolean;
  /** Skip composed catalog + bundle validation (set automatically when custom inputs override defaults). */
  skipCatalogValidation?: boolean;
};

export type WorkflowScriptRef = { script: string; scope: "global" | "agent" };

const ITEM_FIELD_RE = /^\{\{item\.([A-Za-z0-9_]+)\}\}$/;
const TEMPLATE_EXPR_RE = /\{\{[^}]+\}\}/;

/**
 * Extract every `swarm-script` reference (top-level, foreach body, validation) from a workflow,
 * resolving both script name and scope per foreach item and reporting empty or unresolved values.
 */
export function inspectWorkflowScriptRefs(workflow: SeedWorkflow): {
  refs: WorkflowScriptRef[];
  problems: string[];
} {
  const refs: WorkflowScriptRef[] = [];
  const problems: string[] = [];

  const resolveRef = (
    nodeLabel: string,
    rawName: unknown,
    rawScope: unknown,
    entry?: Record<string, unknown>,
  ) => {
    let resolvedName: unknown = rawName;
    if (typeof rawName === "string") {
      const field = ITEM_FIELD_RE.exec(rawName)?.[1];
      if (field) {
        if (!entry) {
          problems.push(
            `workflow "${workflow.name}" node "${nodeLabel}": unresolved scriptName "${rawName}"`,
          );
          return;
        }
        resolvedName = entry[field];
      }
    }
    if (
      typeof resolvedName !== "string" ||
      resolvedName.trim().length === 0 ||
      TEMPLATE_EXPR_RE.test(resolvedName)
    ) {
      problems.push(
        `workflow "${workflow.name}" node "${nodeLabel}": empty or unresolved scriptName "${String(rawName ?? "")}"`,
      );
      return;
    }

    let resolvedScope: unknown = rawScope;
    if (typeof rawScope === "string") {
      const field = ITEM_FIELD_RE.exec(rawScope)?.[1];
      if (field) {
        if (!entry) {
          problems.push(
            `workflow "${workflow.name}" node "${nodeLabel}": unresolved scope "${rawScope}"`,
          );
          return;
        }
        resolvedScope = entry[field];
        if (resolvedScope === undefined) {
          problems.push(
            `workflow "${workflow.name}" node "${nodeLabel}": empty or unresolved scope "${rawScope}" for script "${resolvedName}"`,
          );
          return;
        }
      }
    }
    if (resolvedScope === undefined) {
      refs.push({ script: resolvedName, scope: "global" });
      return;
    }
    if (resolvedScope !== "global" && resolvedScope !== "agent") {
      problems.push(
        `workflow "${workflow.name}" node "${nodeLabel}": invalid or unresolved scope "${String(resolvedScope)}" for script "${resolvedName}"`,
      );
      return;
    }
    refs.push({ script: resolvedName, scope: resolvedScope });
  };

  for (const node of workflow.definition.nodes) {
    if (node.type === "swarm-script") {
      resolveRef(node.id, node.config?.scriptName, node.config?.scope);
    }
    if (node.type === "foreach") {
      const body = node.config?.body as
        | { type?: unknown; config?: Record<string, unknown> }
        | undefined;
      if (body?.type === "swarm-script") {
        const rawName = body.config?.scriptName;
        const rawScope = body.config?.scope;
        const usesItem =
          (typeof rawName === "string" && ITEM_FIELD_RE.test(rawName)) ||
          (typeof rawScope === "string" && ITEM_FIELD_RE.test(rawScope));
        if (usesItem) {
          if (!Array.isArray(node.config?.over) || node.config.over.length === 0) {
            problems.push(
              `workflow "${workflow.name}" node "${node.id}": foreach swarm-script item reference requires a non-empty static over array`,
            );
          } else {
            for (const [index, entry] of node.config.over.entries()) {
              if (!entry || typeof entry !== "object") {
                problems.push(
                  `workflow "${workflow.name}" node "${node.id}" item[${index}]: foreach item must be an object`,
                );
                continue;
              }
              resolveRef(
                `${node.id}[${index}]`,
                rawName,
                rawScope,
                entry as Record<string, unknown>,
              );
            }
          }
        } else {
          resolveRef(node.id, rawName, rawScope);
        }
      }
    }
    if (node.validation?.executor === "swarm-script") {
      resolveRef(
        `${node.id}.validation`,
        node.validation.config?.scriptName,
        node.validation.config?.scope,
      );
    }
  }
  return { refs, problems };
}

/** Extract every resolved `swarm-script` reference (top-level, foreach body, validation) from a workflow. */
export function extractWorkflowScriptRefs(workflow: SeedWorkflow): WorkflowScriptRef[] {
  return inspectWorkflowScriptRefs(workflow).refs;
}

function loadPromptSourceFiles(rootDir = REPO_ROOT): PromptSourceFile[] {
  const promptsDir = join(rootDir, "src/prompts");
  const out: PromptSourceFile[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
        out.push({
          path: relative(rootDir, full).replaceAll("\\", "/"),
          content: readFileSync(full, "utf8"),
        });
      }
    }
  };
  walk(promptsDir);
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function findTokenMatches(
  text: string,
  targetNames: readonly string[],
): Array<{ name: string; line: number }> {
  if (targetNames.length === 0) return [];
  const alt = [...targetNames]
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExp)
    .join("|");
  // Match unqualified and qualified (`ns:name`, `/ns:name`) tokens in backticks, escaped
  // backticks, quotes, or bare prose, plus `script-run <name>`.
  const lineRe = new RegExp(
    `(?:\\\\?\`/?(?:[a-z0-9-]+:)?(${alt})(?:\\s[^\`]*)?\\\\?\`|["']/?(?:[a-z0-9-]+:)?(${alt})["']|(?:^|[\\s(\\[,/*])/?[a-z0-9-]+:(${alt})(?=$|[\\s),.\\];:\`"'*])|\\bscript-run\\s+(?:--?[a-z]+\\s+)*(${alt})\\b)`,
    "g",
  );
  const lines = text.split("\n");
  const hits: Array<{ name: string; line: number }> = [];
  const seen = new Set<string>();
  const addHit = (name: string, line: number) => {
    const key = `${name}:${line}`;
    if (seen.has(key)) return;
    seen.add(key);
    hits.push({ name, line });
  };

  for (let i = 0; i < lines.length; i++) {
    for (const match of lines[i]!.matchAll(lineRe)) {
      const name = match[1] ?? match[2] ?? match[3] ?? match[4];
      if (name) addHit(name, i + 1);
    }
  }
  if (text.includes("runScript")) {
    const runRe = new RegExp(`\\brunScript\\s*\\([\\s\\S]{0,120}?["'](${alt})["']`, "g");
    for (const match of text.matchAll(runRe)) {
      const name = match[1];
      if (!name) continue;
      const line = text.slice(0, match.index).split("\n").length;
      addHit(name, line);
    }
  }
  return hits;
}

/**
 * Scan prompts, `swarm-core` assets, and optional-group assets for references to optional-group
 * skills or scripts outside the allowed dependency direction.
 */
function checkAssetReferences(input: {
  ownerByKind: Record<BuiltinSeedKind, Map<string, string>>;
  scripts: readonly SeedScript[];
  skills: readonly SeedSkill[];
  promptFiles: readonly PromptSourceFile[];
  referenceAllowlist: readonly BuiltinReferenceAllowlistEntry[];
}): string[] {
  const problems: string[] = [];
  const allowKey = (asset: string, referencedFrom: string) => `${asset}::${referencedFrom}`;
  const allowMap = new Map<string, BuiltinReferenceAllowlistEntry>();
  for (const entry of input.referenceAllowlist) {
    const key = allowKey(entry.asset, entry.referencedFrom);
    if (allowMap.has(key)) {
      problems.push(
        `duplicate reference allowlist entry for "${entry.asset}" in "${entry.referencedFrom}"`,
      );
    }
    if (entry.reason.trim().length < 10) {
      problems.push(
        `reference allowlist entry for "${entry.asset}" in "${entry.referencedFrom}" needs a reason (10+ chars)`,
      );
    }
    allowMap.set(key, entry);
  }
  const usedAllow = new Set<string>();

  const optionalByName = new Map<
    string,
    Array<{ kind: "script" | "skill"; name: string; group: string }>
  >();
  const optionalScriptOwner = new Map<string, string>();
  for (const kind of ["script", "skill"] as const) {
    for (const [name, group] of input.ownerByKind[kind]) {
      if (group === "swarm-core") continue;
      if (kind === "script") optionalScriptOwner.set(name, group);
      const list = optionalByName.get(name) ?? [];
      list.push({ kind, name, group });
      optionalByName.set(name, list);
    }
  }
  const optionalAssetNames = [...optionalByName.keys()].sort();
  const optionalScriptNames = [...optionalScriptOwner.keys()].sort();

  const recordHit = (
    assetName: string,
    referencedFrom: string,
    location: string,
    message: string,
  ) => {
    const key = allowKey(assetName, referencedFrom);
    if (allowMap.has(key)) {
      usedAllow.add(key);
      return;
    }
    problems.push(`${location}: ${message}`);
  };

  for (const promptFile of input.promptFiles) {
    for (const hit of findTokenMatches(promptFile.content, optionalAssetNames)) {
      for (const target of optionalByName.get(hit.name) ?? []) {
        recordHit(
          target.name,
          promptFile.path,
          `${promptFile.path}:${hit.line}`,
          `prompt references optional ${target.kind} "${target.name}" (${target.group}); move it to "swarm-core" or add an explicit allowlist entry`,
        );
      }
    }
  }

  const skillByName = new Map(input.skills.map((s) => [s.name, s]));
  const scriptByName = new Map(input.scripts.map((s) => [s.name, s]));

  for (const [skillName, group] of input.ownerByKind.skill) {
    const skill = skillByName.get(skillName);
    if (!skill) continue;
    const sources = [
      { file: `templates/skills/${skillName}/SKILL.md`, text: skill.content },
      ...skill.files.map((f) => ({
        file: `templates/skills/${skillName}/files/${f.path}`,
        text: f.content,
      })),
    ];
    const refId = `skill:${skillName}`;
    for (const src of sources) {
      if (group === "swarm-core") {
        for (const hit of findTokenMatches(src.text, optionalAssetNames)) {
          for (const target of optionalByName.get(hit.name) ?? []) {
            recordHit(
              target.name,
              refId,
              `${src.file}:${hit.line}`,
              `swarm-core skill "${skillName}" references optional ${target.kind} "${target.name}" (${target.group}); move it to "swarm-core" or add an explicit allowlist entry`,
            );
          }
        }
      } else {
        for (const hit of findTokenMatches(src.text, optionalScriptNames)) {
          const targetGroup = optionalScriptOwner.get(hit.name);
          if (targetGroup && targetGroup !== group) {
            recordHit(
              hit.name,
              refId,
              `${src.file}:${hit.line}`,
              `skill "${skillName}" (${group}) references script "${hit.name}" in optional group "${targetGroup}" (must stay in "${group}" or "swarm-core")`,
            );
          }
        }
      }
    }
  }

  for (const [scriptName, group] of input.ownerByKind.script) {
    const script = scriptByName.get(scriptName);
    if (!script) continue;
    const file = `src/be/seed-scripts/catalog/${scriptName}.ts`;
    const refId = `script:${scriptName}`;
    if (group === "swarm-core") {
      for (const hit of findTokenMatches(script.source, optionalAssetNames)) {
        for (const target of optionalByName.get(hit.name) ?? []) {
          recordHit(
            target.name,
            refId,
            `${file}:${hit.line}`,
            `swarm-core script "${scriptName}" references optional ${target.kind} "${target.name}" (${target.group}); move it to "swarm-core" or add an explicit allowlist entry`,
          );
        }
      }
    } else {
      for (const hit of findTokenMatches(script.source, optionalScriptNames)) {
        if (hit.name === scriptName) continue;
        const targetGroup = optionalScriptOwner.get(hit.name);
        if (targetGroup && targetGroup !== group) {
          recordHit(
            hit.name,
            refId,
            `${file}:${hit.line}`,
            `script "${scriptName}" (${group}) references script "${hit.name}" in optional group "${targetGroup}" (must stay in "${group}" or "swarm-core")`,
          );
        }
      }
    }
  }

  for (const [key, entry] of allowMap) {
    if (!optionalByName.has(entry.asset)) {
      problems.push(
        `stale reference allowlist entry "${entry.asset}" in "${entry.referencedFrom}" (asset is not in an optional group)`,
      );
    } else if (!usedAllow.has(key)) {
      problems.push(
        `stale reference allowlist entry "${entry.asset}" in "${entry.referencedFrom}" (no matching reference found)`,
      );
    }
  }

  return problems;
}

/** Check group completeness, disjointness, rules, references, and external/retired lists. */
export function checkGroupDefinitions(input: {
  groups: readonly BuiltinGroupDefinition[];
  externalPrerequisites: readonly BuiltinExternalPrerequisite[];
  retiredAssets: readonly BuiltinRetiredAsset[];
  coreRequired: Readonly<{ scripts: readonly string[]; skills: readonly string[] }>;
  referenceAllowlist?: readonly BuiltinReferenceAllowlistEntry[];
  promptFiles?: readonly PromptSourceFile[];
  scripts: readonly SeedScript[];
  skills: readonly SeedSkill[];
  workflows: readonly SeedWorkflow[];
  schedules: readonly SeedSchedule[];
}): string[] {
  const problems: string[] = [];
  const seenGroups = new Set<string>();
  const ownerByKind: Record<BuiltinSeedKind, Map<string, string>> = {
    script: new Map(),
    skill: new Map(),
    workflow: new Map(),
    schedule: new Map(),
  };
  const collectSeedNames = (
    kind: BuiltinSeedKind,
    items: readonly { name: string }[],
  ): Set<string> => {
    const names = new Set<string>();
    for (const item of items) {
      if (names.has(item.name)) {
        problems.push(`duplicate seeded ${kind} "${item.name}" in seed sources`);
      } else {
        names.add(item.name);
      }
    }
    return names;
  };
  const seededByKind: Record<BuiltinSeedKind, Set<string>> = {
    script: collectSeedNames("script", input.scripts),
    skill: collectSeedNames("skill", input.skills),
    workflow: collectSeedNames("workflow", input.workflows),
    schedule: collectSeedNames("schedule", input.schedules),
  };

  for (const group of input.groups) {
    if (seenGroups.has(group.name)) problems.push(`duplicate group "${group.name}"`);
    seenGroups.add(group.name);

    const total =
      group.scripts.length + group.skills.length + group.workflows.length + group.schedules.length;
    if (total === 0) problems.push(`group "${group.name}" declares no assets`);

    const pairs: readonly [BuiltinSeedKind, readonly string[]][] = [
      ["script", group.scripts],
      ["skill", group.skills],
      ["workflow", group.workflows],
      ["schedule", group.schedules],
    ];
    for (const [kind, names] of pairs) {
      for (const name of names) {
        const existing = ownerByKind[kind].get(name);
        if (existing) {
          problems.push(`duplicate ${kind} "${name}" in groups "${existing}" and "${group.name}"`);
        } else {
          ownerByKind[kind].set(name, group.name);
        }
        if (!seededByKind[kind].has(name)) {
          problems.push(`group "${group.name}" references unknown seeded ${kind} "${name}"`);
        }
      }
    }
  }

  for (const kind of ["script", "skill", "workflow", "schedule"] as const) {
    for (const name of seededByKind[kind]) {
      if (!ownerByKind[kind].has(name)) {
        problems.push(`unassigned seeded ${kind} "${name}" (add it to builtin-groups.ts)`);
      }
    }
  }

  const coreGroup = input.groups.find((group) => group.name === "swarm-core");
  if (!coreGroup?.required) problems.push('group "swarm-core" must exist and have required: true');
  for (const name of input.coreRequired.scripts) {
    if (ownerByKind.script.get(name) !== "swarm-core") {
      problems.push(`core-required script "${name}" must belong to "swarm-core"`);
    }
  }
  for (const name of input.coreRequired.skills) {
    if (ownerByKind.skill.get(name) !== "swarm-core") {
      problems.push(`core-required skill "${name}" must belong to "swarm-core"`);
    }
  }

  for (const schedule of input.schedules) {
    const group = ownerByKind.schedule.get(schedule.name);
    if (!group) continue;
    if (schedule.targetType === "script") {
      const targetGroup = ownerByKind.script.get(schedule.scriptName);
      if (targetGroup !== group) {
        problems.push(
          `schedule "${schedule.name}" (${group}) targets script "${schedule.scriptName}" (${targetGroup ?? "unassigned"}): keep them in the same group`,
        );
      }
    } else if (schedule.targetType === "workflow") {
      const targetGroup = ownerByKind.workflow.get(schedule.workflow);
      if (targetGroup !== group) {
        problems.push(
          `schedule "${schedule.name}" (${group}) targets workflow "${schedule.workflow}" (${targetGroup ?? "unassigned"}): keep them in the same group`,
        );
      }
    }
  }

  const usedPrereqs = new Set<string>();
  const prereqKey = (p: { workflow: string; script: string; scope: string }) =>
    `${p.workflow}:${p.scope}:${p.script}`;
  const prereqMap = new Map(input.externalPrerequisites.map((p) => [prereqKey(p), p]));

  for (const workflow of input.workflows) {
    const wfGroup = ownerByKind.workflow.get(workflow.name);
    if (!wfGroup) continue;
    const meta = builtinAutomationMeta("workflow", workflow.name);
    const arrivesEnabled = resolveSeededEnabled({
      requires: workflow.requires,
      requiredParams: workflow.requiredParams,
      autoEnableCandidate: meta.autoEnableCandidate,
      templateRecommendsEnabled: meta.templateRecommendsEnabled,
      env: { SEED_AUTOMATIONS_ENABLED: "true" },
    });

    const inspected = inspectWorkflowScriptRefs(workflow);
    problems.push(...inspected.problems);
    for (const ref of inspected.refs) {
      if (ref.scope === "global" && seededByKind.script.has(ref.script)) {
        const scriptGroup = ownerByKind.script.get(ref.script);
        if (scriptGroup !== wfGroup && scriptGroup !== "swarm-core") {
          problems.push(
            `workflow "${workflow.name}" (${wfGroup}) calls script "${ref.script}" (${scriptGroup ?? "unassigned"}): move the script to "${wfGroup}" or "swarm-core"`,
          );
        }
        continue;
      }
      const key = prereqKey({ workflow: workflow.name, script: ref.script, scope: ref.scope });
      const declared = prereqMap.get(key);
      if (!declared || declared.group !== wfGroup) {
        problems.push(
          `workflow "${workflow.name}" (${wfGroup}) calls unseeded ${ref.scope} script "${ref.script}" without a matching BUILTIN_EXTERNAL_PREREQUISITES entry`,
        );
        continue;
      }
      usedPrereqs.add(key);
      if (arrivesEnabled) {
        problems.push(
          `workflow "${workflow.name}" declares external prerequisite "${ref.script}" and must stay disabled on fresh installs`,
        );
      }
    }
  }

  for (const prereq of input.externalPrerequisites) {
    if (prereq.reason.trim().length < 10) {
      problems.push(`external prerequisite "${prereq.script}" needs a reason (10+ chars)`);
    }
    if (prereq.scope === "global" && seededByKind.script.has(prereq.script)) {
      problems.push(
        `external prerequisite "${prereq.script}" is now seeded; remove it from the external list`,
      );
    }
    if (!usedPrereqs.has(prereqKey(prereq))) {
      problems.push(
        `stale external prerequisite "${prereq.script}" (${prereq.scope}) for workflow "${prereq.workflow}"`,
      );
    }
  }

  const seenRetired = new Set<string>();
  for (const retired of input.retiredAssets) {
    const key = `${retired.kind}:${retired.name}`;
    if (seenRetired.has(key)) problems.push(`duplicate retired ${retired.kind} "${retired.name}"`);
    seenRetired.add(key);
    if (retired.reason.trim().length < 10) {
      problems.push(`retired ${retired.kind} "${retired.name}" needs a reason (10+ chars)`);
    }
    if (
      seededByKind[retired.kind].has(retired.name) ||
      ownerByKind[retired.kind].has(retired.name)
    ) {
      problems.push(`retired ${retired.kind} "${retired.name}" overlaps a live seeded asset`);
    }
  }

  problems.push(
    ...checkAssetReferences({
      ownerByKind,
      scripts: input.scripts,
      skills: input.skills,
      promptFiles: input.promptFiles ?? loadPromptSourceFiles(),
      referenceAllowlist: input.referenceAllowlist ?? BUILTIN_REFERENCE_ALLOWLIST,
    }),
  );

  return problems;
}

/** Verify `RETIRED_SEED_SKILLS` and template automation flags on disk match `builtin-groups.ts`. */
async function checkDiskParity(
  workflows: readonly SeedWorkflow[],
  schedules: readonly SeedSchedule[],
  retiredAssets: readonly BuiltinRetiredAsset[],
): Promise<string[]> {
  const problems: string[] = [];
  const seederText = await Bun.file(join(REPO_ROOT, "src/be/seed-skills/index.ts")).text();
  const retiredBlock = seederText.match(
    /const RETIRED_SEED_SKILLS:\s*readonly string\[\]\s*=\s*\[([\s\S]*?)\];/,
  )?.[1];
  if (!retiredBlock) {
    problems.push("could not locate RETIRED_SEED_SKILLS in src/be/seed-skills/index.ts");
  } else {
    const seederRetired = [...retiredBlock.matchAll(/"([a-z0-9-]+)"/g)].map((m) => m[1]!).sort();
    const groupRetired = retiredAssets
      .filter((r) => r.kind === "skill")
      .map((r) => r.name)
      .sort();
    if (JSON.stringify(seederRetired) !== JSON.stringify(groupRetired)) {
      problems.push(
        `BUILTIN_RETIRED_ASSETS skills [${groupRetired.join(", ")}] differ from RETIRED_SEED_SKILLS [${seederRetired.join(", ")}]`,
      );
    }
  }

  for (const wf of workflows) {
    const cfg = (await Bun.file(
      join(REPO_ROOT, `templates/workflows/${wf.name}/config.json`),
    ).json()) as {
      autoEnableCandidate?: boolean;
    };
    const md = await Bun.file(join(REPO_ROOT, `templates/workflows/${wf.name}/content.md`)).text();
    const payload = JSON.parse(md.match(/```json\s*\n([\s\S]*?)\n```/)?.[1] ?? "{}") as {
      enabled?: boolean;
    };
    const meta = builtinAutomationMeta("workflow", wf.name);
    if (
      meta.autoEnableCandidate !== (cfg.autoEnableCandidate === true) ||
      meta.templateRecommendsEnabled !== (payload.enabled !== false)
    ) {
      problems.push(`workflow "${wf.name}" automation gate metadata disagrees with template files`);
    }
  }

  for (const sch of schedules) {
    const cfg = (await Bun.file(
      join(REPO_ROOT, `templates/schedules/${sch.name}/config.json`),
    ).json()) as { autoEnableCandidate?: boolean };
    const md = await Bun.file(join(REPO_ROOT, `templates/schedules/${sch.name}/content.md`)).text();
    const heading = md.match(/## Schedule\s*\n+/);
    const start = heading ? heading.index! + heading[0].length : md.indexOf("```json");
    const section = md.slice(start);
    const match =
      section.match(/^\s*```json\s*\n([\s\S]*?)\n```/) ?? section.match(/(\{[\s\S]*?\})/);
    const block = JSON.parse(match?.[1] ?? "{}") as { enabled?: boolean };
    const meta = builtinAutomationMeta("schedule", sch.name);
    if (
      meta.autoEnableCandidate !== (cfg.autoEnableCandidate === true) ||
      meta.templateRecommendsEnabled !== (block.enabled !== false)
    ) {
      problems.push(
        `schedule "${sch.name}" automation gate metadata disagrees with template files`,
      );
    }
  }
  return problems;
}

/** Validate one composed catalog entry under `builtinPolicy` (no DB writes or side effects). */
async function validateComposedEntry(
  entry: BuiltinCatalogEntry,
  scriptsByName: ReadonlyMap<string, SeedScript>,
  opts: { skipTypecheck: boolean; expectDialectRendered: boolean },
): Promise<string[]> {
  const problems: string[] = [];
  const { manifest, files } = entry;
  if (manifest.assets.hooks !== undefined) {
    problems.push(`${manifest.name}: built-in packages must not declare hooks`);
  }
  const bundle = await validateBundle({ manifest, files }, builtinPolicy);
  if (!bundle.ok) {
    problems.push(...bundle.diagnostics.map((d) => `${manifest.name}: ${d}`));
    return problems;
  }

  for (const script of manifest.assets.scripts ?? []) {
    const source = files[script.file];
    const seed = scriptsByName.get(script.name);
    if (!seed || source !== seed.source) {
      problems.push(
        `${manifest.name}: script "${script.name}" source is not byte-identical to SEED_SCRIPTS`,
      );
      continue;
    }
    const imp = validateScriptImports(source);
    if (!imp.ok)
      problems.push(`${manifest.name}: script "${script.name}" import: ${imp.diagnostic}`);
    if (!opts.skipTypecheck) {
      const tc = await typecheckWithAmbient({
        source,
        modules: { "swarm-sdk": SCRIPT_SDK_TYPES, stdlib: SCRIPT_STDLIB_MODULE_TYPES },
        checkFile: SCRIPT_CHECK_FILE,
      });
      if (!tc.ok)
        problems.push(
          `${manifest.name}: script "${script.name}" typecheck failed: ${tc.diagnostics[0]}`,
        );
    }
  }

  const workflowNames = new Set<string>();
  for (const asset of manifest.assets.workflows ?? []) {
    try {
      const parsed = parseWorkflowText(asset.file, files[asset.file]!, manifest.name, {
        requireNamePrefix: false,
      });
      workflowNames.add(parsed.name);
      const def = validateDefinition(parsed.definition, getExecutorRegistry());
      if (!def.valid)
        problems.push(`${manifest.name}: workflow "${parsed.name}": ${def.errors.join("; ")}`);
    } catch (error) {
      problems.push(`${manifest.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  for (const schedule of manifest.assets.schedules ?? []) {
    const target = scheduleTargetOf(schedule);
    if (target.type === "workflow" && !workflowNames.has(target.workflow)) {
      problems.push(
        `${manifest.name}: schedule "${schedule.name}" targets missing workflow "${target.workflow}"`,
      );
    }
    if (target.type === "task") {
      const prompt = files[target.task] ?? "";
      if (prompt.trim().length === 0)
        problems.push(`${manifest.name}: schedule "${schedule.name}" has empty prompt`);
      if (scrubSecrets(prompt) !== prompt) {
        problems.push(
          `${manifest.name}: schedule "${schedule.name}" prompt triggers secret scrubber`,
        );
      }
      if (opts.expectDialectRendered && DIALECT_MARKER_RE.test(prompt)) {
        problems.push(
          `${manifest.name}: schedule "${schedule.name}" kept unrendered dialect markers`,
        );
      }
    }
    if (schedule.taskType && RESERVED_TASK_TYPES.includes(schedule.taskType.toLowerCase())) {
      problems.push(
        `${manifest.name}: schedule "${schedule.name}" uses reserved taskType "${schedule.taskType}"`,
      );
    }
    if (schedule.cronExpression) {
      const meta =
        entry.metadata.schedules?.[schedule.name] ??
        builtinAutomationMeta("schedule", schedule.name);
      const arrivesEnabled = resolveSeededEnabled({
        requires: schedule.requires ?? [],
        requiredParams: schedule.placeholders ?? [],
        autoEnableCandidate: meta.autoEnableCandidate,
        templateRecommendsEnabled: meta.templateRecommendsEnabled,
        env: { SEED_AUTOMATIONS_ENABLED: "true" },
      });
      const tz = schedule.timezone ?? "UTC";
      const tzPending =
        !arrivesEnabled && (schedule.placeholders ?? []).some((p) => tz.includes(`{{${p}}}`));
      try {
        CronExpressionParser.parse(schedule.cronExpression, { tz: tzPending ? "UTC" : tz });
      } catch (error) {
        problems.push(
          `${manifest.name}: schedule "${schedule.name}" cron: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  for (const skill of manifest.assets.skills ?? []) {
    const content = files[`${skill.dir}/SKILL.md`] ?? "";
    try {
      const parsed = parseSkillContent(content);
      const expectedName = skill.dir.split("/").pop();
      if (parsed.name !== expectedName) {
        problems.push(
          `${manifest.name}: skill "${skill.dir}" frontmatter name "${parsed.name}" != "${expectedName}"`,
        );
      }
    } catch (error) {
      problems.push(
        `${manifest.name}: skill "${skill.dir}": ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (opts.expectDialectRendered && DIALECT_MARKER_RE.test(content)) {
      problems.push(`${manifest.name}: skill "${skill.dir}" kept unrendered dialect markers`);
    }
  }

  return problems;
}

/** Run the full built-in extension groups and catalog check. Returns a list of problem messages. */
export async function checkBuiltinExtensionGroups(input: GroupCheckInput = {}): Promise<string[]> {
  const groups = input.groups ?? BUILTIN_EXTENSION_GROUPS;
  const externalPrerequisites = input.externalPrerequisites ?? BUILTIN_EXTERNAL_PREREQUISITES;
  const retiredAssets = input.retiredAssets ?? BUILTIN_RETIRED_ASSETS;
  const coreRequired = input.coreRequired ?? BUILTIN_CORE_REQUIRED_ASSETS;
  const referenceAllowlist = input.referenceAllowlist ?? BUILTIN_REFERENCE_ALLOWLIST;
  const scripts = input.scripts ?? SEED_SCRIPTS;
  const skills = input.skills ?? (await loadSeedSkills());
  const workflows = input.workflows ?? loadSeedWorkflows();
  const schedules = input.schedules ?? loadSeedSchedules();

  const problems = checkGroupDefinitions({
    groups,
    externalPrerequisites,
    retiredAssets,
    coreRequired,
    referenceAllowlist,
    promptFiles: input.promptFiles,
    scripts,
    skills,
    workflows,
    schedules,
  });

  const isDefaultInput =
    !input.groups &&
    !input.externalPrerequisites &&
    !input.retiredAssets &&
    !input.coreRequired &&
    !input.referenceAllowlist &&
    !input.promptFiles &&
    !input.scripts &&
    !input.skills &&
    !input.workflows &&
    !input.schedules;
  if (input.skipCatalogValidation ?? !isDefaultInput) return problems;

  problems.push(...(await checkDiskParity(workflows, schedules, retiredAssets)));
  const scriptsByName = new Map(scripts.map((s) => [s.name, s]));

  const baseCatalog = await composeBuiltinCatalog();
  if (selectBuiltinCatalogEntries(baseCatalog, new Set()).length !== 0) {
    problems.push("selectBuiltinCatalogEntries with empty enabledKinds must return []");
  }
  for (const entry of Object.values(baseCatalog)) {
    problems.push(
      ...(await validateComposedEntry(entry, scriptsByName, {
        skipTypecheck: input.skipTypecheck ?? false,
        expectDialectRendered: false,
      })),
    );
  }
  for (const dialect of ["sqlite", "postgres"] as const) {
    const rendered = await composeBuiltinCatalog({ dialect });
    for (const entry of Object.values(rendered)) {
      problems.push(
        ...(await validateComposedEntry(entry, scriptsByName, {
          skipTypecheck: true,
          expectDialectRendered: true,
        })),
      );
    }
  }

  return problems;
}

export function formatGroupTable(): string {
  const lines = [
    "| Group | Required | Scripts | Skills | Workflows | Schedules | Total |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: |",
  ];
  let totals = [0, 0, 0, 0];
  for (const g of BUILTIN_EXTENSION_GROUPS) {
    const counts = [g.scripts.length, g.skills.length, g.workflows.length, g.schedules.length];
    totals = totals.map((t, i) => t + counts[i]!);
    lines.push(
      `| \`${g.name}\` | ${g.required ? "yes" : "no"} | ${counts[0]} | ${counts[1]} | ${counts[2]} | ${counts[3]} | ${counts.reduce((a, b) => a + b, 0)} |`,
    );
  }
  lines.push(
    `| **Total** | | **${totals[0]}** | **${totals[1]}** | **${totals[2]}** | **${totals[3]}** | **${totals.reduce((a, b) => a + b, 0)}** |`,
  );
  lines.push("", "Group assignments:");
  for (const g of BUILTIN_EXTENSION_GROUPS) {
    lines.push("", `### \`${g.name}\` (${g.required ? "required" : "optional"})`);
    const kinds: readonly [string, readonly string[]][] = [
      ["scripts", g.scripts],
      ["skills", g.skills],
      ["workflows", g.workflows],
      ["schedules", g.schedules],
    ];
    for (const [label, names] of kinds) {
      if (names.length === 0) continue;
      lines.push(`- ${label} (${names.length}): ${names.map((name) => `\`${name}\``).join(", ")}`);
    }
  }
  lines.push("", "External prerequisites:");
  for (const p of BUILTIN_EXTERNAL_PREREQUISITES) {
    lines.push(`- ${p.group} / ${p.workflow} -> ${p.scope} script \`${p.script}\`: ${p.reason}`);
  }
  lines.push("", `Retired skills (${BUILTIN_RETIRED_ASSETS.length}):`);
  for (const r of BUILTIN_RETIRED_ASSETS) lines.push(`- ${r.kind} \`${r.name}\`: ${r.reason}`);
  return lines.join("\n");
}

if (import.meta.main) {
  const print = process.argv.includes("--print");
  const skipTypecheck = process.argv.includes("--no-typecheck");
  const problems = await checkBuiltinExtensionGroups({ skipTypecheck });
  if (print) console.log(formatGroupTable());
  if (problems.length > 0) {
    console.error(`Built-in extension groups check FAILED (${problems.length} problem(s)):`);
    for (const problem of problems) console.error(`  - ${problem}`);
    process.exit(1);
  }
  const total = BUILTIN_EXTENSION_GROUPS.reduce(
    (sum, g) => sum + g.scripts.length + g.skills.length + g.workflows.length + g.schedules.length,
    0,
  );
  console.log(
    `Built-in extension groups check passed (${BUILTIN_EXTENSION_GROUPS.length} groups, ${total} seeded assets, ${BUILTIN_EXTERNAL_PREREQUISITES.length} external prerequisites, ${BUILTIN_RETIRED_ASSETS.length} retired assets).`,
  );
}
