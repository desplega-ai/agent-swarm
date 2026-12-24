/**
 * Build-time reader for the predefined extension catalog (`templates/extensions/`).
 * Used by `scripts/build-extension-catalog.ts` and tests only; the API reads the
 * generated `catalog.generated.json` because the compiled binary has no `templates/`.
 */
import { join } from "node:path";
import { parseProfileConfig, profileFilePaths } from "@desplega/extensions/agent-profiles";
import { bundleContentHash, canonicalFiles } from "@desplega/extensions/hashes";
import {
  ExtensionListingSchema,
  type ResolvedExtensionListing,
  type ResolvedExtensionListingAsset,
  ResolvedExtensionListingSchema,
} from "@desplega/extensions/listing";
import {
  agentProfileDirs,
  MANIFEST_FILENAMES,
  parseManifestText,
  referencedBundlePaths,
  skillDirs,
} from "@desplega/extensions/manifest-format";
import { scanRuntimeOperations } from "@desplega/extensions/runtime-scan";
import { parseSkillContent } from "@desplega/extensions/skill-parser";
import ts from "typescript";
import type { ExtensionManifest } from "../types";
import type { ExtensionCatalogEntry } from "./catalog";
import { parseWorkflowText } from "./manifest-format";

export const LISTING_FILENAMES = ["listing.json", "listing.yaml", "listing.yml"] as const;
const CATALOG_PUBLISHER = "Desplega";
const HOOK_EVENT_RE = /^(?:pre|post)\.[\w.]+$/;

function parseStructuredFile(label: string, text: string): unknown {
  try {
    return label.endsWith(".json") ? JSON.parse(text) : Bun.YAML.parse(text);
  } catch (error) {
    throw new Error(`${label}: cannot parse: ${error instanceof Error ? error.message : error}`);
  }
}

/** Extract subscribed hook event names (`api.on("pre.*")` / `api.on("post.*")`) from hook AST. */
export function scanHookEvents(hooksFile: string, sourceText: string): string[] {
  const source = ts.createSourceFile(
    hooksFile,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    /\.m?js$/.test(hooksFile) ? ts.ScriptKind.JS : ts.ScriptKind.TS,
  );
  const events: string[] = [];
  const seen = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "on" &&
      node.arguments.length >= 1
    ) {
      const arg = node.arguments[0]!;
      const name =
        ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg) ? arg.text : null;
      if (name && HOOK_EVENT_RE.test(name) && !seen.has(name)) {
        seen.add(name);
        events.push(name);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return events;
}

function computeListingAssets(
  manifest: ExtensionManifest,
  files: Record<string, string>,
  label: string,
): ResolvedExtensionListingAsset[] {
  const assets: ResolvedExtensionListingAsset[] = [];
  for (const script of manifest.assets.scripts ?? []) {
    assets.push({
      kind: "script",
      name: script.name,
      description: script.description,
      path: script.file,
    });
  }
  for (const schedule of manifest.assets.schedules ?? []) {
    assets.push({
      kind: "schedule",
      name: schedule.name,
      description: schedule.description ?? "",
      ...(schedule.task ? { path: schedule.task } : {}),
    });
  }
  for (const workflow of manifest.assets.workflows ?? []) {
    const parsed = parseWorkflowText(
      `${label}/${workflow.file}`,
      files[workflow.file] as string,
      manifest.name,
    );
    assets.push({
      kind: "workflow",
      name: parsed.name,
      description: parsed.description ?? "",
      path: workflow.file,
    });
  }
  for (const skill of manifest.assets.skills ?? []) {
    const parsed = parseSkillContent(files[`${skill.dir}/SKILL.md`] as string);
    assets.push({
      kind: "skill",
      name: parsed.name,
      description: parsed.description ?? "",
      path: `${skill.dir}/SKILL.md`,
    });
  }
  for (const profile of manifest.assets.agentProfiles ?? []) {
    const configPath = `${profile.dir}/config.json`;
    const parsed = parseProfileConfig(files[configPath] as string);
    assets.push({
      kind: "agent-profile",
      name: profile.name,
      description: parsed.description ?? "",
      path: configPath,
    });
  }
  for (const appAsset of manifest.assets.apps ?? []) {
    const raw = parseStructuredFile(`${label}/${appAsset.file}`, files[appAsset.file] as string);
    const app =
      raw && typeof raw === "object" && "app" in raw && raw.app && typeof raw.app === "object"
        ? (raw.app as { name?: unknown; description?: unknown })
        : {};
    const appName = typeof app.name === "string" && app.name ? app.name : appAsset.file;
    const appDesc = typeof app.description === "string" ? app.description : "";
    assets.push({ kind: "app", name: appName, description: appDesc, path: appAsset.file });
  }
  for (const page of manifest.assets.pages ?? []) {
    assets.push({
      kind: "page",
      name: page.name,
      description: page.description ?? page.title,
      path: page.file,
    });
  }
  return assets;
}

