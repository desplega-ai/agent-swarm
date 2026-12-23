import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Webhook } from "svix";
import { type DbFixture, editDbFixture, loadDbFixture, sql } from "../db";
import {
  type ApiClient,
  asRecord,
  asRecords,
  asString,
  expect,
  expectStatus,
  pollUntil,
} from "../http";
import type { Scenario, ScenarioContext } from "../run";
import { startSlackMock, stopSlackMock } from "../slack";
import { registerLead, retireAgent } from "./core-helpers";
import { enableChatSdkSlack } from "./slack-http-helpers";

const key = "RBAC_DEFAULT_ROLE";
const globalDefault = { scope: "global", key };
const protectedRole = "fixture-operator-granted";

function userId(json: unknown): string {
  return asString(asRecord(asRecord(json).user).id, "user id");
}

async function expectRole(api: ApiClient, id: string, role: string): Promise<void> {
  const response = await api("GET", `/api/users/${id}/roles`);
  expectStatus(response, [200], "read assigned roles");
  const names = asRecords(response.json, "roles").map(({ name }) => name);
  expect(Bun.deepEquals(names, [role]), `expected exactly ${role}, got ${response.text}`);
}

async function expectDefaultRole(
  api: ApiClient,
  defaultRole: { configured: string; effective: string; source: string },
): Promise<void> {
  const response = await api("GET", "/api/rbac/roles");
  expectStatus(response, [200], "read the default role");
  const found = asRecord(response.json).defaultRole;
  expect(Bun.deepEquals(found, defaultRole), `default role: ${JSON.stringify(found)}`);
}

async function createUser(
  api: ApiClient,
  name: string,
  role: string,
  status: "active" | "invited" | "suspended" = "active",
): Promise<string> {
  const response = await api("POST", "/api/users", { body: { name, status } });
  expectStatus(response, [200], `create ${name}`);
  const id = userId(response.json);
  await expectRole(api, id, role);
  return id;
}

async function mintToken(api: ApiClient, id: string): Promise<string> {
  const response = await api("POST", `/api/users/${id}/mcp-tokens`, { body: {} });
  expectStatus(response, [200], "mint user token");
  return asString(asRecord(response.json).plaintext, "user token");
}

async function storedDefaultFixture(role: string): Promise<DbFixture> {
  const { fixture } = editDbFixture(await loadDbFixture("base-db"), `default-${role}`, (db) => {
    const now = new Date().toISOString();
    db.run(
      `INSERT INTO swarm_config (id, scope, key, value, "createdAt", "lastUpdatedAt")
       VALUES (?, 'global', ?, ?, ?, ?)`,
      [crypto.randomUUID(), key, role, now, now],
    );
  });
  return fixture;
}

async function checkStoredDefault(ctx: ScenarioContext, role: "requester" | "auditor") {
  const fixture = await storedDefaultFixture(role);
  const sut = await ctx.startFixtureSut(fixture, {
    RBAC_DEFAULT_ROLE: "viewer",
  });
  const { api } = sut;
  try {
    expect(sut.db.get("SELECT id FROM users LIMIT 1") === null, "the fixture has no users");
    if (role === "requester") {
      await createUser(api, "Invited admin", "admin", "invited");
      await createUser(api, "Suspended admin", "admin", "suspended");
    }
    const admin = await createUser(api, "First active user", "admin");
    await createUser(api, "Second active user", role === "requester" ? "requester" : "viewer");
    if (role === "auditor") {
      await expectDefaultRole(api, { configured: role, effective: "viewer", source: "config" });
      return;
    }

    const config = sut.db.get<{ id: string }>(sql`SELECT id FROM swarm_config WHERE key = ${key}`);
    expect(config, "the fixture has the stored requester default");
    const apiKey = await mintToken(api, admin);
    expectStatus(
      await api("DELETE", `/api/config/${config.id}`, { apiKey }),
      [200],
      "clear the stored default",
    );
    await createUser(api, "User after reset with a deployment default", "viewer");
  } finally {
    await sut.stop();
  }
}

