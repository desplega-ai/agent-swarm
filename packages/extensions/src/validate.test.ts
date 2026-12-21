import { describe, expect, test } from "bun:test";
import { isSafeBundlePath } from "./bundle-path";
import {
  MANIFEST_FILENAMES,
  parseManifestText,
  referencedBundlePaths,
  skillDirs,
} from "./manifest-format";
import type { ExtensionManifest } from "./schemas";
import { validateBundleStructure } from "./validate";

const baseManifest: ExtensionManifest = {
  name: "swarm-reports",
  description: "Reports",
  version: "1.0.0",
  runtime: "api",
  assets: {
    hooks: "hooks.ts",
    scripts: [
      { name: "swarm-reports-daily", file: "scripts/daily-report.ts", description: "Daily" },
    ],
    schedules: [
      {
        name: "swarm-reports-morning",
        script: "swarm-reports-daily",
        cronExpression: "0 9 * * *",
        timezone: "UTC",
        args: { mode: "short" },
      },
    ],
    workflows: [{ file: "workflows/daily.yaml" }],
    skills: [{ dir: "skills/swarm-reports-guide" }],
  },
  homepage: "https://example.com/reports",
  author: "desplega",
  toolSources: ["mcp", "native"],
};

const baseFiles: Record<string, string> = {
  "hooks.ts": "export default () => {};\n",
  "scripts/daily-report.ts": "export default async () => 'ok';\n",
  "workflows/daily.yaml": "name: swarm-reports-daily\n",
  "skills/swarm-reports-guide/SKILL.md":
    "---\nname: swarm-reports-guide\ndescription: Guide\n---\n",
  "skills/swarm-reports-guide/files/notes.md": "notes\n",
};

describe("isSafeBundlePath", () => {
  test("accepts relative POSIX paths and rejects traversal or control characters", () => {
    expect(isSafeBundlePath("hooks.ts")).toBe(true);
    expect(isSafeBundlePath("scripts/daily-report.ts")).toBe(true);
    expect(isSafeBundlePath("a".repeat(256))).toBe(true);

    for (const bad of [
      "",
      "a".repeat(257),
      "/abs.ts",
      "../escape.ts",
      "nested/../escape.ts",
      "./hooks.ts",
      "scripts//daily.ts",
      "scripts\\daily.ts",
      "hooks\0.ts",
    ]) {
      expect(isSafeBundlePath(bad)).toBe(false);
    }
  });
});

describe("manifest-format", () => {
  test("parses YAML and JSON manifests to the same object", () => {
    const yaml = `name: demo
description: Demo
version: 1.2.3
runtime: api
assets:
  hooks: hooks.ts
  scripts:
    - name: demo-run
      file: scripts/run.ts
      description: Run
`;
    const json = JSON.stringify({
      name: "demo",
      description: "Demo",
      version: "1.2.3",
      runtime: "api",
      assets: {
        hooks: "hooks.ts",
        scripts: [{ name: "demo-run", file: "scripts/run.ts", description: "Run" }],
      },
    });
    expect(MANIFEST_FILENAMES).toEqual(["manifest.yaml", "manifest.yml", "manifest.json"]);
    expect(parseManifestText("manifest.yaml", yaml)).toEqual(
      parseManifestText("manifest.json", json),
    );
    expect(parseManifestText("manifest.yml", yaml)).toEqual(
      parseManifestText("manifest.json", json),
    );
  });

  test("rejects unsupported extensions, malformed input, and invalid manifests", () => {
    expect(() => parseManifestText("manifest.toml", "name = 'demo'")).toThrow("unsupported format");
    expect(() => parseManifestText("manifest.json", "{bad")).toThrow("cannot parse");
    expect(() => parseManifestText("manifest.json", JSON.stringify({ name: "demo" }))).toThrow(
      "invalid extension manifest",
    );
  });

  test("error messages name the file and list every manifest issue", () => {
    const message = (filename: string, text: string) => {
      try {
        parseManifestText(filename, text);
      } catch (error) {
        return (error as Error).message;
      }
      throw new Error("Expected parseManifestText to throw");
    };
    expect(message("manifest.json", JSON.stringify({ name: "demo" }))).toBe(
      [
        "manifest.json: invalid extension manifest",
        "  description: Invalid input: expected string, received undefined",
        "  version: Invalid input: expected string, received undefined",
        '  runtime: Invalid option: expected one of "api"|"worker"',
        "  assets: Invalid input: expected object, received undefined",
      ].join("\n"),
    );
    // The rest of the message is Bun's YAML parser error text.
    expect(message("manifest.yaml", "name: [unterminated\n")).toStartWith(
      "manifest.yaml: cannot parse: ",
    );
    expect(message("manifest.txt", "name: demo\n")).toBe(
      "manifest.txt: unsupported format, expected .yaml, .yml or .json",
    );
  });

  test("lists referenced bundle paths and skill directories", () => {
    expect(referencedBundlePaths(baseManifest)).toEqual([
      "hooks.ts",
      "scripts/daily-report.ts",
      "workflows/daily.yaml",
    ]);
    expect(skillDirs(baseManifest)).toEqual(["skills/swarm-reports-guide"]);
  });
});

