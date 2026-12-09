import { type ApiClient, asRecord, asRecords, asString, expect, expectStatus } from "../http";
import type { Scenario } from "../run";
import { callTool, expectToolError, userOf } from "./platform-helpers";

async function activeAdmins(api: ApiClient): Promise<string[]> {
  const response = await api("GET", "/api/users?recentEvents=0");
  expectStatus(response, [200], "list users");
  return asRecords(response.json, "users")
    .filter(
      (user) =>
        user.status === "active" &&
        !user.mergedIntoUserId &&
        Array.isArray(user.roles) &&
        user.roles.includes("admin"),
    )
    .map((user) => asString(user.id, "admin id"));
}

export const rbacLastAdmin: Scenario = {
  name: "rbac-last-admin",
  order: 609,
  async run(ctx) {
    const sut = await ctx.startFixtureSut("base-db", {
      RBAC_ENABLED: "true",
      RBAC_DEFAULT_ROLE: "admin",
    });
    const { api } = sut;
    try {
      // Reuse a bootstrap admin if the fixture has one.
      const admins = await activeAdmins(api);
      for (let i = admins.length; i < 2; i++) {
        const created = await api("POST", "/api/users", {
          body: { name: `Last admin ${ctx.nonce} ${i}`, status: "active" },
        });
        expectStatus(created, [200], "create active admin");
      }
      const active = await activeAdmins(api);
      const [a, b] = active;
      expect(
        active.length === 2 && a && b,
        `expected exactly two active admins, found ${active.length}`,
      );

      const patchStatus = (id: string, status: "active" | "suspended" | "invited") =>
        api("PATCH", `/api/users/${id}`, { body: { status } });
      const expectBActive = async () => {
        const result = await api("GET", `/api/users/${b}`);
        expectStatus(result, [200], "get admin B");
        const user = userOf(result.json);
        expect(user.id === b && user.status === "active", "admin B still exists and is active");
      };

      const suspendA = await patchStatus(a, "suspended");
      expectStatus(suspendA, [200], "suspend admin A");
      expect(userOf(suspendA.json).status === "suspended", "admin A is suspended");
      for (const status of ["suspended", "invited"] as const) {
        const refused = await patchStatus(b, status);
        expectStatus(refused, [409], `set last admin status to ${status}`);
        expect(asRecord(refused.json).error === "last_admin", "HTTP reports last_admin");
        await expectBActive();
      }
      const refusedDelete = await api("DELETE", `/api/users/${b}`);
      expectStatus(refusedDelete, [409], "delete last admin");
      expect(asRecord(refusedDelete.json).error === "last_admin", "HTTP delete reports last_admin");
      await expectBActive();
      expect(Bun.deepEquals(await activeAdmins(api), [b]), "admin B is the sole active admin");

      const lead = await api("POST", "/api/agents", {
        agentId: crypto.randomUUID(),
        body: { name: `Last admin lead ${ctx.nonce}`, isLead: true },
      });
      expectStatus(lead, [201], "register lead for MCP");
      const connection = await sut.connectMcp(asString(asRecord(lead.json).id, "lead id"));
      try {
        const mcpSuspend = expectToolError(
          await callTool(connection, "manage-user", {
            action: "update",
            userId: b,
            status: "suspended",
          }),
          "MCP suspend last admin",
          "last active admin",
        );
        expect(mcpSuspend.data.error === "last_admin", "MCP suspend reports last_admin");
        await expectBActive();
        const mcpDelete = expectToolError(
          await callTool(connection, "manage-user", { action: "delete", userId: b }),
          "MCP delete last admin",
          "last active admin",
        );
        expect(mcpDelete.data.error === "last_admin", "MCP delete reports last_admin");
        await expectBActive();
      } finally {
        await connection.close();
      }

      const reactivateA = await patchStatus(a, "active");
      expectStatus(reactivateA, [200], "reactivate admin A");
      expect(userOf(reactivateA.json).status === "active", "admin A is active again");
      const suspendB = await patchStatus(b, "suspended");
      expectStatus(suspendB, [200], "suspend admin B with admin A active");
      expect(userOf(suspendB.json).status === "suspended", "admin B is suspended");
      expect(Bun.deepEquals(await activeAdmins(api), [a]), "admin A is the sole active admin");
    } finally {
      await sut.stop();
    }
  },
};
