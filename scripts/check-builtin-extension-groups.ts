#!/usr/bin/env bun
import { join } from "node:path";
import { BUILTIN_GROUPS, type BuiltinGroup } from "@desplega/extensions/builtin-groups";
import {
  BUILTIN_EXTENSION_NAMES,
  builtinInitialEnabled,
  builtinPolicy,
  effectiveBuiltinBundle,
  SEEDED_ASSET_KINDS,
  type TrustedBuiltinEntry,
} from "@desplega/extensions/install-policy";
import { resolveSeededEnabled } from "@desplega/extensions/seed-policy";
import { workflowExecutionNodes } from "@desplega/extensions/workflow-nodes";
import type { SeedSchedule } from "../src/be/seed/schedules-seeder";
import type { SeedWorkflow } from "../src/be/seed/workflows-seeder";

const KINDS = ["scripts", "workflows", "schedules", "skills"] as const;
type GroupKind = (typeof KINDS)[number];
export interface BuiltinInventory {
  scripts: readonly { name: string }[];
  workflows: readonly Pick<SeedWorkflow, "name" | "definition" | "enabled">[];
  schedules: readonly SeedSchedule[];
  skills: readonly { name: string }[];
  promptRefs: {
    skills: ReadonlySet<string>;
    scripts: ReadonlySet<string>;
  };
}

/** Research G section 4g includes both hard references and soft prompt references. */
const PROMPT_CORE = {
  skills: [
    "work-on-task",
    "review-offered-task",
    "swarm-docs",
    "swarm-scripts",
    "code-quality",
    "db-query-guidance",
    "memory",
    "scheduling",
    "heartbeat-runbook",
    "workflow-suggestion",
    "pages",
    "apps",
    "boards-and-sheets",
    "slack-interaction",
    "chat-sdk",
    "comms",
    "user-roles",
    "workflow-iterate",
    "researching",
    "planning",
    "implementing",
  ],
  scripts: [
    "heartbeat-jev-gate",
    "schedule-health",
    "task-failure-audit",
    "boot-triage",
    "app-sync-run",
    "design-system-seed",
    "task-context-gathering",
    "wait-for-task",
    "get-child-outputs",
    "complete-task",
    "report-progress",
    "swarm-overview",
    "delegate",
  ],
} as const;

const EXTERNAL_EDGES = [
  {
    consumer: "claude-code-changelog-watch",
    kind: "script",
    name: "claude-code-changelog-check",
    scope: "global",
  },
  {
    consumer: "pr-review-status-sweep",
    kind: "script",
    name: "pr-review-status-sweep",
    scope: "agent",
  },
] as const;

const BACKTICK_TOKEN = "`([a-z][a-z0-9-]*)`";
const EXPLICIT_TOKEN = "(?:`[a-z][a-z0-9-]*`|[a-z][a-z0-9]*-[a-z0-9-]+)";
const LIST_BEFORE_KIND = new RegExp(
  `(${EXPLICIT_TOKEN}(?:(?:,\\s*(?:and\\s+)?|\\s+and\\s+)${EXPLICIT_TOKEN})*)\\s+(skill|script)s?\\b`,
  "gi",
);
const VERB_BEFORE_KIND =
  /\b(?:load|use|read|see)\s+(?:the\s+)?(?:seeded\s+|global\s+)?`?([a-z][a-z0-9-]*)`?\s+(skill|script)\b/gi;
const LIST_AFTER_KIND = new RegExp(
  `\\b(skill|script)s?\\s+(?:\\(([^)]+)\\)|(${BACKTICK_TOKEN}(?:(?:,\\s*(?:and\\s+)?|\\s+and\\s+)${BACKTICK_TOKEN})*))`,
  "gi",
);

/** Extract explicit skill and script references without matching bare backticked field names. */
export function extractPromptAssetRefs(rawSource: string): {
  skills: Set<string>;
  scripts: Set<string>;
} {
  const source = rawSource.replaceAll("\\`", "`");
  const refs = { skills: new Set<string>(), scripts: new Set<string>() };
  const bucketFor = (kind: string) => (kind.toLowerCase() === "skill" ? refs.skills : refs.scripts);
  for (const match of source.matchAll(LIST_BEFORE_KIND)) {
    const bucket = bucketFor(match[2]!);
    for (const token of match[1]!.matchAll(/`([a-z][a-z0-9-]*)`|([a-z][a-z0-9]*-[a-z0-9-]+)/gi))
      bucket.add((token[1] ?? token[2]!).toLowerCase());
  }
  for (const match of source.matchAll(VERB_BEFORE_KIND)) {
    bucketFor(match[2]!).add(match[1]!.toLowerCase());
  }
  for (const match of source.matchAll(LIST_AFTER_KIND)) {
    const bucket = bucketFor(match[1]!);
    const list = match[2] ?? match[3] ?? "";
    for (const token of list.matchAll(/`([a-z][a-z0-9-]*)`/g)) bucket.add(token[1]!);
  }
  return refs;
}

