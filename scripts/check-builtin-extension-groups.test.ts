import { beforeAll, describe, expect, test } from "bun:test";
import { BUILTIN_GROUPS } from "@desplega/extensions/builtin-groups";
import {
  type BuiltinInventory,
  builtinGroupProblems,
  checkBuiltinExtensionGroups,
  extractPromptAssetRefs,
  loadBuiltinInventory,
  printBuiltinGroups,
} from "./check-builtin-extension-groups";

let inventory: BuiltinInventory;
beforeAll(async () => {
  inventory = await loadBuiltinInventory();
});

function groups() {
  return BUILTIN_GROUPS.map((group) => ({
    ...group,
    scripts: [...group.scripts],
    workflows: [...group.workflows],
    schedules: [...group.schedules],
    skills: [...group.skills],
    externalPrerequisites: group.externalPrerequisites?.map((item) => ({ ...item })),
  }));
}

function workflows() {
  return inventory.workflows.map((workflow) => structuredClone(workflow));
}

describe("built-in grouping contracts", () => {
  test("covers each embedded asset exactly once", () => {
    expect(builtinGroupProblems(BUILTIN_GROUPS, inventory)).toEqual([]);
  });

  test("requires every reserved group and only requires core", () => {
    const changed = groups();
    changed[1]!.name = "swarm-core";
    changed[1]!.required = true;
    expect(builtinGroupProblems(changed, inventory).join("\n")).toContain(
      "Duplicate built-in group: swarm-core",
    );
    expect(builtinGroupProblems(changed, inventory).join("\n")).toContain(
      "Missing built-in group: swarm-dev-workflow",
    );
    const optional = groups();
    optional[0]!.required = false;
    optional[1]!.required = true;
    expect(
      builtinGroupProblems(optional, inventory).filter((line) => line.includes("must be required")),
    ).toHaveLength(2);
  });

  test("rejects unknown groups, empty descriptions and empty groups", () => {
    const changed = groups();
    const empty = { ...changed[1]!, name: "unexpected", description: " ", scripts: [], skills: [] };
    expect(
      builtinGroupProblems([...changed, empty] as unknown as typeof BUILTIN_GROUPS, inventory).join(
        "\n",
      ),
    ).toContain("Unknown built-in group: unexpected");
    const problems = builtinGroupProblems(
      [{ ...changed[1]!, description: " ", skills: [] }, ...changed.filter((_, i) => i !== 1)],
      inventory,
    );
    expect(problems.join("\n")).toContain("description is empty");
    expect(problems.join("\n")).toContain("the group has no assets");
  });

  test("identifies missing, duplicate and nonexistent names by kind", () => {
    const changed = groups();
    changed[0]!.scripts = changed[0]!.scripts.filter((name) => name !== "fetch-readable");
    changed[0]!.skills.push("apps");
    changed[1]!.skills.push("apps", "unknown-skill");
    const problems = builtinGroupProblems(changed, inventory).join("\n");
    expect(problems).toContain("Unassigned scripts asset: fetch-readable");
    expect(problems).toContain("Duplicate skills asset apps: swarm-core, swarm-core");
    expect(problems).toContain("Duplicate skills asset apps: swarm-core, swarm-dev-workflow");
    expect(problems).toContain("unknown skills asset unknown-skill");
    expect(
      builtinGroupProblems(BUILTIN_GROUPS, {
        ...inventory,
        scripts: [...inventory.scripts, inventory.scripts[0]!],
      }).join("\n"),
    ).toContain(`Duplicate source scripts asset: ${inventory.scripts[0]!.name}`);
  });

  test("rejects an incomplete group before catalog composition", async () => {
    const changed = groups();
    changed[0]!.scripts = changed[0]!.scripts.filter((name) => name !== "fetch-readable");
    expect(await checkBuiltinExtensionGroups(changed)).toContain(
      "Unassigned scripts asset: fetch-readable",
    );
  });

  test.each([
    ["skills", "work-on-task"],
    ["skills", "db-query-guidance"],
    ["scripts", "slack-thread-flatten"],
  ] as const)("keeps prompt and tool references in core (%s, %s)", (kind, name) => {
    const changed = groups();
    changed[0]![kind] = changed[0]![kind].filter((asset) => asset !== name);
    changed[1]![kind].push(name);
    expect(builtinGroupProblems(changed, inventory)).toContain(
      `${kind} asset ${name}: default prompts require swarm-core`,
    );
  });

  test("does not treat parameter names as required skills and parses explicit tool refs", () => {
    expect(inventory.promptRefs.skills.has("learning")).toBe(false);
    expect(inventory.promptRefs.skills.has("db-query-guidance")).toBe(true);
    expect(inventory.promptRefs.skills.has("ui-spec")).toBe(true);
    expect(inventory.promptRefs.scripts.has("slack-thread-flatten")).toBe(true);
    const moved = groups();
    moved[0]!.skills = moved[0]!.skills.filter((asset) => asset !== "learning");
    moved[1]!.skills.push("learning");
    expect(builtinGroupProblems(moved, inventory)).toEqual([]);

    const refs = extractPromptAssetRefs(
      [
        "Pass a lesson as \\`learning\\` on \\`store-progress\\`; status \\`reviewing\\` is ignored.",
        "See the db-query-guidance skill and the \\`pages\\` and \\`apps\\` skills.",
        "Load the memory skill; use global scripts \\`schedule-health\\` and \\`task-failure-audit\\`.",
        "A task that names a skill (\\`researching\\`, \\`planning\\`) runs the design-system-seed script.",
        "Do not leak the \\`delegate\\` skill into script references.",
      ].join("\n"),
    );
    expect([...refs.skills].sort()).toEqual([
      "apps",
      "db-query-guidance",
      "delegate",
      "memory",
      "pages",
      "planning",
      "researching",
    ]);
    expect([...refs.scripts].sort()).toEqual([
      "design-system-seed",
      "schedule-health",
      "task-failure-audit",
    ]);
  });

  test.each([
    "dreaming-daily",
    "daily-swarm-update-check",
  ])("keeps schedule %s with its target", (name) => {
    const changed = groups();
    for (const group of changed)
      group.schedules = group.schedules.filter((schedule) => schedule !== name);
    changed[0]!.schedules.push(name);
    expect(builtinGroupProblems(changed, inventory).join("\n")).toContain(`schedule ${name}:`);
  });

  test("checks exact schedule target names", () => {
    const schedules = inventory.schedules.map((schedule) =>
      schedule.targetType === "script"
        ? { ...schedule, scriptName: "missing-script" }
        : schedule.targetType === "workflow"
          ? { ...schedule, workflow: "missing-workflow" }
          : schedule,
    );
    const problems = builtinGroupProblems(BUILTIN_GROUPS, { ...inventory, schedules }).join("\n");
    expect(problems).toContain("scripts target missing-script");
    expect(problems).toContain("workflows target missing-workflow");
  });

  test("allows workflow scripts in core and rejects another optional group", () => {
    const changed = groups();
    changed[2]!.scripts = changed[2]!.scripts.filter((name) => name !== "dreaming-gather");
    changed[0]!.scripts.push("dreaming-gather");
    expect(builtinGroupProblems(changed, inventory)).toEqual([]);
    changed[0]!.scripts.pop();
    changed[1]!.scripts.push("dreaming-gather");
    expect(builtinGroupProblems(changed, inventory).join("\n")).toContain(
      "undeclared global scripts target dreaming-gather",
    );
  });

  test("checks nested foreach bodies and validation executors", () => {
    const changed = workflows();
    const workflow = changed.find(({ name }) => name === "dreaming")!;
    workflow.definition.nodes.push({
      id: "nested",
      type: "foreach",
      config: {
        body: {
          type: "foreach",
          config: {
            body: { type: "swarm-script", config: { scriptName: "missing-body", scope: "global" } },
          },
        },
      },
      validation: {
        mustPass: false,
        executor: "swarm-script",
        config: { scriptName: "missing-validation", scope: "global" },
      },
    });
    const problems = builtinGroupProblems(BUILTIN_GROUPS, {
      ...inventory,
      workflows: changed,
    }).join("\n");
    expect(problems).toContain("scripts target missing-body");
    expect(problems).toContain("scripts target missing-validation");
  });

  test.each([
    "claude-code-changelog-watch",
    "pr-review-status-sweep",
  ])("requires exact declaration for %s", (consumer) => {
    const changed = groups();
    const owner = changed.find((group) => group.workflows.includes(consumer))!;
    const declaration = owner.externalPrerequisites![0]!;
    for (const invalid of [
      {
        ...declaration,
        scope: declaration.scope === "agent" ? ("global" as const) : ("agent" as const),
      },
      { ...declaration, scopeId: "arbitrary-agent" },
      { ...declaration, name: "other-target" },
      { ...declaration, consumer: "other-consumer" },
      { ...declaration, kind: "workflow" as const },
    ]) {
      owner.externalPrerequisites = [invalid];
      expect(builtinGroupProblems(changed, inventory).join("\n")).toContain(
        `workflow ${consumer}: declare exactly one`,
      );
    }
    owner.externalPrerequisites = [declaration, declaration];
    expect(builtinGroupProblems(changed, inventory).join("\n")).toContain(
      `workflow ${consumer}: declare exactly one`,
    );
    owner.externalPrerequisites = [];
    changed[0]!.externalPrerequisites = [declaration];
    expect(builtinGroupProblems(changed, inventory).join("\n")).toContain(
      `workflow ${consumer}: declare exactly one`,
    );
  });

  test("rejects unknown prerequisites, wrong consumers and scope changes", () => {
    const changed = workflows();
    const consumer = changed.find(({ name }) => name === "claude-code-changelog-watch")!;
    consumer.definition.nodes.find((node) => node.type === "swarm-script")!.config.scope = "agent";
    changed
      .find(({ name }) => name === "autopilot")!
      .definition.nodes.push({
        id: "wrong-consumer",
        type: "swarm-script",
        config: { scriptName: "claude-code-changelog-check", scope: "global" },
      });
    const problems = builtinGroupProblems(BUILTIN_GROUPS, {
      ...inventory,
      workflows: changed,
    }).join("\n");
    expect(problems).toContain("undeclared agent scripts target claude-code-changelog-check");
    expect(problems).toContain(
      "workflow autopilot, node wrong-consumer: undeclared global scripts target claude-code-changelog-check",
    );
    const declarations = groups();
    declarations[0]!.externalPrerequisites = [
      { consumer: "unexpected-consumer", kind: "script", scope: "global", name: "unexpected" },
    ];
    expect(builtinGroupProblems(declarations, inventory).join("\n")).toContain(
      "unexpected external prerequisite global script unexpected",
    );
  });

  test("requires the actual prerequisite edge and disabled fresh consumers", () => {
    const changed = workflows();
    const consumer = changed.find(({ name }) => name === "pr-review-status-sweep")!;
    consumer.enabled = true;
    expect(
      builtinGroupProblems(BUILTIN_GROUPS, { ...inventory, workflows: changed }).join("\n"),
    ).toContain(
      "workflow pr-review-status-sweep: an external prerequisite requires a disabled fresh install",
    );
    consumer.definition.nodes = consumer.definition.nodes.filter(
      (node) => node.type !== "swarm-script",
    );
    expect(
      builtinGroupProblems(BUILTIN_GROUPS, { ...inventory, workflows: changed }).join("\n"),
    ).toContain("the exact external agent script pr-review-status-sweep dependency is missing");
  });

  test("prints every asset with its scope and exact external consumers", () => {
    const printed = printBuiltinGroups();
    expect(printed).toContain("swarm-core\ttrue\tskills\tswarm\tplanning");
    expect(printed).toContain(
      "swarm-reports\tfalse\texternal script\tglobal\tclaude-code-changelog-check (workflow claude-code-changelog-watch, disabled)",
    );
    expect(printed).toContain(
      "swarm-github\tfalse\texternal script\tagent\tpr-review-status-sweep (workflow pr-review-status-sweep, disabled)",
    );
    expect(printed.split("\n")).toHaveLength(
      3 +
        inventory.scripts.length +
        inventory.skills.length +
        inventory.schedules.length +
        inventory.workflows.length,
    );
  });
});
