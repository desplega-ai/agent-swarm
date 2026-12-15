import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { editDbFixture, loadDbFixture, sql } from "../db";
import { type ApiClient, asRecord, asRecords, asString, expect, expectStatus } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import {
  createUser,
  expectToolOk,
  grantFixtureAdmin,
  registerLead,
  retireAgent,
  withMcp,
} from "./core-helpers";
import { toolText } from "./script-helpers";

const rolesPath = "/api/rbac/roles";
const builtinPages = ["home", "sessions", "files", "pages", "apps", "approvals", "agents", "tasks"];

async function mintUserToken(api: ApiClient, userId: string): Promise<string> {
  const response = await api("POST", `/api/users/${userId}/mcp-tokens`, { body: {} });
  expectStatus(response, [200], "mint user token");
  return asString(asRecord(response.json).plaintext, "user token");
}

async function whoamiGrants(api: ApiClient, apiKey: string) {
  const response = await api("GET", "/api/whoami", { apiKey });
  expectStatus(response, [200], "whoami with user token");
  return asRecord(asRecord(response.json).grants);
}

async function assertStoredRoles(ctx: ScenarioContext, name: string) {
  // Shipped extras currently expose no pages. Model an overlapping built-in extra in a private
  // fixture so the same assertion exercises the runtime union on SQLite and Postgres.
  const base = await loadDbFixture("base-db");
  const protectedRole = "fixture-protected";
  const protectedVerb = "session.read.all";
  // Scripts Manage, stored by a release that had fewer Manage verbs.
  const olderRole = "fixture-older";
  const { fixture } = editDbFixture(
    base,
    "rbac-role-section-overlap",
    (db) => {
      db.run('INSERT INTO roles (id, name, "isBuiltin", sections) VALUES (?, ?, 1, ?)', [
        "fixture-extra",
        "fixture-extra",
        '["sessions","files"]',
      ]);
      db.run("INSERT INTO roles (id, name, sections) VALUES (?, ?, ?)", [
        olderRole,
        olderRole,
        '["scripts"]',
      ]);
      db.run('INSERT INTO role_permissions ("roleId", verb) VALUES (?, ?)', [
        olderRole,
        "script.run",
      ]);
      db.run("INSERT INTO roles (id, name) VALUES (?, ?)", [protectedRole, protectedRole]);
      db.run('INSERT INTO role_permissions ("roleId", verb) VALUES (?, ?)', [
        protectedRole,
        protectedVerb,
      ]);
    },
    { migrate: true },
  );
  const sut = await ctx.startFixtureSut(fixture, { RBAC_ENABLED: "true" });
  const { api } = sut;
  try {
    const admin = await api("POST", "/api/users", { body: { name: "Fixture Admin" } });
    expectStatus(admin, [200], "keep an active admin in the fixture");
    const adminId = asString(asRecord(asRecord(admin.json).user).id, "fixture admin id");
    const adminKey = await mintUserToken(api, adminId);
    const description = "Keep grants outside the area grid";
    const patched = await api("PATCH", `${rolesPath}/${protectedRole}`, {
      apiKey: adminKey,
      body: { description },
    });
    expectStatus(patched, [200], "edit only the description of a role with an explicit verb");
    const updated = asRecord(patched.json);
    expect(
      updated.description === description && Bun.deepEquals(updated.verbs, [protectedVerb]),
      "description-only PATCH keeps the stored verb outside the grid",
    );
    expect(
      Bun.deepEquals(
        sut.db.get(sql`SELECT sections, updated_by FROM roles WHERE id = ${protectedRole}`),
        { sections: null, updated_by: adminId },
      ),
      "description-only PATCH keeps the stored sections and records the editor",
    );
    const older = await api("PATCH", `${rolesPath}/${olderRole}`, {
      body: { sections: ["scripts"] },
    });
    expectStatus(older, [200], "edit the pages of a role that misses a newer Manage verb");
    const { areas, verbs } = asRecord(older.json);
    expect(
      asRecord(areas).scripts === "manage" &&
        Array.isArray(verbs) &&
        verbs.includes("script.run") &&
        verbs.includes("script.api.create"),
      "a page edit keeps Manage and adds its newer verbs",
    );
    const email = `${protectedRole}@example.com`;
    const denied = await api("POST", "/api/invites", {
      apiKey: adminKey,
      body: { email, role: protectedRole },
    });
    expectStatus(denied, [403], "grant-all user cannot invite with an operator-granted role");
    expect(
      asRecord(denied.json).error === `Adding ${protectedRole} requires the operator key`,
      "invite uses the role assignment refusal",
    );
    expect(
      sut.db.get(sql`SELECT id FROM users WHERE email = ${email}`) === null,
      "refused invite leaves no user",
    );
    const created = await api("POST", rolesPath, {
      body: { name, areas: { "sessions-tasks": "view" }, sections: ["sessions"] },
    });
    expectStatus(created, [201], "create the overlapping main role");
    const user = await api("POST", "/api/users", { body: { name } });
    expectStatus(user, [200], "create overlap user");
    const id = asString(asRecord(asRecord(user.json).user).id, "overlap user id");
    expectStatus(
      await api("PUT", `/api/users/${id}/roles`, { body: { roles: [name, "fixture-extra"] } }),
      [200],
      "assign main role and built-in extra",
    );
    const grants = await whoamiGrants(api, await mintUserToken(api, id));
    expect(grants.grantsAll === false, "overlap user is scoped");
    expect(Bun.deepEquals(grants.roles, [name, "fixture-extra"].sort()), "user has both roles");
    expect(
      Array.isArray(grants.sections) &&
        Bun.deepEquals([...grants.sections].sort(), ["files", "sessions"]),
      "sections union has no duplicates",
    );
  } finally {
    await sut.stop();
  }
}

