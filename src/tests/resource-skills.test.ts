/**
 * The skill pre-checks and operations (src/be/resources/skills.ts).
 *
 * The authorization table runs each distinct gate once per principal kind, with
 * RESTRICT_WORKER_WRITES on and off, on SQLite. Users pass every gate, with or
 * without a grant: route admission checks a user's role before the handler runs.
 * The operations suite proves that each operation enforces its gate in its
 * transaction. The transactional cases (write, rollback, race to 404, one audit
 * row per decision) run on SQLite, and on Postgres under STORAGE_TX_REPLAY when
 * STORAGE_TEST_POSTGRES_URL is set (see `postgres()` in resource-test-helpers.ts).
 * Replay runs each transaction callback twice, so an audit written inside the
 * transaction would show up twice.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { isConstraintViolation } from "@desplega/storage";
import {
  createSkill,
  deleteSkill,
  getAgentSkills,
  getSkillById,
  getSkillFile,
  type SkillInsert,
} from "../be/db";
import { ResourceForbiddenError, ResourceNotFoundError } from "../be/resources/errors";
import {
  assertCanCreateSkill,
  assertCanInstallRemoteSkill,
  assertCanInstallSkill,
  assertCanSyncRemoteSkills,
  assertCanUpdateSkill,
  assertCanWriteSkillFiles,
  createSkillFor,
  deleteSkillFileFor,
  deleteSkillFor,
  installRemoteSkillFor,
  installSkillFor,
  SYSTEM_DEFAULT_SKILL_LOCKED_MESSAGE,
  syncRemoteSkillsFor,
  uninstallSkillFor,
  updateSkillFor,
  upsertSkillFileFor,
  upsertSkillFilesFor,
} from "../be/resources/skills";
import { clearAuditSink, type PermissionVerb, type RbacPrincipal } from "../rbac";
import type { Skill } from "../types";
import {
  type Agents,
  ALL_OK,
  audited,
  createAgents,
  type Expected,
  outcome,
  postgres,
  principalsFor,
  recordAudits,
  saveEnv,
  sqlite,
  WHO,
  type Who,
} from "./resource-test-helpers";

const NOBODY = { agentId: null, userId: null };
const PROMOTE: PermissionVerb = "skill.promote.swarm";
const HTTP = { source: "http" } as const;
const MCP = { source: "mcp" } as const;

/** Every principal passes, except `who`, which gets `verb`. */
const refused = (verb: PermissionVerb, ...who: Who[]): Expected => ({
  ...ALL_OK,
  ...Object.fromEntries(who.map((w) => [w, verb])),
});

const newSkill = (overrides: Partial<SkillInsert> = {}): SkillInsert => {
  const name = `skill-${crypto.randomUUID()}`;
  return {
    name,
    description: "test skill",
    content: `---\nname: ${name}\ndescription: test skill\n---\nBody.`,
    ...overrides,
  };
};