async function checkRequesterCreationPaths(ctx: ScenarioContext) {
  const secret = `whsec_${Buffer.from(crypto.randomUUID()).toString("base64")}`;
  const slack = await startSlackMock(false);
  try {
    const sut = await ctx.startFixtureSut(await storedDefaultFixture("requester"), {
      ...slack.mock.env,
      SLACK_DISABLE: "false",
      COMPANY_EMAIL_DOMAINS: "example.test",
      RBAC_DEFAULT_ROLE: "viewer",
      AGENTMAIL_DISABLE: "false",
      AGENTMAIL_WEBHOOK_SECRET: secret,
    });
    try {
      const { api } = sut;
      const findSender = (email: string) =>
        sut.db.get<{ id: string }>(sql`SELECT id FROM users WHERE email = ${email}`);
      const expectSenderRole = async (email: string, label: string) => {
        expect(
          await pollUntil(() => findSender(email) !== null, 10_000),
          `${label} created a user`,
        );
        const sender = findSender(email);
        expect(sender, `${label} created a user by email`);
        await expectRole(api, sender.id, "requester");
      };

      await expectDefaultRole(api, {
        configured: "requester",
        effective: "requester",
        source: "config",
      });
      await createUser(api, "Bootstrap admin", "admin");
      await createUser(api, "REST-created requester", "requester");

      const lead = await api("POST", "/api/agents", {
        agentId: crypto.randomUUID(),
        body: { name: `Default role lead ${ctx.nonce}`, isLead: true },
      });
      expectStatus(lead, [201], "register a lead for inbound messages");
      await slack.mock.waitForConnection(15_000);
      const slackEmail = `slack-${ctx.nonce}@example.test`;
      const slackSender = slack.mock.addUser({ name: `new-${ctx.nonce}`, email: slackEmail });
      expect(!findSender(slackEmail), "Slack starts with an unknown sender");
      await slack.mock.postMessage({
        channel: "general",
        user: slackSender.id,
        text: `<@${slack.mock.bot.userId}> E2E default role`,
      });
      await expectSenderRole(slackEmail, "Slack Socket Mode");

      const email = `sender-${ctx.nonce}@example.test`;
      expect(!findSender(email), "AgentMail starts with an unknown sender");
      const id = `msg_${ctx.nonce}`;
      const event = JSON.stringify({
        event_type: "message.received",
        event_id: id,
        message: {
          inbox_id: "inb_e2e",
          thread_id: "thr_e2e",
          message_id: id,
          from_: [email],
          to: ["inb_e2e@agentmail.to"],
          text: "E2E default role",
        },
      });
      const now = new Date();
      const delivered = await api("POST", "/api/agentmail/webhook", {
        apiKey: null,
        rawBody: event,
        headers: {
          "svix-id": id,
          "svix-timestamp": String(Math.floor(now.getTime() / 1000)),
          "svix-signature": new Webhook(secret).sign(id, now, event),
        },
      });
      expectStatus(delivered, [200], "deliver an authenticated AgentMail event");
      expect(asRecord(delivered.json).received === true, "AgentMail acknowledged the event");
      await expectSenderRole(email, "AgentMail");

      ctx.log("default role creation covered: REST, Slack Socket Mode, AgentMail");
      ctx.log(
        "default role creation skipped: OAuth callbacks connect credentials without creating people",
      );
    } finally {
      await sut.stop();
    }
  } finally {
    await stopSlackMock(slack, false);
  }
}

