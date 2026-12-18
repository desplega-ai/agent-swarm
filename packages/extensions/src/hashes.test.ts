import { describe, expect, test } from "bun:test";
import {
  bundleContentHash,
  canonicalFiles,
  computeContentHash,
  hashOf,
  scriptHash,
  skillHash,
} from "./hashes";
import type { ExtensionManifest } from "./schemas";
import { parseSkillContent } from "./skill-parser";
import { type ScheduleSpec, type ScriptSpec, type SkillSpec, skillSpecOf } from "./specs";

const mixedCase = { mode: "lite", Mode: "full", _scope: "team" };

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
  });

  test("hashOf drops undefined object entries and ignores key insertion order", () => {
    expect(hashOf({ b: 1, a: 2, omitted: undefined })).toBe(hashOf({ a: 2, b: 1 }));
    expect(hashOf({ mode: "lite", Mode: "full", _scope: "team" })).toBe(
      hashOf({ _scope: "team", Mode: "full", mode: "lite" }),
    );
    expect(hashOf({ z: 1, é: 2, e: 3, Z: 4 })).toBe(hashOf({ Z: 4, e: 3, é: 2, z: 1 }));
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
});