/**
 * Validate an author-written listing and merge build-computed fields
 * (`publisher`, `verified`, `source`, `events`, `operations`, `assets`, `contentHash`).
 */
export function resolveCatalogListing(input: {
  manifest: ExtensionManifest;
  files: Record<string, string>;
  rawListing: unknown;
  label: string;
}): ResolvedExtensionListing {
  const { manifest, files, rawListing, label } = input;
  const parsed = ExtensionListingSchema.safeParse(rawListing);
  if (!parsed.success) {
    const issues = parsed.error.issues.map(
      (issue) => `${issue.path.join(".") || "listing"}: ${issue.message}`,
    );
    throw new Error(`${label}: invalid listing: ${issues.join("; ")}`);
  }
  const { $schema: _schema, assets: assetOverrides, ...author } = parsed.data;
  const hooksFile = manifest.assets.hooks;
  const events =
    hooksFile && files[hooksFile] !== undefined ? scanHookEvents(hooksFile, files[hooksFile]) : [];
  const eventSet = new Set(events);
  const seenHookEvents = new Set<string>();
  for (const hook of author.hooks ?? []) {
    if (!eventSet.has(hook.event)) {
      throw new Error(
        `${label}: listing.hooks event "${hook.event}" is not subscribed by extension hooks`,
      );
    }
    if (seenHookEvents.has(hook.event)) {
      throw new Error(`${label}: duplicate listing.hooks entry for event "${hook.event}"`);
    }
    seenHookEvents.add(hook.event);
  }

  const assets = computeListingAssets(manifest, files, label);
  const assetByName = new Map(assets.map((asset) => [asset.name, asset]));
  const seenAssetOverrides = new Set<string>();
  for (const override of assetOverrides ?? []) {
    const target = assetByName.get(override.name);
    if (!target) {
      throw new Error(
        `${label}: listing.assets entry "${override.name}" does not match any asset of this extension`,
      );
    }
    if (seenAssetOverrides.has(override.name)) {
      throw new Error(`${label}: duplicate listing.assets entry for "${override.name}"`);
    }
    seenAssetOverrides.add(override.name);
    if (override.preview !== undefined) target.preview = override.preview;
  }

  const operations = scanRuntimeOperations(files, manifest.assets.hooks).used;
  const contentHash = bundleContentHash(manifest, canonicalFiles(files));
  return ResolvedExtensionListingSchema.parse({
    ...author,
    name: manifest.name,
    description: manifest.description,
    version: manifest.version,
    publisher: CATALOG_PUBLISHER,
    verified: true,
    source: "catalog" as const,
    pricing: author.pricing ?? { kind: "free" as const },
    needs: author.needs ?? [],
    events,
    operations,
    assets,
    contentHash,
  });
}

