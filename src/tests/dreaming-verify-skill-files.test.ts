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
import { validateJsonSchema } from "../workflows/json-schema-validator";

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

function makeCtx(maxRows?: number) {
  return {
    swarm: {
      db_query: async ({ sql, params = [] }: { sql: string; params?: unknown[] }) =>
        scrubObject(executeReadOnlyQuery(sql, params, maxRows)),
      kv_getOrNull: async ({ namespace, key }: { namespace: string; key: string }) =>
        scrubObject(await getKv(namespace, key)),
      kv_set: async ({
        namespace,
        key,
        value,
      }: {
        namespace: string;
        key: string;
        value: unknown;
      }) =>
        scrubObject(await upsertKv({ namespace, key, value, valueType: "json", expiresAt: null })),
      kv_list: async () => ({ entries: [] }),
    },
  } as any;
}

const ctx = makeCtx();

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

  test("B1 negative control: rejects path-only file claims including stale files dated before the run", async () => {
    const since = new Date(Date.now() - 10_000).toISOString();
    const skillBody = "---\nname: stale-claim-skill\ndescription: test\n---\nBody\n";
    const skill = await createSkill({
      name: "stale-claim-skill",
      description: "test",
      content: skillBody,
      scope: "swarm",
    });
    await upsertSkillFile(skill.id, {
      path: "references/stale.md",
      content: "# Old content from 2000\n",
      mimeType: "text/markdown",
    });
    await getDbClient().run(
      'UPDATE skill_files SET "lastUpdatedAt" = $1 WHERE "skillId" = $2 AND path = $3',
      ["2000-01-01T00:00:00.000Z", skill.id, "references/stale.md"],
    );
    const updated = (await getSkillById(skill.id))!;

    for (const files of [
      [{ path: "references/stale.md" }],
      ["references/stale.md"],
      [{ path: "references/stale.md", contentSha256: "   " }],
      { "references/stale.md": "" },
    ]) {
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
                files,
              },
            ],
          },
        },
        ctx,
      );

      expect(out.ok).toBe(false);
      expect(out.confirmed).toEqual([]);
      expect(out.claimMismatch).toHaveLength(1);
      expect(out.claimMismatch[0].detail).toContain(
        "file references/stale.md missing contentSha256",
      );
    }
  });

  test("B1 positive and negative controls: accepts inline content evidence and rejects mismatched content", async () => {
    const since = new Date(Date.now() - 10_000).toISOString();
    const skillBody = "---\nname: inline-content-skill\ndescription: test\n---\nBody\n";
    const fileBody = "# Fresh Reference\n";
    const skill = await createSkill({
      name: "inline-content-skill",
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

    const okOut: any = await dreamingVerify(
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
              files: [{ path: "references/notes.md", content: fileBody }],
            },
          ],
        },
      },
      ctx,
    );

    expect(okOut.ok).toBe(true);
    expect(okOut.claimMismatch).toEqual([]);
    expect(okOut.unclaimed).toEqual([]);
    expect(okOut.confirmed[0].files).toEqual([
      { path: "references/notes.md", contentSha256: await sha256(fileBody) },
    ]);

    const badOut: any = await dreamingVerify(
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
              files: [{ path: "references/notes.md", content: "# Stale Reference\n" }],
            },
          ],
        },
      },
      ctx,
    );

    expect(badOut.ok).toBe(false);
    expect(badOut.confirmed).toEqual([]);
    expect(badOut.claimMismatch[0].detail).toContain("file references/notes.md: sha");
  });

  test("B1 compatibility control: preserves historical actions with no files field", async () => {
    const since = new Date(Date.now() - 10_000).toISOString();
    const skillBody = "---\nname: legacy-skill\ndescription: test\n---\nBody\n";
    const skill = await createSkill({
      name: "legacy-skill",
      description: "test",
      content: skillBody,
      scope: "swarm",
    });
    await upsertSkillFile(skill.id, {
      path: "references/historical.md",
      content: "untouched bundled file",
      mimeType: "text/markdown",
    });
    await getDbClient().run(
      'UPDATE skill_files SET "lastUpdatedAt" = $1 WHERE "skillId" = $2 AND path = $3',
      ["2000-01-01T00:00:00.000Z", skill.id, "references/historical.md"],
    );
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
            },
          ],
        },
      },
      ctx,
    );

    expect(out.ok).toBe(true);
    expect(out.claimMismatch).toEqual([]);
    expect(out.unclaimed).toEqual([]);
    expect(out.confirmed).toEqual([
      {
        actionId: "A1",
        lane: "skills",
        skillId: skill.id,
        version: updated.version,
        contentSha256: await sha256(skillBody),
      },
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

  test("B2 negative control: pages through capped db_query (maxRows=1) to catch trailing undeclared file on same skill", async () => {
    const since = new Date(Date.now() - 10_000).toISOString();
    const skillBody = "---\nname: capped-scan-skill\ndescription: test\n---\nBody\n";
    const skill = await createSkill({
      name: "capped-scan-skill",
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
    const t1 = new Date(Date.now() - 2_000).toISOString();
    const t2 = new Date(Date.now() - 1_000).toISOString();
    await getDbClient().run(
      'UPDATE skill_files SET "lastUpdatedAt" = $1 WHERE "skillId" = $2 AND path = $3',
      [t1, skill.id, "references/declared.md"],
    );
    await getDbClient().run(
      'UPDATE skill_files SET "lastUpdatedAt" = $1 WHERE "skillId" = $2 AND path = $3',
      [t2, skill.id, "references/undeclared.md"],
    );
    const updated = (await getSkillById(skill.id))!;
    const cappedCtx = makeCtx(1);

    const args = {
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
    };

    const distinctOut: any = await dreamingVerify(args, cappedCtx);
    expect(distinctOut.ok).toBe(false);
    expect(distinctOut.errors).toEqual([]);
    expect(distinctOut.claimMismatch).toEqual([]);
    expect(distinctOut.unclaimed).toEqual([
      expect.objectContaining({
        table: "skill_files",
        skillId: skill.id,
        path: "references/undeclared.md",
      }),
    ]);

    // Same-timestamp tie-breaker: both files share identical lastUpdatedAt; cursor must advance by id.
    await getDbClient().run('UPDATE skill_files SET "lastUpdatedAt" = $1 WHERE "skillId" = $2', [
      t2,
      skill.id,
    ]);
    const sameTsOut: any = await dreamingVerify(args, cappedCtx);
    expect(sameTsOut.ok).toBe(false);
    expect(sameTsOut.errors).toEqual([]);
    expect(sameTsOut.claimMismatch).toEqual([]);
    expect(sameTsOut.unclaimed).toEqual([
      expect.objectContaining({
        table: "skill_files",
        skillId: skill.id,
        path: "references/undeclared.md",
      }),
    ]);
  });

  test("B2 sibling scan control: pages through capped db_query (maxRows=1) to catch trailing undeclared skill", async () => {
    const since = new Date(Date.now() - 10_000).toISOString();
    const skillBody = "---\nname: declared-skill\ndescription: test\n---\nBody\n";
    const declared = await createSkill({
      name: "declared-skill",
      description: "test",
      content: skillBody,
      scope: "swarm",
    });
    const undeclared = await createSkill({
      name: "undeclared-skill",
      description: "test",
      content: "---\nname: undeclared-skill\ndescription: test\n---\nSneaky\n",
      scope: "swarm",
    });
    const t1 = new Date(Date.now() - 2_000).toISOString();
    const t2 = new Date(Date.now() - 1_000).toISOString();
    await getDbClient().run('UPDATE skills SET "lastUpdatedAt" = $1 WHERE id = $2', [
      t1,
      declared.id,
    ]);
    await getDbClient().run('UPDATE skills SET "lastUpdatedAt" = $1 WHERE id = $2', [
      t2,
      undeclared.id,
    ]);
    const updated = (await getSkillById(declared.id))!;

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
              skillId: declared.id,
              versionAfter: updated.version,
              contentSha256: await sha256(skillBody),
            },
          ],
        },
      },
      makeCtx(1),
    );

    expect(out.ok).toBe(false);
    expect(out.errors).toEqual([]);
    expect(out.unclaimed).toEqual([
      expect.objectContaining({
        table: "skills",
        id: undeclared.id,
        name: "undeclared-skill",
      }),
    ]);
  });

  test("B2 fail-closed control: fails explicitly when a truncated scan returns no rows to advance", async () => {
    const since = new Date(Date.now() - 10_000).toISOString();
    const brokenTruncatedCtx = {
      swarm: {
        ...ctx.swarm,
        db_query: async ({ sql, params = [] }: { sql: string; params?: unknown[] }) => {
          if (sql.includes("FROM skill_files sf")) {
            return {
              columns: ["id", "skillId", "skillName", "systemDefault", "path", "lastUpdatedAt"],
              rows: [],
              total: 2,
              truncated: true,
              elapsed: 0,
            };
          }
          return scrubObject(executeReadOnlyQuery(sql, params));
        },
      },
    } as any;

    const out: any = await dreamingVerify(
      { dryRun: false, since, leadAgentId: leadId },
      brokenTruncatedCtx,
    );

    expect(out.ok).toBe(false);
    expect(
      out.errors.some((e: string) => e.includes("skillFileWrites") && e.includes("truncated")),
    ).toBe(true);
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
    expect(skillFileClaimDetail({ path: "references/a.md" }, true, "a")).toContain(
      "missing contentSha256",
    );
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
    const schema = skillsNode!.config.outputSchema as Record<string, unknown>;
    const props = (schema as any)?.properties?.results?.items?.properties;
    expect(props?.files?.type).toBe("array");
    expect(props?.files?.items?.required).toEqual(["path", "contentSha256"]);
    expect(
      validateJsonSchema(schema, {
        results: [{ actionId: "A1", status: "applied", files: [{ path: "references/a.md" }] }],
      }),
    ).toEqual([expect.stringContaining('missing required property "contentSha256"')]);
    expect(
      validateJsonSchema(schema, {
        results: [{ actionId: "A1", status: "applied", skillId: "s1" }],
      }),
    ).toEqual([]);
    expect(
      validateJsonSchema(schema, {
        results: [
          {
            actionId: "A1",
            status: "applied",
            files: [{ path: "references/a.md", contentSha256: "a".repeat(64) }],
          },
        ],
      }),
    ).toEqual([]);
  });
});
