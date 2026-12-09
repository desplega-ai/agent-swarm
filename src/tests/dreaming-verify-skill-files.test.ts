import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import {
  closeDb,
  createAgent,
  createSkill,
  getDbClient,
  getKv,
  getSkillById,
  initDb,
  upsertKv,
  upsertSkillFile,
} from "../be/db";
import { loadSeedWorkflows } from "../be/seed/workflows-seeder";
import dreamingVerify, {
  parseSkillFileClaims,
  skillFileClaimDetail,
  skillFileUnclaimed,
} from "../be/seed-scripts/catalog/dreaming-verify";
import { executeReadOnlyQuery } from "../http/db-query-shared";
import { scrubObject } from "../utils/secret-scrubber";

const TEST_DB_PATH = "./test-dreaming-verify-skill-files.sqlite";

const sha256 = async (s: string) =>
  Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

async function removeDbFiles(path: string): Promise<void> {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await unlink(path + suffix);
    } catch {}
  }
}

const ctx = {
  swarm: {
    db_query: async ({ sql, params = [] }: { sql: string; params?: unknown[] }) =>
      scrubObject(executeReadOnlyQuery(sql, params)),
    kv_getOrNull: async ({ namespace, key }: { namespace: string; key: string }) =>
      scrubObject(await getKv(namespace, key)),
    kv_set: async ({ namespace, key, value }: { namespace: string; key: string; value: unknown }) =>
      scrubObject(await upsertKv({ namespace, key, value, valueType: "json", expiresAt: null })),
    kv_list: async () => ({ entries: [] }),
  },
} as any;