async function assertSectionsWithRbacOff(ctx: ScenarioContext, allPages: string[]) {
  const sut = await ctx.startFixtureSut("base-db", { RBAC_ENABLED: "false" });
  const { api } = sut;
  try {
    expectStatus(
      await api("POST", "/api/users", { body: { name: "RBAC Off Admin" } }),
      [200],
      "keep an active admin with RBAC off",
    );
    const user = await api("POST", "/api/users", { body: { name: "RBAC Off Viewer" } });
    expectStatus(user, [200], "create user with RBAC off");
    const id = asString(asRecord(asRecord(user.json).user).id, "RBAC off viewer id");
    expectStatus(
      await api("PUT", `/api/users/${id}/roles`, { body: { roles: ["viewer"] } }),
      [200],
      "assign viewer with RBAC off",
    );
    const grants = await whoamiGrants(api, await mintUserToken(api, id));
    expect(
      Bun.deepEquals(grants.roles, ["viewer"]) &&
        grants.grantsAll === true &&
        Bun.deepEquals(grants.sections, allPages),
      "with RBAC off a viewer sees the full section list",
    );
  } finally {
    await sut.stop();
  }
}

export const rbacRoleManagement: Scenario = {
  name: "rbac-role-management",
  order: 607,
  async run(ctx) {
    const { api } = ctx;
    const name = `custom-${ctx.nonce}`;
    const admin = await createUser(ctx, "Role Admin");
    await grantFixtureAdmin(ctx, admin);
    const holder = await createUser(ctx, "Role Holder");
    const adminKey = await mintUserToken(api, admin);
    const holderKey = await mintUserToken(api, holder);
    const initialLevels = { "sessions-tasks": "view", scripts: "manage" };
    const initialSections = ["sessions", "scripts"];

    const catalog = await api("GET", rolesPath);
    expectStatus(catalog, [200], "get role catalog");
    const areas = asRecords(catalog.json, "areas");
    const apps = areas.find((area) => area.id === "apps");
    expect(
      apps?.label === "Apps" && apps.viewLabel === "Use",
      "Apps catalog supplies the View label",
    );
    expect(
      Bun.deepEquals(apps.pages, ["apps"]) &&
        Bun.deepEquals(apps.levels, ["none", "view", "manage"]),
      "Apps supplies pages and levels",
    );

    for (const body of [
      { name: "viewer" },
      { name: "operator" },
      { name: "Starts-Uppercase" },
      { name: "9-starts-with-digit" },
      { name: "r".repeat(41) },
      { name, areas: { unknown: "view" } },
      { name, areas: { scripts: "edit" } },
      { name, areas: initialLevels, sections: ["unknown"] },
      { name, areas: initialLevels, sections: [...initialSections, "files"] },
      ...["people", "roles", "secrets"].map((page) => ({
        name,
        areas: initialLevels,
        sections: [...initialSections, page],
      })),
      { name, areas: initialLevels, sections: ["sessions"] },
      { name, verbs: ["session.read.all"] },
      { name, grantsAll: true },
    ]) {
      expectStatus(await api("POST", rolesPath, { body }), [400], `refuse ${JSON.stringify(body)}`);
    }

    const created = await api("POST", rolesPath, {
      apiKey: adminKey,
      body: { name, description: "Original", areas: initialLevels, sections: initialSections },
    });
    expectStatus(created, [201], "grant-all user creates a custom role");
    const role = asRecord(created.json);
    const id = asString(role.id, "custom role id");
    const path = `${rolesPath}/${id}`;
    expect(/^[0-9a-f-]{36}$/.test(id), "custom role has a UUID id");
    expect(role.name === name && role.description === "Original", "role has specified fields");
    expect(
      role.isBuiltin === false &&
        role.primary === true &&
        role.grantsAll === false &&
        role.holders === 0,
      "custom roles are scoped main roles",
    );
    expect(Bun.deepEquals(role.sections, initialSections), "create applies page tuning");
    expect(
      Bun.deepEquals(
        role.verbs,
        [
          "checklist.write.own",
          "favorite.write.own",
          "script.api.create",
          "script.api.delete",
          "script.api.rotate",
          "script.api.update",
          "script.run",
          "script.run.cancel",
          "script.run.durable",
          "script.search",
          "session.presence",
          "task.read.own",
        ].sort(),
      ),
      "create expands View, Manage and baseline verbs",
    );
    const levels = Object.fromEntries(areas.map(({ id }) => [id, "none"]));
    expect(Bun.deepEquals(role.areas, { ...levels, ...initialLevels }), "create levels round trip");
    expectStatus(await api("POST", rolesPath, { body: { name } }), [409], "refuse duplicate");

    const builtin = `${rolesPath}/rbac-role-viewer`;
    const missing = `${rolesPath}/${crypto.randomUUID()}`;
    expectStatus(
      await api("PATCH", builtin, { body: { description: "Changed" } }),
      [403],
      "built-in cannot be patched",
    );
    expectStatus(await api("DELETE", builtin), [403], "built-in cannot be deleted");
    expectStatus(await api("PATCH", missing, { body: {} }), [404], "patch unknown role");
    expectStatus(await api("DELETE", missing), [404], "delete unknown role");
    for (const body of [{ name: "renamed" }, { verbs: [] }, { grantsAll: true }]) {
      expectStatus(await api("PATCH", path, { body }), [400], "strict PATCH");
    }
    const tuned = await api("PATCH", path, {
      body: { description: "Tuned", sections: initialSections },
    });
    expectStatus(tuned, [200], "patch without supplying areas");
    expect(Bun.deepEquals(asRecord(tuned.json).areas, role.areas), "patch derives stored levels");
    expect(
      Bun.deepEquals(asRecord(tuned.json).sections, initialSections),
      "patch retains requested tuning",
    );
    const stored = { areas: asRecord(role.areas), sections: initialSections };
    const staleEdit = await api("PATCH", path, {
      body: { areas: { pages: "view" }, expected: { ...stored, sections: ["sessions"] } },
    });
    expectStatus(staleEdit, [409], "refuse an edit on access that changed since the read");
    expect(asRecord(staleEdit.json).error === "role_changed", "stale edit names the conflict");
    expectStatus(
      await api("PATCH", path, {
        body: {
          areas: { pages: "view" },
          expected: { ...stored, areas: { ...stored.areas, pages: "manage" } },
        },
      }),
      [409],
      "refuse an edit on another level",
    );
    const current = await api("PATCH", path, {
      body: { sections: initialSections, expected: stored },
    });
    expectStatus(current, [200], "accept an edit on the access that the caller read");
    expect(
      Bun.deepEquals(asRecord(current.json).areas, role.areas),
      "refused edits left the role as it was",
    );
    const expectedDescription = { ...stored, description: "Tuned" };
    const cleared = await api("PATCH", path, {
      body: { description: null, expected: expectedDescription },
    });
    expectStatus(cleared, [200], "patch the description on a matching expectation");
    expect(asRecord(cleared.json).description === null, "clear the stored description");
    const staleDescription = await api("PATCH", path, {
      body: { description: "Stale description edit", expected: expectedDescription },
    });
    expectStatus(staleDescription, [409], "refuse a stale description edit");
    expect(
      asRecord(staleDescription.json).error === "role_changed",
      "description conflict is role_changed",
    );
    expectStatus(
      await api("PATCH", path, {
        body: { description: "Set after null", expected: { ...stored, description: null } },
      }),
      [200],
      "accept a null description expectation",
    );
    const described = await api("PATCH", path, {
      body: { description: "Tuned again", expected: stored },
    });
    expectStatus(described, [200], "patch the description without expecting it");
    expect(
      Bun.deepEquals(asRecord(described.json).sections, initialSections),
      "a description-only patch keeps the page tuning",
    );
    expect(
      Bun.deepEquals(ctx.db.get(sql`SELECT created_by, updated_by FROM roles WHERE id = ${id}`), {
        created_by: admin,
        updated_by: null,
      }),
      "operator update stamps null; user create stamps the user",
    );

    const assignment = `/api/users/${holder}/roles`;
    for (const roles of [[name, "viewer"], ["obs-lite-integration"]]) {
      expectStatus(
        await api("PUT", assignment, { body: { roles } }),
        [400],
        "require exactly one main role",
      );
    }
    const stale = await api("PUT", assignment, { body: { roles: [name], expected: ["viewer"] } });
    expectStatus(stale, [409], "refuse a write on roles that changed since the read");
    expect(asRecord(stale.json).error === "roles_changed", "stale write names the conflict");
    const read = await api("GET", assignment);
    expectStatus(read, [200], "read the roles after the refused write");
    const expected = asRecords(read.json, "roles").map((role) => asString(role.name, "role name"));
    expect(!expected.includes(name), "the refused write left the roles as they were");
    const assigned = await api("PUT", assignment, { body: { roles: [name], expected } });
    expectStatus(assigned, [200], "assign custom role alone");
    expect(asRecords(assigned.json, "roles")[0]?.holders === 1, "user role lists its holder count");
    const grants = await whoamiGrants(api, holderKey);
    expect(
      grants.grantsAll === false && Bun.deepEquals(grants.roles, [name]),
      "holder has only the custom role",
    );
    expect(Bun.deepEquals(grants.sections, initialSections), "holder sees tuned pages");
    const adminGrants = await whoamiGrants(api, adminKey);
    const operator = await api("GET", "/api/whoami");
    expectStatus(operator, [200], "operator whoami");
    const allPages = asRecord(asRecord(operator.json).grants).sections;
    expect(
      Array.isArray(allPages) && allPages.includes("roles") && allPages.length === 28,
      "operator sees the full section registry",
    );
    expect(
      adminGrants.grantsAll === true && Bun.deepEquals(adminGrants.sections, allPages),
      "admin sees all operator pages",
    );
    const viewer = await createUser(ctx, "Role Viewer");
    expectStatus(
      await api("PUT", `/api/users/${viewer}/roles`, { body: { roles: ["viewer"] } }),
      [200],
      "assign viewer",
    );
    const viewerKey = await mintUserToken(api, viewer);
    const viewerGrants = await whoamiGrants(api, viewerKey);
    expect(
      viewerGrants.grantsAll === false && Bun.deepEquals(viewerGrants.sections, builtinPages),
      "viewer sees its built-in pages",
    );

    const refreshed = await api("GET", rolesPath);
    expectStatus(refreshed, [200], "catalog with holder");
    const saved = asRecords(refreshed.json, "roles").find((entry) => entry.id === id);
    expect(
      saved?.holders === 1 && Bun.deepEquals(saved.areas, role.areas),
      "catalog returns the holder count and derived levels",
    );
    expectStatus(await api("DELETE", path), [409], "cannot delete a held role");

    const lead = await registerLead(ctx, "role-management");
    try {
      for (const [credentials, status] of [
        [{ apiKey: holderKey }, 403],
        [{ agentId: lead }, 403],
        [{ apiKey: null }, 401],
      ] as const) {
        expectStatus(
          await api("POST", rolesPath, { ...credentials, body: { name } }),
          [status],
          "restrict role creation",
        );
        expectStatus(
          await api("PATCH", path, { ...credentials, body: {} }),
          [status],
          "restrict role edits",
        );
        expectStatus(await api("DELETE", path, credentials), [status], "restrict role deletion");
      }

      const mcp = new Client({ name: "e2e-role-management", version: "1.0.0" });
      try {
        await mcp.connect(
          new StreamableHTTPClientTransport(new URL("/mcp-user", ctx.baseUrl), {
            requestInit: { headers: { Authorization: `Bearer ${holderKey}` } },
          }),
        );
        const script = { name: "script-run", arguments: { name: `missing-${name}` } };
        const allowed = await mcp.callTool(script);
        expect(
          allowed.isError && toolText(allowed).includes("Script not found"),
          "scripts Manage admits script-run to its handler",
        );
        const denied = await mcp.callTool({
          name: "send-task",
          arguments: { task: "must be denied" },
        });
        expect(
          denied.isError && toolText(denied).includes("missing permission 'task.create.own'"),
          "sessions View refuses send-task",
        );

        const missing = crypto.randomUUID();
        const scriptApi = `/api/scripts/${missing}/apis/${missing}`;
        const write = () => api("PATCH", scriptApi, { apiKey: holderKey, body: {} });
        expectStatus(await write(), [404], "scripts Manage admits an HTTP write to its handler");
        const patched = await api("PATCH", path, {
          apiKey: adminKey,
          body: { areas: { pages: "view" } },
        });
        expectStatus(patched, [200], "replace all levels with Pages View");
        const updated = asRecord(patched.json);
        expect(
          updated.holders === 1 && updated.name === name && updated.description === "Tuned again",
          "patch keeps name, description and holder",
        );
        expect(
          Bun.deepEquals(updated.sections, ["pages"]) &&
            Bun.deepEquals(updated.areas, { ...levels, pages: "view" }),
          "PATCH defaults pages and clears omitted levels",
        );
        const afterPatch = await mcp.callTool(script);
        expect(
          afterPatch.isError && toolText(afterPatch).includes("missing permission 'script.run'"),
          "existing MCP session loses the grant on its next call",
        );
        expect(
          Bun.deepEquals((await whoamiGrants(api, holderKey)).sections, ["pages"]),
          "next HTTP request sees the edited pages",
        );
        const deniedWrite = await write();
        expectStatus(deniedWrite, [403], "same token loses HTTP write access after the edit");
        expect(
          asRecord(deniedWrite.json).error ===
            "Forbidden: admission: missing permission 'script.api.update'",
          "the edited role denies the HTTP write at admission",
        );
        expect(
          Bun.deepEquals(
            ctx.db.get(sql`SELECT created_by, updated_by FROM roles WHERE id = ${id}`),
            { created_by: admin, updated_by: admin },
          ),
          "grant-all user update stamps the user",
        );
      } finally {
        await mcp.close();
      }

      const invited = await api("POST", "/api/invites", {
        body: { email: `${name}@example.com`, role: name },
      });
      expectStatus(invited, [201], "invite with a custom main role");
      const code = new URL(asString(asRecord(invited.json).inviteUrl, "invite URL")).pathname
        .split("/")
        .at(-1);
      const exchange = await api("POST", "/api/invites/exchange", { apiKey: null, body: { code } });
      expectStatus(exchange, [200], "accept custom role invite");
      const inviteeId = asString(asRecord(exchange.json).userId, "invitee id");
      const inviteeKey = asString(asRecord(exchange.json).token, "invitee token");
      const inviteeGrants = await whoamiGrants(api, inviteeKey);
      expect(
        Bun.deepEquals(inviteeGrants.roles, [name]),
        "accepted invite carries the custom role",
      );
      expectStatus(
        await api("PUT", `/api/users/${inviteeId}/roles`, { body: { roles: ["viewer"] } }),
        [200],
        "remove the custom role from the invitee",
      );
      await withMcp(ctx, lead, async (connection) => {
        await expectToolOk(connection, "manage-user", { action: "delete", userId: holder });
      });
      expectStatus(await api("GET", `/api/users/${holder}`), [404], "only holder was deleted");
    } finally {
      await retireAgent(ctx, lead);
    }

    const config = await api("PUT", "/api/config", {
      apiKey: adminKey,
      body: { scope: "global", key: "RBAC_DEFAULT_ROLE", value: name, exportToEnv: false },
    });
    expectStatus(config, [200], "set the default role");
    const configId = asString(asRecord(config.json).id, "default role config id");
    try {
      expectStatus(await api("DELETE", path), [409], "cannot delete the stored default role");
    } finally {
      expectStatus(
        await api("DELETE", `/api/config/${configId}`, { apiKey: adminKey }),
        [200],
        "clear the default role",
      );
    }
    const deleted = await api("DELETE", path, { apiKey: adminKey });
    expectStatus(deleted, [200], "delete role after its last holder was deleted");
    expect(Bun.deepEquals(deleted.json, { success: true }), "delete confirms success");
    expectStatus(await api("DELETE", path), [404], "role is gone");

    const empty = await api("POST", rolesPath, { body: { name } });
    expectStatus(empty, [201], "operator creates an empty role using the freed name");
    const emptyRole = asRecord(empty.json);
    expect(
      Bun.deepEquals(emptyRole.sections, []) && Bun.deepEquals(emptyRole.areas, levels),
      "omitted levels default to none",
    );
    expect(
      ctx.db.get<{ created_by: string | null }>(
        sql`SELECT created_by FROM roles WHERE id = ${emptyRole.id}`,
      )?.created_by === null,
      "operator create stamps null",
    );
    const viewerAssignment = `/api/users/${viewer}/roles`;
    expectStatus(
      await api("PUT", viewerAssignment, { body: { roles: [name] } }),
      [200],
      "assign the empty role",
    );
    const emptyGrants = await whoamiGrants(api, viewerKey);
    expect(
      emptyGrants.grantsAll === false && Bun.deepEquals(emptyGrants.sections, []),
      "whoami returns an empty section list when all areas are None",
    );
    expectStatus(
      await api("PUT", viewerAssignment, { body: { roles: ["viewer"] } }),
      [200],
      "release the empty role",
    );
    expectStatus(await api("DELETE", `${rolesPath}/${emptyRole.id}`), [200], "delete empty role");

    await assertStoredRoles(ctx, name);
    await assertSectionsWithRbacOff(ctx, allPages);
  },
};
