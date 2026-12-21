import { afterEach, describe, expect, test } from "bun:test";
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundleContentHash, canonicalFiles } from "@desplega/extensions/hashes";
import { ResolvedExtensionListingSchema } from "@desplega/extensions/listing";
import { buildExtensionCatalog } from "../src/extensions/catalog-build";
import { scanRuntimeOperations } from "../src/extensions/runtime-grants";

const REPO_ROOT = join(import.meta.dir, "..");
const TEMPLATES_DIR = join(REPO_ROOT, "templates", "extensions");

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempTemplates(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "extlist-catalog-"));
  tempDirs.push(dir);
  return dir;
}

async function writeMinimalTemplate(
  templatesDir: string,
  name: string,
  options: {
    manifest?: Record<string, unknown>;
    hooks?: string;
    listing?: unknown;
    listingFilename?: string;
    extraFiles?: Record<string, string>;
  } = {},
): Promise<string> {
  const root = join(templatesDir, name);
  const manifest = options.manifest ?? {
    name,
    description: "Minimal test extension",
    version: "1.0.0",
    runtime: "api",
    assets: { hooks: "hooks.ts" },
  };
  const hooks =
    options.hooks ??
    `import type { SwarmExtension } from "swarm-extension";
const extension: SwarmExtension = (api) => {
  api.on("pre.task.create", () => ({ action: "continue" }));
};
export default extension;
`;
  await Bun.write(join(root, "manifest.json"), JSON.stringify(manifest, null, 2));
  await Bun.write(join(root, "hooks.ts"), hooks);
  for (const [relativePath, content] of Object.entries(options.extraFiles ?? {})) {
    await Bun.write(join(root, relativePath), content);
  }
  if (options.listing !== undefined) {
    const filename = options.listingFilename ?? "listing.json";
    const text =
      typeof options.listing === "string"
        ? options.listing
        : JSON.stringify(options.listing, null, 2);
    await Bun.write(join(root, filename), text);
  }
  return root;
}

