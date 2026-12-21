import { describe, expect, test } from "bun:test";
import { preflightAssets } from "../src/be/extensions/assets";
import {
  composeBuiltinCatalog,
  getBuiltinCatalogEntry,
  selectBuiltinCatalogEntries,
} from "../src/be/extensions/builtin-catalog";
import {
  BUILTIN_CORE_REQUIRED_ASSETS,
  BUILTIN_EXTENSION_GROUPS,
  BUILTIN_EXTERNAL_PREREQUISITES,
  BUILTIN_RETIRED_ASSETS,
  type BuiltinGroupDefinition,
  builtinAutomationMeta,
} from "../src/be/extensions/builtin-groups";
import { builtinPolicy, defaultPolicy } from "../src/be/extensions/install-policy";
import { validateBundle } from "../src/be/extensions/validate";
import { loadSeedSchedules } from "../src/be/seed/schedules-seeder";
import { loadSeedWorkflows } from "../src/be/seed/workflows-seeder";
import { SEED_SCRIPTS } from "../src/be/seed-scripts";
import appSyncRunSrc from "../src/be/seed-scripts/catalog/app-sync-run.ts" with { type: "text" };
import { loadSeedSkills } from "../src/be/seed-skills";
import { renderDialectSections } from "../src/be/seed-skills/render";
import {
  checkBuiltinExtensionGroups,
  checkGroupDefinitions,
  extractWorkflowScriptRefs,
  formatGroupTable,
  inspectWorkflowScriptRefs,
} from "./check-builtin-extension-groups";

