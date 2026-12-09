import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import {
  closeDb,
  createAgent,
  createSkill,
  createTaskExtended,
  createWorkflow,
  createWorkflowRun,
  createWorkflowRunStep,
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
    await db.run("DELETE FROM agent_memory");
    await db.run("DELETE FROM agent_tasks");
    await db.run("DELETE FROM workflow_run_steps");
    await db.run("DELETE FROM workflow_runs");
    await db.run("DELETE FROM workflows");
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

  test("B3 regression control: replay filters memoryWrites by window in SQL before paging while preserving older-memory edits and boundaries", async () => {
    const db = getDbClient();
    const since = "2026-01-01T00:00:00.000Z";
    const until = "2026-01-02T00:00:00.000Z";
    const wf = await createWorkflow({
      name: "dreaming-replay-window-test",
      definition: { nodes: [], edges: [] },
    });
    const runId = crypto.randomUUID();
    await createWorkflowRun({ id: runId, workflowId: wf.id });
    const verifyStep = await createWorkflowRunStep({
      id: crypto.randomUUID(),
      runId,
      nodeId: "verify",
      nodeType: "script",
    });
    await db.run('UPDATE workflow_run_steps SET "startedAt" = $1 WHERE id = $2', [
      until,
      verifyStep.id,
    ]);

    const insertMem = async (opts: {
      id: string;
      name: string;
      createdAt: string;
      updatedAt: string | null;
      tags?: string[];
      source?: "manual" | "task_completion";
      sourceTaskId?: string | null;
    }) => {
      await db.run(
        `INSERT INTO agent_memory (id, "agentId", scope, name, content, source, "sourceTaskId", tags, "createdAt", "accessedAt", "updatedAt")
         VALUES ($1, $2, 'swarm', $3, 'body', $4, $5, $6, $7, $7, $8)`,
        [
          opts.id,
          leadId,
          opts.name,
          opts.source ?? "manual",
          opts.sourceTaskId ?? null,
          JSON.stringify(opts.tags ?? ["dreaming-v2"]),
          opts.createdAt,
          opts.updatedAt,
        ],
      );
    };

    const cappedCtx = makeCtx(1);
    const replayArgs = {
      replay: true,
      dryRun: false,
      runId,
      since,
      leadAgentId: leadId,
    };

    // Baseline: empty replay passes before any post-window rows exist.
    const emptyOut: any = await dreamingVerify(replayArgs, cappedCtx);
    expect(emptyOut.ok).toBe(true);
    expect(emptyOut.errors).toEqual([]);
    expect(emptyOut.unclaimed).toEqual([]);

    // Exact B3 repro: 51 dreaming-v2-tagged manual memories created and updated after the replay window.
    for (let i = 0; i < 51; i++) {
      const ts = `2026-01-03T00:00:${String(i).padStart(2, "0")}.000Z`;
      await insertMem({
        id: `post-${String(i).padStart(2, "0")}`,
        name: `post-window-${i}`,
        createdAt: ts,
        updatedAt: ts,
      });
    }
    // Pre-window and just-outside-boundary noise:
    // untouched old memory, NULL updatedAt, old memory edited only after the window, and 1ms outside both edges.
    await insertMem({
      id: "pre-untouched",
      name: "pre-untouched",
      createdAt: "2025-12-10T00:00:00.000Z",
      updatedAt: "2025-12-31T23:59:59.999Z",
    });
    await insertMem({
      id: "pre-null-updated",
      name: "pre-null-updated",
      createdAt: "2025-12-31T23:59:59.999Z",
      updatedAt: null,
    });
    await insertMem({
      id: "pre-edited-after-window",
      name: "pre-edited-after-window",
      createdAt: "2025-12-12T00:00:00.000Z",
      updatedAt: "2026-01-02T00:00:00.001Z",
    });
    await insertMem({
      id: "post-just-after-until",
      name: "post-just-after-until",
      createdAt: "2026-01-02T00:00:00.001Z",
      updatedAt: "2026-01-02T00:00:00.001Z",
    });

    let sqliteNoiseMemoryQueries = 0;
    const countedCappedCtx = {
      swarm: {
        ...cappedCtx.swarm,
        db_query: async (q: { sql: string; params?: unknown[] }) => {
          if (q.sql.includes("FROM agent_memory")) sqliteNoiseMemoryQueries++;
          return cappedCtx.swarm.db_query(q);
        },
      },
    } as any;

    const afterNoiseOut: any = await dreamingVerify(replayArgs, countedCappedCtx);
    expect(afterNoiseOut.errors).toEqual([]);
    expect(afterNoiseOut.ok).toBe(true);
    expect(afterNoiseOut.unclaimed).toEqual([]);
    // SQL must filter all 55 out-of-window rows before paging (single empty page, zero extra scans).
    expect(sqliteNoiseMemoryQueries).toBe(1);

    // Boundary & older-memory-edit controls (still with all 51 post-window memories present under maxRows=1):
    // 1. Older memory edited exactly at lower boundary (since).
    await insertMem({
      id: "old-edited-at-since",
      name: "old-edited-at-since",
      createdAt: "2025-12-01T00:00:00.000Z",
      updatedAt: since,
    });
    // 2. Older memory edited exactly at upper boundary (until).
    await insertMem({
      id: "old-edited-at-until",
      name: "old-edited-at-until",
      createdAt: "2025-12-02T00:00:00.000Z",
      updatedAt: until,
    });
    // 3. Memory created exactly at lower boundary (since) with NULL updatedAt.
    await insertMem({
      id: "created-at-since-null-updated",
      name: "created-at-since-null-updated",
      createdAt: since,
      updatedAt: null,
    });
    // 4. Memory created inside the window and edited later after the window.
    await insertMem({
      id: "created-in-window-edited-later",
      name: "created-in-window-edited-later",
      createdAt: "2026-01-01T12:00:00.000Z",
      updatedAt: "2026-01-03T12:00:00.000Z",
    });
    // 5. Memory created exactly at upper boundary (until) with NULL updatedAt.
    await insertMem({
      id: "created-at-until-null-updated",
      name: "created-at-until-null-updated",
      createdAt: until,
      updatedAt: null,
    });
    // 6. Run-task memory (exercises memTaskClause $3.. parameter shift under maxRows=1 paging).
    const runTask = await createTaskExtended("dreaming-replay-task", {
      agentId: leadId,
      workflowRunId: runId,
    });
    await insertMem({
      id: "task-created-in-window",
      name: "task-created-in-window",
      createdAt: "2026-01-01T18:00:00.000Z",
      updatedAt: "2026-01-01T18:00:00.000Z",
      tags: [],
      source: "manual",
      sourceTaskId: runTask.id,
    });
    // Post-window memory tied to the same task must stay excluded too.
    await insertMem({
      id: "task-created-after-window",
      name: "task-created-after-window",
      createdAt: "2026-01-03T18:00:00.000Z",
      updatedAt: "2026-01-03T18:00:00.000Z",
      tags: [],
      source: "manual",
      sourceTaskId: runTask.id,
    });

    const boundaryOut: any = await dreamingVerify(replayArgs, cappedCtx);
    expect(boundaryOut.ok).toBe(false);
    expect(boundaryOut.errors).toEqual([]);
    const unclaimedIds = boundaryOut.unclaimed
      .filter((u: any) => u.table === "agent_memory")
      .map((u: any) => u.id)
      .sort();
    expect(unclaimedIds).toEqual([
      "created-at-since-null-updated",
      "created-at-until-null-updated",
      "created-in-window-edited-later",
      "old-edited-at-since",
      "old-edited-at-until",
      "task-created-in-window",
    ]);

    // Postgres dialect SQL + parameter-order control: capture every memoryWrites query emitted when
    // dialect="postgres", verify window bounds sit in SQL before paging, and run the emitted SQL on
    // SQLite (compatible syntax) to prove placeholder numbering and cursor advancement match.
    const pgMemoryQueries: Array<{ sql: string; params: unknown[] }> = [];
    const pgSpyCtx = {
      swarm: {
        ...cappedCtx.swarm,
        db_query: async ({ sql, params = [] }: { sql: string; params?: unknown[] }) => {
          if (sql.includes("FROM agent_memory") && sql.includes("CAST(tags AS text) LIKE")) {
            pgMemoryQueries.push({ sql, params });
            return { ...scrubObject(executeReadOnlyQuery(sql, params, 1)), dialect: "postgres" };
          }
          if (sql.includes("encode(convert_to(")) {
            return {
              dialect: "postgres",
              columns: ["plain", "hx", "nplain", "nhx", "vhx"],
              rows: [],
              total: 0,
              elapsed: 0,
            };
          }
          if (sql.includes("jsonb_typeof") || sql.includes("EXTRACT(EPOCH")) {
            return { dialect: "postgres", columns: [], rows: [], total: 0, elapsed: 0 };
          }
          if (sql.includes("#>> CAST($1 AS text[])")) {
            return { dialect: "postgres", columns: ["v"], rows: [], total: 0, elapsed: 0 };
          }
          return { ...scrubObject(executeReadOnlyQuery(sql, params, 1)), dialect: "postgres" };
        },
      },
    } as any;

    const pgOut: any = await dreamingVerify(replayArgs, pgSpyCtx);
    expect(pgMemoryQueries.length).toBe(unclaimedIds.length);
    for (const q of pgMemoryQueries) {
      expect(q.sql).toContain('("createdAt" >= $1 AND "createdAt" <= $2)');
      expect(q.sql).toContain('("updatedAt" >= $1 AND "updatedAt" <= $2)');
      expect(q.params[0]).toBe(since);
      expect(q.params[1]).toBe(until);
    }
    expect(pgOut.errors.filter((e: string) => e.startsWith("memoryWrites:"))).toEqual([]);
    const pgUnclaimedIds = pgOut.unclaimed
      .filter((u: any) => u.table === "agent_memory")
      .map((u: any) => u.id)
      .sort();
    expect(pgUnclaimedIds).toEqual(unclaimedIds);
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
