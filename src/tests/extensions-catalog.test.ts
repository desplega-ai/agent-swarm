import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateBundle } from "../be/extensions/validate";
import { getCatalogEntry, getExtensionCatalog } from "../extensions/catalog";
import { buildExtensionCatalog } from "../extensions/catalog-build";
import { ExtensionManifestSchema } from "../types";

const tempDirs: string[] = [];

async function templatesDir(layout: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "ext-catalog-"));
  tempDirs.push(root);
  for (const [path, content] of Object.entries(layout)) {
    await Bun.write(join(root, path), content);
  }
  return root;
}

const MANIFEST = (name: string) =>
  JSON.stringify({
    name,
    description: "d",
    version: "1.0.0",
    runtime: "api",
    assets: { hooks: "hooks.ts" },
  });

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

// One test per bundled entry. Each entry runs a full TypeScript program (~0.5-2.5s locally, more on
// a loaded CI runner), so a single test looping over the whole catalog spent a shared 15s budget
// that grew with every new extension and timed out on slow shards. Add new names here.
const BUNDLED_ENTRIES = [
  "comms-adherence-gate",
  "deploy-awareness",
  "github-sender-allowlist",
  "notify-on-complete",
  "require-ticket-ref",
  "require-verification-note",
  "slack-agent-router",
  "slack-reply-gate",
  "sql-admin-only",
  "task-digest",
];

describe("predefined extension catalog", () => {
  for (const name of BUNDLED_ENTRIES) {
    test(
      `bundled entry ${name} passes the manifest schema and bundle validation`,
      async () => {
        const catalog = getExtensionCatalog();
        // Fails every entry's test when a bundled template is added or removed without updating the list.
        expect(Object.keys(catalog).sort()).toEqual(BUNDLED_ENTRIES);
        const entry = catalog[name];
        expect(entry).toBeDefined();
        expect(entry!.manifest.name).toBe(name);
        expect(ExtensionManifestSchema.safeParse(entry!.manifest).success).toBe(true);
        const result = await validateBundle({ manifest: entry!.manifest, files: entry!.files });
        expect(result).toMatchObject({ ok: true });
        expect(getCatalogEntry("task-digest")?.manifestFile).toBe("manifest.yaml");
        expect(getCatalogEntry("toString")).toBeNull();
      },
      { timeout: 15_000 },
    );
  }

  test("the generator reads YAML and JSON templates and their referenced files", async () => {
    const dir = await templatesDir({
      "alpha/manifest.json": MANIFEST("alpha"),
      "alpha/hooks.ts": "export default () => {};",
      "alpha/README.md": "# alpha",
      "beta/manifest.yml": [
        "name: beta",
        "description: d",
        "version: 1.0.0",
        "runtime: api",
        "assets:",
        "  hooks: hooks.ts",
        "  scripts:",
        "    - { name: beta-run, file: scripts/run.ts, description: Run }",
      ].join("\n"),
      "beta/hooks.ts": "export default () => {};",
      "beta/scripts/run.ts": "export default async () => 1;",
      "beta/unreferenced.txt": "ignored",
    });
    const catalog = await buildExtensionCatalog(dir);
    expect(Object.keys(catalog)).toEqual(["alpha", "beta"]);
    expect(catalog.alpha).toMatchObject({ manifestFile: "manifest.json", readme: "# alpha" });
    expect(catalog.beta?.readme).toBeNull();
    expect(Object.keys(catalog.beta?.files ?? {})).toEqual(["hooks.ts", "scripts/run.ts"]);
  });

  test("two manifest files in one directory fail", async () => {
    const dir = await templatesDir({
      "alpha/manifest.json": MANIFEST("alpha"),
      "alpha/manifest.yaml": "name: alpha",
      "alpha/hooks.ts": "",
    });
    await expect(buildExtensionCatalog(dir)).rejects.toThrow(
      "alpha: expected exactly one of manifest.yaml, manifest.yml, manifest.json, found manifest.json, manifest.yaml",
    );
  });

  test("catalog-level files are skipped and a directory without a manifest fails", async () => {
    const withSchema = await templatesDir({
      "manifest.schema.json": "{}",
      "alpha/manifest.json": MANIFEST("alpha"),
      "alpha/hooks.ts": "",
    });
    expect(Object.keys(await buildExtensionCatalog(withSchema))).toEqual(["alpha"]);

    const noManifest = await templatesDir({
      "alpha/manifest.json": MANIFEST("alpha"),
      "alpha/hooks.ts": "",
      "beta/hooks.ts": "",
    });
    await expect(buildExtensionCatalog(noManifest)).rejects.toThrow(
      "beta: expected exactly one of manifest.yaml, manifest.yml, manifest.json, found none",
    );
  });

  test("a manifest name that differs from its directory fails", async () => {
    const dir = await templatesDir({
      "alpha/manifest.json": MANIFEST("beta"),
      "alpha/hooks.ts": "",
    });
    await expect(buildExtensionCatalog(dir)).rejects.toThrow(
      'manifest name "beta" must equal the directory name',
    );
  });

  test("a missing referenced file fails", async () => {
    const dir = await templatesDir({ "alpha/manifest.json": MANIFEST("alpha") });
    await expect(buildExtensionCatalog(dir)).rejects.toThrow(
      'referenced file "hooks.ts" does not exist',
    );
  });

  test("the generator bundles workflow files and skill directories and checks their names", async () => {
    const manifest = (extra: string) =>
      [
        "name: alpha",
        "description: d",
        "version: 1.0.0",
        "runtime: api",
        "assets:",
        "  hooks: hooks.ts",
        "  workflows:",
        "    - file: workflows/flow.yaml",
        "  skills:",
        "    - dir: skills/guide",
        extra,
      ].join("\n");
    const layout = {
      "alpha/manifest.yaml": manifest(""),
      "alpha/hooks.ts": "",
      "alpha/workflows/flow.yaml":
        "name: alpha-flow\ndefinition:\n  nodes:\n    - { id: a, type: script, config: {} }\n",
      "alpha/skills/guide/SKILL.md": "---\nname: alpha-guide\ndescription: d\n---\nbody",
      "alpha/skills/guide/files/nested/data.json": "{}",
    };
    const catalog = await buildExtensionCatalog(await templatesDir(layout));
    expect(Object.keys(catalog.alpha?.files ?? {})).toEqual([
      "hooks.ts",
      "workflows/flow.yaml",
      "skills/guide/SKILL.md",
      "skills/guide/files/nested/data.json",
    ]);

    const badWorkflow = await templatesDir({
      ...layout,
      "alpha/workflows/flow.yaml": layout["alpha/workflows/flow.yaml"].replace(
        "alpha-flow",
        "flow",
      ),
    });
    await expect(buildExtensionCatalog(badWorkflow)).rejects.toThrow(
      'workflow name must start with "alpha-"',
    );

    const badSkill = await templatesDir({
      ...layout,
      "alpha/skills/guide/SKILL.md": "---\nname: guide\ndescription: d\n---\n",
    });
    await expect(buildExtensionCatalog(badSkill)).rejects.toThrow(
      'skill name "guide" must start with "alpha-"',
    );
  });
});