// Keep the known contract for indirect references. Also catch new literal
// skill and script references in default prompts and tool descriptions.
async function promptAssetRefs(): Promise<{ skills: Set<string>; scripts: Set<string> }> {
  const root = join(import.meta.dir, "../src");
  const paths = ["heartbeat/templates.ts", "commands/runner.ts"];
  for await (const path of new Bun.Glob("prompts/**/*.ts").scan(root)) paths.push(path);
  for await (const path of new Bun.Glob("tools/**/*.ts").scan(root)) {
    if (!path.endsWith(".test.ts")) paths.push(path);
  }
  const refs = { skills: new Set<string>(), scripts: new Set<string>() };
  for (const path of paths) {
    const found = extractPromptAssetRefs(await Bun.file(join(root, path)).text());
    for (const name of found.skills) refs.skills.add(name);
    for (const name of found.scripts) refs.scripts.add(name);
  }
  return refs;
}

export async function loadBuiltinInventory(): Promise<BuiltinInventory> {
  const [
    { SEED_SCRIPTS },
    { loadSeedSkills },
    { loadSeedWorkflowTemplates },
    { loadSeedSchedules },
  ] = await Promise.all([
    import("../src/be/seed-scripts"),
    import("../src/be/seed-skills"),
    import("../src/be/seed/workflows-seeder"),
    import("../src/be/seed/schedules-seeder"),
  ]);
  return {
    scripts: SEED_SCRIPTS,
    skills: await loadSeedSkills(),
    promptRefs: await promptAssetRefs(),
    workflows: loadSeedWorkflowTemplates().map(
      ({ workflow, autoEnableCandidate, templateRecommendsEnabled }) => ({
        ...workflow,
        enabled: resolveSeededEnabled({
          requires: workflow.requires,
          requiredParams: workflow.requiredParams,
          autoEnableCandidate,
          templateRecommendsEnabled,
          env: { SEED_AUTOMATIONS_ENABLED: "true" },
        }),
      }),
    ),
    schedules: loadSeedSchedules(),
  };
}

