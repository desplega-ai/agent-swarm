import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { isSafeBundlePath as pkgIsSafeBundlePath } from "@desplega/extensions/bundle-path";
import {
  bundleContentHash as pkgBundleContentHash,
  computeContentHash as pkgComputeContentHash,
  hashOf as pkgHashOf,
  scriptHash as pkgScriptHash,
  skillHash as pkgSkillHash,
} from "@desplega/extensions/hashes";
import {
  MANIFEST_FILENAMES as PKG_MANIFEST_FILENAMES,
  parseManifestText as pkgParseManifestText,
  referencedBundlePaths as pkgReferencedBundlePaths,
  skillDirs as pkgSkillDirs,
} from "@desplega/extensions/manifest-format";
import { ExtensionManifestSchema as PkgExtensionManifestSchema } from "@desplega/extensions/schemas";
import { parseSkillContent as pkgParseSkillContent } from "@desplega/extensions/skill-parser";
import { skillSpecOf as pkgSkillSpecOf } from "@desplega/extensions/specs";
import { validateBundleStructure as pkgValidateBundleStructure } from "@desplega/extensions/validate";
import { closeDb, initDb } from "../be/db";
import { computeContentHash as mainComputeContentHash } from "../be/db/context-versions";
import {
  hashOf as mainHashOf,
  scriptHash as mainScriptHash,
  skillHash as mainSkillHash,
  skillSpecOf as mainSkillSpecOf,
} from "../be/extensions/assets";
import { installExtension } from "../be/extensions/db";
import { validateBundle as mainValidateBundle } from "../be/extensions/validate";
import { parseSkillContent as mainParseSkillContent } from "../be/skill-parser";
import { isSafeBundlePath as mainIsSafeBundlePath } from "../extensions/bundle-path";
import {
  MANIFEST_FILENAMES as MAIN_MANIFEST_FILENAMES,
  parseManifestText as mainParseManifestText,
  referencedBundlePaths as mainReferencedBundlePaths,
  skillDirs as mainSkillDirs,
} from "../extensions/manifest-format";
import {
  type ExtensionManifest as MainExtensionManifest,
  ExtensionManifestSchema as MainExtensionManifestSchema,
} from "../types";
import { loadBundleFixture } from "./fixtures/extensions/load";

const FIXTURES_DIR = join(import.meta.dir, "fixtures/extensions");

function errorMessage(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("Expected function to throw");
}

function reverseKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reverseKeys);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .reverse()
      .map(([key, nested]) => [key, reverseKeys(nested)]),
  );
}

