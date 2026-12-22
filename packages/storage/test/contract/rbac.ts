import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type RbacRepository, type Storage, sql, type UsersRepository } from "../../src";
import type { ContractEngine } from "./env";

const T0 = "2026-11-21T10:00:00.000Z";
// roles.createdAt holds DEFAULT CURRENT_TIMESTAMP text (no writer sets it): the
// fixture stores that format, so the round trip is exact on both engines.
const ROLE_T0 = "2026-11-21 10:00:00";

// Migration 109 seeds `rbac-role-admin` (grant-all) and `rbac-role-requester`,
// and its trigger attaches the admin role to every new user.
const ADMIN = "rbac-role-admin";

export function rbacContract(engine: ContractEngine): void {
  describe(`rbac repository [${engine.name}]`, () => {
    let storage: Storage;
    let repo: RbacRepository;
    let users: UsersRepository;

    const addUser = (id: string, status = "active") =>
      users.insertUser({
        id,
        name: id,
        email: null,
        role: null,
        notes: null,
        emailAliases: "[]",
        preferredChannel: "slack",
        timezone: null,
        metadata: null,
        dailyBudgetUsd: null,
        status,
        avatar: null,
        now: T0,
      });

    const addRole = async (id: string, name: string, verbs: string[], grantsAll = false) => {
      await storage.executor.run(sql`
        INSERT INTO roles (id, name, description, "isBuiltin", "grantsAll", "createdAt")
        VALUES (${id}, ${name}, ${null}, ${false}, ${grantsAll}, ${ROLE_T0})`);
      for (const verb of verbs) {
        await storage.executor.run(
          sql`INSERT INTO role_permissions ("roleId", verb) VALUES (${id}, ${verb})`,
        );
      }
    };

    beforeEach(async () => {
      storage = await engine.fresh();
      repo = storage.repos.rbac;
      users = storage.repos.users;
    });
    afterEach(async () => {
      await engine.release(storage);
    });

    test("roles: lookups, value shape and name order", async () => {
      await addRole("r-z", "zeta", ["b.verb", "a.verb"]);
      expect(await repo.findRoleByName("admin")).toMatchObject({
        id: ADMIN,
        name: "admin",
        isBuiltin: 1,
        grantsAll: 1,
      });
      expect(await repo.findRoleByName("missing")).toBeNull();
      const roles = await repo.listRoles();
      expect(roles.map((r) => r.name)).toEqual(["admin", "requester", "zeta"]);
      expect(roles[2]).toEqual({
        id: "r-z",
        name: "zeta",
        description: null,
        isBuiltin: 0,
        grantsAll: 0,
        sections: null,
        createdAt: ROLE_T0,
      });
      const perms = (await repo.listRolePermissions()).filter((p) => p.roleId === "r-z");
      expect(perms).toEqual([
        { roleId: "r-z", verb: "a.verb" },
        { roleId: "r-z", verb: "b.verb" },
      ]);
    });

    const customRole = {
      id: "r-custom",
      name: "custom",
      description: "Original description",
      sections: '["home"]',
      verbs: ["x.read", "x.read", "x.write"],
      actorUserId: null,
    };

    test("custom roles store and replace sections and verbs, then delete", async () => {
      await addUser("u1");
      await addUser("u2");
      await repo.insertCustomRole({ ...customRole, actorUserId: "u1" });
      await repo.attachUserRole("u1", customRole.id, null);
      expect((await repo.listUserRoles("u1")).find((r) => r.id === customRole.id)).toMatchObject({
        name: "custom",
        description: "Original description",
        sections: '["home"]',
        isBuiltin: 0,
        grantsAll: 0,
      });
      expect(await repo.listRoleVerbs(customRole.id)).toEqual(["x.read", "x.write"]);

      const updated = {
        ...customRole,
        name: "renamed",
        description: null,
        sections: '["files"]',
        verbs: ["x.read", "files.read"],
        actorUserId: "u2",
      };
      expect(await repo.updateCustomRole(updated)).toBe(1);
      expect((await repo.listRoles()).find((r) => r.id === customRole.id)).toMatchObject({
        name: "renamed",
        description: null,
        sections: '["files"]',
      });
      expect(await repo.listRoleVerbs(customRole.id)).toEqual(["files.read", "x.read"]);
      expect(
        await storage.executor.get(sql`
          SELECT created_by, updated_by FROM roles WHERE id = ${customRole.id}`),
      ).toEqual({ created_by: "u1", updated_by: "u2" });
      // A kept grant keeps its author. Only the added grant names the editor.
      expect(
        await storage.executor.query(sql`
          SELECT verb, created_by FROM role_permissions
          WHERE "roleId" = ${customRole.id} ORDER BY verb`),
      ).toEqual([
        { verb: "files.read", created_by: "u2" },
        { verb: "x.read", created_by: "u1" },
      ]);

      // A failed verb insert rolls back the whole update.
      await expect(
        repo.updateCustomRole({
          ...updated,
          description: "lost",
          verbs: [null as unknown as string],
        }),
      ).rejects.toThrow();
      expect((await repo.listRoles()).find((r) => r.id === customRole.id)?.description).toBeNull();
      expect(await repo.listRoleVerbs(customRole.id)).toEqual(["files.read", "x.read"]);

      expect(await repo.updateCustomRole({ ...updated, verbs: [] })).toBe(1);
      expect(await repo.listRoleVerbs(customRole.id)).toEqual([]);
      await repo.detachUserRole("u1", customRole.id);
      expect(await repo.deleteCustomRole(customRole.id)).toBe(1);
      expect(await repo.findRoleByName("renamed")).toBeNull();
      expect(await repo.deleteCustomRole(customRole.id)).toBe(0);
      expect(await repo.updateCustomRole(updated)).toBe(0);
    });

    test("custom role writes never change or delete a built-in role", async () => {
      const id = "rbac-role-requester";
      const roles = await repo.listRoles();
      const verbs = await repo.listRoleVerbs(id);
      await expect(repo.insertCustomRole({ ...customRole, id })).rejects.toThrow();
      await expect(repo.insertCustomRole({ ...customRole, name: "requester" })).rejects.toThrow();
      expect(await repo.updateCustomRole({ ...customRole, id })).toBe(0);
      expect(await repo.deleteCustomRole(id)).toBe(0);
      expect(await repo.listRoles()).toEqual(roles);
      expect(await repo.listRoleVerbs(id)).toEqual(verbs);
    });

    test("role holder count excludes deleted users, merge sources and agents", async () => {
      await repo.insertCustomRole(customRole);
      const roleId = customRole.id;
      expect(await repo.countRoleHolders(roleId)).toBe(0);
      for (const id of ["live", "deleted", "merged"]) {
        await addUser(id);
        await repo.attachUserRole(id, roleId, null);
      }
      expect(await repo.countRoleHolders(roleId)).toBe(3);
      await users.deleteUser("deleted");
      await users.markUserMergedInto("merged", "live", T0);
      await addUser("agent-only");
      await storage.executor.run(sql`
        INSERT INTO principal_roles ("principalType", "principalId", "roleId")
        VALUES ('agent', 'agent-only', ${roleId})`);
      expect(await repo.countRoleHolders(roleId)).toBe(1);
      await addUser("invited", "invited");
      await repo.attachUserRole("invited", roleId, null);
      expect(await repo.countRoleHolders(roleId)).toBe(2);
      const counts = await repo.countAllRoleHolders();
      expect(counts.get(roleId)).toBe(2);
      expect(counts.get(ADMIN)).toBe(3);
      expect(counts.get("rbac-role-requester")).toBe(0);
    });

    test("attach is idempotent, detach removes, user roles by name", async () => {
      await addRole("r-z", "zeta", ["x.read"]);
      await addUser("u1");
      await repo.detachUserRole("u1", ADMIN);
      expect(await repo.listUserRoles("u1")).toEqual([]);
      await repo.attachUserRole("u1", "r-z", null);
      await repo.attachUserRole("u1", "r-z", "u1");
      await repo.attachUserRole("u1", ADMIN, null);
      expect((await repo.listUserRoles("u1")).map((r) => r.name)).toEqual(["admin", "zeta"]);
      const createdBy = await storage.executor.get(sql`
        SELECT created_by FROM principal_roles WHERE "principalId" = 'u1' AND "roleId" = 'r-z'`);
      expect(createdBy).toEqual({ created_by: null });
    });

    test("grant rows and verb checks", async () => {
      await addRole("r-a", "alpha", ["x.read", "x.write"]);
      await addRole("r-b", "beta", ["session.read.all"]);
      await addUser("u1");
      await repo.detachUserRole("u1", ADMIN);
      await repo.attachUserRole("u1", "r-a", null);
      const rows = await repo.listUserGrantRows("u1");
      expect(rows.map((r) => r.verb).sort()).toEqual(["x.read", "x.write"]);
      expect(rows.every((r) => r.roleId === "r-a" && r.grantsAll === 0)).toBe(true);

      await repo.attachUserRole("u1", ADMIN, null);
      const withAdmin = await repo.listUserGrantRows("u1");
      expect(withAdmin[0]).toEqual({ roleId: ADMIN, grantsAll: 1, verb: null });

      expect(await repo.userHoldsAnyVerb("u1", ["x.write"])).toBe(true);
      expect(await repo.userHoldsAnyVerb("u1", ["session.read.all", "nope"])).toBe(false);
      expect(await repo.userHoldsAnyVerb("u1", [])).toBe(false);
      expect(
        await repo.listRoleNamesWithVerbs(["r-b", "r-a", ADMIN], ["session.read.all", "x.read"]),
      ).toEqual(["alpha", "beta"]);
      expect(await repo.listRoleNamesWithVerbs([], ["x.read"])).toEqual([]);
    });

    test("active grant-all users skip inactive users and merge sources", async () => {
      await addUser("u1");
      await addUser("u2", "suspended");
      await addUser("u3");
      await addUser("u4");
      await users.markUserMergedInto("u4", "u1", T0);
      await repo.detachUserRole("u3", ADMIN);
      expect(await repo.isActiveGrantAllUser("u1")).toBe(true);
      expect(await repo.isActiveGrantAllUser("u2")).toBe(false);
      expect(await repo.isActiveGrantAllUser("u3")).toBe(false);
      expect(await repo.isActiveGrantAllUser("u4")).toBe(false);
      expect(await repo.countOtherActiveGrantAllUsers("u1")).toBe(0);
      expect(await repo.countOtherActiveGrantAllUsers("u3")).toBe(1);
    });

    test("role summaries count verbs and attached users", async () => {
      await addRole("r-z", "zeta", ["a", "b"]);
      await addUser("u1");
      await addUser("u2");
      await repo.attachUserRole("u1", "r-z", null);
      const summaries = await repo.listRoleSummaries();
      expect(summaries.map((r) => r.name)).toEqual(["admin", "requester", "zeta"]);
      expect(summaries.find((r) => r.name === "zeta")).toEqual({
        name: "zeta",
        isBuiltin: 0,
        grantsAll: 0,
        verbCount: 2,
        attachedUserCount: 1,
      });
      expect(summaries.find((r) => r.name === "admin")).toMatchObject({
        verbCount: 0,
        attachedUserCount: 2,
      });
    });

    test("permission audit insert and retention purge", async () => {
      const row = {
        principalType: "user" as const,
        principalId: "u1",
        originatorUserId: null,
        verb: "task.read.own",
        resourceType: "task",
        resourceId: "t1",
        decision: "deny" as const,
        reason: "no",
        source: "http" as const,
      };
      await repo.insertPermissionAudit(row);
      await repo.insertPermissionAudit({ ...row, resourceId: "t2" });
      await storage.executor.run(
        sql`UPDATE permission_audit SET ts = '2000-01-01 00:00:00' WHERE "resourceId" = 't2'`,
      );
      const stored = await storage.executor.get<Record<string, unknown>>(
        sql`SELECT * FROM permission_audit WHERE "resourceId" = 't1'`,
      );
      expect(stored).toMatchObject(row);
      expect(String(stored?.ts)).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
      // An extension principal names the installation and version that ran (migration 463).
      const extensionRow = {
        ...row,
        principalType: "extension" as const,
        principalId: "e1@2",
        verb: "extension.runtime",
        resourceType: "extension-operation",
        resourceId: "t3",
      };
      await repo.insertPermissionAudit(extensionRow);
      expect(
        await storage.executor.get<Record<string, unknown>>(
          sql`SELECT * FROM permission_audit WHERE "resourceId" = 't3'`,
        ),
      ).toMatchObject(extensionRow);
      expect(await repo.purgeAuditOlderThanDays(30)).toBe(1);
      expect(await repo.purgeAuditOlderThanDays(30)).toBe(0);
    });

    test("built-in role seed: insert once, update only on drift, verbs in byte order", async () => {
      const seed = {
        id: "ct-builtin",
        name: "ct-builtin",
        description: "d",
        grantsAll: false,
        sections: '["home"]',
      };
      expect(await repo.insertBuiltinRole(seed)).toBe(1);
      expect((await repo.listRoles()).find((r) => r.id === seed.id)?.sections).toBe('["home"]');
      expect(await repo.insertBuiltinRole(seed)).toBe(0);
      expect(await repo.insertBuiltinRole({ ...seed, id: "ct-other" })).toBe(0);
      expect(await repo.updateBuiltinRole(seed)).toBe(0);
      expect(await repo.updateBuiltinRole({ ...seed, description: "d2" })).toBe(1);
      const seedWithoutSections = { ...seed, description: "d2", sections: null };
      expect(await repo.updateBuiltinRole(seedWithoutSections)).toBe(1);
      expect((await repo.listRoles()).find((r) => r.id === seed.id)?.sections).toBeNull();
      expect(await repo.updateBuiltinRole(seedWithoutSections)).toBe(0);
      expect(await repo.findRoleIdentity({ id: "ct-builtin" })).toEqual({
        id: "ct-builtin",
        name: "ct-builtin",
      });
      expect(await repo.findRoleIdentity({ name: "ct-builtin" })).toEqual({
        id: "ct-builtin",
        name: "ct-builtin",
      });
      expect(await repo.findRoleIdentity({ id: "ct-none" })).toBeNull();
      expect(await repo.insertRolePermission("ct-builtin", "b.verb")).toBe(1);
      expect(await repo.insertRolePermission("ct-builtin", "B.verb")).toBe(1);
      expect(await repo.insertRolePermission("ct-builtin", "b.verb")).toBe(0);
      expect(await repo.listRoleVerbs("ct-builtin")).toEqual(["B.verb", "b.verb"]);
      expect(await repo.deleteRolePermission("ct-builtin", "B.verb")).toBe(1);
      expect(await repo.listRoleVerbs("ct-builtin")).toEqual(["b.verb"]);
    });

    test("default-role trigger and the roleless-user backfill", async () => {
      await repo.ensureDefaultRoleTrigger();
      await repo.ensureDefaultRoleTrigger();
      await addRole("ct-default", "ct-default", []);
      await addUser("ct-u1");
      await addUser("ct-u2");
      const before = await repo.listUserRoles("ct-u1");
      expect(await repo.attachRoleToRolelessUsers("ct-default")).toEqual(
        before.length === 0 ? ["ct-u1", "ct-u2"] : [],
      );
      expect(await repo.attachRoleToRolelessUsers("ct-default")).toEqual([]);
    });

    test("restores a dropped default-role trigger", async () => {
      await storage.executor.run(
        engine.name === "postgres"
          ? sql`DROP TRIGGER trg_users_default_role ON users`
          : sql`DROP TRIGGER trg_users_default_role`,
      );
      await repo.ensureDefaultRoleTrigger();
      await addUser("ct-restored-trigger");
      expect((await repo.listUserRoles("ct-restored-trigger")).map(({ id }) => id)).toEqual([
        "rbac-role-requester",
      ]);
    });
  });
}