/** Read every `<templatesDir>/<name>/` into a catalog entry. Throws on the first invalid template. */
export async function buildExtensionCatalog(
  templatesDir: string,
): Promise<Record<string, ExtensionCatalogEntry>> {
  // `*/*` lists the files directly inside each template directory (not the
  // catalog-level files next to them, like manifest.schema.json).
  const filesByDirectory = new Map<string, string[]>();
  for await (const path of new Bun.Glob("*/*").scan({ cwd: templatesDir, onlyFiles: true })) {
    const [directory, file] = path.split("/") as [string, string];
    filesByDirectory.set(directory, [...(filesByDirectory.get(directory) ?? []), file]);
  }
  const catalog: Record<string, ExtensionCatalogEntry> = {};
  for (const directory of [...filesByDirectory.keys()].sort()) {
    const root = join(templatesDir, directory);
    const dirFiles = (filesByDirectory.get(directory) ?? []).sort();
    const present = dirFiles.filter((file) =>
      (MANIFEST_FILENAMES as readonly string[]).includes(file),
    );
    if (present.length !== 1) {
      throw new Error(
        `templates/extensions/${directory}: expected exactly one of ${MANIFEST_FILENAMES.join(", ")}, found ${present.length === 0 ? "none" : present.join(", ")}`,
      );
    }
    const manifestFile = present[0] as string;
    const manifest = parseManifestText(
      `${directory}/${manifestFile}`,
      await Bun.file(join(root, manifestFile)).text(),
    );
    if (manifest.name !== directory) {
      throw new Error(
        `templates/extensions/${directory}: manifest name "${manifest.name}" must equal the directory name`,
      );
    }
    const presentListings = dirFiles.filter((file) =>
      (LISTING_FILENAMES as readonly string[]).includes(file),
    );
    if (presentListings.length !== 1) {
      throw new Error(
        `templates/extensions/${directory}: expected exactly one of ${LISTING_FILENAMES.join(", ")}, found ${presentListings.length === 0 ? "none" : presentListings.join(", ")}`,
      );
    }
    const listingFile = presentListings[0] as string;
    const rawListing = parseStructuredFile(
      `templates/extensions/${directory}/${listingFile}`,
      await Bun.file(join(root, listingFile)).text(),
    );

    const files: Record<string, string> = {};
    for (const path of referencedBundlePaths(manifest)) {
      const file = Bun.file(join(root, path));
      if (!(await file.exists())) {
        throw new Error(
          `templates/extensions/${directory}: referenced file "${path}" does not exist`,
        );
      }
      files[path] = await file.text();
    }
    for (const workflow of manifest.assets.workflows ?? []) {
      parseWorkflowText(
        `${directory}/${workflow.file}`,
        files[workflow.file] as string,
        manifest.name,
      );
    }
    for (const dir of skillDirs(manifest)) {
      const skillMd = Bun.file(join(root, dir, "SKILL.md"));
      if (!(await skillMd.exists())) {
        throw new Error(`templates/extensions/${directory}: skill "${dir}" has no SKILL.md`);
      }
      files[`${dir}/SKILL.md`] = await skillMd.text();
      const skillName = parseSkillContent(files[`${dir}/SKILL.md`] as string).name;
      if (!skillName.startsWith(`${manifest.name}-`)) {
        throw new Error(
          `templates/extensions/${directory}: skill name "${skillName}" must start with "${manifest.name}-"`,
        );
      }
      const filesRoot = join(root, dir, "files");
      const bundled = await Array.fromAsync(
        new Bun.Glob("**/*").scan({ cwd: filesRoot, onlyFiles: true }),
      ).catch(() => [] as string[]);
      for (const relative of bundled.sort()) {
        const path = relative.split("\\").join("/");
        files[`${dir}/files/${path}`] = await Bun.file(join(filesRoot, relative)).text();
      }
    }
    // An agent profile directory holds its template config.json and the files it declares.
    for (const dir of agentProfileDirs(manifest)) {
      const config = Bun.file(join(root, dir, "config.json"));
      if (!(await config.exists())) {
        throw new Error(`templates/extensions/${directory}: profile "${dir}" has no config.json`);
      }
      const configText = await config.text();
      for (const path of profileFilePaths(dir, parseProfileConfig(configText))) {
        const file = Bun.file(join(root, path));
        if (!(await file.exists())) {
          throw new Error(
            `templates/extensions/${directory}: profile file "${path}" does not exist`,
          );
        }
        files[path] = await file.text();
      }
    }
    const readme = Bun.file(join(root, "README.md"));
    const listing = resolveCatalogListing({
      manifest,
      files,
      rawListing,
      label: `templates/extensions/${directory}`,
    });
    catalog[manifest.name] = {
      manifestFile,
      manifest,
      files,
      readme: (await readme.exists()) ? await readme.text() : null,
      listing,
    };
  }
  return catalog;
}
