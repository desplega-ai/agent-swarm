import { describe, expect, test } from "bun:test";
import { parseManifestText } from "./manifest-format";
import { ExtensionManifestSchema } from "./schemas";

const YAML_MANIFEST = `# yaml-language-server: $schema=../manifest.schema.json
name: digest
description: Digest
version: 1.2.0
runtime: api
assets:
  hooks: hooks.ts
  scripts:
    - name: digest-collect
      file: scripts/collect.ts
      description: Collect
  schedules:
    - name: digest-daily
      script: digest-collect
      cronExpression: "0 9 * * *"
      timezone: UTC
      args:
        hours: 24
`;

const JSON_MANIFEST = JSON.stringify({
  name: "digest",
  description: "Digest",
  version: "1.2.0",
  runtime: "api",
  assets: {
    hooks: "hooks.ts",
    scripts: [{ name: "digest-collect", file: "scripts/collect.ts", description: "Collect" }],
    schedules: [
      {
        name: "digest-daily",
        script: "digest-collect",
        cronExpression: "0 9 * * *",
        timezone: "UTC",
        args: { hours: 24 },
      },
    ],
  },
});

function base() {
  return JSON.parse(JSON_MANIFEST) as {
    assets: {
      scripts: Array<Record<string, unknown>>;
      schedules: Array<Record<string, unknown>>;
    } & Record<string, unknown>;
  } & Record<string, unknown>;
}

function issues(manifest: unknown): string[] {
  const parsed = ExtensionManifestSchema.safeParse(manifest);
  return parsed.success ? [] : parsed.error.issues.map((issue) => issue.message);
}

describe("extension manifest format", () => {
  test("YAML and JSON manifests with the same content parse to the same object", () => {
    const fromYaml = parseManifestText("manifest.yaml", YAML_MANIFEST);
    const fromJson = parseManifestText("manifest.json", JSON_MANIFEST);
    expect(fromYaml).toEqual(fromJson);
    expect(parseManifestText("manifest.yml", YAML_MANIFEST)).toEqual(fromJson);
  });

  test("asset names must start with the extension name", () => {
    const manifest = base();
    manifest.assets.scripts[0]!.name = "collect";
    manifest.assets.schedules[0]!.script = "collect";
    expect(issues(manifest)).toContain('script name must start with "digest-"');
  });

  test("unsafe file paths and unknown keys are rejected", () => {
    const unsafe = base();
    unsafe.assets.scripts[0]!.file = "../collect.ts";
    expect(issues(unsafe).length).toBeGreaterThan(0);

    const unknownKey = base();
    unknownKey.assets.scripts[0]!.source = "export default 1";
    expect(issues(unknownKey).length).toBeGreaterThan(0);
  });

  test("a manifest stored before assets shipped still parses", () => {
    expect(
      issues({
        name: "legacy",
        description: "Stored by an inline install",
        version: "1.0.0",
        runtime: "api",
        assets: { hooks: "hooks.ts", skills: [], workflows: [], schedules: [] },
      }),
    ).toEqual([]);
  });

  test("setup is an object with a script, a task or both, and no other key", () => {
    const withSetup = (extra: Record<string, unknown>) => issues({ ...base(), ...extra });
    expect(withSetup({ setup: { task: "prompts/setup.md" } })).toEqual([]);
    expect(withSetup({ setup: {} })).toContain("setup needs a script or a task");
    expect(withSetup({ setup: { task: "prompts/setup.md", steps: [] } })).toContain(
      'Unrecognized key: "steps"',
    );
    expect(withSetup({ setup: ["prompts/setup.md"] }).length).toBeGreaterThan(0);
    expect(withSetup({ setup: { task: "prompts/setup.txt" } })).toContain(
      "setup.task must be the path of a Markdown (.md) file",
    );
    expect(withSetup({ setupTask: "prompts/setup.md" })).toContain('Unrecognized key: "setupTask"');
  });

  test("setup.script names a script of assets.scripts, with optional fixed args", () => {
    const name = `${base().name}-prepare`;
    const withScript = (script: unknown, extra: Record<string, unknown> = {}) =>
      issues({
        ...base(),
        setup: { script, ...extra },
        assets: { scripts: [{ name, file: "scripts/prepare.ts", description: "Prepare" }] },
      });
    expect(withScript({ name })).toEqual([]);
    expect(withScript({ name, args: { days: 7 } }, { task: "prompts/setup.md" })).toEqual([]);
    expect(withScript({ name: "other" })).toContain(
      'setup script "other" is not declared in assets.scripts',
    );
    expect(withScript(name).length).toBeGreaterThan(0);
    expect(withScript({ name, args: [1] }).length).toBeGreaterThan(0);
    expect(withScript({ name, timeoutMs: 1 })).toContain('Unrecognized key: "timeoutMs"');
  });
});