describe("skill write authorization", () => {
  const engine = sqlite();
  const restore = saveEnv("RESTRICT_WORKER_WRITES");
  let agents: Agents;
  let principals: Record<Who, RbacPrincipal>;
  let owned: Skill;

  beforeAll(async () => {
    await engine.open();
    agents = await createAgents();
    principals = principalsFor(agents);
    owned = await createSkill(newSkill({ ownerAgentId: agents.owner }));
  });

  afterAll(async () => {
    await engine.close();
    restore();
  });

  // `on` is the result with RESTRICT_WORKER_WRITES on. A guest is refused only then.
  const cases: { name: string; run: (p: RbacPrincipal) => unknown; off: Expected; on: Expected }[] =
    [
      {
        name: "create an agent-scope skill for the owner",
        run: (p) => assertCanCreateSkill(p, { ownerAgentId: agents.owner }, "http"),
        off: ALL_OK,
        on: refused("skill.create.swarm", "other", "guest"),
      },
      {
        name: "create a system-default skill",
        run: (p) =>
          assertCanCreateSkill(p, { ownerAgentId: agents.owner, systemDefault: true }, "http"),
        off: refused("skill.create.swarm", "owner", "other"),
        on: refused("skill.create.swarm", "owner", "other", "guest"),
      },
      {
        name: "create an agent-scope skill with no owner",
        run: (p) => assertCanCreateSkill(p, {}, "http"),
        off: ALL_OK,
        on: refused("skill.create.swarm", "owner", "other", "guest"),
      },
      {
        name: "create a swarm-scope skill",
        run: (p) => assertCanCreateSkill(p, { scope: "swarm" }, "http"),
        off: refused("skill.create.swarm", "owner", "other"),
        on: refused("skill.create.swarm", "owner", "other", "guest"),
      },
      {
        // Delete and the bundled-file writes run the same owner gate.
        name: "update the owner's skill",
        run: (p) => assertCanUpdateSkill(p, owned, { description: "x" }, "http"),
        off: refused("skill.update.any", "other"),
        on: refused("skill.update.any", "other", "guest"),
      },
      ...[{ scope: "swarm" }, { systemDefault: true }, { ownerAgentId: "another-owner" }].map(
        (changes) => ({
          name: `promote the owner's skill with ${JSON.stringify(changes)}`,
          run: (p: RbacPrincipal) => assertCanUpdateSkill(p, owned, changes, "mcp"),
          off: { ...refused("skill.update.any", "other"), owner: PROMOTE },
          on: { ...refused("skill.update.any", "other", "guest"), owner: PROMOTE },
        }),
      ),
      {
        // Uninstall runs the same gate with skill.uninstall.any.
        name: "install a skill for the owner",
        run: (p) => assertCanInstallSkill(p, agents.owner, "mcp"),
        off: refused("skill.install.any", "other"),
        on: refused("skill.install.any", "other", "guest"),
      },
      {
        name: "install a remote skill",
        run: (p) => assertCanInstallRemoteSkill(p, "http"),
        off: refused("skill.install.global", "owner", "other"),
        on: refused("skill.install.global", "owner", "other", "guest"),
      },
      {
        name: "sync the owner's remote skill",
        run: (p) => assertCanSyncRemoteSkills(p, owned, "mcp"),
        off: ALL_OK,
        on: refused("skill.update.any", "other", "guest"),
      },
      {
        name: "sync every remote skill",
        run: (p) => assertCanSyncRemoteSkills(p, null, "http"),
        off: ALL_OK,
        on: refused("skill.update.any", "owner", "other", "guest"),
      },
    ];

  for (const { name, run, off, on } of cases) {
    for (const restricted of [false, true]) {
      for (const who of WHO) {
        const expected = (restricted ? on : off)[who];
        test(`RESTRICT_WORKER_WRITES=${restricted} ${name}: ${who} -> ${expected}`, async () => {
          process.env.RESTRICT_WORKER_WRITES = String(restricted);
          expect(await outcome(() => run(principals[who]))).toBe(expected);
        });
      }
    }
  }

  test("each transport keeps its refusal text", () => {
    const refusal = (restricted: boolean) => {
      process.env.RESTRICT_WORKER_WRITES = String(restricted);
      try {
        assertCanUpdateSkill(principals.other, owned, {}, "mcp");
      } catch (error) {
        return error as ResourceForbiddenError;
      }
      throw new Error("expected a refusal");
    };
    expect(refusal(false).message).toBe("Forbidden: requires lead agent or resource owner");
    expect(refusal(true).message).toBe(
      "Forbidden: this skill change requires the lead agent or the skill owner.",
    );
    expect(refusal(true).toolMessage).toBe("Only the owning agent or lead can update this skill.");
  });

  test("a system-default skill refuses protected fields, files and deletes, and allows isEnabled", async () => {
    process.env.RESTRICT_WORKER_WRITES = "false";
    const seeded = await createSkill(newSkill({ scope: "global", systemDefault: true }));
    const lead = principals.lead;
    for (const run of [
      () => assertCanUpdateSkill(lead, seeded, { content: "new" }, "http"),
      // MCP refused a scope even when it equals the current one.
      () => assertCanUpdateSkill(lead, seeded, { scope: seeded.scope }, "mcp"),
      () => assertCanWriteSkillFiles(lead, seeded, "http"),
      () => deleteSkillFor(lead, seeded.id, MCP),
    ]) {
      await expect(Promise.resolve().then(run)).rejects.toThrow(
        SYSTEM_DEFAULT_SKILL_LOCKED_MESSAGE,
      );
    }
    const updated = await updateSkillFor(lead, seeded.id, { isEnabled: false }, MCP);
    expect(updated.isEnabled).toBe(false);
  });
});

