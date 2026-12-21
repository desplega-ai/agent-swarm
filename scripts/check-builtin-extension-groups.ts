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
import { join } from "node:path";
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
  BUILTIN_RETIRED_ASSETS,
  type BuiltinExternalPrerequisite,
  type BuiltinGroupDefinition,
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

export type GroupCheckInput = {
  groups?: readonly BuiltinGroupDefinition[];
  externalPrerequisites?: readonly BuiltinExternalPrerequisite[];
  retiredAssets?: readonly BuiltinRetiredAsset[];
  coreRequired?: Readonly<{ scripts: readonly string[]; skills: readonly string[] }>;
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

/** Extract every static `swarm-script` reference (top-level, foreach body, validation) from a workflow. */
export function extractWorkflowScriptRefs(workflow: SeedWorkflow): WorkflowScriptRef[] {
  const refs: WorkflowScriptRef[] = [];
  const add = (script: unknown, scope: unknown) => {
    if (typeof script !== "string" || script.length === 0) return;
    refs.push({ script, scope: scope === "agent" ? "agent" : "global" });
  };

  for (const node of workflow.definition.nodes) {
    if (node.type === "swarm-script") {
      add(node.config?.scriptName, node.config?.scope);
    }
    if (node.type === "foreach") {
      const body = node.config?.body as
        | { type?: unknown; config?: Record<string, unknown> }
        | undefined;
      if (body?.type === "swarm-script") {
        const rawName = body.config?.scriptName;
        const itemField =
          typeof rawName === "string"
            ? /^\{\{item\.([A-Za-z0-9_]+)\}\}$/.exec(rawName)?.[1]
            : undefined;
        if (itemField && Array.isArray(node.config?.over)) {
          for (const entry of node.config.over) {
            if (entry && typeof entry === "object") {
              add((entry as Record<string, unknown>)[itemField], body.config?.scope);
            }
          }
        } else {
          add(rawName, body.config?.scope);
        }
      }
    }
    if (node.validation?.executor === "swarm-script") {
      add(node.validation.config?.scriptName, node.validation.config?.scope);
    }
  }
  return refs;
}

/** Check group completeness, disjointness, rules, and external/retired lists. */
export function checkGroupDefinitions(input: {
  groups: readonly BuiltinGroupDefinition[];
  externalPrerequisites: readonly BuiltinExternalPrerequisite[];
  retiredAssets: readonly BuiltinRetiredAsset[];
  coreRequired: Readonly<{ scripts: readonly string[]; skills: readonly string[] }>;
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
  const seededByKind: Record<BuiltinSeedKind, Set<string>> = {
    script: new Set(input.scripts.map((s) => s.name)),
    skill: new Set(input.skills.map((s) => s.name)),
    workflow: new Set(input.workflows.map((w) => w.name)),
    schedule: new Set(input.schedules.map((s) => s.name)),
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

    for (const ref of extractWorkflowScriptRefs(workflow)) {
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
  const scripts = input.scripts ?? SEED_SCRIPTS;
  const skills = input.skills ?? (await loadSeedSkills());
  const workflows = input.workflows ?? loadSeedWorkflows();
  const schedules = input.schedules ?? loadSeedSchedules();

  const problems = checkGroupDefinitions({
    groups,
    externalPrerequisites,
    retiredAssets,
    coreRequired,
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