async function checkChatSdkIdentity(ctx: ScenarioContext) {
  const { api, db, nonce } = ctx;
  const flip = await enableChatSdkSlack(ctx);
  try {
    const lead = await registerLead(ctx, "rbac-default-role-chat");
    try {
      const name = `chat-sender-${nonce}`;
      const sender = flip.mock.addUser({ name, email: `${name}@example.test` });
      const findIdentity = () =>
        db.get<{ userId: string }>(
          sql`SELECT "userId" FROM user_external_ids WHERE kind = 'slack' AND "externalId" = ${sender.id}`,
        );
      await flip.mock.postMessage({
        channel: "general",
        user: sender.id,
        text: `<@${flip.mock.bot.userId}> E2E default role`,
      });
      expect(
        await pollUntil(async () => {
          const unmapped = await api("GET", "/api/users/unmapped");
          expectStatus(unmapped, [200], "read unmapped identities");
          return asRecords(unmapped.json, "unmapped").some(
            ({ kind, externalId }) => kind === "slack" && externalId === sender.id,
          );
        }, 10_000),
        "Chat SDK records the unknown sender",
      );
      expect(findIdentity() === null, "Chat SDK leaves the sender unlinked before resolution");
      const resolved = await api("POST", `/api/users/unmapped/slack/${sender.id}/resolve`, {
        body: { name },
      });
      expectStatus(resolved, [200], "resolve the Chat SDK sender by creating a user");
      const id = userId(resolved.json);
      expect(findIdentity()?.userId === id, "the new user owns the Chat SDK sender identity");
      await expectRole(api, id, "requester");
      ctx.log("default role creation covered: Chat SDK identity resolution");
    } finally {
      await retireAgent(ctx, lead);
    }
  } finally {
    await flip.undo();
  }
}

async function checkEnvAndLockout(ctx: ScenarioContext) {
  const sut = await ctx.startFixtureSut("base-db", {
    RBAC_DEFAULT_ROLE: "viewer",
    RBAC_ENABLED: "false",
  });
  const { api } = sut;
  try {
    expectStatus(
      await api("GET", `/api/config/env-presence?keys=${key}`),
      [200],
      "read env presence",
    );
    expect(
      sut.db.get(sql`SELECT id FROM swarm_config WHERE key = ${key}`) === null,
      "the deployment default has no stored override",
    );
    await expectDefaultRole(api, { configured: "viewer", effective: "viewer", source: "env" });
    const admin = await createUser(api, "First user", "admin");
    const viewer = await createUser(api, "Second user gets deployment default", "viewer");
    await Promise.all(
      Array.from({ length: 5 }, (_, index) =>
        createUser(api, `Concurrent user ${index}`, "viewer"),
      ),
    );
    await expectRole(api, admin, "admin");
    const activeGrantAll = sut.db.get(sql`
      SELECT u.id FROM users u
      JOIN principal_roles pr ON pr."principalType" = 'user' AND pr."principalId" = u.id
      JOIN roles r ON r.id = pr."roleId" AND r."grantsAll" = ${true}
      WHERE u.status = 'active'`);
    expect(Bun.deepEquals(activeGrantAll, { id: admin }), "an active grant-all user remains");
    const apiKey = await mintToken(api, viewer);
    const denied = await api("PUT", "/api/config", {
      apiKey,
      body: { ...globalDefault, value: "requester" },
    });
    expectStatus(denied, [403], "a viewer token cannot set the default even with RBAC disabled");
    expect(
      denied.text.includes("requires a user token or dashboard session with full access"),
      denied.text,
    );
  } finally {
    await sut.stop();
  }
}

// DELETE reads the effective default: stored row first, then the deployment env.
async function checkEnvDefaultDelete(ctx: ScenarioContext) {
  const name = `env-default-${ctx.nonce}`.toLowerCase();
  const sut = await ctx.startFixtureSut("base-db", { RBAC_DEFAULT_ROLE: name });
  const { api } = sut;
  try {
    const admin = await createUser(api, "Env default admin", "admin");
    const created = await api("POST", "/api/rbac/roles", { body: { name } });
    expectStatus(created, [201], "create the role the deployment env names");
    const path = `/api/rbac/roles/${asString(asRecord(created.json).id, "env default role id")}`;
    expectStatus(await api("DELETE", path), [409], "cannot delete the env default role");

    const apiKey = await mintToken(api, admin);
    const stored = await api("PUT", "/api/config", {
      apiKey,
      body: { ...globalDefault, value: "viewer" },
    });
    expectStatus(stored, [200], "store another default");
    await expectDefaultRole(api, { configured: "viewer", effective: "viewer", source: "config" });
    expectStatus(await api("DELETE", path), [200], "a stored default overrides the env value");
  } finally {
    await sut.stop();
  }
}