/** Check the live source inventory without opening storage or resolving external targets. */
export function builtinGroupProblems(
  groups: readonly BuiltinGroup[],
  inventory: BuiltinInventory,
): string[] {
  const problems: string[] = [];
  const owners = Object.fromEntries(
    KINDS.map((kind) => [kind, new Map<string, string>()]),
  ) as Record<GroupKind, Map<string, string>>;
  const groupNames = new Set<string>();
  for (const group of groups) {
    if (!(BUILTIN_EXTENSION_NAMES as readonly string[]).includes(group.name))
      problems.push(`Unknown built-in group: ${group.name}`);
    if (groupNames.has(group.name)) problems.push(`Duplicate built-in group: ${group.name}`);
    groupNames.add(group.name);
    if (group.required !== (group.name === "swarm-core"))
      problems.push(`${group.name}: only swarm-core must be required`);
    if (!group.description.trim()) problems.push(`${group.name}: description is empty`);
    if (!KINDS.some((kind) => group[kind].length > 0))
      problems.push(`${group.name}: the group has no assets`);
    for (const kind of KINDS) {
      const live = new Set(inventory[kind].map(({ name }) => name));
      for (const name of group[kind]) {
        if (!live.has(name)) problems.push(`${group.name}: unknown ${kind} asset ${name}`);
        if (owners[kind].has(name))
          problems.push(
            `Duplicate ${kind} asset ${name}: ${owners[kind].get(name)}, ${group.name}`,
          );
        owners[kind].set(name, group.name);
      }
    }
  }
  for (const name of BUILTIN_EXTENSION_NAMES)
    if (!groupNames.has(name)) problems.push(`Missing built-in group: ${name}`);
  for (const kind of KINDS) {
    const seen = new Set<string>();
    for (const { name } of inventory[kind]) {
      if (seen.has(name)) problems.push(`Duplicate source ${kind} asset: ${name}`);
      seen.add(name);
      if (!owners[kind].has(name)) problems.push(`Unassigned ${kind} asset: ${name}`);
    }
  }
  for (const kind of ["skills", "scripts"] as const) {
    const required = new Set<string>(PROMPT_CORE[kind]);
    for (const { name } of inventory[kind])
      if (inventory.promptRefs[kind].has(name)) required.add(name);
    for (const name of required)
      if (owners[kind].get(name) !== "swarm-core")
        problems.push(`${kind} asset ${name}: default prompts require swarm-core`);
  }

  for (const schedule of inventory.schedules) {
    if (!schedule.targetType) continue;
    const kind = schedule.targetType === "script" ? "scripts" : "workflows";
    const name = schedule.targetType === "script" ? schedule.scriptName : schedule.workflow;
    if (!owners[kind].has(name) || owners[kind].get(name) !== owners.schedules.get(schedule.name))
      problems.push(`schedule ${schedule.name}: ${kind} target ${name} must be in the same group`);
  }

  const observedExternal = new Set<string>();
  for (const workflow of inventory.workflows) {
    const owner = owners.workflows.get(workflow.name);
    for (const node of workflow.definition.nodes.flatMap(workflowExecutionNodes)) {
      if (node.type !== "swarm-script" && node.type !== "sub-workflow") continue;
      const script = node.type === "swarm-script";
      const kind = script ? "scripts" : "workflows";
      const name = script ? node.config.scriptName : node.config.workflowName;
      const scope = script ? node.config.scope : "global";
      if (
        typeof name !== "string" ||
        !name ||
        node.config.scopeId !== undefined ||
        (!script && node.config.workflowId !== undefined)
      ) {
        problems.push(
          `workflow ${workflow.name}, node ${node.id}: target identity cannot be resolved from the catalog`,
        );
        continue;
      }
      const external = EXTERNAL_EDGES.find(
        (edge) =>
          edge.consumer === workflow.name &&
          edge.name === name &&
          edge.scope === scope &&
          edge.kind === (script ? "script" : "workflow"),
      );
      if (external && !inventory[kind].some((asset) => asset.name === name)) {
        observedExternal.add(workflow.name);
        if (workflow.enabled)
          problems.push(
            `workflow ${workflow.name}: an external prerequisite requires a disabled fresh install`,
          );
        continue;
      }
      const targetGroup = owners[kind].get(name);
      if (
        scope !== "global" ||
        !targetGroup ||
        (targetGroup !== owner && targetGroup !== "swarm-core")
      )
        problems.push(
          `workflow ${workflow.name}, node ${node.id}: undeclared ${String(scope)} ${kind} target ${name}`,
        );
    }
  }
  for (const edge of EXTERNAL_EDGES) {
    const owner = owners.workflows.get(edge.consumer);
    const declarations = groups.flatMap((group) =>
      (group.externalPrerequisites ?? []).map((item) => ({ group: group.name, item })),
    );
    const matching = declarations.filter(
      ({ group, item }) =>
        group === owner &&
        item.consumer === edge.consumer &&
        item.kind === edge.kind &&
        item.name === edge.name &&
        item.scope === edge.scope &&
        item.scopeId === undefined,
    );
    if (matching.length !== 1)
      problems.push(
        `workflow ${edge.consumer}: declare exactly one external ${edge.scope} ${edge.kind} ${edge.name} in ${owner}`,
      );
    if (!observedExternal.has(edge.consumer))
      problems.push(
        `workflow ${edge.consumer}: the exact external ${edge.scope} ${edge.kind} ${edge.name} dependency is missing`,
      );
  }
  for (const group of groups)
    for (const item of group.externalPrerequisites ?? [])
      if (
        !EXTERNAL_EDGES.some(
          (edge) =>
            owners.workflows.get(edge.consumer) === group.name &&
            edge.consumer === item.consumer &&
            edge.kind === item.kind &&
            edge.name === item.name &&
            edge.scope === item.scope &&
            item.scopeId === undefined,
        )
      )
        problems.push(
          `${group.name}: unexpected external prerequisite ${item.scope} ${item.kind} ${item.name}`,
        );
  return problems;
}

