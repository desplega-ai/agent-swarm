/**
 * Retiring a seeded skill whose template was removed.
 *
 * Dropping `templates/skills/<name>/` alone leaves the last seeded row live on
 * every existing install. The built-in installer deletes a recorded legacy
 * copy only when its content and metadata still match the historical seed.
 * Unrecorded and user-edited skills stay, including metadata-only edits.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUILTIN_GROUPS } from "@desplega/extensions/builtin-groups";
import {
  closeDb,
  computeContentHash,
  createAgent,
  createSkill,
  getAgentSkills,
  getSkillByName,
  getSkillFiles,
  initDb,
  installSkill,
  updateSkill,
  upsertSkillFiles,
} from "../be/db";
import { composeBuiltinCatalog } from "../be/extensions/builtin-catalog";
import { getSeedState, recordSeedState } from "../be/seed";
import { installBuiltinExtension } from "../extensions/lifecycle";

const TEST_DB_PATH = join(tmpdir(), `seed-skills-retire-${process.pid}.sqlite`);

async function installSkills() {
  const [entry] = await composeBuiltinCatalog([BUILTIN_GROUPS[0]!]);
  if (!entry) throw new Error("core catalog entry missing");
  const result = await installBuiltinExtension(entry, { selectedKinds: ["skill"] });
  expect(result.counts.skill.failed).toBe(0);
  return result.counts.skill;
}

async function removeDbFiles(path: string): Promise<void> {
  for (const suffix of ["", "-wal", "-shm"]) {
    await unlink(path + suffix).catch(() => {});
  }
}

const BUNDLED_FILE = { path: "examples/serve.ts", content: "pm2 start serve.ts\n" };

/**
 * Seed a swarm skill the way the seeder does (frontmatter description equal to
 * the description column, isComplex set from the file count) and record the
 * hash it would have written.
 */
async function seedLegacySkill(name: string, withFile = false): Promise<string> {
  const content = `---\nname: ${name}\ndescription: old\n---\n\nRun pm2 start.\n`;
  const skill = await createSkill({
    name,
    description: "old",
    content,
    type: "personal",
    scope: "swarm",
    ownerAgentId: undefined,
    systemDefault: false,
    isComplex: withFile,
  });
  let hashed = `${content}\n\n# seed:systemDefault=0\n`;
  if (withFile) {
    await upsertSkillFiles(skill.id, [BUNDLED_FILE]);
    hashed += `# seed:files\n${BUNDLED_FILE.path}\n${BUNDLED_FILE.content}\n`;
  }
  await recordSeedState("skill", name, computeContentHash(hashed));
  return skill.id;
}

describe("retiring seeded skills", () => {
  let agentId: string;

  beforeEach(async () => {
    await removeDbFiles(TEST_DB_PATH);
    initDb(TEST_DB_PATH);
    agentId = (
      await createAgent({ name: "retire-test", isLead: false, status: "idle", capabilities: [] })
    ).id;
  });

  afterEach(async () => {
    closeDb();
    await removeDbFiles(TEST_DB_PATH);
  });

  test("the installer deletes a pristine retired skill and retains its seed evidence", async () => {
    const id = await seedLegacySkill("artifacts", true);
    await installSkill(agentId, id);
    const state = await getSeedState("skill", "artifacts");

    const result = await installSkills();
    expect(result.retired).toBe(1);
    expect(await getSkillByName("artifacts", "swarm")).toBeNull();
    expect(await getSkillFiles(id)).toEqual([]);
    expect((await getAgentSkills(agentId, false)).map((s) => s.id)).not.toContain(id);
    expect(await getSeedState("skill", "artifacts")).toEqual(state);

    // Settled: nothing left to retire on the next boot.
    expect((await installSkills()).retired).toBe(0);
  });

  test("the installer keeps a retired skill with metadata-only edits, with its installs and files", async () => {
    const id = await seedLegacySkill("artifacts", true);
    await installSkill(agentId, id);
    await updateSkill(id, {
      allowedTools: "Read",
      model: "user-selected-model",
      description: "my edited description",
    });

    const result = await installSkills();
    expect(result.retired).toBe(0);

    const kept = await getSkillByName("artifacts", "swarm");
    expect(kept?.id).toBe(id);
    expect(kept?.model).toBe("user-selected-model");
    expect((await getSkillFiles(id)).map((file) => file.path)).toEqual([BUNDLED_FILE.path]);
    expect((await getAgentSkills(agentId, false)).map((s) => s.id)).toContain(id);
  });

  // Every column updateSkill can write outside the seed hash. Each one alone
  // marks the row as user-edited.
  const METADATA_EDITS: [string, Parameters<typeof updateSkill>[1]][] = [
    ["description", { description: "mine" }],
    ["allowedTools", { allowedTools: "Read" }],
    ["model", { model: "opus" }],
    ["effort", { effort: "high" }],
    ["context", { context: "fork" }],
    ["agent", { agent: "reviewer" }],
    ["disableModelInvocation", { disableModelInvocation: true }],
    ["isEnabled", { isEnabled: false }],
    ["isComplex", { isComplex: true }],
    ["sourceUrl", { sourceUrl: "https://example.com/SKILL.md" }],
    ["sourceRepo", { sourceRepo: "me/skills" }],
    ["sourcePath", { sourcePath: "skills/artifacts" }],
    ["sourceBranch", { sourceBranch: "dev" }],
    ["sourceHash", { sourceHash: "abc123" }],
    ["lastFetchedAt", { lastFetchedAt: "2026-01-01T00:00:00.000Z" }],
  ];

  test.each(METADATA_EDITS)("a retired skill with an edited %s is kept", async (_field, edit) => {
    const name = "artifacts";
    const id = await seedLegacySkill(name);
    await updateSkill(id, edit);

    expect((await installSkills()).retired).toBe(0);
    expect(await getSkillByName(name, "swarm")).not.toBeNull();
  });

  test("a retired skill edited since it was seeded is kept", async () => {
    const id = await seedLegacySkill("artifacts");
    await updateSkill(id, { content: "---\nname: artifacts\n---\n\nmine\n" });

    expect((await installSkills()).retired).toBe(0);
    expect(await getSkillByName("artifacts", "swarm")).not.toBeNull();
  });

  test("a same-name skill the seeder never recorded is kept", async () => {
    await createSkill({
      name: "artifacts",
      description: "user authored",
      content: "---\nname: artifacts\n---\n\nmine\n",
      type: "personal",
      scope: "swarm",
      ownerAgentId: undefined,
      systemDefault: false,
    });

    expect((await installSkills()).retired).toBe(0);
    expect(await getSkillByName("artifacts", "swarm")).not.toBeNull();
  });
});
