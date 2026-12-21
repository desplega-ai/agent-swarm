import { describe, expect, test } from "bun:test";
import {
  bundleContentHash,
  canonicalFiles,
  computeContentHash,
  hashOf,
  scheduleHash,
  scriptHash,
  skillHash,
  workflowHash,
} from "./hashes";
import type { ExtensionManifest } from "./schemas";
import { parseSkillContent } from "./skill-parser";
import { type ScheduleSpec, type ScriptSpec, type SkillSpec, skillSpecOf } from "./specs";

const mixedCase = { mode: "lite", Mode: "full", _scope: "team" };

function reverseKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reverseKeys);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .reverse()
      .map(([key, nested]) => [key, reverseKeys(nested)]),
  );
}

const script: ScriptSpec = {
  source: "export default async () => 'ok';\n",
  description: "Daily report",
  intent: "Summarize the day",
  signatureJson: '{"args":{}}',
  argsJsonSchema: null,
  fsMode: "none",
};

const schedule: ScheduleSpec = {
  name: "daily-report",
  description: null,
  targetType: "script",
  workflowId: null,
  taskTemplate: null,
  scriptName: "daily-report",
  cronExpression: "0 9 * * *",
  intervalMs: null,
  timezone: "UTC",
  scriptArgs: mixedCase,
};

const workflow = {
  name: "daily-review",
  description: "Review",
  definition: { nodes: [{ id: "start", type: "agent-task", config: mixedCase }] },
  triggers: [],
  cooldown: null,
  input: null,
  triggerSchema: null,
};

const skill: SkillSpec = {
  name: "daily-notes",
  description: "Notes",
  content: "# Notes\n",
  scope: "swarm",
  systemDefault: false,
  allowedTools: null,
  model: null,
  effort: null,
  context: null,
  agent: null,
  disableModelInvocation: false,
  userInvocable: true,
  sourceUrl: null,
  sourceRepo: null,
  sourcePath: null,
  sourceBranch: "main",
  sourceHash: null,
  isComplex: true,
};

