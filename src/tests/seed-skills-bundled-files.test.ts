/**
 * Multi-file (bundled) seeded skills.
 *
 * Regression coverage for the collision that shipped the since-retired
 * `artifacts` skill twice — once
 * baked into the worker image with an `examples/` directory, once seeded from
 * `templates/skills/` as a simple skill. The DB copy won at runtime, dropped a
 * `.swarm-managed` marker, and the next reconcile pass deleted the baked
 * `examples/*` because those paths had no `skill_files` rows.
 *
 * The invariants that keep that from recurring:
 *   1. Bundled files reach the DB (`skill_files`) when a skill is seeded.
 *   2. Seeded multi-file skills are marked `isComplex` — the FS writer skips
 *      complex skills with zero files, so an unmarked one would sync nothing.
 *   3. Bundled files survive repeated `writeSkillsToFilesystem` passes.
 *   4. Editing a bundled file is detected as a source change.
 *   5. The embedded manifest and the on-disk templates agree.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUILTIN_GROUPS } from "@desplega/extensions/builtin-groups";
import {
  closeDb,
  computeContentHash,
  createSkill,
  getDbClient,
  getSkillByName,
  getSkillFiles,
  initDb,
  updateSkill,
  upsertSkillFile,
} from "../be/db";
import { composeBuiltinCatalog } from "../be/extensions/builtin-catalog";
import { recordSeedState } from "../be/seed";
import { loadSeedSkills, skillSeedHash } from "../be/seed-skills";
import { installBuiltinExtension } from "../extensions/lifecycle";
import { type SkillFsEntry, writeSkillsToFilesystem } from "../utils/skill-fs-writer";

const TEST_DB_PATH = join(tmpdir(), `seed-skills-bundled-${process.pid}.sqlite`);
const FAKE_HOME = join(tmpdir(), `seed-skills-bundled-${process.pid}`);

async function installSkills() {
  const [entry] = await composeBuiltinCatalog([BUILTIN_GROUPS[0]!]);
  if (!entry) throw new Error("core catalog entry missing");
  const result = await installBuiltinExtension(entry, { selectedKinds: ["skill"] });
  expect(result.counts.skill.failed).toBe(0);
  return result.counts.skill;
}

async function liveHash(name: string) {
  const skill = await getSkillByName(name, "swarm");
  if (!skill) throw new Error(`${name} skill missing`);
  return skillSeedHash(
    skill.content,
    skill.systemDefault,
    await getSkillFiles(skill.id),
    skill.userInvocable,
  );
}

async function removeDbFiles(path: string): Promise<void> {
  for (const suffix of ["", "-wal", "-shm"]) {
    await unlink(path + suffix).catch(() => {});
  }
}

describe("seeded skills with bundled files", () => {
  beforeEach(async () => {
    await removeDbFiles(TEST_DB_PATH);
    initDb(TEST_DB_PATH);
  });

  afterEach(async () => {
    closeDb();
    await removeDbFiles(TEST_DB_PATH);
    await rm(FAKE_HOME, { recursive: true, force: true });
  });

  test("the installer writes skill_files rows and marks the skill complex", async () => {
    await installSkills();
    const pages = await getSkillByName("pages", "swarm");
    expect(pages).toBeTruthy();
    if (!pages) return;

    expect(pages.isComplex).toBe(true);

    const files = await getSkillFiles(pages.id);
    expect(files.map((file) => file.path).sort()).toEqual([
      "examples/annotated-pr.html",
      "examples/multiplayer-board.html",
      "examples/report-page.html",
    ]);
    expect(files.every((file) => file.content.length > 0)).toBe(true);
  });

  test("a bundled-file edit registers as drift and is preserved", async () => {
    await installSkills();
    const item = (await loadSeedSkills()).find((candidate) => candidate.name === "pages");
    expect(item).toBeDefined();
    if (!item) return;

    // Freshly seeded and untouched: upstream hashes to exactly the source.
    expect(await liveHash(item.name)).toBe(
      skillSeedHash(item.content, item.systemDefault, item.files, item.userInvocable),
    );

    const pages = await getSkillByName("pages", "swarm");
    if (!pages) throw new Error("pages skill missing");
    const original = (await getSkillFiles(pages.id)).find(
      (file) => file.path === "examples/report-page.html",
    );
    if (!original) throw new Error("bundled example missing");

    // Simulate a user editing a bundled file through the skills API.
    await upsertSkillFile(pages.id, {
      path: original.path,
      content: `${original.content}\n<!-- edited by a user -->`,
    });

    // The edit must move the upstream hash — otherwise the seeder would think
    // the skill is pristine and silently clobber the user's file.
    expect(await liveHash(item.name)).not.toBe(
      skillSeedHash(item.content, item.systemDefault, item.files, item.userInvocable),
    );

    const result = await installSkills();
    expect(result.replaced).toBe(1);

    const after = (await getSkillFiles(pages.id)).find((file) => file.path === original.path);
    expect(after?.content).toContain("<!-- edited by a user -->");
  });

  test("a userInvocable flip registers as drift and is preserved", async () => {
    await installSkills();
    const item = (await loadSeedSkills()).find((candidate) => candidate.name === "kv-storage");
    expect(item).toBeDefined();
    if (!item) return;

    expect(await liveHash(item.name)).toBe(
      skillSeedHash(item.content, item.systemDefault, item.files, item.userInvocable),
    );

    const skill = await getSkillByName("kv-storage", "swarm");
    if (!skill) throw new Error("kv-storage skill missing");
    expect(skill.userInvocable).toBe(true);

    // Simulate a user turning off slash-invocation through the skills API.
    await updateSkill(skill.id, { userInvocable: false });

    // The flip must move the upstream hash — otherwise the next source update
    // would classify the row as pristine and silently restore userInvocable.
    expect(await liveHash(item.name)).not.toBe(
      skillSeedHash(item.content, item.systemDefault, item.files, item.userInvocable),
    );

    const result = await installSkills();
    expect(result.replaced).toBe(1);
    expect((await getSkillByName(skill.name, "swarm"))?.userInvocable).toBe(false);

    // The historical hash returns to its original value after the edit is reversed.
    await updateSkill(skill.id, { userInvocable: true });
    expect(await liveHash(item.name)).toBe(
      skillSeedHash(item.content, item.systemDefault, item.files, item.userInvocable),
    );
  });

  test("upgrades a DB seeded by the previous (file-less) release", async () => {
    const source = (await loadSeedSkills()).find((skill) => skill.name === "pages");
    if (!source) throw new Error("pages catalog source missing");
    const legacyContent = "---\nname: pages\ndescription: old\n---\n\nold body\n";
    const pages = await createSkill({
      name: "pages",
      description: "old",
      content: legacyContent,
      type: "personal",
      scope: "swarm",
      systemDefault: source.systemDefault,
      isComplex: false,
    });

    // Old-format hash: base only, no file section. The flag mirrors the seeded
    // config so the test does not pin pages' systemDefault value.
    const legacyHash = computeContentHash(
      `${legacyContent}\n\n# seed:systemDefault=${pages.systemDefault ? 1 : 0}\n`,
    );
    await recordSeedState("skill", "pages", legacyHash);

    expect(await liveHash("pages")).toBe(legacyHash);
    const result = await installSkills();
    expect(result.replaced).toBe(0);

    const upgraded = await getSkillByName("pages", "swarm");
    expect(upgraded?.isComplex).toBe(true);
    expect(upgraded?.content).not.toBe(legacyContent);
    expect((await getSkillFiles(upgraded?.id ?? "")).length).toBe(3);

    // And it settles: the next run is a clean no-op.
    const second = await installSkills();
    expect(second.updated).toBe(0);
    expect(second.replaced).toBe(0);
  });

  test("a failed bundled-file write leaves no partial skill row", async () => {
    const db = getDbClient();
    await db.run(`CREATE TRIGGER bundled_file_failure BEFORE INSERT ON skill_files
      WHEN NEW.path = 'examples/report-page.html'
      BEGIN SELECT RAISE(ABORT, 'bundled-file write failed'); END`);
    try {
      await expect(installSkills()).rejects.toThrow("bundled-file write failed");
      expect(await getSkillByName("pages", "swarm")).toBeNull();
      expect(await db.get("SELECT COUNT(*) AS count FROM skill_files")).toEqual({ count: 0 });
      expect(await db.get("SELECT COUNT(*) AS count FROM extensions")).toEqual({ count: 0 });
      expect(await db.get("SELECT COUNT(*) AS count FROM extension_assets")).toEqual({ count: 0 });
    } finally {
      await db.run("DROP TRIGGER bundled_file_failure");
    }
    expect((await installSkills()).created).toBeGreaterThan(0);
    const pages = await getSkillByName("pages", "swarm");
    expect((await getSkillFiles(pages?.id ?? "")).length).toBe(3);
  });

  test("bundled files survive repeated filesystem syncs (the reconcile bug)", async () => {
    await installSkills();
    const pages = await getSkillByName("pages", "swarm");
    expect(pages).toBeTruthy();
    if (!pages) return;

    const entry: SkillFsEntry = {
      id: pages.id,
      name: pages.name,
      content: pages.content,
      isComplex: pages.isComplex,
      isEnabled: true,
      isActive: true,
      files: (await getSkillFiles(pages.id)).map((file) => ({
        path: file.path,
        content: file.content,
        isBinary: file.isBinary,
      })),
    };

    // Pass 1 writes SKILL.md, the bundled files, and the .swarm-managed marker.
    writeSkillsToFilesystem([entry], "claude", FAKE_HOME);
    const examplePath = join(
      FAKE_HOME,
      ".claude",
      "skills",
      "pages",
      "examples",
      "report-page.html",
    );
    expect(existsSync(examplePath)).toBe(true);

    // Pass 2 runs reconcile with the marker present. Before bundled-file
    // seeding, skill_files was empty here and this pass deleted examples/*.
    writeSkillsToFilesystem([entry], "claude", FAKE_HOME);
    expect(existsSync(examplePath)).toBe(true);
    expect(readFileSync(examplePath, "utf-8").length).toBeGreaterThan(0);

    // And a third, to prove it's stable rather than merely delayed.
    writeSkillsToFilesystem([entry], "claude", FAKE_HOME);
    expect(existsSync(examplePath)).toBe(true);

    // Now demonstrate the defect this test guards against, so the assertions
    // above can't pass vacuously. Re-syncing the SAME skill as a *simple* one
    // (what the DB held before bundled-file seeding) reconciles the marked
    // directory against an empty file set and prunes the examples.
    const asSimpleSkill: SkillFsEntry = { ...entry, isComplex: false, files: [] };
    writeSkillsToFilesystem([asSimpleSkill], "claude", FAKE_HOME);
    expect(existsSync(examplePath)).toBe(false);

    // ...and syncing the complex form again restores them.
    writeSkillsToFilesystem([entry], "claude", FAKE_HOME);
    expect(existsSync(examplePath)).toBe(true);
  });
});