for (const engine of [sqlite(), postgres()]) {
  describe.skipIf(engine.skip)(`skill operations on ${engine.name}`, () => {
    const restore = saveEnv("RESTRICT_WORKER_WRITES");
    const allowed = (verb: PermissionVerb) => [{ verb, allow: true }];
    let agents: Agents;
    let principals: Record<Who, RbacPrincipal>;

    const seedOwned = (overrides: Partial<SkillInsert> = {}) =>
      createSkill(newSkill({ ownerAgentId: agents.owner, ...overrides }));

    beforeAll(async () => {
      process.env.RESTRICT_WORKER_WRITES = "true";
      await engine.open();
      agents = await createAgents();
      principals = principalsFor(agents);
      recordAudits();
    }, 60_000);

    afterAll(async () => {
      clearAuditSink();
      await engine.close();
      restore();
    });

    test("create installs for the owner, and update and delete write, each audited once", async () => {
      const { lead, owner } = principals;
      const created = await audited(() =>
        createSkillFor(lead, newSkill({ scope: "swarm", ownerAgentId: agents.lead }), {
          source: "mcp",
          installForOwner: true,
        }),
      );
      const id = created.result!.id;
      expect(created.rows).toEqual(allowed("skill.create.swarm"));
      expect((await getAgentSkills(agents.lead)).map((s) => s.id)).toContain(id);

      const row = await seedOwned();
      const updated = await audited(() =>
        updateSkillFor(owner, row.id, { description: "after" }, HTTP),
      );
      expect(updated.result?.description).toBe("after");
      expect(updated.rows).toEqual(allowed("skill.update.any"));

      const deleted = await audited(() => deleteSkillFor(owner, row.id, HTTP));
      expect(deleted.result?.id).toBe(row.id);
      expect(await getSkillById(row.id)).toBeNull();
      expect(deleted.rows).toEqual(allowed("skill.delete.any"));
    });

    test("install and uninstall for another agent write and audit once", async () => {
      const row = await seedOwned();
      const installed = await audited(() =>
        installSkillFor(principals.lead, row.id, agents.other, HTTP),
      );
      expect(installed.result?.agentId).toBe(agents.other);
      expect(installed.rows).toEqual(allowed("skill.install.any"));

      const removed = await audited(() =>
        uninstallSkillFor(principals.lead, row.id, agents.other, MCP),
      );
      expect(removed.result).toBe(true);
      expect(removed.rows).toEqual(allowed("skill.uninstall.any"));
      expect((await getAgentSkills(agents.other)).map((s) => s.id)).not.toContain(row.id);
    });

    test("bundled file writes record the actor, bump the version and audit once", async () => {
      const row = await seedOwned();
      const actor = { agentId: agents.owner, userId: null };
      const bulk = await audited(() =>
        upsertSkillFilesFor(
          principals.owner,
          row.id,
          [
            { path: "a.md", content: "a" },
            { path: "b.md", content: "b" },
          ],
          actor,
          HTTP,
        ),
      );
      expect(bulk.result?.files.length).toBe(2);
      expect(bulk.result?.skill?.version).toBe(row.version + 1);
      expect(bulk.result?.skill?.updatedByAgentId).toBe(agents.owner);
      expect(bulk.rows).toEqual(allowed("skill.update.any"));

      const one = await audited(() =>
        upsertSkillFileFor(principals.owner, row.id, { path: "c.md", content: "c" }, actor, HTTP),
      );
      expect(one.result?.file.path).toBe("c.md");
      expect(one.rows).toEqual(allowed("skill.update.any"));

      const removed = await audited(() =>
        deleteSkillFileFor(principals.owner, row.id, "a.md", actor, HTTP),
      );
      expect(await getSkillFile(row.id, "a.md")).toBeNull();
      expect(removed.rows).toEqual(allowed("skill.update.any"));

      const missing = await audited(() =>
        deleteSkillFileFor(principals.owner, row.id, "a.md", actor, HTTP),
      );
      expect(missing.error).toBeInstanceOf(ResourceNotFoundError);
      expect(missing.rows).toEqual([]);
    });

    test("a remote install and a bulk sync each audit once, and a sync skips a deleted skill", async () => {
      const remote = await audited(() =>
        installRemoteSkillFor(principals.lead, newSkill({ type: "remote", scope: "global" }), MCP),
      );
      expect(remote.rows).toEqual(allowed("skill.install.global"));

      const gone = await seedOwned();
      await deleteSkill(gone.id);
      const now = new Date().toISOString();
      const synced = await audited(() =>
        syncRemoteSkillsFor(
          principals.lead,
          null,
          [
            { id: remote.result!.id, changes: { lastFetchedAt: now } },
            { id: gone.id, changes: { lastFetchedAt: now } },
          ],
          HTTP,
        ),
      );
      expect(synced.error).toBeUndefined();
      expect((await getSkillById(remote.result!.id))?.lastFetchedAt).toBe(now);
      expect(synced.rows).toEqual(allowed("skill.update.any"));
    });

    test("a failed sync write comes back in failed and the other writes still commit", async () => {
      const taken = await seedOwned();
      const clash = await seedOwned({ description: "original" });
      const fine = await seedOwned();
      const now = new Date().toISOString();
      const { result, error, rows } = await audited(() =>
        syncRemoteSkillsFor(
          principals.lead,
          null,
          [
            { id: clash.id, changes: { name: taken.name, description: "lost" } },
            { id: fine.id, changes: { lastFetchedAt: now } },
          ],
          HTTP,
        ),
      );
      expect(error).toBeUndefined();
      expect(result?.failed.map((f) => f.id)).toEqual([clash.id]);
      expect((await getSkillById(clash.id))?.description).toBe("original");
      expect((await getSkillById(fine.id))?.lastFetchedAt).toBe(now);
      expect(rows).toEqual(allowed("skill.update.any"));
    });

    test("a sync of a skill deleted after the pre-check writes nothing and is not refused", async () => {
      const gone = await seedOwned();
      assertCanSyncRemoteSkills(principals.owner, gone, "mcp");
      await deleteSkill(gone.id);
      const changes = { lastFetchedAt: new Date().toISOString() };
      const { result, error, rows } = await audited(() =>
        syncRemoteSkillsFor(principals.owner, gone.id, [{ id: gone.id, changes }], MCP),
      );
      expect(error).toBeUndefined();
      expect(result?.failed).toEqual([]);
      expect(rows).toEqual([]);
    });

    test("a refusal in the transaction writes nothing and audits the deny once", async () => {
      const row = await seedOwned({ description: "stay" });
      const { other } = principals;
      for (const [verb, run] of [
        ["skill.update.any", () => updateSkillFor(other, row.id, { description: "no" }, HTTP)],
        ["skill.delete.any", () => deleteSkillFor(other, row.id, MCP)],
        [
          "skill.update.any",
          () => upsertSkillFileFor(other, row.id, { path: "x.md", content: "x" }, NOBODY, HTTP),
        ],
        ["skill.install.any", () => installSkillFor(other, row.id, agents.owner, HTTP)],
        ["skill.uninstall.any", () => uninstallSkillFor(other, row.id, agents.owner, MCP)],
        ["skill.create.swarm", () => createSkillFor(other, newSkill({ scope: "swarm" }), MCP)],
        [
          "skill.update.any",
          () =>
            syncRemoteSkillsFor(
              other,
              row.id,
              [{ id: row.id, changes: { description: "no" } }],
              MCP,
            ),
        ],
      ] as const) {
        const { error, rows } = await audited(run);
        expect(error).toBeInstanceOf(ResourceForbiddenError);
        expect(rows).toEqual([{ verb, allow: false }]);
      }
      expect((await getSkillById(row.id))?.description).toBe("stay");
      expect(await getSkillFile(row.id, "x.md")).toBeNull();
    });

    test("a pre-check refusal audits the deny once and an allow audits nothing", async () => {
      const deny = await audited(() => assertCanInstallRemoteSkill(principals.owner, "http"));
      expect(deny.error).toBeInstanceOf(ResourceForbiddenError);
      expect(deny.rows).toEqual([{ verb: "skill.install.global", allow: false }]);
      const allow = await audited(() => assertCanInstallRemoteSkill(principals.lead, "http"));
      expect(allow.rows).toEqual([]);
    });

    test("a failed write rolls back and audits nothing", async () => {
      const taken = await seedOwned();
      const target = await seedOwned({ description: "original" });
      const { error, rows } = await audited(() =>
        updateSkillFor(
          principals.owner,
          target.id,
          { name: taken.name, description: "lost" },
          HTTP,
        ),
      );
      expect(
        isConstraintViolation(error, "unique") ||
          (error instanceof Error && error.message.includes("UNIQUE constraint failed")),
      ).toBe(true);
      expect((await getSkillById(target.id))?.description).toBe("original");
      expect(rows).toEqual([]);
    });

    test("a row deleted after the pre-check is not found and audits nothing", async () => {
      const row = await seedOwned();
      assertCanUpdateSkill(principals.lead, row, { description: "gone" }, "http");
      await deleteSkill(row.id);
      const { lead } = principals;
      for (const run of [
        () => updateSkillFor(lead, row.id, { description: "gone" }, HTTP),
        () => deleteSkillFor(lead, row.id, MCP),
        () => upsertSkillFilesFor(lead, row.id, [{ path: "a.md", content: "a" }], NOBODY, HTTP),
        () => installSkillFor(lead, row.id, agents.other, MCP),
      ]) {
        const { error, rows } = await audited(run);
        expect(error).toBeInstanceOf(ResourceNotFoundError);
        expect(rows).toEqual([]);
      }
    });

    test("with RESTRICT_WORKER_WRITES off, a guest writes with no audit rows and agents stay checked", async () => {
      process.env.RESTRICT_WORKER_WRITES = "false";
      try {
        const { guest, other } = principals;
        const { error, rows } = await audited(async () => {
          const skill = await createSkillFor(guest, newSkill({ scope: "swarm" }), HTTP);
          await updateSkillFor(guest, skill.id, { description: "guest edit" }, HTTP);
          await deleteSkillFor(guest, skill.id, HTTP);
        });
        expect(error).toBeUndefined();
        expect(rows).toEqual([]);

        const row = await seedOwned();
        const denied = await audited(() => deleteSkillFor(other, row.id, MCP));
        expect(denied.error).toBeInstanceOf(ResourceForbiddenError);
        expect(denied.rows).toEqual([{ verb: "skill.delete.any", allow: false }]);
      } finally {
        process.env.RESTRICT_WORKER_WRITES = "true";
      }
    });
  });
}