describe("validateBundleStructure", () => {
  test("accepts a valid bundle with all asset kinds", () => {
    expect(validateBundleStructure({ manifest: baseManifest, files: baseFiles })).toEqual({
      ok: true,
      manifest: baseManifest,
    });
  });

  test("assets.hooks is optional, and a set hooks path must name a file", () => {
    const scriptsOnly = { ...baseManifest, assets: { scripts: baseManifest.assets.scripts } };
    const scriptFiles = { "scripts/daily-report.ts": "export default async () => 'ok';\n" };
    expect(validateBundleStructure({ manifest: scriptsOnly, files: scriptFiles })).toEqual({
      ok: true,
      manifest: scriptsOnly,
    });
    // Without assets.hooks, a hooks file is a file the manifest does not reference.
    expect(
      validateBundleStructure({
        manifest: scriptsOnly,
        files: { ...scriptFiles, "hooks.ts": "export default () => {};\n" },
      }),
    ).toEqual({
      ok: false,
      diagnostics: ["Files not referenced by the manifest are not allowed: hooks.ts"],
    });

    const { "hooks.ts": _hooks, ...filesWithoutHook } = baseFiles;
    expect(validateBundleStructure({ manifest: baseManifest, files: filesWithoutHook })).toEqual({
      ok: false,
      diagnostics: ['assets.hooks "hooks.ts" does not name a file in files'],
    });
  });

  test("rejects worker runtime and unsafe file paths", () => {
    expect(
      validateBundleStructure({
        manifest: { ...baseManifest, runtime: "worker" },
        files: baseFiles,
      }),
    ).toEqual({
      ok: false,
      diagnostics: ['runtime "worker" is not supported in v1'],
    });

    expect(
      validateBundleStructure({
        manifest: baseManifest,
        files: { ...baseFiles, "../escape.ts": "", "nested/../escape.ts": "" },
      }),
    ).toEqual({
      ok: false,
      diagnostics: [
        'Unsafe extension file path: "../escape.ts"',
        'Unsafe extension file path: "nested/../escape.ts"',
      ],
    });
  });

  test("rejects missing referenced files and unreferenced extra files", () => {
    const {
      "workflows/daily.yaml": _workflow,
      "skills/swarm-reports-guide/SKILL.md": _skill,
      ...missingFiles
    } = baseFiles;
    expect(validateBundleStructure({ manifest: baseManifest, files: missingFiles })).toEqual({
      ok: false,
      diagnostics: [
        'Referenced file "workflows/daily.yaml" is missing from files',
        'Referenced file "skills/swarm-reports-guide/SKILL.md" is missing from files',
      ],
    });

    expect(
      validateBundleStructure({
        manifest: baseManifest,
        files: {
          ...baseFiles,
          "skills/swarm-reports-guide/stray.md": "stray",
          "orphan.ts": "orphan",
        },
      }),
    ).toEqual({
      ok: false,
      diagnostics: [
        "Files not referenced by the manifest are not allowed: skills/swarm-reports-guide/stray.md, orphan.ts",
      ],
    });
  });
});