async function checkBootHeal(ctx: ScenarioContext) {
  let fixture = await storedDefaultFixture("viewer");
  // Postgres fixture staging boots SQLite first. Seed roleless users after the copy
  // so the Postgres API starts with the same state as the SQLite API.
  const seed = `
    INSERT INTO users (id, name, status, "createdAt", "lastUpdatedAt") VALUES
      ('roleless-0-suspended', 'Roleless Suspended', 'suspended', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
      ('roleless-a', 'Roleless A', 'active', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
      ('roleless-b', 'Roleless B', 'active', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
    INSERT INTO users (id, name, status, "mergedIntoUserId", "createdAt", "lastUpdatedAt") VALUES
      ('roleless-1-merged', 'Roleless Merged', 'active', 'roleless-a', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
    DELETE FROM principal_roles WHERE "principalType" = 'user'
      AND "principalId" IN ('roleless-0-suspended', 'roleless-1-merged', 'roleless-a', 'roleless-b');
  `;
  const dir =
    ctx.db.engine === "postgres" ? await mkdtemp(join(tmpdir(), "rbac-default-role-")) : null;
  try {
    const env: Record<string, string> = {};
    if (dir) {
      env.E2E_POSTGRES_SEED_SQL = join(dir, "roleless.sql");
      await Bun.write(env.E2E_POSTGRES_SEED_SQL, seed);
    } else {
      ({ fixture } = editDbFixture(fixture, "default-roleless", (db) => {
        for (const statement of seed
          .split(";")
          .map((part) => part.trim())
          .filter(Boolean)) {
          db.run(statement);
        }
      }));
    }
    const sut = await ctx.startFixtureSut(fixture, env);
    try {
      const roles = sut.db.query<{ id: string; role: string; status: string }>(sql`
        SELECT u.id, r.name AS role, u.status
        FROM users u JOIN principal_roles pr ON pr."principalType" = 'user' AND pr."principalId" = u.id
        JOIN roles r ON r.id = pr."roleId"
        ORDER BY u.id`);
      const byId = new Map(roles.map((row) => [row.id, row.role]));
      const activeRoles = [byId.get("roleless-a"), byId.get("roleless-b")].sort();
      expect(
        roles.length === 4 &&
          byId.get("roleless-0-suspended") === "viewer" &&
          byId.get("roleless-1-merged") === "viewer" &&
          Bun.deepEquals(activeRoles, ["admin", "viewer"]),
        `boot heal on ${sut.db.engine} skips suspended/merged users, leaves one active admin, and gives others viewer: ${JSON.stringify(roles)}`,
      );
    } finally {
      await sut.stop();
    }
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true });
  }
}

