// Trigger group: RBAC default role.
// Covers: trg_users_default_role (users AFTER INSERT: a new user gets the requester role row,
// while the first active user on a fresh install receives admin).
//
// Once an active admin exists, a user created over the API holds the built-in requester role
// at once, with no role write of its own. An invite names its role, and that role replaces
// the default.
import { sql } from "../db";
import { asRecord, asRecords, expect, expectStatus } from "../http";
import type { Scenario, ScenarioContext } from "../run";

function roleIds(ctx: ScenarioContext, userId: string): string[] {
  return ctx.db
    .query<{ roleId: string }>(
      sql`SELECT "roleId" FROM principal_roles
          WHERE "principalType" = 'user' AND "principalId" = ${userId}
          ORDER BY "roleId"`,
    )
    .map((row) => row.roleId);
}

export const triggerRbacDefaultRole: Scenario = {
  name: "trigger-rbac-default-role",
  order: 9_370,
  async run(ctx) {
    const catalog = await ctx.api("GET", "/api/rbac/roles");
    expectStatus(catalog, [200], "list seeded RBAC roles");
    const legacySections = [
      "home",
      "sessions",
      "files",
      "pages",
      "apps",
      "approvals",
      "agents",
      "tasks",
    ];
    const builtins = asRecords(catalog.json, "roles");
    const expectedSections: [string, string[]][] = [
      ["requester", legacySections],
      ["viewer", legacySections],
      ["auditor", []],
      ["obs-lite-integration", []],
    ];
    for (const [name, expected] of expectedSections) {
      const sections = builtins.find((role) => role.name === name)?.sections;
      expect(
        JSON.stringify(sections) === JSON.stringify(expected),
        `${name} has the dashboard sections ${JSON.stringify(expected)}, got ${JSON.stringify(sections)}`,
      );
    }

    const existingAdmin = ctx.db.get<{ id: string }>(sql`
      SELECT u.id FROM users u
      JOIN principal_roles pr ON pr."principalType" = 'user' AND pr."principalId" = u.id
      JOIN roles r ON r.id = pr."roleId" AND r."grantsAll" = ${true}
      WHERE u.status = 'active' AND u."mergedIntoUserId" IS NULL
      LIMIT 1`);
    if (!existingAdmin) {
      const bootstrap = await ctx.api("POST", "/api/users", {
        body: { name: `Trigger rbac bootstrap ${ctx.nonce}`, status: "active" },
      });
      expectStatus(bootstrap, [200], "create the first active admin");
      const bootstrapId = String(asRecord(asRecord(bootstrap.json).user).id);
      expect(
        roleIds(ctx, bootstrapId).join() === "rbac-role-admin",
        `the first active user holds admin, got ${JSON.stringify(roleIds(ctx, bootstrapId))}`,
      );
    }

    const created = await ctx.api("POST", "/api/users", {
      body: { name: `Trigger rbac ${ctx.nonce}`, status: "active" },
    });
    expectStatus(created, [200], "create a user");
    const userId = String(asRecord(asRecord(created.json).user).id);
    expect(userId.length > 0, "the created user has no id");

    const ids = roleIds(ctx, userId);
    expect(
      ids.join() === "rbac-role-requester",
      `a new user holds exactly the requester role row, got ${JSON.stringify(ids)}`,
    );
    const roles = await ctx.api("GET", `/api/users/${userId}/roles`);
    expectStatus(roles, [200], "read the new user's roles");
    expect(
      asRecords(roles.json, "roles")
        .map((role) => role.name)
        .join() === "requester",
      `the roles route reports requester: ${roles.text}`,
    );

    // A second user gets its own default row; the first keeps one row only.
    const second = await ctx.api("POST", "/api/users", {
      body: { name: `Trigger rbac second ${ctx.nonce}`, status: "active" },
    });
    expectStatus(second, [200], "create a second user");
    const secondId = String(asRecord(asRecord(second.json).user).id);
    expect(
      roleIds(ctx, secondId).join() === "rbac-role-requester",
      "the second user is a requester",
    );
    expect(roleIds(ctx, userId).length === 1, "the first user still has exactly one role row");

    // An explicit role write replaces the default.
    const demoted = await ctx.api("PUT", `/api/users/${secondId}/roles`, {
      body: { roles: ["viewer"] },
    });
    expectStatus(demoted, [200], "set the second user to viewer");
    expect(
      !roleIds(ctx, secondId).includes("rbac-role-requester"),
      "the requester default is replaced after an explicit role change",
    );

    // An invite carries its own role: the invited user ends with that role only.
    const invited = await ctx.api("POST", "/api/invites", {
      body: { email: `trigger-rbac-${ctx.nonce}@example.com`, role: "viewer" },
    });
    expectStatus(invited, [201], "invite a viewer");
    const invitedId = String(asRecord(asRecord(invited.json).user).id);
    const invitedRoles = await ctx.api("GET", `/api/users/${invitedId}/roles`);
    expectStatus(invitedRoles, [200], "read the invited user's roles");
    expect(
      asRecords(invitedRoles.json, "roles")
        .map((role) => role.name)
        .join() === "viewer",
      `the invite's role replaces the default: ${invitedRoles.text}`,
    );
  },
};