describe("check-builtin-extension-groups", () => {
  test("passes on the live built-in groups and composed catalog (including script typecheck)", async () => {
    const problems = await checkBuiltinExtensionGroups();
    expect(problems).toEqual([]);
  }, 30_000);

  test("extracts both direct and foreach-array swarm-script references from dreaming", () => {
    const dreaming = loadSeedWorkflows().find((wf) => wf.name === "dreaming");
    expect(dreaming).toBeDefined();
    const scriptNames = new Set(extractWorkflowScriptRefs(dreaming!).map((r) => r.script));
    for (const audit of [
      "failure-taxonomy",
      "script-latency-headroom",
      "script-storm-scan",
      "stalled-approvals-scan",
      "workflow-silent-gate-scan",
      "context-budget-gate",
    ]) {
      expect(scriptNames.has(audit)).toBe(true);
    }
    expect(scriptNames.has("dreaming-gather")).toBe(true);
    expect(scriptNames.has("procmem-mine")).toBe(true);
  });

  test("resolves per-item foreach scope and rejects unresolved or empty workflow script references", async () => {
    const skills = await loadSeedSkills();
    const workflows = loadSeedWorkflows();
    const schedules = loadSeedSchedules();
    const dreaming = workflows.find((wf) => wf.name === "dreaming")!;
    const base = {
      groups: BUILTIN_EXTENSION_GROUPS,
      externalPrerequisites: BUILTIN_EXTERNAL_PREREQUISITES,
      retiredAssets: BUILTIN_RETIRED_ASSETS,
      coreRequired: BUILTIN_CORE_REQUIRED_ASSETS,
      scripts: SEED_SCRIPTS,
      skills,
      schedules,
    };

    const cloneDreaming = () => structuredClone(dreaming);

    // P1.H1: foreach body scope `{{item.scope}}` with `agent` on failure-taxonomy must fail.
    const agentAuditDreaming = cloneDreaming();
    const auditsNode = agentAuditDreaming.definition.nodes.find((n) => n.id === "audits")!;
    const over = auditsNode.config.over as Array<Record<string, unknown>>;
    for (const item of over) {
      item.scope = item.name === "failure-taxonomy" ? "agent" : "global";
    }
    (auditsNode.config.body as { config: Record<string, unknown> }).config.scope = "{{item.scope}}";

    const inspected = inspectWorkflowScriptRefs(agentAuditDreaming);
    expect(inspected.problems).toEqual([]);
    expect(inspected.refs).toContainEqual({ script: "failure-taxonomy", scope: "agent" });
    expect(inspected.refs).toContainEqual({ script: "script-storm-scan", scope: "global" });

    const withAgentAudit = workflows.map((wf) =>
      wf.name === "dreaming" ? agentAuditDreaming : wf,
    );
    expect(checkGroupDefinitions({ ...base, workflows: withAgentAudit })).toContainEqual(
      expect.stringContaining('calls unseeded agent script "failure-taxonomy"'),
    );

    // P1.H1: typo `{{item.nam}}` must be rejected instead of silently dropped.
    const typoNameDreaming = cloneDreaming();
    const typoNode = typoNameDreaming.definition.nodes.find((n) => n.id === "audits")!;
    (typoNode.config.body as { config: Record<string, unknown> }).config.scriptName =
      "{{item.nam}}";
    expect(
      checkGroupDefinitions({
        ...base,
        workflows: workflows.map((wf) => (wf.name === "dreaming" ? typoNameDreaming : wf)),
      }),
    ).toContainEqual(expect.stringContaining('empty or unresolved scriptName "{{item.nam}}"'));

    // Typo in item scope `{{item.scop}}` and empty direct scriptName must both fail.
    const typoScopeDreaming = cloneDreaming();
    const scopeNode = typoScopeDreaming.definition.nodes.find((n) => n.id === "audits")!;
    (scopeNode.config.body as { config: Record<string, unknown> }).config.scope = "{{item.scop}}";
    expect(inspectWorkflowScriptRefs(typoScopeDreaming).problems).toContainEqual(
      expect.stringContaining('empty or unresolved scope "{{item.scop}}"'),
    );

    const emptyDirectDreaming = cloneDreaming();
    const gatherNode = emptyDirectDreaming.definition.nodes.find((n) => n.id === "gather")!;
    gatherNode.config.scriptName = "";
    expect(inspectWorkflowScriptRefs(emptyDirectDreaming).problems).toContainEqual(
      expect.stringContaining('empty or unresolved scriptName ""'),
    );
  });

  test("rejects unassigned, duplicated group/source, and unknown assets", async () => {
    const skills = await loadSeedSkills();
    const workflows = loadSeedWorkflows();
    const schedules = loadSeedSchedules();
    const base = {
      externalPrerequisites: BUILTIN_EXTERNAL_PREREQUISITES,
      retiredAssets: BUILTIN_RETIRED_ASSETS,
      coreRequired: BUILTIN_CORE_REQUIRED_ASSETS,
      scripts: SEED_SCRIPTS,
      skills,
      workflows,
      schedules,
    };

    const missingOne: BuiltinGroupDefinition[] = BUILTIN_EXTENSION_GROUPS.map((g) =>
      g.name === "swarm-core" ? { ...g, scripts: g.scripts.filter((n) => n !== "text-diff") } : g,
    );
    expect(checkGroupDefinitions({ ...base, groups: missingOne })).toContainEqual(
      expect.stringContaining('unassigned seeded script "text-diff"'),
    );

    const dupOne: BuiltinGroupDefinition[] = BUILTIN_EXTENSION_GROUPS.map((g) =>
      g.name === "swarm-reports" ? { ...g, scripts: [...g.scripts, "text-diff"] } : g,
    );
    expect(checkGroupDefinitions({ ...base, groups: dupOne })).toContainEqual(
      expect.stringContaining('duplicate script "text-diff"'),
    );

    // P1.H2: duplicated seed source within a kind must be rejected instead of collapsed by Set.
    const dreaming = workflows.find((w) => w.name === "dreaming")!;
    expect(
      checkGroupDefinitions({
        ...base,
        groups: BUILTIN_EXTENSION_GROUPS,
        workflows: [...workflows, dreaming],
      }),
    ).toContainEqual(
      expect.stringContaining('duplicate seeded workflow "dreaming" in seed sources'),
    );
    expect(
      checkGroupDefinitions({
        ...base,
        groups: BUILTIN_EXTENSION_GROUPS,
        scripts: [...SEED_SCRIPTS, SEED_SCRIPTS[0]!],
      }),
    ).toContainEqual(
      expect.stringContaining(`duplicate seeded script "${SEED_SCRIPTS[0]!.name}" in seed sources`),
    );

    const unknownOne: BuiltinGroupDefinition[] = BUILTIN_EXTENSION_GROUPS.map((g) =>
      g.name === "swarm-reports" ? { ...g, skills: ["does-not-exist"] } : g,
    );
    expect(checkGroupDefinitions({ ...base, groups: unknownOne })).toContainEqual(
      expect.stringContaining('unknown seeded skill "does-not-exist"'),
    );
  });

  test("rejects core-required drift, prompt/core references to optional assets, split schedule/target, misplaced workflow script, and undeclared prerequisites", async () => {
    const skills = await loadSeedSkills();
    const workflows = loadSeedWorkflows();
    const schedules = loadSeedSchedules();
    const base = {
      externalPrerequisites: BUILTIN_EXTERNAL_PREREQUISITES,
      retiredAssets: BUILTIN_RETIRED_ASSETS,
      coreRequired: BUILTIN_CORE_REQUIRED_ASSETS,
      scripts: SEED_SCRIPTS,
      skills,
      workflows,
      schedules,
    };

    for (const skillName of ["code-quality", "pages"] as const) {
      const movedCoreSkill: BuiltinGroupDefinition[] = BUILTIN_EXTENSION_GROUPS.map((g) => {
        if (g.name === "swarm-core")
          return { ...g, skills: g.skills.filter((s) => s !== skillName) };
        if (g.name === "swarm-github") return { ...g, skills: [...g.skills, skillName] };
        return g;
      });
      expect(checkGroupDefinitions({ ...base, groups: movedCoreSkill })).toContainEqual(
        expect.stringContaining(`core-required skill "${skillName}" must belong to "swarm-core"`),
      );
    }

    // Prompt reference scanner catches moving a prompt-named skill even without coreRequired list.
    const movedPromptSkill: BuiltinGroupDefinition[] = BUILTIN_EXTENSION_GROUPS.map((g) => {
      if (g.name === "swarm-core")
        return { ...g, skills: g.skills.filter((s) => s !== "researching") };
      if (g.name === "swarm-dev-workflow") return { ...g, skills: [...g.skills, "researching"] };
      return g;
    });
    expect(
      checkGroupDefinitions({
        ...base,
        coreRequired: { scripts: [], skills: [] },
        groups: movedPromptSkill,
      }),
    ).toContainEqual(
      expect.stringMatching(
        /src\/prompts\/session-templates\.ts:\d+:.*optional skill "researching"/,
      ),
    );

    // Core skill reference scanner catches a core skill naming a script in an optional group.
    const movedCoreSkillScript: BuiltinGroupDefinition[] = BUILTIN_EXTENSION_GROUPS.map((g) => {
      if (g.name === "swarm-core")
        return { ...g, scripts: g.scripts.filter((s) => s !== "pr-review-prep") };
      if (g.name === "swarm-github") return { ...g, scripts: [...g.scripts, "pr-review-prep"] };
      return g;
    });
    expect(
      checkGroupDefinitions({
        ...base,
        coreRequired: { scripts: [], skills: [] },
        groups: movedCoreSkillScript,
      }),
    ).toContainEqual(
      expect.stringMatching(
        /templates\/skills\/code-quality\/SKILL\.md:\d+:.*swarm-core skill "code-quality" references optional script "pr-review-prep"/,
      ),
    );

    // P2.H2 + P3.H1: moving a `desplega:`-qualified dependency of core `implementing` back out
    // fails both the shipped qualified-name scanner and the core-required check.
    for (const qualifiedDep of ["phase-running", "ask-user", "delegate-work"] as const) {
      const movedQualifiedDep: BuiltinGroupDefinition[] = BUILTIN_EXTENSION_GROUPS.map((g) => {
        if (g.name === "swarm-core")
          return { ...g, skills: g.skills.filter((s) => s !== qualifiedDep) };
        if (g.name === "swarm-dev-workflow") return { ...g, skills: [...g.skills, qualifiedDep] };
        return g;
      });
      expect(
        checkGroupDefinitions({
          ...base,
          coreRequired: { scripts: [], skills: [] },
          groups: movedQualifiedDep,
        }),
      ).toContainEqual(
        expect.stringMatching(
          new RegExp(
            `templates/skills/implementing/SKILL\\.md:\\d+:.*swarm-core skill "implementing" references optional skill "${qualifiedDep}"`,
          ),
        ),
      );
      expect(checkGroupDefinitions({ ...base, groups: movedQualifiedDep })).toContainEqual(
        expect.stringContaining(
          `core-required skill "${qualifiedDep}" must belong to "swarm-core"`,
        ),
      );
    }

    // Qualified `/desplega:<name>` form (both backticked and bare) is caught independently.
    const qualifiedPromptProblems = checkGroupDefinitions({
      ...base,
      groups: BUILTIN_EXTENSION_GROUPS,
      promptFiles: [
        {
          path: "src/prompts/test-qualified.ts",
          content:
            "Use `/desplega:brainstorming` first.\nOr invoke /desplega:brainstorming directly.\n",
        },
      ],
      referenceAllowlist: [
        {
          asset: "comms",
          referencedFrom: "skill:slack-interaction",
          reason:
            "Names the user's metadata.comms preference field on manage-user rather than the comms skill.",
        },
      ],
    });
    expect(qualifiedPromptProblems).toContainEqual(
      expect.stringContaining(
        'src/prompts/test-qualified.ts:1: prompt references optional skill "brainstorming"',
      ),
    );
    expect(qualifiedPromptProblems).toContainEqual(
      expect.stringContaining(
        'src/prompts/test-qualified.ts:2: prompt references optional skill "brainstorming"',
      ),
    );

    // Cross-optional script-to-script reference is rejected (must stay in same group or swarm-core).
    const crossOptionalScripts = SEED_SCRIPTS.map((s) =>
      s.name === "linear-issue"
        ? { ...s, source: `${s.source}\n// runScript(ctx, "star-history-refresh")\n` }
        : s,
    );
    expect(
      checkGroupDefinitions({
        ...base,
        groups: BUILTIN_EXTENSION_GROUPS,
        scripts: crossOptionalScripts,
      }),
    ).toContainEqual(
      expect.stringMatching(
        /src\/be\/seed-scripts\/catalog\/linear-issue\.ts:\d+:.*script "linear-issue" \(swarm-integrations\) references script "star-history-refresh" in optional group "swarm-github"/,
      ),
    );

    const splitSchedule: BuiltinGroupDefinition[] = BUILTIN_EXTENSION_GROUPS.map((g) => {
      if (g.name === "swarm-reports")
        return { ...g, scripts: g.scripts.filter((s) => s !== "swarm-update-check") };
      if (g.name === "swarm-core") return { ...g, scripts: [...g.scripts, "swarm-update-check"] };
      return g;
    });
    expect(checkGroupDefinitions({ ...base, groups: splitSchedule })).toContainEqual(
      expect.stringContaining('schedule "daily-swarm-update-check"'),
    );

    const movedAuditScript: BuiltinGroupDefinition[] = BUILTIN_EXTENSION_GROUPS.map((g) => {
      if (g.name === "swarm-dreaming")
        return { ...g, scripts: g.scripts.filter((s) => s !== "failure-taxonomy") };
      if (g.name === "swarm-reports") return { ...g, scripts: [...g.scripts, "failure-taxonomy"] };
      return g;
    });
    expect(checkGroupDefinitions({ ...base, groups: movedAuditScript })).toContainEqual(
      expect.stringContaining(
        'workflow "dreaming" (swarm-dreaming) calls script "failure-taxonomy"',
      ),
    );

    expect(
      checkGroupDefinitions({
        ...base,
        groups: BUILTIN_EXTENSION_GROUPS,
        externalPrerequisites: [],
      }),
    ).toContainEqual(expect.stringContaining("claude-code-changelog-check"));

    expect(
      checkGroupDefinitions({
        ...base,
        groups: BUILTIN_EXTENSION_GROUPS,
        retiredAssets: [
          ...BUILTIN_RETIRED_ASSETS,
          {
            kind: "skill",
            name: "memory",
            reason: "Overlap test should be rejected by the check.",
          },
        ],
      }),
    ).toContainEqual(
      expect.stringContaining('retired skill "memory" overlaps a live seeded asset'),
    );
  });

  test("formats the markdown summary table and per-group assignments for --print", () => {
    const table = formatGroupTable();
    expect(table).toContain("`swarm-core`");
    expect(table).toContain("`swarm-integrations`");
    expect(table).toContain("claude-code-changelog-check");
    expect(table).toContain("`artifacts`");

    // P1.H3: verify live group ownership assignments appear below the totals.
    const coreSection = table.split("### `swarm-core` (required)")[1]?.split("### `")[0] ?? "";
    expect(coreSection).toContain("`app-sync-run`");
    expect(coreSection).toContain("`pages`");
    expect(coreSection).toContain("`pr-review-prep`");
    expect(coreSection).toContain("`phase-running`");
    const devSection =
      table.split("### `swarm-dev-workflow` (optional)")[1]?.split("### `")[0] ?? "";
    expect(devSection).toContain("`brainstorming`");
    expect(devSection).toContain("`comms`");
    const dreamingSection =
      table.split("### `swarm-dreaming` (optional)")[1]?.split("### `")[0] ?? "";
    expect(dreamingSection).toContain("`dreaming`");
    expect(dreamingSection).toContain("`dreaming-daily`");
  });
});

