import { editDbFixture, loadDbFixture } from "../db";
import { type ApiClient, asRecord, asRecords, asString, expect, expectStatus } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import { userOf } from "./platform-helpers";

const rolesPath = "/api/rbac/roles";

async function createUser(api: ApiClient, name: string): Promise<string> {
  const created = await api("POST", "/api/users", { body: { name, status: "active" } });
  expectStatus(created, [200], "create active user");
  return userOf(created.json).id;
}

async function mintUserToken(api: ApiClient, id: string): Promise<string> {
  const minted = await api("POST", `/api/users/${id}/mcp-tokens`, { body: {} });
  expectStatus(minted, [200], "mint user token");
  return asString(asRecord(minted.json).plaintext, "user token");
}

async function roleNames(api: ApiClient, id: string): Promise<string[]> {
  const response = await api("GET", `/api/users/${id}/roles`);
  expectStatus(response, [200], "read assigned roles");
  return asRecords(response.json, "roles").map(({ name }) => asString(name, "role name"));
}

async function checkRoleWrites(api: ApiClient, admin: string, target: string, nonce: string) {
  const actor = await createUser(api, `Second admin ${nonce}`);
  const actorRoles = `/api/users/${actor}/roles`;
  expectStatus(await api("PUT", actorRoles, { body: { roles: ["admin"] } }), [200], "grant admin");
  const firstKey = await mintUserToken(api, admin);
  const actorKey = await mintUserToken(api, actor);
  const role = await api("POST", rolesPath, { apiKey: actorKey, body: { name: `write-${nonce}` } });
  expectStatus(role, [201], "admin creates a custom role");
  const customRole = `${rolesPath}/${asString(asRecord(role.json).id, "custom role id")}`;
  const expected = await roleNames(api, target);
  expectStatus(
    await api("PUT", actorRoles, { apiKey: firstKey, body: { roles: ["viewer"] } }),
    [200],
    "first admin demotes second admin",
  );

  for (const [method, path, body] of [
    ["PUT", `/api/users/${target}/roles`, { roles: ["requester"], expected }],
    ["POST", rolesPath, { name: `refused-${nonce}` }],
    ["PATCH", customRole, { description: "Refused edit" }],
    ["DELETE", customRole, undefined],
  ] as const) {
    const refused = await api(method, path, { apiKey: actorKey, body });
    expectStatus(refused, [403], `refuse demoted admin's ${method}`);
  }
  expect(Bun.deepEquals(await roleNames(api, target), expected), "target roles stay unchanged");
  const catalog = await api("GET", rolesPath);
  expectStatus(catalog, [200], "read the role catalog after refusals");
  const roles = asRecords(catalog.json, "roles");
  expect(
    roles.some(({ name, description }) => name === `write-${nonce}` && description === null),
    "the original custom role stays unchanged",
  );
  expect(!roles.some(({ name }) => name === `refused-${nonce}`), "no refused role exists");
}

async function checkApprovalVote(api: ApiClient, voter: string, nonce: string) {
  const name = `approve-${nonce}`;
  const role = await api("POST", rolesPath, {
    body: { name, areas: { approvals: "manage" } },
  });
  expectStatus(role, [201], "create approval role");
  expectStatus(
    await api("PUT", `/api/users/${voter}/roles`, { body: { roles: [name] } }),
    [200],
    "assign approval role",
  );
  const apiKey = await mintUserToken(api, voter);
  const approval = await api("POST", "/api/approval-requests", {
    body: {
      title: `User-only approval ${nonce}`,
      questions: [{ id: "go", type: "approval", label: "Go?", required: true }],
      approvers: { policy: "any", users: [voter] },
    },
  });
  expectStatus(approval, [201], "create a user-only approval");
  const id = asString(asRecord(asRecord(approval.json).approvalRequest).id, "approval id");
  const path = `/api/approval-requests/${id}`;
  expectStatus(
    await api("PATCH", `${rolesPath}/${asString(asRecord(role.json).id, "approval role id")}`, {
      body: { areas: {} },
    }),
    [200],
    "remove approval.respond from the voter's role",
  );
  const vote = await api("POST", `${path}/respond`, {
    apiKey,
    body: { responses: { go: { approved: true } } },
  });
  expectStatus(vote, [403], "refuse the listed user's vote after revocation");
  const current = await api("GET", path);
  expectStatus(current, [200], "read the approval after the refused vote");
  const request = asRecord(asRecord(current.json).approvalRequest);
  expect(request.status === "pending", "the approval remains pending");
  expect(request.approvals === null, "no vote was saved");
}

