import {
  type ApiClient,
  type ApiResponse,
  asRecord,
  asRecords,
  asString,
  expect,
  expectStatus,
} from "../http";
import type { Scenario } from "../run";
import { userOf } from "./platform-helpers";

async function createAdmin(api: ApiClient, name: string) {
  const created = await api("POST", "/api/users", { body: { name, status: "active" } });
  expectStatus(created, [200], `create ${name}`);
  const user = userOf(created.json);
  const minted = await api("POST", `/api/users/${user.id}/mcp-tokens`, { body: {} });
  expect(minted.status === 200, `mint admin user token: ${minted.status}`);
  return {
    id: user.id,
    path: `/api/users/${user.id}/roles`,
    apiKey: asString(asRecord(minted.json).plaintext, "admin user token"),
  };
}

function expectConflict(results: ApiResponse[], error: string) {
  const statuses = results.map(({ status }) => status).sort();
  expect(Bun.deepEquals(statuses, [200, 409]), `expected a winner and ${error}, got ${statuses}`);
  const conflict = results.find(({ status }) => status === 409);
  expect(asRecord(conflict?.json).error === error, `expected 409 ${error}`);
  return results.findIndex(({ status }) => status === 200);
}

export const rbacRaces: Scenario = {
  name: "rbac-races",
  order: 617,
  async run(ctx) {
    const { api, stop } = await ctx.startFixtureSut("base-db", {
      RBAC_ENABLED: "true",
      RBAC_DEFAULT_ROLE: "admin",
    });
    try {
      const listAdmins = async () => {
        const response = await api("GET", "/api/users?recentEvents=0");
        expectStatus(response, [200], "read active admins");
        return asRecords(response.json, "users")
          .filter(
            ({ status, roles, mergedIntoUserId }) =>
              status === "active" &&
              !mergedIntoUserId &&
              Array.isArray(roles) &&
              roles.includes("admin"),
          )
          .map(({ id }) => id);
      };

      let previousWinner: string | undefined;
      const overlappingRounds: number[] = [];
      for (let round = 1; round <= 10; round++) {
        const a = await createAdmin(api, `Race ${ctx.nonce} ${round} A`);
        const b = await createAdmin(api, `Race ${ctx.nonce} ${round} B`);
        if (previousWinner) {
          expectStatus(
            await api("PATCH", `/api/users/${previousWinner}`, { body: { status: "suspended" } }),
            [200],
            "retire the previous winner after creating the new pair",
          );
        }
        expect(
          Bun.deepEquals((await listAdmins()).sort(), [a.id, b.id].sort()),
          "only the raced pair are active admins",
        );
        const body = { roles: ["viewer"], expected: ["admin"] };
        const demote = async (path: string, apiKey: string) => {
          const sent = performance.now();
          const response = await api("PUT", path, { apiKey, body });
          return { sent, received: performance.now(), response };
        };
        const [first, second] = await Promise.all([
          demote(b.path, a.apiKey),
          demote(a.path, b.apiKey),
        ]);
        // Client timestamps show requests in flight together. The server may
        // still serialize admission or the writes.
        if (Math.max(first.sent, second.sent) < Math.min(first.received, second.received)) {
          overlappingRounds.push(round);
        }
        const results = [first.response, second.response];
        const statuses = results.map(({ status }) => status).sort();
        expect(
          Bun.deepEquals(statuses, [200, 403]) || Bun.deepEquals(statuses, [200, 409]),
          `round ${round}: exactly one mutual demotion succeeds, got ${statuses}`,
        );
        const firstWon = first.response.status === 200;
        const refusal = firstWon ? second.response : first.response;
        const reason = asRecord(refusal.json).error;
        expect(
          refusal.status === 409
            ? reason === "last_admin"
            : reason === "Forbidden: admission: missing permission 'user.role.manage'" ||
                reason === "Role changes require a grant-all role" ||
                reason === "role_manager_changed",
          `round ${round}: unexpected demotion refusal ${refusal.status} ${refusal.text}`,
        );
        const winner = firstWon ? a : b;
        const loser = winner === a ? b : a;
        expect(
          Bun.deepEquals(await listAdmins(), [winner.id]),
          `round ${round}: the winning admin remains active`,
        );
        const demoted = await api("GET", loser.path);
        expectStatus(demoted, [200], "read the demoted user's roles");
        expect(
          Bun.deepEquals(
            asRecords(demoted.json, "roles").map(({ name }) => name),
            ["viewer"],
          ),
          "one viewer demotion persisted",
        );

        previousWinner = winner.id;
      }
      ctx.log(
        `mutual demotion overlap (client timestamps): ${overlappingRounds.length}/10 rounds [${overlappingRounds.join(", ")}]`,
      );

      const rolesPath = "/api/rbac/roles";
      const created = await api("POST", rolesPath, { body: { name: `race-${ctx.nonce}` } });
      expectStatus(created, [201], "create a role to edit concurrently");
      const role = asRecord(created.json);
      const rolePath = `${rolesPath}/${asString(role.id, "role id")}`;
      const expected = {
        areas: role.areas,
        sections: role.sections,
        description: role.description,
      };
      const descriptions = ["First edit", "Second edit"];
      const edits = await Promise.all(
        descriptions.map((description) =>
          api("PATCH", rolePath, { body: { description, expected } }),
        ),
      );
      const winningEdit = expectConflict(edits, "role_changed");
      const catalog = await api("GET", rolesPath);
      expectStatus(catalog, [200], "verify the winning role edit");
      const saved = asRecords(catalog.json, "roles").find(({ id }) => id === role.id);
      expect(
        asRecord(edits[winningEdit]?.json).description === descriptions[winningEdit] &&
          saved?.description === descriptions[winningEdit],
        "the winning PATCH description appears in the response and storage",
      );

      const holder = await api("POST", "/api/users", {
        body: { name: `Roles race ${ctx.nonce}`, status: "active" },
      });
      expectStatus(holder, [200], "create a user for competing role assignments");
      const user = userOf(holder.json);
      const path = `/api/users/${user.id}/roles`;
      const current = await api("GET", path);
      expectStatus(current, [200], "read the shared expected role set");
      const expectedRoles = asRecords(current.json, "roles").map(({ name }) => name);
      expect(Bun.deepEquals(expectedRoles, ["admin"]), "the role assignment starts with admin");
      const roles = [["viewer"], ["requester"]];
      const assignments = await Promise.all(
        roles.map((roles) => api("PUT", path, { body: { roles, expected: expectedRoles } })),
      );
      const winningAssignment = expectConflict(assignments, "roles_changed");
      const stored = await api("GET", path);
      expectStatus(stored, [200], "verify the winning role assignment");
      expect(
        [assignments[winningAssignment]?.json, stored.json].every((json) =>
          Bun.deepEquals(
            asRecords(json, "roles").map(({ name }) => name),
            roles[winningAssignment],
          ),
        ),
        "the winning PUT roles appear in the response and storage",
      );
    } finally {
      await stop();
    }
  },
};