describe("manifest schema diagnostics", () => {
  test("every rejected manifest keeps its exact diagnostics", () => {
    const scripts = [{ name: "demo-run", file: "scripts/run.ts", description: "Run" }];
    const base = {
      name: "demo",
      description: "Demo",
      version: "1.0.0",
      runtime: "api",
      assets: {
        hooks: "hooks.ts",
        scripts,
        schedules: [{ name: "demo-hourly", script: "demo-run", intervalMs: 3_600_000 }],
      },
    };
    const withAssets = (assets: Record<string, unknown>) => ({ ...base, assets });
    const withSchedule = (schedule: Record<string, unknown>) =>
      withAssets({ hooks: "hooks.ts", scripts, schedules: [schedule] });
    const badPath =
      "Must be a relative POSIX file path without empty, dot, or parent segments, at most 256 characters";
    const noHooksNoAssets = "An extension needs hooks or at least one asset";

    const cases: Array<[label: string, manifest: unknown, diagnostics: string[]]> = [
      ["no hooks and no assets", withAssets({}), [`assets: ${noHooksNoAssets}`]],
      [
        "no hooks and empty asset lists",
        withAssets({ scripts: [] }),
        [`assets: ${noHooksNoAssets}`],
      ],
      ["bad hooks path", withAssets({ hooks: "../escape.ts" }), [`assets.hooks: ${badPath}`]],
      [
        "bad script path",
        withAssets({ hooks: "hooks.ts", scripts: [{ ...scripts[0], file: "/abs.ts" }] }),
        [`assets.scripts.0.file: ${badPath}`],
      ],
      [
        "bad workflow path",
        withAssets({ hooks: "hooks.ts", workflows: [{ file: "a\\b.yaml" }] }),
        [`assets.workflows.0.file: ${badPath}`],
      ],
      [
        "bad skill dir",
        withAssets({ hooks: "hooks.ts", skills: [{ dir: "skills//guide" }] }),
        [`assets.skills.0.dir: ${badPath}`],
      ],
      [
        "schedule without a target",
        withSchedule({ name: "demo-none", intervalMs: 60 }),
        ["assets.schedules.0: schedule needs exactly one target: script, workflow or task"],
      ],
      [
        "schedule with two targets",
        withSchedule({
          name: "demo-two",
          script: "demo-run",
          workflow: "demo-flow",
          intervalMs: 60,
        }),
        ["assets.schedules.0: schedule needs exactly one target: script, workflow or task"],
      ],
      [
        "fields of another target",
        withSchedule({
          name: "demo-stray",
          task: "prompts/daily.md",
          args: { a: 1 },
          intervalMs: 60,
        }),
        ['assets.schedules.0.args: schedule field "args" belongs to another target'],
      ],
      [
        "task fields on a script target",
        withSchedule({
          name: "demo-stray2",
          script: "demo-run",
          taskType: "digest",
          tags: ["a"],
          modelTier: "smol",
          intervalMs: 60,
        }),
        [
          'assets.schedules.0.taskType: schedule field "taskType" belongs to another target',
          'assets.schedules.0.tags: schedule field "tags" belongs to another target',
          'assets.schedules.0.modelTier: schedule field "modelTier" belongs to another target',
        ],
      ],
      [
        "reserved task type, repeated placeholders, non-Markdown prompt",
        withSchedule({
          name: "demo-task",
          task: "prompts/daily.txt",
          taskType: "deferred",
          placeholders: ["REPO_URL", "REPO_URL"],
          intervalMs: 60,
        }),
        [
          "assets.schedules.0.task: schedule task must be the path of a Markdown (.md) file",
          'assets.schedules.0.taskType: task type "deferred" is reserved for the swarm',
          "assets.schedules.0.placeholders: schedule placeholders must not repeat a value",
        ],
      ],
      [
        "a bad placeholder name",
        withSchedule({
          name: "demo-flow",
          workflow: "demo-report",
          placeholders: ["1BAD"],
          intervalMs: 60,
        }),
        [
          "assets.schedules.0.placeholders.0: must start with a letter and hold only letters, digits and _ (at most 64 characters)",
        ],
      ],
      [
        "unprefixed workflow target",
        withSchedule({ name: "demo-flow", workflow: "other-flow", intervalMs: 60 }),
        ['assets.schedules.0.workflow: schedule workflow must start with "demo-"'],
      ],
      [
        "schedule undeclared script",
        withSchedule({ name: "demo-o", script: "demo-missing", intervalMs: 60 }),
        [
          'assets.schedules.0.script: schedule script "demo-missing" is not declared in assets.scripts',
        ],
      ],
      [
        "schedule missing timing",
        withSchedule({ name: "demo-nt", script: "demo-run" }),
        ["assets.schedules.0: schedule needs exactly one of cronExpression or intervalMs"],
      ],
      [
        "schedule both timings",
        withSchedule({
          name: "demo-b",
          script: "demo-run",
          cronExpression: "0 9 * * *",
          intervalMs: 60,
        }),
        ["assets.schedules.0: schedule needs exactly one of cronExpression or intervalMs"],
      ],
      [
        "unknown top-level field",
        { ...base, extra: true },
        ['manifest: Unrecognized key: "extra"'],
      ],
      [
        "unknown assets field",
        withAssets({ hooks: "hooks.ts", extra: [] }),
        ['assets: Unrecognized key: "extra"'],
      ],
      [
        "unknown schedule field",
        withSchedule({ name: "demo-x", script: "demo-run", intervalMs: 60, extra: 1 }),
        ['assets.schedules.0: Unrecognized key: "extra"'],
      ],
      [
        "unprefixed script",
        withAssets({
          hooks: "hooks.ts",
          scripts: [{ name: "run", file: "a.ts", description: "R" }],
        }),
        ['assets.scripts.0.name: script name must start with "demo-"'],
      ],
      ["invalid semver", { ...base, version: "1.0" }, ["version: must be a semantic version"]],
      [
        "uppercase name",
        { ...base, name: "Demo" },
        [
          "name: must be a lowercase slug",
          'assets.scripts.0.name: script name must start with "Demo-"',
          'assets.schedules.0.name: schedule name must start with "Demo-"',
        ],
      ],
      [
        "empty toolSources",
        { ...base, toolSources: [] },
        ["toolSources: Too small: expected array to have >=1 items"],
      ],
    ];

    for (const [label, manifest, diagnostics] of cases) {
      expect(validateBundleStructure({ manifest, files: {} }), label).toEqual({
        ok: false,
        diagnostics,
      });
    }
  });

  test("rejects built-in-only metadata fields in external and built-in manifests", () => {
    const manifestWith = (extra: Record<string, unknown>) => ({
      ...baseManifest,
      ...extra,
    });
    const cases: Array<[string, unknown, string]> = [
      ["top-level retired", manifestWith({ retired: ["old"] }), 'Unrecognized key: "retired"'],
      [
        "skill systemDefault",
        {
          ...baseManifest,
          assets: {
            skills: [{ dir: "skills/swarm-reports-guide", systemDefault: true }],
          },
        },
        'Unrecognized key: "systemDefault"',
      ],
      [
        "schedule autoEnableCandidate",
        {
          ...baseManifest,
          assets: {
            schedules: [
              {
                name: "swarm-reports-morning",
                task: "prompts/morning.md",
                cronExpression: "0 9 * * *",
                autoEnableCandidate: true,
              },
            ],
          },
        },
        'Unrecognized key: "autoEnableCandidate"',
      ],
      [
        "script adoptHashes",
        {
          ...baseManifest,
          assets: {
            scripts: [
              {
                name: "swarm-reports-daily",
                file: "scripts/daily-report.ts",
                description: "Daily",
                adoptHashes: ["abc"],
              },
            ],
          },
        },
        'Unrecognized key: "adoptHashes"',
      ],
    ];
    for (const [label, manifest, expected] of cases) {
      const strict = validateBundleStructure({ manifest, files: baseFiles });
      expect(strict.ok, `${label} (default)`).toBe(false);
      if (!strict.ok) expect(strict.diagnostics.join("\n")).toContain(expected);

      const builtin = validateBundleStructure(
        { manifest, files: baseFiles },
        { requireNamePrefix: false, allowBuiltinScheduleMetadata: true },
      );
      expect(builtin.ok, `${label} (builtin)`).toBe(false);
      if (!builtin.ok) expect(builtin.diagnostics.join("\n")).toContain(expected);
    }
  });

  test("trusted built-in options waive only prefix and seeded schedule metadata", () => {
    const builtinManifest = {
      name: "swarm-reports",
      description: "Built-in reports",
      version: "1.0.0",
      runtime: "api",
      assets: {
        scripts: [{ name: "swarm-update-check", file: "scripts/check.ts", description: "Check" }],
        workflows: [{ file: "workflows/dreaming.yaml" }],
        schedules: [
          {
            name: "daily-swarm-update-check",
            script: "swarm-update-check",
            cronExpression: "0 9 * * *",
            taskType: "Daily Agent-Swarm Update Check",
            tags: ["operations", "release"],
          },
          {
            name: "dreaming-daily",
            workflow: "dreaming",
            cronExpression: "0 3 * * *",
            taskType: "Dreaming Daily Trigger",
            tags: ["memory"],
          },
          {
            name: "daily-status-report",
            task: "prompts/daily.md",
            cronExpression: "0 18 * * *",
            taskType: "Daily Status Report",
            tags: ["operations"],
          },
        ],
      },
    };
    const files = {
      "scripts/check.ts": "export default async () => 'ok';\n",
      "workflows/dreaming.yaml": "name: dreaming\n",
      "prompts/daily.md": "Summarize daily status.\n",
    };

    // Strict default rejects unprefixed names and legacy schedule metadata.
    const rejected = validateBundleStructure({ manifest: builtinManifest, files });
    expect(rejected.ok).toBe(false);

    // Built-in options accept them while still checking structure and files.
    const accepted = validateBundleStructure(
      { manifest: builtinManifest, files },
      { requireNamePrefix: false, allowBuiltinScheduleMetadata: true },
    );
    expect(accepted.ok).toBe(true);

    // Reserved task types (any case) and duplicate names still fail under built-in options.
    const reserved = validateBundleStructure(
      {
        manifest: {
          ...builtinManifest,
          assets: {
            schedules: [
              {
                name: "daily-status-report",
                task: "prompts/daily.md",
                cronExpression: "0 18 * * *",
                taskType: "Deferred",
              },
            ],
          },
        },
        files: { "prompts/daily.md": "Hi\n" },
      },
      { requireNamePrefix: false, allowBuiltinScheduleMetadata: true },
    );
    expect(reserved.ok).toBe(false);
    if (!reserved.ok) {
      expect(reserved.diagnostics).toContain(
        'assets.schedules.0.taskType: task type "Deferred" is reserved for the swarm',
      );
    }

    // modelTier still belongs only to task targets, even under built-in options.
    const strayModelTier = validateBundleStructure(
      {
        manifest: {
          ...builtinManifest,
          assets: {
            scripts: builtinManifest.assets.scripts,
            schedules: [
              {
                name: "daily-swarm-update-check",
                script: "swarm-update-check",
                cronExpression: "0 9 * * *",
                modelTier: "smol",
              },
            ],
          },
        },
        files: { "scripts/check.ts": files["scripts/check.ts"] },
      },
      { requireNamePrefix: false, allowBuiltinScheduleMetadata: true },
    );
    expect(strayModelTier.ok).toBe(false);
    if (!strayModelTier.ok) {
      expect(strayModelTier.diagnostics).toContain(
        'assets.schedules.0.modelTier: schedule field "modelTier" belongs to another target',
      );
    }
  });
});