async function checkProtectedDefault(ctx: ScenarioContext) {
  // Postgres fixture staging boots SQLite first, which would heal the roleless
  // users before the copy. Seed them after the copy, as checkBootHeal does.
  const now = new Date().toISOString();
  const seed = `
    INSERT INTO users (id, name, "createdAt", "lastUpdatedAt") VALUES
      ('protected-a', 'Roleless A', '${now}', '${now}'),
      ('protected-b', 'Roleless B', '${now}', '${now}');
    DELETE FROM principal_roles WHERE "principalType" = 'user'
      AND "principalId" IN ('protected-a', 'protected-b');
  `;
  const dir =
    ctx.db.engine === "postgres" ? await mkdtemp(join(tmpdir(), "rbac-protected-default-")) : null;
  const env: Record<string, string> = {};
  if (dir) {
    env.E2E_POSTGRES_SEED_SQL = join(dir, "roleless.sql");
    await Bun.write(env.E2E_POSTGRES_SEED_SQL, seed);
  }
  const { fixture } = editDbFixture(
    await storedDefaultFixture(protectedRole),
    "default-operator-granted",
    (db) => {
      if (!dir) {
        for (const statement of seed
          .split(";")
          .map((part) => part.trim())
          .filter(Boolean)) {
          db.run(statement);
        }
      }
      // A custom role the API cannot create: it holds an operator-granted verb.
      db.run('INSERT INTO roles (id, name, "isBuiltin", "grantsAll") VALUES (?, ?, 0, 0)', [
        protectedRole,
        protectedRole,
      ]);
      db.run('INSERT INTO role_permissions ("roleId", verb) VALUES (?, ?)', [
        protectedRole,
        "session.read.all",
      ]);
    },
    { migrate: true },
  );
  try {
    const sut = await ctx.startFixtureSut(fixture, env);
    const { api } = sut;
    try {
      const roles = sut.db.query<{ id: string; name: string }>(sql`
        SELECT pr."principalId" AS id, r.name
        FROM principal_roles pr JOIN roles r ON r.id = pr."roleId"
        WHERE pr."principalType" = 'user' AND pr."principalId" IN ('protected-a', 'protected-b')
        ORDER BY r.name`);
      const [admin, viewer] = roles;
      expect(
        roles.length === 2 &&
          admin?.name === "admin" &&
          viewer?.name === "viewer" &&
          admin.id !== viewer.id,
        `boot heal on ${sut.db.engine} leaves one admin and gives the other user viewer: ${JSON.stringify(roles)}`,
      );
      await createUser(api, "Invalid stored default assigns viewer", "viewer");
      const apiKey = await mintToken(api, admin.id);
      const denied = await api("PUT", "/api/config", {
        apiKey,
        body: { ...globalDefault, value: protectedRole },
      });
      expectStatus(denied, [400], "an operator-granted role is rejected as a default");
    } finally {
      await sut.stop();
    }
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true });
  }
}

async function checkApprovalDefault(ctx: ScenarioContext, apiKey: string) {
  const { api } = ctx;
  const created = await api("POST", "/api/approval-requests", {
    body: {
      title: "Choose a default role",
      approvers: { policy: "any" },
      questions: [
        {
          id: "role",
          type: "config",
          config: { key: key.toLowerCase(), scope: "global", isSecret: false },
        },
      ],
    },
  });
  expectStatus(created, [201], "create a config approval with a lowercase key");
  const id = asString(asRecord(asRecord(created.json).approvalRequest).id, "approval id");
  const respond = (value: string) =>
    api("POST", `/api/approval-requests/${id}/respond`, {
      apiKey,
      body: { responses: { role: { action: "set", value } } },
    });
  for (const value of ["auditor", "unknown-role"]) {
    expectStatus(await respond(value), [400], `reject approval answer ${value}`);
  }
  const approved = await respond("requester");
  expectStatus(approved, [200], "a valid answer can still resolve the pending approval");
  const rows = ctx.db.query(sql`SELECT key, value FROM swarm_config WHERE UPPER(key) = ${key}`);
  expect(
    Bun.deepEquals(rows, [{ key, value: "requester" }]),
    "approval updates only the uppercase row",
  );
  await createUser(api, "Approval default takes effect immediately", "requester");
}

async function checkPageDenial(ctx: ScenarioContext, agentId: string, apiKey: string) {
  const { api } = ctx;
  const created = await api("POST", "/api/pages", {
    agentId,
    body: {
      slug: `default-role-${ctx.nonce}`,
      title: "Default role page",
      contentType: "text/html",
      authMode: "authed",
      body: "<p>Default role</p>",
    },
  });
  expectStatus(created, [201], "create an authenticated page");
  const id = asString(asRecord(created.json).id, "page id");
  try {
    const launched = await api("POST", `/api/pages/${id}/launch`, { apiKey });
    expectStatus(launched, [204], "launch the page as an admin");
    const cookie = launched.headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; ");
    const denied = await api("PUT", "/@swarm/api/config", {
      apiKey: null,
      headers: { Cookie: cookie, "X-Swarm-Page-Id": id },
      body: { ...globalDefault, value: "viewer" },
    });
    expectStatus(denied, [403], "an admin-bound page session cannot write the default");
    expect(denied.text.includes("page session"), denied.text);
  } finally {
    expectStatus(
      await api("DELETE", `/api/pages/${id}`, { agentId }),
      [200, 204],
      "delete the page",
    );
  }
}