async function checkMergedUser(ctx: ScenarioContext) {
  const source = crypto.randomUUID();
  const target = crypto.randomUUID();
  const apiKey = `aswt_${crypto.randomUUID().replaceAll("-", "").slice(0, 24)}`;
  const tokenHash = new Bun.CryptoHasher("sha256").update(apiKey).digest("hex");
  // The merge route revokes credentials. Seed the eligibility boundary with a
  // historical source whose token still exists so revocation cannot mask it.
  const { fixture } = editDbFixture(
    await loadDbFixture("base-db"),
    "marked-merge-source",
    (db) => {
      db.run("INSERT INTO users (id, name, status) VALUES (?, ?, ?)", [
        target,
        "Merge target",
        "active",
      ]);
      db.run('INSERT INTO users (id, name, status, "mergedIntoUserId") VALUES (?, ?, ?, ?)', [
        source,
        "Merge source",
        "active",
        target,
      ]);
      db.run(
        'INSERT INTO user_tokens (id, "userId", "tokenHash", "tokenPreview") VALUES (?, ?, ?, ?)',
        [crypto.randomUUID(), source, tokenHash, apiKey.slice(-4)],
      );
    },
    { migrate: true },
  );
  const { api, stop } = await ctx.startFixtureSut(fixture, { RBAC_ENABLED: "true" });
  try {
    expectStatus(
      await api("GET", "/api/whoami", { apiKey }),
      [401],
      "REST refuses the merge source",
    );
    expectStatus(await api("GET", "/mcp-user", { apiKey }), [401], "MCP refuses the merge source");
  } finally {
    await stop();
  }
}

export const rbacWriteRechecks: Scenario = {
  name: "rbac-write-rechecks",
  order: 609.5,
  async run(ctx) {
    // F13 and F14 recheck inside the write transaction. That closes the short
    // window after admission, which a black-box test cannot hit on demand:
    // these cases pin the refusal itself.
    const { api, stop } = await ctx.startFixtureSut("base-db", {
      RBAC_ENABLED: "true",
      RBAC_DEFAULT_ROLE: "does-not-exist",
    });
    try {
      const admin = await createUser(api, `Bootstrap admin ${ctx.nonce}`);
      expect(Bun.deepEquals(await roleNames(api, admin), ["admin"]), "first user keeps admin");
      const target = await createUser(api, `Default viewer ${ctx.nonce}`);
      expect(
        Bun.deepEquals(await roleNames(api, target), ["viewer"]),
        "invalid default assigns viewer",
      );
      const catalog = await api("GET", rolesPath);
      expectStatus(catalog, [200], "read invalid default");
      expect(
        Bun.deepEquals(asRecord(catalog.json).defaultRole, {
          configured: "does-not-exist",
          effective: "viewer",
          source: "env",
        }),
        "invalid configured default reports viewer",
      );
      await checkRoleWrites(api, admin, target, ctx.nonce);
      await checkApprovalVote(api, target, ctx.nonce);

      const invite = await api("POST", "/api/invites", {
        body: { email: `strict-invite-${ctx.nonce}@example.test`, roles: ["viewer"] },
      });
      expect(invite.status === 400, `invite with an unknown field returned ${invite.status}`);
      expect(
        asString(asRecord(invite.json).error, "invite error").includes('"roles"'),
        "invite error names roles",
      );
    } finally {
      await stop();
    }
    await checkMergedUser(ctx);
  },
};