describe("buildExtensionCatalog listing validation and resolution", () => {
  test("resolves all ten real templates with server-computed fields matching code", async () => {
    const catalog = await buildExtensionCatalog(TEMPLATES_DIR);
    expect(Object.keys(catalog).sort()).toEqual([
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
    ]);

    for (const [name, entry] of Object.entries(catalog)) {
      const parsed = ResolvedExtensionListingSchema.safeParse(entry.listing);
      expect(parsed.success, `${name}: listing failed schema`).toBe(true);
      expect(entry.listing.name).toBe(name);
      expect(entry.listing.publisher).toBe("Desplega");
      expect(entry.listing.verified).toBe(true);
      expect(entry.listing.source).toBe("catalog");
      expect(entry.listing.contentHash).toBe(
        bundleContentHash(entry.manifest, canonicalFiles(entry.files)),
      );
      expect(entry.listing.operations).toEqual(scanRuntimeOperations(entry.files).used);
    }

    const digestAssets = catalog["task-digest"]!.listing.assets;
    expect(digestAssets).toEqual([
      expect.objectContaining({
        kind: "script",
        name: "task-digest-collect",
        path: "scripts/collect.ts",
      }),
      {
        kind: "schedule",
        name: "task-digest-daily",
        description: "Runs task-digest-collect every day at 09:00 UTC",
      },
      expect.objectContaining({
        kind: "workflow",
        name: "task-digest-report",
        path: "workflows/report.yaml",
      }),
      expect.objectContaining({
        kind: "skill",
        name: "task-digest-guide",
        path: "skills/task-digest-guide/SKILL.md",
      }),
    ]);
    expect(catalog["task-digest"]!.listing.events).toEqual([
      "post.task.completed",
      "post.task.failed",
    ]);
    expect(catalog["task-digest"]!.listing.operations).toEqual(["get-tasks"]);
    expect(catalog["github-sender-allowlist"]!.listing.enableWarning).toBe(
      "With empty lists it blocks every GitHub sender, in every repository. Add the senders in Manage first, then turn it on.",
    );
    expect(catalog["github-sender-allowlist"]!.listing.contentHash).toBe(
      "5a69409ffd4a7da57080c43793665ea6be996d6a0337c7a7d29df6dccf77f0d6",
    );
  });

  test("editing listing.json does not alter bundleContentHash or listing.contentHash", async () => {
    const dir = await makeTempTemplates();
    await cp(join(TEMPLATES_DIR, "task-digest"), join(dir, "task-digest"), { recursive: true });
    const before = (await buildExtensionCatalog(dir))["task-digest"]!;
    const listingPath = join(dir, "task-digest", "listing.json");
    const raw = (await Bun.file(listingPath).json()) as Record<string, unknown>;
    raw.title = "Edited listing title";
    raw.tags = ["edited", "tags"];
    raw.highlights = ["Changed highlight only"];
    await writeFile(listingPath, JSON.stringify(raw, null, 2));

    const after = (await buildExtensionCatalog(dir))["task-digest"]!;
    expect(after.listing.title).toBe("Edited listing title");
    expect(after.listing.contentHash).toBe(before.listing.contentHash);
    expect(bundleContentHash(after.manifest, canonicalFiles(after.files))).toBe(
      bundleContentHash(before.manifest, canonicalFiles(before.files)),
    );
  });

  test("fails when a listing file is missing or duplicated", async () => {
    const missingDir = await makeTempTemplates();
    await writeMinimalTemplate(missingDir, "demo-ext");
    await expect(buildExtensionCatalog(missingDir)).rejects.toThrow(
      /expected exactly one of listing\.json, listing\.yaml, listing\.yml, found none/,
    );

    const dupDir = await makeTempTemplates();
    const root = await writeMinimalTemplate(dupDir, "demo-ext", {
      listing: { title: "Demo" },
    });
    await Bun.write(join(root, "listing.yaml"), "title: Demo\n");
    await expect(buildExtensionCatalog(dupDir)).rejects.toThrow(
      /expected exactly one of listing\.json, listing\.yaml, listing\.yml/,
    );
  });

  test("accepts listing.yaml and fails on invalid or build-owned author fields", async () => {
    const yamlDir = await makeTempTemplates();
    await writeMinimalTemplate(yamlDir, "demo-yaml", {
      listingFilename: "listing.yaml",
      listing: "title: Demo YAML\ncategory: Guardrails\n",
    });
    const catalog = await buildExtensionCatalog(yamlDir);
    expect(catalog["demo-yaml"]!.listing.title).toBe("Demo YAML");
    expect(catalog["demo-yaml"]!.listing.events).toEqual(["pre.task.create"]);

    const invalidDir = await makeTempTemplates();
    await writeMinimalTemplate(invalidDir, "demo-bad", {
      listing: { title: "Demo", publisher: "Spoofed" },
    });
    await expect(buildExtensionCatalog(invalidDir)).rejects.toThrow(/invalid listing/);
  });

  test("fails when listing.hooks names an unsubscribed or duplicate event", async () => {
    const unknownDir = await makeTempTemplates();
    await writeMinimalTemplate(unknownDir, "demo-hook", {
      listing: {
        title: "Demo Hook",
        hooks: [{ event: "pre.tool.call", summary: "Not actually subscribed" }],
      },
    });
    await expect(buildExtensionCatalog(unknownDir)).rejects.toThrow(
      /listing\.hooks event "pre\.tool\.call" is not subscribed/,
    );

    const dupDir = await makeTempTemplates();
    await writeMinimalTemplate(dupDir, "demo-hook-dup", {
      listing: {
        title: "Demo Hook Dup",
        hooks: [
          { event: "pre.task.create", summary: "First" },
          { event: "pre.task.create", summary: "Duplicate" },
        ],
      },
    });
    await expect(buildExtensionCatalog(dupDir)).rejects.toThrow(
      /duplicate listing\.hooks entry for event "pre\.task\.create"/,
    );
  });

  test("merges listing.assets previews and fails on unknown or duplicate asset overrides", async () => {
    const validDir = await makeTempTemplates();
    await writeMinimalTemplate(validDir, "demo-assets", {
      manifest: {
        name: "demo-assets",
        description: "Assets test",
        version: "1.0.0",
        runtime: "api",
        assets: {
          hooks: "hooks.ts",
          scripts: [{ name: "demo-assets-run", file: "scripts/run.ts", description: "Run script" }],
          schedules: [
            {
              name: "demo-assets-hourly",
              description: "Run hourly",
              script: "demo-assets-run",
              intervalMs: 3_600_000,
            },
            {
              name: "demo-assets-prompt",
              description: "Prompt daily",
              task: "prompts/daily.md",
              cronExpression: "0 9 * * *",
            },
          ],
        },
      },
      extraFiles: {
        "scripts/run.ts": "export default async function () { return { ok: true }; }\n",
        "prompts/daily.md": "Check status\n",
      },
      listing: {
        title: "Demo Assets",
        assets: [{ name: "demo-assets-run", preview: "media/run-preview.webp" }],
      },
    });
    const catalog = await buildExtensionCatalog(validDir);
    expect(catalog["demo-assets"]!.listing.assets).toEqual([
      {
        kind: "script",
        name: "demo-assets-run",
        description: "Run script",
        path: "scripts/run.ts",
        preview: "media/run-preview.webp",
      },
      {
        kind: "schedule",
        name: "demo-assets-hourly",
        description: "Run hourly",
      },
      {
        kind: "schedule",
        name: "demo-assets-prompt",
        description: "Prompt daily",
        path: "prompts/daily.md",
      },
    ]);

    const unknownDir = await makeTempTemplates();
    await writeMinimalTemplate(unknownDir, "demo-unknown-asset", {
      listing: {
        title: "Demo Unknown Asset",
        assets: [{ name: "demo-unknown-asset-missing", preview: "media/p.webp" }],
      },
    });
    await expect(buildExtensionCatalog(unknownDir)).rejects.toThrow(
      /listing\.assets entry "demo-unknown-asset-missing" does not match any asset/,
    );
  });
});