async function checkFreshInstallDefault(ctx: ScenarioContext) {
  const sut = await ctx.startFixtureSut("base-db", {});
  const { api } = sut;
  try {
    expect(sut.db.get("SELECT id FROM users LIMIT 1") === null, "fresh fixture has no users");
    expect(
      sut.db.get(sql`SELECT id FROM swarm_config WHERE key = ${key}`) === null,
      "fresh install stores no RBAC_DEFAULT_ROLE row",
    );
    const marker = sut.db.get<{ seededHash: string }>(
      sql`SELECT "seededHash" FROM seed_state WHERE kind = 'maintenance' AND key = 'rbac-default-role-v2'`,
    );
    expect(marker?.seededHash === "noop", `fresh install marker: ${JSON.stringify(marker)}`);
    await expectDefaultRole(api, {
      configured: "requester",
      effective: "requester",
      source: "builtin",
    });

    await createUser(api, "Fresh first active user", "admin");
    await createUser(api, "Fresh second active user", "requester");
    await createUser(api, "Fresh third active user", "requester");
  } finally {
    await sut.stop();
  }
}

async function checkUpgradedInstall(ctx: ScenarioContext, envRole?: string) {
  const now = new Date().toISOString();
  const seed = `
    DELETE FROM swarm_config WHERE key = '${key}';
    DELETE FROM seed_state WHERE kind = 'maintenance' AND key = 'rbac-default-role-v2';
    INSERT INTO users (id, name, status, "createdAt", "lastUpdatedAt") VALUES
      ('upgraded-admin', 'Upgraded Admin', 'active', '${now}', '${now}');
    INSERT INTO principal_roles ("principalType", "principalId", "roleId")
      VALUES ('user', 'upgraded-admin', 'rbac-role-admin')
      ON CONFLICT DO NOTHING;
    DELETE FROM principal_roles WHERE "principalType" = 'user'
      AND "principalId" = 'upgraded-admin' AND "roleId" <> 'rbac-role-admin';
  `;
  const dir =
    ctx.db.engine === "postgres" ? await mkdtemp(join(tmpdir(), "rbac-upgrade-default-")) : null;
  try {
    let fixture = await loadDbFixture("base-db");
    const env: Record<string, string> = envRole ? { RBAC_DEFAULT_ROLE: envRole } : {};
    if (dir) {
      env.E2E_POSTGRES_SEED_SQL = join(dir, "upgrade.sql");
      await Bun.write(env.E2E_POSTGRES_SEED_SQL, seed);
    } else {
      ({ fixture } = editDbFixture(
        fixture,
        envRole ? `upgrade-env-${envRole}` : "upgrade-preserved-admin",
        (db) => {
          for (const statement of seed
            .split(";")
            .map((part) => part.trim())
            .filter(Boolean)) {
            db.run(statement);
          }
        },
        { migrate: true },
      ));
    }
    const sut = await ctx.startFixtureSut(fixture, env);
    const { api } = sut;
    try {
      if (envRole) {
        expect(
          sut.db.get(sql`SELECT id FROM swarm_config WHERE key = ${key}`) === null,
          "upgraded install with env RBAC_DEFAULT_ROLE does not store a config override",
        );
        await expectDefaultRole(api, {
          configured: envRole,
          effective: envRole,
          source: "env",
        });
        await createUser(api, "Upgraded env new user", envRole);
        return;
      }

      const stored = sut.db.get<{ id: string; value: string }>(
        sql`SELECT id, value FROM swarm_config WHERE scope = 'global' AND key = ${key}`,
      );
      expect(
        stored?.value === "admin",
        `upgraded install stores admin as configured default, got ${JSON.stringify(stored)}`,
      );
      const marker = sut.db.get<{ seededHash: string }>(
        sql`SELECT "seededHash" FROM seed_state WHERE kind = 'maintenance' AND key = 'rbac-default-role-v2'`,
      );
      expect(
        marker?.seededHash === "preserved-admin",
        `upgraded install marker: ${JSON.stringify(marker)}`,
      );
      await expectDefaultRole(api, {
        configured: "admin",
        effective: "admin",
        source: "config",
      });
      const keptAdmin = await createUser(api, "Upgraded new user stays admin", "admin");

      // Once the operator deletes the preserved config row, new users switch to requester.
      const adminKey = await mintToken(api, keptAdmin);
      expectStatus(
        await api("DELETE", `/api/config/${stored!.id}`, { apiKey: adminKey }),
        [200],
        "operator clears preserved admin default",
      );
      await expectDefaultRole(api, {
        configured: "requester",
        effective: "requester",
        source: "builtin",
      });
      await createUser(api, "Post-reset user gets requester", "requester");
    } finally {
      await sut.stop();
    }
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true });
  }
}