describe("hashes", () => {
  test("computeContentHash returns hex SHA-256 digests", () => {
    expect(computeContentHash("")).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    expect(computeContentHash("hello")).toBe(
      "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
    );
    expect(computeContentHash("café naïve über 東京 🚀")).toBe(
      "97837ece1629edcf5ac1987fd7400a0b7102cc7816ebe1dfabbe727709e249d9",
    );
  });

  test("computeContentHash matches the Bun.CryptoHasher digest that src/be/db uses", () => {
    for (const text of ["", "hello world", "café naïve über 東京 🚀"]) {
      const hasher = new Bun.CryptoHasher("sha256");
      hasher.update(text);
      expect(computeContentHash(text)).toBe(hasher.digest("hex"));
    }
  });

  test("hashOf drops undefined object entries and ignores key insertion order", () => {
    expect(hashOf({ b: 1, a: 2, omitted: undefined })).toBe(hashOf({ a: 2, b: 1 }));
    expect(hashOf({ mode: "lite", Mode: "full", _scope: "team" })).toBe(
      hashOf({ _scope: "team", Mode: "full", mode: "lite" }),
    );
    expect(hashOf({ z: 1, é: 2, e: 3, Z: 4 })).toBe(hashOf({ Z: 4, e: 3, é: 2, z: 1 }));
  });

  test("hashOf digests of mixed-case, non-ASCII, undefined and null inputs", () => {
    const cases: Array<[input: unknown, digest: string]> = [
      [
        {
          Z: 1,
          z: 2,
          A: 3,
          a: 4,
          Ä: 5,
          ä: 6,
          é: 7,
          e: 8,
          _scope: "team",
          Mode: "full",
          mode: "lite",
          omitted: undefined,
          nested: { Über: true, uber: false, Café: "sí", cafe: "si" },
        },
        "eec8e1ade311edcae8636d60d653ec54de015e017c18a0edc70032202228728f",
      ],
      [[1, undefined], "28f6766b5fb80e872afcf27841930088024e6e9fd95a0a0d8df076b911376978"],
      [
        { a: null, nested: { b: null } },
        "82a644f6c732b03315006397a5375bf25598cc20a608d2e616d4c4e2709d9d00",
      ],
    ];
    for (const [input, digest] of cases) {
      expect(hashOf(input)).toBe(digest);
      expect(hashOf(reverseKeys(input))).toBe(digest);
    }
  });

  test("hashOf keeps insertion order for keys that localeCompare treats as equal", () => {
    // NFC "\u00e9" and NFD "e\u0301" compare equal, so the stable sort keeps their order.
    expect(hashOf({ "\u00e9": "nfc", "e\u0301": "nfd" })).toBe(
      "9eeb6f5bb8ac2229ea002e57acb2c553df33c467f1034c1cfd4147d244e22c6f",
    );
    expect(hashOf({ "e\u0301": "nfd", "\u00e9": "nfc" })).toBe(
      "2571d7f8a735ecac7c10838f25335b0a0a2f665ebc75a5bd3398c77af13efd98",
    );
  });

  test("asset digests preserve main production formats", () => {
    expect({
      script: scriptHash(script),
      schedule: hashOf(schedule),
      workflow: hashOf(workflow),
      skill: skillHash(skill, [
        { path: "files/b.md", content: "b" },
        { path: "files/B.md", content: "B" },
      ]),
    }).toEqual({
      script: "13a7967c27ff12f77c5943cbd3f50942cbd942808a7f3db29500d7cfb83df0fe",
      schedule: "87fec646b84a3f5bb22b82e870b74c159cbda3f5d1d39e86dd97ff77d1d86740",
      workflow: "6ffc15fee93e1ed96858339b2e48554cbcaa19d8039dd799b0f11ed1825bba1b",
      skill: "a52d462df9b87f11b0424d3f9c87237fe2076763f4d2eaaf2fa81036a6fcbb14",
    });
  });

  test("a schedule or workflow without targets, placeholders or requires keeps its package hash", () => {
    // The package fields before agent-task and workflow targets (extensions stack, step 7.5).
    const { name, description, targetType, workflowId, taskTemplate, scriptName, scriptArgs } =
      schedule;
    expect(scheduleHash(schedule)).toBe(
      hashOf({ name, description, targetType, workflowId, taskTemplate, scriptName, scriptArgs }),
    );
    expect(workflowHash(workflow)).toBe(
      hashOf({
        name: workflow.name,
        definition: workflow.definition,
        triggerSchema: workflow.triggerSchema,
      }),
    );
  });

  test("targets, placeholders and requires are package content; the model tier and tags are not", () => {
    const task: ScheduleSpec = {
      ...schedule,
      targetType: "agent-task",
      taskTemplate: "Summarize {{REPO_URL}}",
      scriptName: "",
      scriptArgs: {},
      taskType: "digest",
      tags: ["daily"],
      requiredParams: ["REPO_URL"],
      requires: ["github"],
    };
    const hash = scheduleHash(task);
    for (const changed of [
      { taskType: "report" },
      { requiredParams: ["REPO"] },
      { requires: ["slack"] },
      { taskTemplate: "Other" },
    ]) {
      expect(scheduleHash({ ...task, ...changed })).not.toBe(hash);
    }
    expect(scheduleHash({ ...task, modelTier: "smart" })).toBe(hash);
    // Tags are an operator setting for every target: the package only seeds them.
    expect(scheduleHash({ ...task, tags: ["weekly"] })).toBe(hash);
    expect(scheduleHash({ ...task, tags: undefined })).toBe(hash);
    expect(scheduleHash({ ...task, cronExpression: "0 10 * * *" })).toBe(hash);
    const target: ScheduleSpec = {
      ...schedule,
      targetType: "workflow",
      workflowName: "daily-flow",
    };
    expect(scheduleHash({ ...target, workflowName: "other-flow" })).not.toBe(scheduleHash(target));
    expect(workflowHash({ ...workflow, requires: ["slack"] })).not.toBe(workflowHash(workflow));
    expect(workflowHash({ ...workflow, requiredParams: ["X"] })).not.toBe(workflowHash(workflow));
  });

  test("non-ASCII script and skill digests", () => {
    expect(
      scriptHash({
        source: "export default async (args: { café: string }) => args.café;\n",
        description: "Echo café",
        intent: "Return café",
        signatureJson: '{"args":{"café":"string"}}',
        argsJsonSchema: '{"type":"object","properties":{"café":{"type":"string"}}}',
        fsMode: "none",
      }),
    ).toBe("785fc74e887571c9a3ceedf4a27fab0edceaeb4584f666b9c61fa86ab2e92a37");

    const content = "---\nname: demo-skill\ndescription: Skill café\n---\n# Body\n";
    const spec = skillSpecOf(content, parseSkillContent(content), true);
    expect(spec).toEqual({
      name: "demo-skill",
      description: "Skill café",
      content,
      scope: "global",
      systemDefault: false,
      allowedTools: null,
      model: null,
      effort: null,
      context: null,
      agent: null,
      disableModelInvocation: false,
      userInvocable: true,
      sourceUrl: null,
      sourceRepo: null,
      sourcePath: null,
      sourceBranch: "main",
      sourceHash: null,
      isComplex: true,
    });
    expect(
      skillHash(spec, [
        { path: "files/Z.md", content: "Z" },
        { path: "files/b.md", content: "b" },
        { path: "files/B.md", content: "B" },
        { path: "files/é.md", content: "é" },
        { path: "files/e.md", content: "e" },
      ]),
    ).toBe("ce016beb4ae9001a401a785d0e1885f9d2f4d618ef7c2073ec3f30ec450db1f3");
  });

  test("skillSpecOf and skillHash normalize file order and parsed frontmatter", () => {
    const raw = `---
name: demo-guide
description: Guide text
allowed-tools: bash
disable-model-invocation: true
---
Body line
`;
    const parsed = parseSkillContent(raw);
    const spec = skillSpecOf(raw, parsed, true);
    expect(spec.name).toBe("demo-guide");
    expect(spec.scope).toBe("global");
    expect(spec.disableModelInvocation).toBe(true);
    expect(spec.userInvocable).toBe(true);
    expect(spec.isComplex).toBe(true);

    const filesA = [
      { path: "b.md", content: "b" },
      { path: "a.md", content: "a" },
    ];
    const filesB = [
      { path: "a.md", content: "a" },
      { path: "b.md", content: "b" },
    ];
    expect(skillHash(spec, filesA)).toBe(skillHash(spec, filesB));

    const swarmSpec = skillSpecOf(raw, parsed, false, {
      scope: "swarm",
      systemDefault: true,
      userInvocable: false,
    });
    expect(swarmSpec.scope).toBe("swarm");
    expect(swarmSpec.systemDefault).toBe(true);
    expect(swarmSpec.userInvocable).toBe(false);
    expect(swarmSpec.isComplex).toBe(false);
    expect(skillHash(swarmSpec, [])).not.toBe(skillHash(skillSpecOf(raw, parsed, false), []));
  });

  test("bundleContentHash sorts file paths with localeCompare and preserves manifest order", () => {
    const manifest: ExtensionManifest = {
      version: "1.0.0",
      runtime: "api",
      name: "swarm-reports",
      description: "Reports",
      assets: {
        hooks: "hooks.ts",
        scripts: [
          { file: "scripts/daily.ts", name: "swarm-reports-daily", description: "Daily report" },
          { file: "scripts/Weekly.ts", name: "swarm-reports-weekly", description: "Weekly report" },
        ],
      },
    };
    const filesA = {
      "scripts/Weekly.ts": "export default async () => 'weekly';\n",
      "hooks.ts": "export default () => {};\n",
      "scripts/daily.ts": "export default async () => 'daily';\n",
    };
    const filesB = {
      "scripts/daily.ts": "export default async () => 'daily';\n",
      "scripts/Weekly.ts": "export default async () => 'weekly';\n",
      "hooks.ts": "export default () => {};\n",
    };

    // localeCompare puts "daily" before "Weekly". Code-unit order would not.
    expect(Object.keys(canonicalFiles(filesA))).toEqual([
      "hooks.ts",
      "scripts/daily.ts",
      "scripts/Weekly.ts",
    ]);
    expect(bundleContentHash(manifest, filesA)).toBe(bundleContentHash(manifest, filesB));
    // Digest from main's src/be/extensions/db.ts helpers at 9c32333ac4.
    expect(bundleContentHash(manifest, filesA)).toBe(
      "bdc430e3b372c63f09ba2a63bb395976f16d92bfaf18655ae5e3277c6d29b463",
    );
  });

  test("bundleContentHash of mixed-case and non-ASCII skill file paths", () => {
    const manifest: ExtensionManifest = {
      version: "1.0.0",
      runtime: "api",
      name: "mixed-case-bundle",
      description: "Mixed-case and non-ASCII paths",
      assets: {
        hooks: "hooks.ts",
        scripts: [
          { file: "scripts/Weekly.ts", name: "mixed-case-bundle-weekly", description: "Weekly" },
          { file: "scripts/daily.ts", name: "mixed-case-bundle-daily", description: "Daily" },
        ],
        skills: [{ dir: "skills/mixed-case-bundle-guide" }],
      },
    };
    const files: Record<string, string> = {
      "scripts/Weekly.ts": "export default async () => 'weekly';\n",
      "skills/mixed-case-bundle-guide/files/é.md": "é",
      "skills/mixed-case-bundle-guide/files/e.md": "e",
      "skills/mixed-case-bundle-guide/files/B.md": "B",
      "skills/mixed-case-bundle-guide/files/b.md": "b",
      "skills/mixed-case-bundle-guide/SKILL.md":
        "---\nname: mixed-case-bundle-guide\ndescription: Guide\n---\n",
      "scripts/daily.ts": "export default async () => 'daily';\n",
      "hooks.ts": "export default () => {};\n",
    };
    // Same digest as main's installExtension stored as contentHash at ed5b187f0c.
    expect(bundleContentHash(manifest, files)).toBe(
      "a9c0dea85735ac81b0d9f552c52444c2e934396fe0574ec54fc042a25bd3f2c5",
    );
  });
});