describe("composeBuiltinCatalog", () => {
  test("produces byte-identical script sources to SEED_SCRIPTS, including app-sync-run", async () => {
    const catalog = await composeBuiltinCatalog();
    const composedScripts = new Map<string, string>();
    for (const entry of Object.values(catalog)) {
      for (const script of entry.manifest.assets.scripts ?? []) {
        composedScripts.set(script.name, entry.files[script.file]!);
      }
    }

    expect(composedScripts.size).toBe(SEED_SCRIPTS.length);
    for (const seeded of SEED_SCRIPTS) {
      expect(composedScripts.get(seeded.name)).toBe(seeded.source);
    }
    expect(composedScripts.get("app-sync-run")).toBe(appSyncRunSrc as unknown as string);
  });

  test("preserves skill content, bundled files, systemDefault/userInvocable, adoptHashes, and automation gates", async () => {
    const catalog = await composeBuiltinCatalog();
    const seededSkills = await loadSeedSkills();
    const composedSkills = new Map<string, { content: string; files: Record<string, string> }>();

    for (const entry of Object.values(catalog)) {
      expect(entry.manifest.assets.hooks).toBeUndefined();
      const trusted = await validateBundle(
        { manifest: entry.manifest, files: entry.files },
        builtinPolicy,
      );
      expect(trusted.ok).toBe(true);
      const untrusted = await validateBundle(
        { manifest: entry.manifest, files: entry.files },
        defaultPolicy,
      );
      if (entry.manifest.assets.scripts?.length || entry.manifest.assets.schedules?.length) {
        expect(untrusted.ok).toBe(false);
      } else {
        // Skill-only bundles fail defaultPolicy in preflightAssets on unprefixed SKILL.md names.
        const untrustedPreflight = await preflightAssets(entry.manifest, entry.files, {
          runsAsExtension: true,
        });
        expect(untrustedPreflight.ok).toBe(false);
      }

      for (const skill of entry.manifest.assets.skills ?? []) {
        const name = skill.dir.split("/").pop()!;
        const prefix = `${skill.dir}/files/`;
        const bundled: Record<string, string> = {};
        for (const [filePath, fileContent] of Object.entries(entry.files)) {
          if (filePath.startsWith(prefix)) bundled[filePath.slice(prefix.length)] = fileContent;
        }
        composedSkills.set(name, {
          content: entry.files[`${skill.dir}/SKILL.md`]!,
          files: bundled,
        });
      }
    }

    expect(composedSkills.size).toBe(seededSkills.length);
    for (const skill of seededSkills) {
      const composed = composedSkills.get(skill.name);
      expect(composed?.content).toBe(skill.content);
      expect(Object.keys(composed?.files ?? {}).sort()).toEqual(
        skill.files.map((f) => f.path).sort(),
      );
      for (const bundled of skill.files) {
        expect(composed?.files[bundled.path]).toBe(bundled.content);
      }
    }

    expect(catalog["swarm-core"].required).toBe(true);
    expect(catalog["swarm-core"].metadata.retired?.skill).toHaveLength(13);
    expect(catalog["swarm-core"].metadata.skills?.["taste-minimalist-skill"]).toEqual({
      systemDefault: false,
      userInvocable: true,
    });
    expect(catalog["swarm-core"].metadata.skills?.["chat-sdk"]).toEqual({
      systemDefault: false,
      userInvocable: true,
    });
    expect(catalog["swarm-integrations"].metadata.skills?.["attio-interaction"]).toEqual({
      systemDefault: true,
      userInvocable: false,
    });
    expect(catalog["swarm-dreaming"].metadata.scripts?.["procmem-mine"]?.adoptHashes).toHaveLength(
      1,
    );
    expect(catalog["swarm-reports"].metadata.schedules?.["daily-compounding-reflection"]).toEqual({
      autoEnableCandidate: true,
      templateRecommendsEnabled: false,
    });
    expect(catalog["swarm-dreaming"].metadata.workflows?.dreaming).toEqual(
      builtinAutomationMeta("workflow", "dreaming"),
    );
  });

  test("renders dialect sections for sqlite and postgres and handles enabledKinds filtering", async () => {
    const sqlite = await composeBuiltinCatalog({ dialect: "sqlite" });
    const postgres = await composeBuiltinCatalog({ dialect: "postgres" });

    const seededDbGuidance = (await loadSeedSkills()).find((s) => s.name === "db-query-guidance")!;
    expect(sqlite["swarm-core"].files["skills/db-query-guidance/SKILL.md"]).toBe(
      renderDialectSections(seededDbGuidance.content, "sqlite"),
    );
    expect(postgres["swarm-core"].files["skills/db-query-guidance/SKILL.md"]).toBe(
      renderDialectSections(seededDbGuidance.content, "postgres"),
    );
    expect(sqlite["swarm-core"].files["skills/db-query-guidance/SKILL.md"]).not.toBe(
      postgres["swarm-core"].files["skills/db-query-guidance/SKILL.md"],
    );

    const seededBlocker = loadSeedSchedules().find((s) => s.name === "daily-blocker-digest")!;
    expect(sqlite["swarm-reports"].files["schedules/daily-blocker-digest.md"]).toBe(
      renderDialectSections(seededBlocker.taskTemplate, "sqlite"),
    );
    expect(postgres["swarm-reports"].files["schedules/daily-blocker-digest.md"]).toBe(
      renderDialectSections(seededBlocker.taskTemplate, "postgres"),
    );

    const emptyFiltered = await composeBuiltinCatalog({ enabledKinds: new Set() });
    expect(selectBuiltinCatalogEntries(emptyFiltered, new Set())).toEqual([]);
    // Manifests remain valid even when all kinds are toggled off.
    for (const entry of Object.values(emptyFiltered)) {
      const check = await validateBundle(
        { manifest: entry.manifest, files: entry.files },
        builtinPolicy,
      );
      expect(check.ok).toBe(true);
    }

    const scriptsOnly = selectBuiltinCatalogEntries(sqlite, new Set(["script"]));
    expect(scriptsOnly.map((e) => e.manifest.name)).toEqual([
      "swarm-core",
      "swarm-dreaming",
      "swarm-reports",
      "swarm-github",
      "swarm-integrations",
    ]);

    expect((await getBuiltinCatalogEntry("swarm-core"))?.required).toBe(true);
    expect(await getBuiltinCatalogEntry("not-a-builtin")).toBeNull();
  });
});