async function checkBootHealNeverGrantsAdminToExtraRoleless(ctx: ScenarioContext) {
  let fixture = await storedDefaultFixture("admin");
  const now = new Date().toISOString();
  const seed = `
    INSERT INTO users (id, name, status, "createdAt", "lastUpdatedAt") VALUES
      ('existing-admin', 'Existing Admin', 'active', '${now}', '${now}'),
      ('roleless-extra', 'Roleless Extra', 'active', '${now}', '${now}');
    INSERT INTO principal_roles ("principalType", "principalId", "roleId")
      VALUES ('user', 'existing-admin', 'rbac-role-admin')
      ON CONFLICT DO NOTHING;
    DELETE FROM principal_roles WHERE "principalType" = 'user'
      AND "principalId" = 'existing-admin' AND "roleId" <> 'rbac-role-admin';
    DELETE FROM principal_roles WHERE "principalType" = 'user'
      AND "principalId" = 'roleless-extra';
  `;
  const dir =
    ctx.db.engine === "postgres" ? await mkdtemp(join(tmpdir(), "rbac-boot-heal-noadmin-")) : null;
  try {
    const env: Record<string, string> = {};
    if (dir) {
      env.E2E_POSTGRES_SEED_SQL = join(dir, "roleless-noadmin.sql");
      await Bun.write(env.E2E_POSTGRES_SEED_SQL, seed);
    } else {
      ({ fixture } = editDbFixture(
        fixture,
        "boot-heal-no-admin",
        (db) => {
          for (const statement of seed
            .split(";")
            .map((part) => part.trim())
            .filter(Boolean)) {
            db.run(statement);
          }
        },
        { migrate: true },
      ));
    }
    const sut = await ctx.startFixtureSut(fixture, env);
    try {
      await expectRole(sut.api, "existing-admin", "admin");
      await expectRole(sut.api, "roleless-extra", "requester");
    } finally {
      await sut.stop();
    }
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true });
  }
}