describe("dreaming-verify bundled skill files", () => {
  let leadId = "";

  beforeAll(async () => {
    await removeDbFiles(TEST_DB_PATH);
    initDb(TEST_DB_PATH);
    leadId = (await createAgent({ name: "verify-lead", isLead: true, status: "idle" })).id;
  });

  beforeEach(async () => {
    const db = getDbClient();
    await db.run("DELETE FROM skill_files");
    await db.run("DELETE FROM skills");
  });

  afterAll(async () => {
    closeDb();
    await removeDbFiles(TEST_DB_PATH);
  });

  test("positive control: confirms claimed bundled files including secret-shaped content via hex read", async () => {
    const since = new Date(Date.now() - 10_000).toISOString();
    const skillBody = "---\nname: test-skill\ndescription: test\n---\nRead references/guide.md.\n";
    const fileBody = "api" + "_key=sk-" + "fixture-11223344556677889900aabbccddeeff\n# Guide\n";
    const skill = await createSkill({
      name: "test-skill",
      description: "test",
      content: skillBody,
      scope: "swarm",
    });
    await upsertSkillFile(skill.id, {
      path: "references/guide.md",
      content: fileBody,
      mimeType: "text/markdown",
    });
    const updated = (await getSkillById(skill.id))!;

    const out: any = await dreamingVerify(
      {
        dryRun: false,
        since,
        leadAgentId: leadId,
        skills: {
          results: [
            {
              actionId: "A1",
              status: "applied",
              skillId: skill.id,
              versionAfter: updated.version,
              contentSha256: await sha256(skillBody),
              files: [{ path: "references/guide.md", contentSha256: await sha256(fileBody) }],
            },
          ],
        },
      },
      ctx,
    );

    expect(out.ok).toBe(true);
    expect(out.errors).toEqual([]);
    expect(out.controls.ok).toBe(true);
    expect(out.controls.skillFile.ok).toBe(true);
    expect(out.claimMismatch).toEqual([]);
    expect(out.unclaimed).toEqual([]);
    expect(out.confirmed).toEqual([
      {
        actionId: "A1",
        lane: "skills",
        skillId: skill.id,
        version: updated.version,
        contentSha256: await sha256(skillBody),
        files: [{ path: "references/guide.md", contentSha256: await sha256(fileBody) }],
      },
    ]);
  });

  test("positive control: confirms claimed file without sha256 when the file exists", async () => {
    const since = new Date(Date.now() - 10_000).toISOString();
    const skillBody = "---\nname: no-sha-skill\ndescription: test\n---\nBody\n";
    const fileBody = "# Reference\n";
    const skill = await createSkill({
      name: "no-sha-skill",
      description: "test",
      content: skillBody,
      scope: "swarm",
    });
    await upsertSkillFile(skill.id, {
      path: "references/notes.md",
      content: fileBody,
      mimeType: "text/markdown",
    });
    const updated = (await getSkillById(skill.id))!;

    const out: any = await dreamingVerify(
      {
        dryRun: false,
        since,
        leadAgentId: leadId,
        skills: {
          results: [
            {
              actionId: "A1",
              status: "applied",
              skillId: skill.id,
              versionAfter: updated.version,
              contentSha256: await sha256(skillBody),
              files: [{ path: "references/notes.md" }],
            },
          ],
        },
      },
      ctx,
    );

    expect(out.ok).toBe(true);
    expect(out.claimMismatch).toEqual([]);
    expect(out.unclaimed).toEqual([]);
    expect(out.confirmed[0].files).toEqual([
      { path: "references/notes.md", contentSha256: await sha256(fileBody) },
    ]);
  });

  test("negative controls: flags missing claimed file and sha mismatch", async () => {
    const since = new Date(Date.now() - 10_000).toISOString();
    const skillBody = "---\nname: bad-claim-skill\ndescription: test\n---\nBody\n";
    const skill = await createSkill({
      name: "bad-claim-skill",
      description: "test",
      content: skillBody,
      scope: "swarm",
    });
    await upsertSkillFile(skill.id, {
      path: "references/real.md",
      content: "actual content",
      mimeType: "text/markdown",
    });
    const updated = (await getSkillById(skill.id))!;

    const out: any = await dreamingVerify(
      {
        dryRun: false,
        since,
        leadAgentId: leadId,
        skills: {
          results: [
            {
              actionId: "A1",
              status: "applied",
              skillId: skill.id,
              versionAfter: updated.version,
              contentSha256: await sha256(skillBody),
              files: [
                { path: "references/missing.md", contentSha256: "a".repeat(64) },
                { path: "references/real.md", contentSha256: "0".repeat(64) },
              ],
            },
          ],
        },
      },
      ctx,
    );

    expect(out.ok).toBe(false);
    expect(out.confirmed).toEqual([]);
    expect(out.claimMismatch).toHaveLength(1);
    expect(out.claimMismatch[0].detail).toContain("file references/missing.md missing");
    expect(out.claimMismatch[0].detail).toContain("file references/real.md: sha");
  });

  test("negative control: flags unclaimed skill_files write on a claimed skill and classifies systemDefault as concurrent", async () => {
    const since = new Date(Date.now() - 10_000).toISOString();
    const skillBody = "---\nname: sneaky-skill\ndescription: test\n---\nBody\n";
    const skill = await createSkill({
      name: "sneaky-skill",
      description: "test",
      content: skillBody,
      scope: "swarm",
    });
    await upsertSkillFile(skill.id, {
      path: "references/declared.md",
      content: "declared",
      mimeType: "text/markdown",
    });
    await upsertSkillFile(skill.id, {
      path: "references/undeclared.md",
      content: "undeclared",
      mimeType: "text/markdown",
    });
    const updated = (await getSkillById(skill.id))!;

    const sysSkill = await createSkill({
      name: "system-skill",
      description: "system",
      content: "---\nname: system-skill\ndescription: sys\n---\nSys\n",
      scope: "global",
      systemDefault: true,
    });
    await upsertSkillFile(sysSkill.id, {
      path: "references/bundled.md",
      content: "from deploy sync",
      mimeType: "text/markdown",
    });

    const out: any = await dreamingVerify(
      {
        dryRun: false,
        since,
        leadAgentId: leadId,
        skills: {
          results: [
            {
              actionId: "A1",
              status: "applied",
              skillId: skill.id,
              versionAfter: updated.version,
              contentSha256: await sha256(skillBody),
              files: [{ path: "references/declared.md", contentSha256: await sha256("declared") }],
            },
          ],
        },
      },
      ctx,
    );

    expect(out.ok).toBe(false);
    expect(out.claimMismatch).toEqual([]);
    expect(out.unclaimed).toEqual([
      expect.objectContaining({
        table: "skill_files",
        skillId: skill.id,
        skillName: "sneaky-skill",
        path: "references/undeclared.md",
      }),
    ]);
    expect(out.concurrent).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          table: "skill_files",
          skillId: sysSkill.id,
          path: "references/bundled.md",
          note: "systemDefault (deploy sync)",
        }),
      ]),
    );
  });

  test("negative control: flags unclaimed skill_files write as dryRunViolation during dry run", async () => {
    const since = new Date(Date.now() - 10_000).toISOString();
    const skill = await createSkill({
      name: "dry-skill",
      description: "test",
      content: "---\nname: dry-skill\ndescription: test\n---\nBody\n",
      scope: "swarm",
    });
    await upsertSkillFile(skill.id, {
      path: "references/dry.md",
      content: "should not exist",
      mimeType: "text/markdown",
    });

    const out: any = await dreamingVerify({ dryRun: true, since, leadAgentId: leadId }, ctx);

    expect(out.ok).toBe(false);
    expect(out.dryRunViolations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "skill-file-write",
          table: "skill_files",
          skillId: skill.id,
          path: "references/dry.md",
        }),
      ]),
    );
  });

  test("helper edge cases: parseSkillFileClaims normalizes paths and formats", () => {
    expect(
      parseSkillFileClaims([
        "./references/a.md",
        { path: "/references/b.md", sha256: "abc" },
        { path: "references/c.md", contentSha256: "def" },
      ]),
    ).toEqual([
      { path: "references/a.md" },
      { path: "references/b.md", contentSha256: "abc" },
      { path: "references/c.md", contentSha256: "def" },
    ]);
    expect(parseSkillFileClaims({ "references/d.md": "123" })).toEqual([
      { path: "references/d.md", contentSha256: "123" },
    ]);
    expect(skillFileClaimDetail({ path: "" }, true, "a")).toContain("missing path");
    expect(
      skillFileUnclaimed(
        { skillId: "s1", path: "./references/a.md", systemDefault: 0 },
        new Set(["s1:references/a.md"]),
      ),
    ).toBe("claimed");
  });

  test("seeded dreaming workflow template carries the soft skill cap and files output field", () => {
    const dreaming = loadSeedWorkflows().find((w) => w.name === "dreaming");
    expect(dreaming).toBeDefined();
    const skillsNode = dreaming!.definition.nodes.find((n) => n.id === "skills");
    expect(skillsNode).toBeDefined();
    const template = String(skillsNode!.config.template ?? "");
    expect(template).toContain("aim for <= 500 lines; the cap is soft");
    expect(template).toContain("/api/skills/<skillId>/files/references/<topic>.md");
    expect(template).toContain("files:{<path>: <prior content or null>}");
    expect(template).toContain("files:[{path, contentSha256}]");
    expect(skillsNode!.config.model).toBeUndefined();
    const props = (skillsNode!.config.outputSchema as any)?.properties?.results?.items?.properties;
    expect(props?.files?.type).toBe("array");
  });
});
