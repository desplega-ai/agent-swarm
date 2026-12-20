/**
 * Build-time reader for the predefined extension catalog (`templates/extensions/`).
 * Used by `scripts/build-extension-catalog.ts` and tests only; the API reads the
 * generated `catalog.generated.json` because the compiled binary has no `templates/`.
 */
import { join } from "node:path";
import { parseProfileConfig, profileFilePaths } from "@desplega/extensions/agent-profiles";
import {
  agentProfileDirs,
  MANIFEST_FILENAMES,
  parseManifestText,
  referencedBundlePaths,
  skillDirs,
} from "@desplega/extensions/manifest-format";
import { parseSkillContent } from "@desplega/extensions/skill-parser";
import type { ExtensionCatalogEntry } from "./catalog";
import { parseWorkflowText } from "./manifest-format";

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
    const present = (filesByDirectory.get(directory) ?? [])
      .sort()
      .filter((file) => (MANIFEST_FILENAMES as readonly string[]).includes(file));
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
    catalog[manifest.name] = {
      manifestFile,
      manifest,
      files,
      readme: (await readme.exists()) ? await readme.text() : null,
    };
  }
  return catalog;
}