export const rbacDefaultRole: Scenario = {
  name: "rbac-default-role",
  order: 608,
  async run(ctx) {
    const { api } = ctx;
    const createdAdmin = await api("POST", "/api/users", {
      body: { name: `Default admin ${ctx.nonce}`, status: "active" },
    });
    expectStatus(createdAdmin, [200], "create admin for default-role checks");
    const admin = userId(createdAdmin.json);
    expectStatus(
      await api("PUT", `/api/users/${admin}/roles`, { body: { roles: ["admin"] } }),
      [200],
      "ensure admin role for default-role checks",
    );
    const apiKey = await mintToken(api, admin);
    const body = { ...globalDefault, value: "viewer" };
    const lead = await registerLead(ctx, "rbac-default-role");
    try {
      expectStatus(await api("PUT", "/api/config", { body }), [403], "operator cannot set default");
      expectStatus(
        await api("PUT", "/api/config", { body, agentId: lead }),
        [403],
        "lead cannot set default",
      );
      await checkPageDenial(ctx, lead, apiKey);
    } finally {
      await retireAgent(ctx, lead);
    }

    for (const value of ["unknown-role", "auditor", "obs-lite-integration", "Viewer"]) {
      expectStatus(
        await api("PUT", "/api/config", { apiKey, body: { ...body, value } }),
        [400],
        `refuse default ${value}`,
      );
    }
    const saved = await api("PUT", "/api/config", { apiKey, body });
    expectStatus(saved, [200], "grant-all user sets viewer default");
    const configId = asString(asRecord(saved.json).id, "stored default id");
    const name = `default-${ctx.nonce}`;
    let customId: string | undefined;
    let holderId: string | undefined;
    try {
      const viewer = await createUser(api, `Viewer default ${ctx.nonce}`, "viewer");
      expectStatus(
        await api("PUT", "/api/config", { apiKey: await mintToken(api, viewer), body }),
        [403],
        "viewer cannot set default",
      );
      await checkApprovalDefault(ctx, apiKey);
      await checkChatSdkIdentity(ctx);
      const invite = await api("POST", "/api/invites", {
        body: { email: `default-invite-${ctx.nonce}@example.test`, role: "viewer" },
      });
      expectStatus(invite, [201], "invite with explicit viewer role");
      const invitee = userId(invite.json);
      await expectRole(api, invitee, "viewer");
      const events = await api("GET", `/api/users/${invitee}/events`);
      expectStatus(events, [200], "read invitee identity events");
      expect(
        asRecords(events.json, "events").some(
          ({ eventType, before, after }) =>
            eventType === "profile_changed" &&
            Bun.deepEquals(before, { rbacRoles: ["requester"] }) &&
            Bun.deepEquals(after, { rbacRoles: ["viewer"] }),
        ),
        "the invite assigns its explicit role directly from the requester trigger role",
      );
      const defaultInvite = await api("POST", "/api/invites", {
        body: { email: `default-invite-req-${ctx.nonce}@example.test` },
      });
      expectStatus(defaultInvite, [201], "invite without role defaults to requester");
      await expectRole(api, userId(defaultInvite.json), "requester");

      const role = await api("POST", "/api/rbac/roles", { body: { name } });
      expectStatus(role, [201], "create a custom role");
      customId = asString(asRecord(role.json).id, "custom role id");
      expectStatus(
        await api("PUT", "/api/config", { apiKey, body: { ...body, value: name } }),
        [200],
        "set a custom role as the default",
      );
      expectStatus(
        await api("DELETE", `/api/rbac/roles/${customId}`),
        [409],
        "cannot delete the configured default even before anyone holds it",
      );
      holderId = await createUser(api, `Custom default ${ctx.nonce}`, name);
    } finally {
      expectStatus(
        await api("DELETE", `/api/config/${configId}`, { apiKey }),
        [200],
        "reset default",
      );
      if (holderId) {
        expectStatus(
          await api("PUT", `/api/users/${holderId}/roles`, { body: { roles: ["viewer"] } }),
          [200],
          "release the custom role from its holder",
        );
      }
      if (customId) {
        expectStatus(
          await api("DELETE", `/api/rbac/roles/${customId}`),
          [200],
          "delete custom role",
        );
      }
    }
  },
};

// Every check below boots its own API, so none depends on another. Several scenarios, not one:
// a shard runs a scenario whole, and all eleven boots together were the slowest one by far.
function bootChecks(
  name: string,
  order: number,
  ...checks: ((ctx: ScenarioContext) => Promise<void>)[]
): Scenario {
  return {
    name: `rbac-default-role-${name}`,
    order,
    async run(ctx) {
      for (const check of checks) await check(ctx);
    },
  };
}

export const rbacDefaultRoleInstall = bootChecks(
  "install",
  611,
  checkFreshInstallDefault,
  checkUpgradedInstall,
  (ctx) => checkUpgradedInstall(ctx, "viewer"),
);
export const rbacDefaultRoleStored = bootChecks(
  "stored",
  614,
  checkRequesterCreationPaths,
  (ctx) => checkStoredDefault(ctx, "requester"),
  (ctx) => checkStoredDefault(ctx, "auditor"),
);
export const rbacDefaultRoleEnv = bootChecks("env", 619, checkEnvAndLockout, checkEnvDefaultDelete);
export const rbacDefaultRoleBootHeal = bootChecks(
  "boot-heal",
  622,
  checkProtectedDefault,
  checkBootHeal,
  checkBootHealNeverGrantsAdminToExtraRoleless,
);