describe("@desplega/extensions parity with main", () => {
  beforeAll(() => {
    initDb(":memory:");
  });

  afterAll(() => {
    closeDb();
  });

  test("manifest parsing and path helpers match main across all fixtures and error cases", async () => {
    expect(PKG_MANIFEST_FILENAMES).toEqual(MAIN_MANIFEST_FILENAMES);
    const names = readdirSync(FIXTURES_DIR, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    expect(names.length).toBeGreaterThan(0);

    for (const name of names) {
      const rawText = await Bun.file(join(FIXTURES_DIR, name, "manifest.json")).text();
      const raw = JSON.parse(rawText) as unknown;
      const mainParsed = MainExtensionManifestSchema.safeParse(raw);
      const pkgParsed = PkgExtensionManifestSchema.safeParse(raw);

      expect(pkgParsed.success).toBe(mainParsed.success);
      if (mainParsed.success && pkgParsed.success) {
        expect(pkgParsed.data).toEqual(mainParsed.data);
        expect(pkgReferencedBundlePaths(pkgParsed.data)).toEqual(
          mainReferencedBundlePaths(mainParsed.data),
        );
        expect(pkgSkillDirs(pkgParsed.data)).toEqual(mainSkillDirs(mainParsed.data));
        expect(pkgParseManifestText("manifest.json", rawText)).toEqual(
          mainParseManifestText("manifest.json", rawText),
        );
      } else {
        expect(pkgParsed.error?.issues).toEqual(mainParsed.error?.issues);
      }
    }

    const errorCases: Array<[filename: string, text: string]> = [
      ["manifest.json", JSON.stringify({ name: "demo" })],
      ["manifest.yaml", "name: [unterminated\n"],
      ["manifest.txt", "name: demo\n"],
    ];
    for (const [filename, text] of errorCases) {
      expect(errorMessage(() => pkgParseManifestText(filename, text))).toBe(
        errorMessage(() => mainParseManifestText(filename, text)),
      );
    }
  });

  test("manifest schema rejects invalid manifests with identical Zod issues", () => {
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

    const invalidCases: Array<[string, unknown]> = [
      ["missing hooks", withAssets({ scripts })],
      ["empty assets", withAssets({})],
      ["bad hooks path", withAssets({ hooks: "../escape.ts" })],
      [
        "bad script path",
        withAssets({ hooks: "hooks.ts", scripts: [{ ...scripts[0], file: "/abs.ts" }] }),
      ],
      ["bad workflow path", withAssets({ hooks: "hooks.ts", workflows: [{ file: "a\\b.yaml" }] })],
      ["bad skill dir", withAssets({ hooks: "hooks.ts", skills: [{ dir: "skills//guide" }] })],
      ["schedule without script", withSchedule({ name: "demo-none", intervalMs: 60 })],
      [
        "schedule undeclared script",
        withSchedule({ name: "demo-o", script: "demo-missing", intervalMs: 60 }),
      ],
      ["schedule missing timing", withSchedule({ name: "demo-nt", script: "demo-run" })],
      [
        "schedule both timings",
        withSchedule({
          name: "demo-b",
          script: "demo-run",
          cronExpression: "0 9 * * *",
          intervalMs: 60,
        }),
      ],
      ["unknown top-level field", { ...base, extra: true }],
      ["unknown assets field", withAssets({ hooks: "hooks.ts", extra: [] })],
      [
        "unknown schedule field",
        withSchedule({ name: "demo-x", script: "demo-run", intervalMs: 60, extra: 1 }),
      ],
      [
        "unprefixed script",
        withAssets({
          hooks: "hooks.ts",
          scripts: [{ name: "run", file: "a.ts", description: "R" }],
        }),
      ],
      ["invalid semver", { ...base, version: "1.0" }],
      ["uppercase name", { ...base, name: "Demo" }],
      ["empty toolSources", { ...base, toolSources: [] }],
    ];

    for (const [label, input] of invalidCases) {
      const mainResult = MainExtensionManifestSchema.safeParse(input);
      const pkgResult = PkgExtensionManifestSchema.safeParse(input);
      expect(mainResult.success, `main: ${label}`).toBe(false);
      expect(pkgResult.success, `pkg: ${label}`).toBe(false);
      expect(pkgResult.error?.issues, `issues: ${label}`).toEqual(mainResult.error?.issues);
    }
  });

  test("validateBundleStructure, isSafeBundlePath, and parseSkillContent match main", async () => {
    for (const name of [
      "minimal",
      "with-assets",
      "native-tool-recorder",
      "worker-runtime",
      "reserved-assets",
    ]) {
      const bundle = await loadBundleFixture(name);
      expect(pkgValidateBundleStructure(bundle)).toEqual(await mainValidateBundle(bundle));
    }

    const minimal = await loadBundleFixture("minimal");
    for (const files of [
      { ...minimal.files, "unreferenced.ts": "export {};\n" },
      { ...minimal.files, "../escape.ts": "" },
      {},
    ]) {
      expect(pkgValidateBundleStructure({ manifest: minimal.manifest, files })).toEqual(
        await mainValidateBundle({ manifest: minimal.manifest, files }),
      );
    }

    for (const path of ["hooks.ts", "", "/abs.ts", "../a.ts", "a\\b.ts", "a//b.ts", "a\0b.ts"]) {
      expect(pkgIsSafeBundlePath(path)).toBe(mainIsSafeBundlePath(path));
    }

    const skillCases = [
      "---\nname: demo-folded\ndescription: >-\n  Folded\n  description\nallowed-tools: bash\ndisable-model-invocation: true\nuser-invocable: false\n---\n# Guide\n",
      '---\nname: demo-quoted\ndescription: "Quoted \\"value\\" here"\n---\nBody\n',
      '---\nname: demo-malformed\ndescription: "bad\\escape"\n---\nBody\n',
    ];
    for (const content of skillCases) {
      expect(pkgParseSkillContent(content)).toEqual(mainParseSkillContent(content));
    }
    const missingName = "---\ndescription: No name\n---\nBody\n";
    expect(errorMessage(() => pkgParseSkillContent(missingName))).toBe(
      errorMessage(() => mainParseSkillContent(missingName)),
    );
  });

  test("computeContentHash, hashOf, scriptHash, skillHash, and bundleContentHash match main", async () => {
    for (const text of ["", "hello world", "café naïve über 東京 🚀"]) {
      expect(pkgComputeContentHash(text)).toBe(mainComputeContentHash(text));
    }

    const hashInputs: unknown[] = [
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
      [1, undefined],
      { a: null, nested: { b: null } },
      { "\u00e9": "nfc", "e\u0301": "nfd" },
    ];
    for (const input of hashInputs) {
      const reversed = reverseKeys(input);
      expect(pkgHashOf(input)).toBe(mainHashOf(input));
      expect(pkgHashOf(reversed)).toBe(mainHashOf(reversed));
    }

    const scriptSpec = {
      source: "export default async (args: { café: string }) => args.café;\n",
      description: "Echo café",
      intent: "Return café",
      signatureJson: '{"args":{"café":"string"}}',
      argsJsonSchema: '{"type":"object","properties":{"café":{"type":"string"}}}',
      fsMode: "none" as const,
    };
    expect(pkgScriptHash(scriptSpec)).toBe(mainScriptHash(scriptSpec));

    const skillContent = "---\nname: demo-skill\ndescription: Skill café\n---\n# Body\n";
    const mainSkill = mainSkillSpecOf(skillContent, mainParseSkillContent(skillContent), true);
    const pkgSkill = pkgSkillSpecOf(skillContent, pkgParseSkillContent(skillContent), true);
    expect(pkgSkill).toEqual(mainSkill);
    const skillFiles = [
      { path: "files/Z.md", content: "Z" },
      { path: "files/b.md", content: "b" },
      { path: "files/B.md", content: "B" },
      { path: "files/é.md", content: "é" },
      { path: "files/e.md", content: "e" },
    ];
    expect(pkgSkillHash(pkgSkill, skillFiles)).toBe(mainSkillHash(mainSkill, skillFiles));

    const manifest: MainExtensionManifest = {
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
    const installed = await installExtension({ manifest, files });
    expect(pkgBundleContentHash(manifest, files)).toBe(installed.extension.contentHash);
  });
});
