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

  test("requires assets.hooks and rejects missing hook files", () => {
    const missingField = validateBundleStructure({
      manifest: { ...baseManifest, assets: { scripts: baseManifest.assets.scripts } },
      files: { "scripts/daily-report.ts": "export default async () => 'ok';\n" },
    });
    expect(missingField.ok).toBe(false);
    if (!missingField.ok) {
      expect(missingField.diagnostics.join("\n")).toContain("assets.hooks");
    }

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
        'Unsafe bundle file path: "../escape.ts"',
        'Unsafe bundle file path: "nested/../escape.ts"',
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

  test("enforces asset name prefixes, script references, schedule triggers, and strict shapes", () => {
    expect(
      validateBundleStructure({
        manifest: {
          ...baseManifest,
          assets: {
            hooks: "hooks.ts",
            scripts: [
              { name: "daily-report", file: "scripts/daily-report.ts", description: "Daily" },
            ],
          },
        },
        files: {
          "hooks.ts": baseFiles["hooks.ts"]!,
          "scripts/daily-report.ts": baseFiles["scripts/daily-report.ts"]!,
        },
      }),
    ).toEqual({
      ok: false,
      diagnostics: ['assets.scripts.0.name: script name must start with "swarm-reports-"'],
    });

    expect(
      validateBundleStructure({
        manifest: {
          ...baseManifest,
          assets: {
            hooks: "hooks.ts",
            schedules: [
              { name: "swarm-reports-orphan", script: "swarm-reports-missing", intervalMs: 60_000 },
            ],
          },
        },
        files: { "hooks.ts": baseFiles["hooks.ts"]! },
      }),
    ).toEqual({
      ok: false,
      diagnostics: [
        'assets.schedules.0.script: schedule script "swarm-reports-missing" is not declared in assets.scripts',
      ],
    });

    expect(
      validateBundleStructure({
        manifest: {
          ...baseManifest,
          assets: {
            hooks: "hooks.ts",
            schedules: [{ name: "swarm-reports-no-script", intervalMs: 60_000 }],
          },
        },
        files: { "hooks.ts": baseFiles["hooks.ts"]! },
      }).ok,
    ).toBe(false);

    expect(
      validateBundleStructure({ manifest: { ...baseManifest, extra: true }, files: baseFiles }).ok,
    ).toBe(false);
  });
});
