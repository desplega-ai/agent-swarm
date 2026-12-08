import { asRecord, asRecords, asString, expect, expectStatus } from "../http";
import type { Scenario } from "../run";
import {
  expectToolError,
  expectToolOk,
  registerLead,
  registerWorker,
  retireAgent,
  withMcp,
} from "./core-helpers";
import { createUser } from "./platform-helpers";

export const leadUserRoles: Scenario = {
  name: "lead-user-roles",
  order: 607.5,
  async run(ctx) {
    const name = `lead-role-${ctx.nonce}`;
    const description = "Read sessions and use apps";
    const email = `${name}@example.com`;
    const sections = ["sessions", "apps"];
    const created = await ctx.api("POST", "/api/rbac/roles", {
      body: { name, description, areas: { "sessions-tasks": "view", apps: "view" }, sections },
    });
    expectStatus(created, [201], "create a custom role");
    const roleId = asString(asRecord(created.json).id, "custom role id");
    // On an empty database the first person is the only admin, and the swarm refuses to
    // demote the last one. Create a person first, so the holder can take the custom role.
    const keeper = await createUser(ctx, "Role Keeper", { email: `keeper-${email}` });
    const holder = await createUser(ctx, "Role Holder", { email });
    const rolesPath = `/api/users/${holder.id}/roles`;
    expectStatus(
      await ctx.api("PUT", rolesPath, { body: { roles: [name] } }),
      [200],
      "assign the custom role",
    );
    const apiCatalog = await ctx.api("GET", "/api/rbac/roles");
    expectStatus(apiCatalog, [200], "read the REST role catalog");

    let workflowId: string | undefined;
    const lead = await registerLead(ctx, "user-roles");
    const worker = await registerWorker(ctx, "user-roles");
    try {
      await withMcp(ctx, lead, async (conn) => {
        const catalog = await expectToolOk(conn, "user-roles", { action: "catalog" });
        const roles = asRecords(catalog.data, "roles");
        const custom = roles.find((role) => role.name === name);
        const admin = roles.find((role) => role.name === "admin");
        expect(
          custom?.description === description &&
            custom.holders === 1 &&
            custom.isBuiltin === false &&
            custom.grantsAll === false,
          "catalog describes the custom role and its holder count",
        );
        expect(
          asRecord(custom.areas).apps === "view" &&
            asRecord(custom.areas)["sessions-tasks"] === "view" &&
            Bun.deepEquals(custom.sections, sections),
          "catalog describes custom role levels and tuned pages",
        );
        expect(
          admin?.isBuiltin === true &&
            admin.grantsAll === true &&
            Array.isArray(admin.sections) &&
            admin.sections.includes("roles"),
          "catalog describes the built-in admin and its access to Roles",
        );
        expect(
          Bun.deepEquals(
            roles.map((role) => role.name),
            asRecords(apiCatalog.json, "roles").map((role) => role.name),
          ),
          "catalog includes every REST role",
        );
        expect(
          Bun.deepEquals(catalog.data.defaultRole, asRecord(apiCatalog.json).defaultRole),
          "catalog reports the same default role as REST",
        );

        const lookup = await expectToolOk(conn, "user-roles", { action: "user", email });
        const user = asRecord(lookup.data.user);
        const grant = asRecord(user.grant);
        expect(
          user.id === holder.id &&
            user.name === holder.name &&
            user.status === holder.status &&
            Bun.deepEquals(user.roles, [name]),
          "email lookup returns the person's identity, status and role",
        );
        expect(
          grant.grantsAll === false &&
            Bun.deepEquals(grant.sections, sections) &&
            Array.isArray(grant.verbs) &&
            grant.verbs.includes("app.use") &&
            !grant.verbs.includes("task.create.own"),
          "user grant includes the role's pages and verbs",
        );

        const allowed = await expectToolOk(conn, "user-roles", {
          action: "explain",
          verb: "app.use",
          userId: holder.id,
        });
        expect(
          allowed.data.exists === true &&
            allowed.data.verb === "app.use" &&
            asRecord(allowed.data.user).holds === true &&
            asRecord(allowed.data.user).usable === true &&
            asRecord(allowed.data.user).status === "active" &&
            Array.isArray(allowed.data.holdingRoles) &&
            allowed.data.holdingRoles.includes(name),
          "explain finds the custom role and confirms the person holds the verb",
        );
        expect(
          Bun.deepEquals(allowed.data.area, {
            id: "apps",
            label: "Apps",
            level: "view",
            levelLabel: "Use",
          }),
          "explain names the Apps area and its Use level",
        );
        const denied = await expectToolOk(conn, "user-roles", {
          action: "explain",
          verb: "task.create.own",
          email,
        });
        expect(
          asRecord(denied.data.user).holds === false &&
            Array.isArray(denied.data.holdingRoles) &&
            denied.data.holdingRoles.includes("requester") &&
            !denied.data.holdingRoles.includes(name) &&
            asRecord(denied.data.area).level === "manage",
          "explain finds a role that holds a missing Manage verb",
        );
        // A person who cannot sign in keeps the grant, but cannot use it.
        for (const status of ["suspended", "invited"]) {
          expectStatus(
            await ctx.api("PATCH", `/api/users/${holder.id}`, { body: { status } }),
            [200],
            `set the holder to ${status}`,
          );
          const blocked = await expectToolOk(conn, "user-roles", {
            action: "explain",
            verb: "app.use",
            userId: holder.id,
          });
          const person = asRecord(blocked.data.user);
          expect(
            person.status === status && person.holds === true && person.usable === false,
            `explain reports a ${status} person as holding but not able to use the verb`,
          );
        }
        expectStatus(
          await ctx.api("PATCH", `/api/users/${holder.id}`, { body: { status: "active" } }),
          [200],
          "reactivate the holder",
        );
        // A verb outside the areas that a person with full access can still use.
        expectStatus(
          await ctx.api("PUT", `/api/users/${keeper.id}/roles`, { body: { roles: ["admin"] } }),
          [200],
          "make the keeper an admin",
        );
        const minted = await ctx.api("POST", `/api/users/${keeper.id}/mcp-tokens`, { body: {} });
        expectStatus(minted, [200], "mint a token for the admin");
        const adminKey = asString(asRecord(minted.json).plaintext, "admin token");
        const workflow = await ctx.api("POST", "/api/workflows", {
          apiKey: adminKey,
          body: {
            name: `lead-role-wf-${ctx.nonce}`,
            definition: {
              nodes: [{ id: "s", type: "script", config: { runtime: "bash", script: "true" } }],
            },
          },
        });
        expectStatus(workflow, [201], "an admin person creates a workflow");
        workflowId = asString(asRecord(workflow.json).id, "workflow id");
        const fullAccess = await expectToolOk(conn, "user-roles", {
          action: "explain",
          verb: "workflow.write.any",
          userId: keeper.id,
        });
        expect(
          Array.isArray(fullAccess.data.holdingRoles) &&
            fullAccess.data.holdingRoles.includes("admin") &&
            !fullAccess.data.holdingRoles.includes(name) &&
            asRecord(fullAccess.data.user).usable === true,
          "explain keeps admin for a verb that people with full access can use",
        );
        // The same class of verb, but its rule admits only the lead: no person, admin included.
        const agentOnly = await expectToolOk(conn, "user-roles", {
          action: "explain",
          verb: "channel.delete",
          userId: keeper.id,
        });
        expect(
          Bun.deepEquals(agentOnly.data.holdingRoles, []) &&
            asRecord(agentOnly.data.user).holds === false &&
            asRecord(agentOnly.data.user).usable === false &&
            String(agentOnly.data.excluded).startsWith("No person can use this permission"),
          "explain lists no role for a lead-only verb, also for an admin",
        );
        const noPerson = await expectToolOk(conn, "user-roles", {
          action: "explain",
          verb: "models.profiles.write",
        });
        expect(
          Bun.deepEquals(noPerson.data.holdingRoles, []) &&
            String(noPerson.data.excluded).startsWith("No person can use this permission"),
          "explain lists no role for a verb that the handler refuses for every person",
        );
        const adminOnly = await expectToolOk(conn, "user-roles", {
          action: "explain",
          verb: "user.role.manage",
        });
        expect(
          adminOnly.data.excluded === "Admin only (grant-all)." &&
            Bun.deepEquals(adminOnly.data.holdingRoles, ["admin"]),
          "explain identifies an admin-only verb",
        );
        const auditor = await expectToolOk(conn, "user-roles", {
          action: "explain",
          verb: "session.read.all",
        });
        expect(
          auditor.data.excluded === "operator-granted" &&
            Bun.deepEquals(auditor.data.holdingRoles, ["auditor"]),
          "explain requires an explicit grant for cross-user session reads",
        );
        await expectToolError(
          conn,
          "user-roles",
          { action: "user", email: `missing-${email}` },
          "User not found",
        );
        await expectToolError(
          conn,
          "user-roles",
          { action: "explain", verb: "missing.verb" },
          "Unknown permission verb",
        );
      });
      await withMcp(ctx, worker, async (conn) => {
        await expectToolError(
          conn,
          "user-roles",
          { action: "catalog" },
          "Only the lead agent can inspect user roles.",
        );
      });
    } finally {
      await retireAgent(ctx, lead);
      await retireAgent(ctx, worker);
      expectStatus(
        await ctx.api("PUT", rolesPath, { body: { roles: ["viewer"] } }),
        [200],
        "remove the custom role from the holder",
      );
      expectStatus(
        await ctx.api("DELETE", `/api/rbac/roles/${roleId}`),
        [200],
        "delete the custom role",
      );
      if (workflowId) await ctx.api("DELETE", `/api/workflows/${workflowId}`);
      // People cannot be deleted. Demote the keeper unless it is the last admin.
      expectStatus(
        await ctx.api("PUT", `/api/users/${keeper.id}/roles`, { body: { roles: ["viewer"] } }),
        [200, 409],
        "demote the keeper",
      );
    }
  },
};