/** Both dialects use the real validators and the trusted built-in policy. */
export async function checkBuiltinExtensionGroups(
  groups: readonly BuiltinGroup[] = BUILTIN_GROUPS,
): Promise<string[]> {
  const inventory = await loadBuiltinInventory();
  const problems = builtinGroupProblems(groups, inventory);
  if (problems.length) return problems;
  const [{ composeBuiltinCatalog }, { validateBundle }, { preflightAssets }] = await Promise.all([
    import("../src/be/extensions/builtin-catalog"),
    import("../src/be/extensions/validate"),
    import("../src/be/extensions/assets"),
  ]);
  const entries = await composeBuiltinCatalog(groups);
  if (entries.length !== groups.length)
    problems.push("The composer did not return every built-in group");
  for (const group of groups) {
    const matches = entries.filter((entry) => entry.manifest.name === group.name);
    if (matches.length !== 1) {
      problems.push(`${group.name}: the composer must return exactly one entry`);
      continue;
    }
    const entry: TrustedBuiltinEntry = matches[0]!;
    if (entry.builtin.required !== group.required)
      problems.push(`${group.name}: the composer changed the required flag`);
    if (
      JSON.stringify(entry.builtin.externalPrerequisites ?? []) !==
      JSON.stringify(group.externalPrerequisites ?? [])
    )
      problems.push(`${group.name}: the composer changed external prerequisites`);
    for (const dialect of ["sqlite", "postgres"] as const) {
      const label = `${group.name} (${dialect})`;
      const options = {
        policy: builtinPolicy,
        builtinEntry: entry,
        selectedKinds: SEEDED_ASSET_KINDS,
        dialect,
        env: { SEED_AUTOMATIONS_ENABLED: "true" },
      };
      const bundle = effectiveBuiltinBundle(entry, options);
      const validated = await validateBundle(bundle, options);
      if (!validated.ok) problems.push(...validated.diagnostics.map((line) => `${label}: ${line}`));
      const preflight = await preflightAssets(bundle.manifest, bundle.files, options);
      if (!preflight.ok) {
        problems.push(...preflight.diagnostics.map((line) => `${label}: ${line}`));
        continue;
      }
      for (const kind of KINDS) {
        const expected = [...group[kind]].sort();
        const actual = preflight.plan[kind].map(({ name }) => name).sort();
        if (JSON.stringify(actual) !== JSON.stringify(expected))
          problems.push(`${label}: composed ${kind} names differ from the group`);
      }
      if (preflight.plan.skills.some(({ spec }) => spec.scope !== "swarm"))
        problems.push(`${label}: built-in skills must use swarm scope`);
      for (const edge of EXTERNAL_EDGES.filter((item) => group.workflows.includes(item.consumer))) {
        const workflow = preflight.plan.workflows.find(({ name }) => name === edge.consumer);
        if (
          workflow &&
          builtinInitialEnabled(
            options,
            "workflow",
            workflow.name,
            workflow.spec.requires,
            workflow.spec.requiredParams,
          )
        )
          problems.push(`${label}: external consumer ${edge.consumer} must start disabled`);
      }
    }
  }
  return problems;
}

export function printBuiltinGroups(groups: readonly BuiltinGroup[] = BUILTIN_GROUPS): string {
  const lines = ["Group\tRequired\tKind\tScope\tAsset"];
  for (const group of groups) {
    for (const kind of KINDS)
      for (const name of group[kind])
        lines.push(
          `${group.name}\t${group.required}\t${kind}\t${kind === "skills" ? "swarm" : "global"}\t${name}`,
        );
    for (const item of group.externalPrerequisites ?? []) {
      lines.push(
        `${group.name}\t${group.required}\texternal ${item.kind}\t${item.scope}\t${item.name} (workflow ${item.consumer}, disabled)`,
      );
    }
  }
  return lines.join("\n");
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.some((arg) => arg !== "--print" && arg !== "--help")) {
    console.error("Usage: bun --no-env-file scripts/check-builtin-extension-groups.ts [--print]");
    process.exitCode = 1;
  } else if (args.includes("--help")) {
    console.log(
      "Check built-in groups against embedded sources and validate both database dialects.\nUse --print to list asset names and scopes.",
    );
  } else {
    try {
      const problems = await checkBuiltinExtensionGroups();
      if (args.includes("--print")) console.log(printBuiltinGroups());
      if (problems.length) {
        console.error(problems.join("\n"));
        process.exitCode = 1;
      } else console.log("Built-in extension groups passed for SQLite and PostgreSQL.");
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  }
}
