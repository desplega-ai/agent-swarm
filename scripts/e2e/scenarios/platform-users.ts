import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { sql } from "../db";
import { asRecord, asRecords, expect, expectStatus, pollUntil } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import { createAssignedTask, retireAgent } from "./core-helpers";
import {
  type ComposedUser,
  callTool,
  createUser,
  expectToolError,
  expectToolOk,
  registerAgent,
  userOf,
} from "./platform-helpers";

// Users, identities, the unmapped-identity queue, merge and the identity-event timeline.
// Existing scenarios (invites, connector-handoff) cover POST /api/users, invites and the
// connector exchange. This one covers everything else under /api/users.

async function getUser(ctx: ScenarioContext, id: string, query = ""): Promise<ComposedUser> {
  const response = await ctx.api("GET", `/api/users/${id}${query}`);
  expectStatus(response, [200], `get user ${id}`);
  return userOf(response.json);
}

function eventTypes(user: ComposedUser): string[] {
  return user.recentEvents.map((event) => event.eventType);
}

/** Seeds the two kv rows a channel integration writes when it meets an unknown sender. */
async function seedUnmapped(
  ctx: ScenarioContext,
  kind: string,
  externalId: string,
  count: number,
  lastSeenAt: string,
) {
  const namespace = `integration:unmapped:${kind}`;
  const key = encodeURIComponent(externalId);
  const meta = await ctx.api("PUT", `/api/kv/_/${namespace}/${key}:meta`, {
    body: {
      value: { lastSeenAt, sampleEventType: "message", sampleContext: { from: externalId } },
    },
  });
  expectStatus(meta, [200], `seed ${kind} ${externalId} meta`);
  const counter = await ctx.api("PUT", `/api/kv/_/${namespace}/${key}:count`, {
    body: { value: count, valueType: "integer" },
  });
  expectStatus(counter, [200], `seed ${kind} ${externalId} count`);
}

async function unmappedFor(ctx: ScenarioContext, kind: string) {
  const response = await ctx.api("GET", `/api/users/unmapped?kind=${kind}&limit=1000`);
  expectStatus(response, [200], `list unmapped ${kind}`);
  return asRecords(response.json, "unmapped");
}

export const platformUsersLifecycle: Scenario = {
  name: "platform-users-lifecycle",
  order: 600,
  async run(ctx) {
    expectStatus(await ctx.api("GET", "/api/users", { apiKey: null }), [401], "list users unauth");
    expectStatus(
      await ctx.api("GET", "/api/users/unmapped", { apiKey: null }),
      [401],
      "list unmapped unauth",
    );

    // ── create ───────────────────────────────────────────────────────────────
    const slackId = `UPLAT${ctx.nonce}A`;
    const githubId = `plat-gh-${ctx.nonce}`;
    const alice = await createUser(ctx, "alice", {
      email: `alice-${ctx.nonce}@example.com`,
      dailyBudgetUsd: 5,
      title: "Engineer",
      identities: [{ kind: "slack", externalId: slackId }],
    });
    expect(
      alice.title === "Engineer" && alice.role === alice.title,
      "create returns both title aliases",
    );
    expect(alice.status === "active", `a new user is active, got ${alice.status}`);
    expect(alice.email === `alice-${ctx.nonce}@example.com`, "create keeps the email");
    expect(alice.dailyBudgetUsd === 5, "create keeps the daily budget");
    expect(
      alice.identities.some((i) => i.kind === "slack" && i.externalId === slackId),
      "create links the initial identity",
    );
    expect(
      eventTypes(alice).includes("identity_added") && eventTypes(alice).includes("budget_changed"),
      `create records identity_added and budget_changed, got ${eventTypes(alice)}`,
    );
    const budget = ctx.db.get<{ daily_budget_usd: number }>(
      sql`SELECT daily_budget_usd FROM budgets WHERE scope = 'user' AND scope_id = ${alice.id}`,
    );
    expect(budget?.daily_budget_usd === 5, "the user budget is mirrored into the budgets table");

    const bob = await createUser(ctx, "bob", {
      email: `bob-${ctx.nonce}@example.com`,
      emailAliases: [`bob-alias-${ctx.nonce}@example.com`],
      role: "Legacy editor",
      identities: [{ kind: "github", externalId: githubId }],
    });
    expect(
      bob.title === "Legacy editor" && bob.role === bob.title,
      "create accepts the legacy role alias",
    );
    expectStatus(
      await ctx.api("POST", "/api/users", {
        body: { name: "Conflicting title", title: "editor", role: "viewer" },
      }),
      [400],
      "create rejects conflicting aliases",
    );
    expect(bob.emailAliases.length === 1, "create keeps the email aliases");

    expectStatus(
      await ctx.api("POST", "/api/users", { body: { name: "" } }),
      [400],
      "create with empty name",
    );
    expectStatus(
      await ctx.api("POST", "/api/users", { body: { name: "Bad Email", email: "not-an-email" } }),
      [400],
      "create with invalid email",
    );
    const duplicate = await ctx.api("POST", "/api/users", {
      body: { name: "Duplicate Email", email: `alice-${ctx.nonce}@example.com` },
    });
    expectStatus(duplicate, [409], "create with a duplicate email");
    expect(
      asRecord(duplicate.json).error === "user_exists" && !duplicate.text.includes("UNIQUE"),
      `a duplicate email answers user_exists without SQLite text, got ${duplicate.text.slice(0, 200)}`,
    );

    // ── list and get ─────────────────────────────────────────────────────────
    const listed = await ctx.api("GET", "/api/users");
    expectStatus(listed, [200], "list users");
    const users = asRecords(listed.json, "users");
    expect(
      users.some((u) => u.id === alice.id) && users.some((u) => u.id === bob.id),
      "list contains the new users",
    );
    const quiet = await ctx.api("GET", "/api/users?recentEvents=0");
    expectStatus(quiet, [200], "list users with recentEvents=0");
    const quietAlice = asRecords(quiet.json, "users").find((u) => u.id === alice.id);
    expect(
      quietAlice && Array.isArray(quietAlice.recentEvents) && quietAlice.recentEvents.length === 0,
      "recentEvents=0 returns no events",
    );
    expect(
      (await getUser(ctx, alice.id, "?recentEvents=0")).recentEvents.length === 0,
      "get with recentEvents=0 returns no events",
    );
    expectStatus(
      await ctx.api("GET", "/api/users?recentEvents=51"),
      [400],
      "list users recentEvents above the cap",
    );

    const fetched = await getUser(ctx, alice.id, "?recentEvents=1");
    expect(
      fetched.id === alice.id && fetched.recentEvents.length === 1,
      "get honours recentEvents",
    );
    expectStatus(await ctx.api("GET", "/api/users/no-such-user"), [404], "get unknown user");
    expectStatus(
      await ctx.api("GET", `/api/users/${alice.id}`, { apiKey: null }),
      [401],
      "get user unauth",
    );

    // ── update ───────────────────────────────────────────────────────────────
    expectStatus(
      await ctx.api("PATCH", `/api/users/${alice.id}`, { body: {} }),
      [400],
      "patch with no field",
    );
    expectStatus(
      await ctx.api("PATCH", `/api/users/${alice.id}`, { body: { email: "nope" } }),
      [400],
      "patch with invalid email",
    );
    expectStatus(
      await ctx.api("PATCH", "/api/users/no-such-user", { body: { name: "x" } }),
      [404],
      "patch unknown user",
    );

    const renamed = `Alice Renamed ${ctx.nonce}`;
    const patched = await ctx.api("PATCH", `/api/users/${alice.id}`, {
      body: {
        name: renamed,
        title: "Researcher",
        timezone: "Europe/Madrid",
        notes: "e2e notes",
        emailAliases: [`alice-alias-${ctx.nonce}@example.com`],
        dailyBudgetUsd: null,
        metadata: { team: "platform" },
      },
    });
    expectStatus(patched, [200], "patch profile");
    const afterPatch = userOf(patched.json);
    expect(
      afterPatch.name === renamed && afterPatch.timezone === "Europe/Madrid",
      "patch applies fields",
    );
    expect(
      afterPatch.title === "Researcher" && afterPatch.role === afterPatch.title,
      "patch returns both title aliases",
    );
    const titleEvent = afterPatch.recentEvents.find(
      (event) =>
        event.eventType === "profile_changed" && asRecord(event.after).role === "Researcher",
    );
    expect(titleEvent, "the identity-event response uses the role key");
    const storedEvent = ctx.db.get<{ data: string }>(
      sql`SELECT CAST("afterJson" AS TEXT) AS data FROM user_identity_events WHERE id = ${titleEvent.id}`,
    );
    expect(
      storedEvent && asRecord(JSON.parse(storedEvent.data)).role === "Researcher",
      "title patch keeps the stored identity-event key",
    );
    const legacyPatch = await ctx.api("PATCH", `/api/users/${alice.id}`, {
      body: { role: "Reviewer" },
    });
    expectStatus(legacyPatch, [200], "update with the legacy alias");
    expect(userOf(legacyPatch.json).title === "Reviewer", "the legacy patch updates title");
    expectStatus(
      await ctx.api("PATCH", `/api/users/${alice.id}`, {
        body: { title: "editor", role: "viewer" },
      }),
      [400],
      "patch rejects conflicting aliases",
    );
    const same = await ctx.api("PATCH", `/api/users/${alice.id}`, {
      body: { title: "Reviewer", role: "Reviewer" },
    });
    expectStatus(same, [200], "patch accepts matching aliases");
    expect(afterPatch.dailyBudgetUsd === null, "patch clears the budget with null");
    const types = (await getUser(ctx, alice.id, "?recentEvents=50")).recentEvents.map(
      (event) => event.eventType,
    );
    for (const expected of ["profile_changed", "budget_changed", "email_added"]) {
      expect(types.includes(expected), `patch records ${expected}, got ${types}`);
    }
    expect(
      ctx.db.get(
        sql`SELECT 1 AS one FROM budgets WHERE scope = 'user' AND scope_id = ${alice.id}`,
      ) === null,
      "clearing the budget removes the budgets row",
    );
    expect(
      ctx.db.get<{ name: string }>(sql`SELECT name FROM users WHERE id = ${alice.id}`)?.name ===
        renamed,
      "the rename is persisted",
    );

    const lead = await registerAgent(ctx, "title-mcp", { lead: true });
    const worker = await registerAgent(ctx, "title-poll");
    const connection = await ctx.connectMcp(lead);
    try {
      const mcp = expectToolOk(
        await callTool(connection, "manage-user", {
          action: "update",
          userId: alice.id,
          title: "Lead reviewer",
        }),
        "MCP title update",
      );
      const mcpUser = asRecord(mcp.data.user);
      expect(
        mcpUser.title === "Lead reviewer" && mcpUser.role === mcpUser.title,
        "MCP returns both title aliases",
      );
      const legacy = expectToolOk(
        await callTool(connection, "manage-user", {
          action: "update",
          userId: alice.id,
          role: "Operator",
        }),
        "MCP legacy update",
      );
      expect(
        asRecord(legacy.data.user).title === "Operator",
        "MCP legacy update changes the Title",
      );
      expectToolError(
        await callTool(connection, "manage-user", {
          action: "update",
          userId: alice.id,
          title: "viewer",
          role: "admin",
        }),
        "MCP conflicting aliases",
        "title and role must match",
      );
      const task = await createAssignedTask(ctx, worker, `Requester title ${ctx.nonce}`, {
        requestedByUserId: alice.id,
      });
      const claimed = await pollUntil(async () => {
        const polled = await ctx.api("GET", "/api/poll", { agentId: worker });
        expectStatus(polled, [200], "poll requester title");
        const trigger = asRecord(asRecord(polled.json).trigger ?? {});
        if (trigger.taskId !== task) return false;
        const requester = asRecord(trigger.requestedBy);
        expect(
          requester.title === "Operator" && requester.role === requester.title,
          "poll carries both title aliases",
        );
        return true;
      }, 15_000);
      expect(claimed, "worker claimed the title task");
      expectStatus(
        await ctx.api("POST", `/api/tasks/${task}/cancel`, { body: {} }),
        [200],
        "cancel the title task",
      );
    } finally {
      await connection.close();
      await retireAgent(ctx, worker);
      await retireAgent(ctx, lead);
    }

    // comms merges into metadata.comms without touching sibling keys; null removes it.
    const withComms = userOf(
      (await ctx.api("PATCH", `/api/users/${alice.id}`, { body: { comms: { tone: "formal" } } }))
        .json,
    );
    expect(
      JSON.stringify(withComms.metadata) ===
        JSON.stringify({ team: "platform", comms: { tone: "formal" } }),
      `comms merges into metadata, got ${JSON.stringify(withComms.metadata)}`,
    );
    const withoutComms = userOf(
      (await ctx.api("PATCH", `/api/users/${alice.id}`, { body: { comms: null } })).json,
    );
    expect(
      JSON.stringify(withoutComms.metadata) === JSON.stringify({ team: "platform" }),
      `comms null removes only comms, got ${JSON.stringify(withoutComms.metadata)}`,
    );

    // preferredChannel defaults to null when omitted, updates to any supported channel,
    // and clears back to null without coercing to "slack".
    expect(
      alice.preferredChannel === null,
      `omitted preferredChannel is null, got ${String(alice.preferredChannel)}`,
    );
    const withChannel = await ctx.api("PATCH", `/api/users/${alice.id}`, {
      body: { preferredChannel: "telegram" },
    });
    expectStatus(withChannel, [200], "set preferredChannel to telegram");
    expect(userOf(withChannel.json).preferredChannel === "telegram", "patch sets preferredChannel");
    const clearedChannel = await ctx.api("PATCH", `/api/users/${alice.id}`, {
      body: { preferredChannel: null },
    });
    expectStatus(clearedChannel, [200], "clear preferredChannel to null");
    expect(userOf(clearedChannel.json).preferredChannel === null, "patch clears preferredChannel");
    expect(
      (await getUser(ctx, alice.id, "?recentEvents=0")).preferredChannel === null,
      "get user keeps null preferredChannel",
    );
    const listedAfterChannel = await ctx.api("GET", "/api/users?recentEvents=0");
    expectStatus(listedAfterChannel, [200], "list users after clearing preferredChannel");
    expect(
      asRecords(listedAfterChannel.json, "users").find((u) => u.id === alice.id)
        ?.preferredChannel === null,
      "list users keeps null preferredChannel",
    );

    // avatar takes an agent's avatar shapes, records profile_changed, and null resets it.
    const avatar = { type: "agent-fs", path: `/users/${alice.id}/avatar-1.png` };
    const withAvatar = userOf(
      (await ctx.api("PATCH", `/api/users/${alice.id}`, { body: { avatar } })).json,
    );
    expect(
      JSON.stringify(withAvatar.avatar) === JSON.stringify(avatar),
      `patch stores the avatar, got ${JSON.stringify(withAvatar.avatar)}`,
    );
    expect(
      (await getUser(ctx, alice.id, "?recentEvents=50")).recentEvents.some(
        (event) =>
          event.eventType === "profile_changed" &&
          // afterJson is jsonb on Postgres (reorders keys): compare the parsed value
          // (approved by Daniel, 2026-11-21).
          Bun.deepEquals(event.after, { avatar }, true),
      ),
      "an avatar change records profile_changed",
    );
    expectStatus(
      await ctx.api("PATCH", `/api/users/${alice.id}`, {
        body: { avatar: { type: "url", url: "http://example.com/a.png" } },
      }),
      [400],
      "patch rejects a non-https avatar link",
    );
    const noAvatar = userOf(
      (await ctx.api("PATCH", `/api/users/${alice.id}`, { body: { avatar: null } })).json,
    );
    expect(
      noAvatar.avatar === null,
      `avatar null resets it, got ${JSON.stringify(noAvatar.avatar)}`,
    );

    // ── identities ───────────────────────────────────────────────────────────
    const extraId = `plat-extra-${ctx.nonce}`;
    const linked = await ctx.api("POST", `/api/users/${alice.id}/identities`, {
      body: { kind: "linear", externalId: extraId },
    });
    expectStatus(linked, [200], "link identity");
    const linkedList = asRecords(linked.json, "identities");
    expect(
      linkedList.some((i) => i.kind === "linear" && i.externalId === extraId),
      "link returns the updated identity list",
    );
    // Linking is not idempotent: the (kind, externalId) primary key collides even for the owner.
    // The collision answers 409 identity_taken, never the raw SQLite text.
    const relinked = await ctx.api("POST", `/api/users/${alice.id}/identities`, {
      body: { kind: "linear", externalId: extraId },
    });
    expectStatus(relinked, [409], "re-linking an identity the user already holds");
    expect(
      asRecord(relinked.json).error === "identity_taken" && !relinked.text.includes("UNIQUE"),
      `a re-link answers identity_taken without SQLite text, got ${relinked.text.slice(0, 200)}`,
    );
    // An identity belongs to one user: linking it to another user is a PK collision.
    const stolen = await ctx.api("POST", `/api/users/${bob.id}/identities`, {
      body: { kind: "linear", externalId: extraId },
    });
    expectStatus(stolen, [409], "link an identity owned by another user");
    expect(
      asRecord(stolen.json).error === "identity_taken" && !stolen.text.includes("UNIQUE"),
      `a cross-user link answers identity_taken without SQLite text, got ${stolen.text.slice(0, 200)}`,
    );
    expectStatus(
      await ctx.api("POST", `/api/users/${alice.id}/identities`, {
        body: { kind: "", externalId: "x" },
      }),
      [400],
      "link with empty kind",
    );
    expectStatus(
      await ctx.api("POST", "/api/users/no-such-user/identities", {
        body: { kind: "linear", externalId: "x" },
      }),
      [404],
      "link identity for unknown user",
    );

    // An externalId with reserved URL characters must round-trip through the path.
    const odd = `plat+odd:${ctx.nonce}@example.com`;
    expectStatus(
      await ctx.api("POST", `/api/users/${alice.id}/identities`, {
        body: { kind: "agentmail", externalId: odd },
      }),
      [200],
      "link an identity with reserved characters",
    );
    const removed = await ctx.api(
      "DELETE",
      `/api/users/${alice.id}/identities/agentmail/${encodeURIComponent(odd)}`,
    );
    expectStatus(removed, [200], "unlink an identity with reserved characters");
    expect(
      !asRecords(removed.json, "identities").some((i) => i.externalId === odd),
      "unlink removes the identity",
    );
    const unlinked = await ctx.api("DELETE", `/api/users/${alice.id}/identities/linear/${extraId}`);
    expectStatus(unlinked, [200], "unlink identity");
    expect(
      !asRecords(unlinked.json, "identities").some((i) => i.externalId === extraId),
      "unlink returns the remaining identities",
    );
    expectStatus(
      await ctx.api("DELETE", `/api/users/${alice.id}/identities/linear/${extraId}`),
      [200],
      "unlinking an absent identity is a no-op",
    );
    expectStatus(
      await ctx.api("DELETE", `/api/users/no-such-user/identities/linear/${extraId}`),
      [404],
      "unlink for unknown user",
    );
    const identityRows = ctx.db.query<{ externalId: string }>(
      sql`SELECT "externalId" FROM user_external_ids WHERE "userId" = ${alice.id}`,
    );
    expect(
      identityRows.length === 1 && identityRows[0]?.externalId === slackId,
      "only the initial identity remains in user_external_ids",
    );

    // ── unmapped identities ──────────────────────────────────────────────────
    const unmappedA = `UPLATUNM${ctx.nonce}A`;
    const unmappedB = `UPLATUNM${ctx.nonce}B`;
    // The kv key alphabet has no "@" or "+", so use ":" and "." to exercise path decoding.
    const unmappedC = `plat:unm.${ctx.nonce}`;
    await seedUnmapped(ctx, "slack", unmappedA, 7, "2026-10-30T10:00:00.000Z");
    await seedUnmapped(ctx, "slack", unmappedB, 2, "2026-10-30T11:00:00.000Z");
    await seedUnmapped(ctx, "linear", unmappedC, 1, "2026-10-30T12:00:00.000Z");

    const slackRows = await unmappedFor(ctx, "slack");
    const rowA = slackRows.find((r) => r.externalId === unmappedA);
    const rowB = slackRows.find((r) => r.externalId === unmappedB);
    expect(rowA && rowB, "the seeded unmapped identities are listed");
    expect(
      rowA.count === 7 &&
        rowA.kind === "slack" &&
        rowA.lastSeenAt === "2026-10-30T10:00:00.000Z" &&
        rowA.sampleEventType === "message",
      `unmapped row carries count, lastSeenAt and sampleEventType: ${JSON.stringify(rowA)}`,
    );
    expect(
      slackRows.indexOf(rowA) < slackRows.indexOf(rowB),
      "unmapped rows sort by count descending",
    );
    expect(
      (await unmappedFor(ctx, "linear")).every((r) => r.kind === "linear"),
      "the kind filter narrows the queue",
    );
    const limited = await ctx.api("GET", "/api/users/unmapped?limit=1");
    expect(asRecords(limited.json, "unmapped").length === 1, "limit caps the queue");
    expectStatus(
      await ctx.api("GET", "/api/users/unmapped?limit=0"),
      [400],
      "unmapped limit below 1",
    );

    // Resolve by linking to an existing user.
    const resolved = await ctx.api(
      "POST",
      `/api/users/unmapped/slack/${encodeURIComponent(unmappedA)}/resolve`,
      { body: { userId: bob.id } },
    );
    expectStatus(resolved, [200], "resolve unmapped to an existing user");
    const resolvedUser = userOf(resolved.json);
    expect(
      resolvedUser.id === bob.id &&
        resolvedUser.identities.some((i) => i.kind === "slack" && i.externalId === unmappedA),
      "resolve links the identity to the chosen user",
    );
    expect(
      !(await unmappedFor(ctx, "slack")).some((r) => r.externalId === unmappedA),
      "a resolved identity leaves the queue",
    );
    expectStatus(
      await ctx.api("GET", `/api/kv/_/integration:unmapped:slack/${unmappedA}:meta`),
      [404],
      "resolve deletes the meta kv row",
    );

    // Resolve by creating a new user; the externalId needs URL encoding.
    const created = await ctx.api(
      "POST",
      `/api/users/unmapped/linear/${encodeURIComponent(unmappedC)}/resolve`,
      {
        body: { name: `Resolved Linear ${ctx.nonce}`, email: `resolved-${ctx.nonce}@example.com` },
      },
    );
    expectStatus(created, [200], "resolve unmapped into a new user");
    const createdUser = userOf(created.json);
    expect(
      createdUser.id !== bob.id &&
        createdUser.identities.some((i) => i.kind === "linear" && i.externalId === unmappedC),
      "resolve can create a user for the identity",
    );
    expectStatus(
      await ctx.api("POST", `/api/users/unmapped/slack/${unmappedB}/resolve`, {
        body: { userId: "no-such-user" },
      }),
      [404],
      "resolve to an unknown user",
    );
    expectStatus(
      await ctx.api("POST", `/api/users/unmapped/slack/${unmappedB}/resolve`, { body: {} }),
      [400],
      "resolve without a target",
    );
    expect(
      (await unmappedFor(ctx, "slack")).some((r) => r.externalId === unmappedB),
      "a failed resolve leaves the identity in the queue",
    );
    // Leave nothing behind for the next scenario that reads the queue.
    expectStatus(
      await ctx.api("POST", `/api/users/unmapped/slack/${unmappedB}/resolve`, {
        body: { userId: alice.id },
      }),
      [200],
      "resolve the second unmapped identity",
    );

    // ── dismiss and undo (platform-webhooks covers the [bot] filter: kv keys reject "[") ──
    const dismissA = `plat-dis-${ctx.nonce}`;
    const dismissB = `plat-dis2-${ctx.nonce}`;
    await seedUnmapped(ctx, "github", dismissA, 4, "2026-10-30T11:00:00.000Z");
    await seedUnmapped(ctx, "github", dismissB, 1, "2026-10-30T12:00:00.000Z");
    const githubIds = async (query = "") => {
      const response = await ctx.api("GET", `/api/users/unmapped?kind=github&limit=1000${query}`);
      expectStatus(response, [200], `list unmapped github ${query}`);
      return asRecords(response.json, "unmapped").map((r) => String(r.externalId));
    };
    expect((await githubIds()).includes(dismissA), "the seeded login is in the queue");

    const dismiss = (path: string, ids: string[]) =>
      ctx.api("POST", `/api/users/unmapped/${path}`, {
        body: { identities: ids.map((externalId) => ({ kind: "github", externalId })) },
      });
    expectStatus(
      await ctx.api("POST", "/api/users/unmapped/dismiss", { body: { identities: [] } }),
      [400],
      "dismiss with no identities",
    );
    const dismissed = await dismiss("dismiss", [dismissA, dismissB]);
    expectStatus(dismissed, [200], "bulk dismiss");
    expect(asRecord(dismissed.json).dismissed === 2, `dismiss counts both, got ${dismissed.text}`);
    const afterDismiss = await githubIds();
    expect(
      !afterDismiss.includes(dismissA) && !afterDismiss.includes(dismissB),
      "dismissed identities leave the queue",
    );
    const dismissedView = await ctx.api(
      "GET",
      "/api/users/unmapped?kind=github&dismissed=true&limit=1000",
    );
    const savedA = asRecords(dismissedView.json, "unmapped").find((r) => r.externalId === dismissA);
    expect(
      savedA?.count === 4 && typeof savedA.dismissedAt === "string",
      `the dismissed view keeps the count and the dismiss time: ${JSON.stringify(savedA)}`,
    );
    expect(
      ctx.db.get(
        sql`SELECT 1 AS one FROM user_external_ids WHERE kind = 'github' AND "externalId" = ${dismissA}`,
      ) === null,
      "dismiss links the identity to no user",
    );

    // A repeat dismiss (a stale tab, a second admin) keeps the first snapshot.
    expectStatus(await dismiss("dismiss", [dismissA]), [200], "repeat dismiss");
    const dismissedRows = async () =>
      asRecords(
        (await ctx.api("GET", "/api/users/unmapped?kind=github&dismissed=true&limit=1000")).json,
        "unmapped",
      );
    const repeatA = (await dismissedRows()).find((r) => r.externalId === dismissA);
    expect(
      repeatA?.count === 4 && repeatA.dismissedAt === savedA?.dismissedAt,
      `a repeat dismiss keeps the original snapshot: ${JSON.stringify(repeatA)}`,
    );

    const restored = await dismiss("restore", [dismissA]);
    expectStatus(restored, [200], "undo a dismissal");
    expect(asRecord(restored.json).restored === 1, `undo restores one, got ${restored.text}`);
    expect((await githubIds()).includes(dismissA), "undo returns the identity to the queue");
    const restoredA = (await ctx.api("GET", "/api/users/unmapped?kind=github&limit=1000"))
      .json as Record<string, unknown>;
    expect(
      asRecords(restoredA, "unmapped").find((r) => r.externalId === dismissA)?.count === 4,
      "undo after a repeat dismiss brings back the original count",
    );

    // Duplicate bulk entries and two admins dismissing one row at once.
    const dupe = `plat-dis3-${ctx.nonce}`;
    const raced = `plat-dis4-${ctx.nonce}`;
    await seedUnmapped(ctx, "github", dupe, 3, "2026-10-30T13:00:00.000Z");
    await seedUnmapped(ctx, "github", raced, 5, "2026-10-30T14:00:00.000Z");
    const dupeRes = await dismiss("dismiss", [dupe, dupe]);
    expectStatus(dupeRes, [200], "bulk dismiss with a duplicate entry");
    expect(asRecord(dupeRes.json).dismissed === 1, `duplicates count once, got ${dupeRes.text}`);
    const racedRes = await Promise.all([dismiss("dismiss", [raced]), dismiss("dismiss", [raced])]);
    for (const r of racedRes) expectStatus(r, [200], "concurrent dismiss");
    const counts = new Map(
      (await dismissedRows()).map((r) => [String(r.externalId), r.count] as const),
    );
    expect(
      counts.get(dupe) === 3 && counts.get(raced) === 5,
      `duplicate and concurrent dismisses keep the snapshot: ${JSON.stringify([...counts])}`,
    );
    const undoBoth = await dismiss("restore", [dupe, raced, dupe]);
    expect(asRecord(undoBoth.json).restored === 2, `undo restores both, got ${undoBoth.text}`);
    const back = new Map(
      asRecords(
        (await ctx.api("GET", "/api/users/unmapped?kind=github&limit=1000")).json,
        "unmapped",
      ).map((r) => [String(r.externalId), r.count] as const),
    );
    expect(
      back.get(dupe) === 3 && back.get(raced) === 5,
      `undo returns both with their counts: ${JSON.stringify([back.get(dupe), back.get(raced)])}`,
    );
    expect(
      !asRecords(
        (await ctx.api("GET", "/api/users/unmapped?kind=github&dismissed=true&limit=1000")).json,
        "unmapped",
      ).some((r) => r.externalId === dismissA),
      "undo takes the identity off the dismissed view",
    );
    const again = await dismiss("restore", [dismissA]);
    expect(asRecord(again.json).restored === 0, "undo of a live identity restores nothing");
    // Leave nothing behind for the next scenario that reads the queue.
    expectStatus(await dismiss("restore", [dismissB]), [200], "undo the second dismissal");
    for (const id of [dismissA, dismissB, dupe, raced]) {
      const key = encodeURIComponent(id);
      await ctx.api("DELETE", `/api/kv/_/integration:unmapped:github/${key}:meta`);
      await ctx.api("DELETE", `/api/kv/_/integration:unmapped:github/${key}:count`);
    }

    // ── merge ────────────────────────────────────────────────────────────────
    expectStatus(
      await ctx.api("POST", `/api/users/${alice.id}/merge`, { body: { sourceUserId: alice.id } }),
      [400],
      "merge a user into itself",
    );
    expectStatus(
      await ctx.api("POST", `/api/users/${alice.id}/merge`, {
        body: { sourceUserId: "no-such-user" },
      }),
      [404],
      "merge from an unknown source",
    );
    expectStatus(
      await ctx.api("POST", "/api/users/no-such-user/merge", { body: { sourceUserId: bob.id } }),
      [404],
      "merge into an unknown target",
    );
    // A suspended source is never "the last active admin", so the merge is deterministic.
    expectStatus(
      await ctx.api("PATCH", `/api/users/${bob.id}`, { body: { status: "suspended" } }),
      [200],
      "suspend the merge source",
    );
    const bobBefore = await getUser(ctx, bob.id);
    const merged = await ctx.api("POST", `/api/users/${alice.id}/merge`, {
      body: { sourceUserId: bob.id },
    });
    expectStatus(merged, [202], "merge users queues a job");
    const job = asRecord(asRecord(merged.json).job);
    expect(job.sourceUserId === bob.id, "the job names the source");
    expect(job.targetUserId === alice.id, "the job names the target");
    expect(
      ["pending", "running", "done"].includes(String(job.status)),
      `a fresh job is pending, running or done, got ${String(job.status)}`,
    );
    // While the job runs, the source still exists, marked for the target, and
    // the merge cannot be repeated.
    const bobPending = await ctx.api("GET", `/api/users/${bob.id}`);
    if (bobPending.status === 200) {
      expect(
        userOf(bobPending.json).mergedIntoUserId === alice.id,
        "the pending source is marked with the target",
      );
    }
    expectStatus(
      await ctx.api("GET", "/api/users/merge-jobs/no-such-job"),
      [404],
      "unknown merge job",
    );
    const jobList = await ctx.api("GET", "/api/users/merge-jobs?limit=10");
    expectStatus(jobList, [200], "list merge jobs");
    expect(
      asRecords(jobList.json, "jobs").some((j) => j.id === job.id),
      "the list includes the queued job",
    );
    // The rewrite runs in batches off the request; poll until it is done.
    let finished = job;
    for (let attempt = 0; attempt < 100 && finished.status !== "done"; attempt++) {
      expect(finished.status !== "failed", `merge job failed: ${String(finished.error)}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
      const polled = await ctx.api("GET", `/api/users/merge-jobs/${job.id}`);
      expectStatus(polled, [200], "poll the merge job");
      finished = asRecord(asRecord(polled.json).job);
    }
    expect(finished.status === "done", `merge job finished, got ${String(finished.status)}`);
    expect(finished.phase === "delete-user", "the done job ends on the delete-user phase");
    expect(
      asRecord(finished.progress)["delete-user"] === 1,
      "the job counts the deleted source row",
    );
    const mergedUser = await getUser(ctx, alice.id);
    for (const identity of bobBefore.identities) {
      expect(
        mergedUser.identities.some(
          (i) => i.kind === identity.kind && i.externalId === identity.externalId,
        ),
        `merge moves identity ${identity.kind}:${identity.externalId}`,
      );
    }
    const aliasList = (mergedUser.emailAliases ?? []).map((a) => a.toLowerCase());
    for (const moved of [bob.email, ...bob.emailAliases]) {
      expect(aliasList.includes(String(moved).toLowerCase()), `merge keeps ${moved} as an alias`);
    }
    expect(eventTypes(mergedUser).includes("manual_merge"), "merge records manual_merge");
    const mergeEvent = ctx.db.get<{ beforeJson: string; afterJson: string }>(sql`
      SELECT "beforeJson", "afterJson" FROM user_identity_events
      WHERE "userId" = ${alice.id} AND "eventType" = 'manual_merge'`);
    expect(mergeEvent, "manual merge snapshots exist");
    for (const snapshot of [mergeEvent.beforeJson, mergeEvent.afterJson]) {
      const stored = asRecord(typeof snapshot === "string" ? JSON.parse(snapshot) : snapshot);
      expect("role" in stored && !("title" in stored), "merge snapshots store only the role key");
    }
    expectStatus(await ctx.api("GET", `/api/users/${bob.id}`), [404], "the merge source is gone");
    expect(
      ctx.db.get(sql`SELECT 1 AS one FROM users WHERE id = ${bob.id}`) === null,
      "the merge source row is deleted",
    );

    // ── events ───────────────────────────────────────────────────────────────
    const events = await ctx.api("GET", `/api/users/${alice.id}/events`);
    expectStatus(events, [200], "list events");
    const all = asRecords(events.json, "events");
    expect(all.length >= 6, `alice has an event history, got ${all.length}`);
    const stamps = all.map((e) => String(e.createdAt));
    expect([...stamps].sort().reverse().join() === stamps.join(), "events are newest first");
    expect(
      all.every((e) => String(e.actor).startsWith("operator:")),
      "operator calls are attributed to an operator actor",
    );
    const page = await ctx.api("GET", `/api/users/${alice.id}/events?limit=2`);
    expect(asRecords(page.json, "events").length === 2, "limit caps the events");
    const second = asRecords(page.json, "events")[1];
    const older = await ctx.api(
      "GET",
      `/api/users/${alice.id}/events?before=${encodeURIComponent(String(second?.createdAt))}`,
    );
    expectStatus(older, [200], "events before a cursor");
    expect(
      asRecords(older.json, "events").every((e) => String(e.createdAt) < String(second?.createdAt)),
      "before returns only older events",
    );
    expectStatus(
      await ctx.api("GET", "/api/users/no-such-user/events"),
      [404],
      "events unknown user",
    );
    expectStatus(
      await ctx.api("GET", `/api/users/${alice.id}/events?limit=0`),
      [400],
      "events limit below 1",
    );
    expectStatus(
      await ctx.api("GET", `/api/users/${alice.id}/events`, { apiKey: null }),
      [401],
      "events unauth",
    );
  },
};

export const platformUsersAccess: Scenario = {
  name: "platform-users-access",
  order: 605,
  async run(ctx) {
    // ── whoami: operator key ─────────────────────────────────────────────────
    const operator = await ctx.api("GET", "/api/whoami");
    expectStatus(operator, [200], "whoami with the operator key");
    const operatorBody = asRecord(operator.json);
    expect(
      operatorBody.kind === "operator" && operatorBody.user === null,
      "operator key is kind operator",
    );
    expect(asRecord(operatorBody.grants).grantsAll === true, "operator grants everything");
    const operatorSections = asRecord(operatorBody.grants).sections;
    expect(
      Array.isArray(operatorSections) && operatorSections.includes("roles"),
      "operator sees the Roles page",
    );
    expectStatus(await ctx.api("GET", "/api/whoami", { apiKey: null }), [401], "whoami unauth");
    expectStatus(
      await ctx.api("GET", "/api/whoami", { apiKey: "aswt_not-a-real-token" }),
      [401],
      "whoami with an unknown token",
    );

    // ── mint, use, revoke an MCP token ───────────────────────────────────────
    const user = await createUser(ctx, "token-user");
    expectStatus(
      await ctx.api("PUT", `/api/users/${user.id}/roles`, { body: { roles: ["admin"] } }),
      [200],
      "ensure token-user holds admin",
    );
    expectStatus(
      await ctx.api("POST", `/api/users/${user.id}/mcp-tokens`, { apiKey: null, body: {} }),
      [401],
      "mint unauth",
    );
    expectStatus(
      await ctx.api("POST", "/api/users/no-such-user/mcp-tokens", { body: {} }),
      [404],
      "mint for unknown user",
    );
    const minted = await ctx.api("POST", `/api/users/${user.id}/mcp-tokens`, {
      body: { label: `e2e ${ctx.nonce}` },
    });
    expectStatus(minted, [200], "mint token");
    const mintedBody = asRecord(minted.json);
    const plaintext = String(mintedBody.plaintext);
    expect(plaintext.startsWith("aswt_"), "the plaintext token starts with aswt_");
    const summary = asRecord(mintedBody.token);
    expect(
      summary.label === `e2e ${ctx.nonce}` &&
        summary.tokenPreview === plaintext.slice(-4) &&
        summary.revokedAt === null,
      "the token summary carries label, a 4-char preview and no revocation",
    );
    expect(
      !JSON.stringify(await getUser(ctx, user.id)).includes(plaintext),
      "reads never expose the plaintext",
    );
    const stored = ctx.db.get<{ tokenHash: string }>(
      sql`SELECT "tokenHash" FROM user_tokens WHERE id = ${String(summary.id)}`,
    );
    expect(stored && stored.tokenHash !== plaintext, "only a hash of the token is stored");

    const whoami = await ctx.api("GET", "/api/whoami", { apiKey: plaintext });
    expectStatus(whoami, [200], "whoami with the user token");
    const principal = asRecord(whoami.json);
    expect(
      principal.kind === "user" && asRecord(principal.user).id === user.id,
      "the user token resolves to its user",
    );
    expect(asRecord(principal.grants).grantsAll === true, "an admin user grants everything");
    expect(
      Bun.deepEquals(asRecord(principal.grants).sections, operatorSections),
      "a grant-all user sees the same pages as the operator",
    );
    expect(
      (await getUser(ctx, user.id)).tokens.find((t) => t.id === String(summary.id))?.lastUsedAt,
      "using the token stamps lastUsedAt",
    );

    const client = new Client({ name: "agent-swarm-e2e-platform", version: "1.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${ctx.baseUrl}/mcp-user`), {
        requestInit: { headers: { Authorization: `Bearer ${plaintext}` } },
      }),
    );
    try {
      expect((await client.listTools()).tools.length > 0, "/mcp-user lists tools for the token");
    } finally {
      await client.close();
    }

    // Revoke: wrong user and unknown token are 404, the right call flips revokedAt.
    const other = await createUser(ctx, "token-other");
    expectStatus(
      await ctx.api("DELETE", `/api/users/${other.id}/mcp-tokens/${String(summary.id)}`),
      [404],
      "revoke a token through another user",
    );
    expectStatus(
      await ctx.api("DELETE", `/api/users/${user.id}/mcp-tokens/no-such-token`),
      [404],
      "revoke an unknown token",
    );
    expectStatus(
      await ctx.api("DELETE", `/api/users/no-such-user/mcp-tokens/${String(summary.id)}`),
      [404],
      "revoke for an unknown user",
    );
    expectStatus(
      await ctx.api("DELETE", `/api/users/${user.id}/mcp-tokens/${String(summary.id)}`, {
        apiKey: null,
      }),
      [401],
      "revoke unauth",
    );
    const revoked = await ctx.api(
      "DELETE",
      `/api/users/${user.id}/mcp-tokens/${String(summary.id)}`,
    );
    expectStatus(revoked, [200], "revoke token");
    expect(
      userOf(revoked.json).tokens.find((t) => t.id === String(summary.id))?.revokedAt,
      "revoke stamps revokedAt",
    );
    expectStatus(
      await ctx.api("GET", "/api/whoami", { apiKey: plaintext }),
      [401],
      "a revoked token no longer authenticates",
    );
    const rejected = new Client({ name: "agent-swarm-e2e-platform-revoked", version: "1.0.0" });
    let connectError: unknown;
    try {
      await rejected.connect(
        new StreamableHTTPClientTransport(new URL(`${ctx.baseUrl}/mcp-user`), {
          requestInit: { headers: { Authorization: `Bearer ${plaintext}` } },
        }),
      );
    } catch (error) {
      connectError = error;
    } finally {
      await rejected.close().catch(() => {});
    }
    expect(connectError, "/mcp-user rejects a revoked token");
    const finalTypes = eventTypes(await getUser(ctx, user.id));
    expect(
      finalTypes.includes("token_minted") && finalTypes.includes("token_revoked"),
      `the timeline records mint and revoke, got ${finalTypes}`,
    );

    // ── RBAC roles ───────────────────────────────────────────────────────────
    expectStatus(await ctx.api("GET", "/api/rbac/roles", { apiKey: null }), [401], "roles unauth");
    const catalog = await ctx.api("GET", "/api/rbac/roles");
    expectStatus(catalog, [200], "list roles");
    const roles = asRecords(catalog.json, "roles");
    for (const name of ["admin", "requester", "viewer"]) {
      const role = roles.find((r) => r.name === name);
      expect(
        role && role.isBuiltin === true && role.primary === true,
        `built-in role ${name} exists`,
      );
    }
    const admin = roles.find((r) => r.name === "admin");
    const viewer = roles.find((r) => r.name === "viewer");
    const requester = roles.find((r) => r.name === "requester");
    expect(
      admin?.grantsAll === true && viewer?.grantsAll === false,
      "only admin grants everything",
    );
    expect(
      Array.isArray(requester?.verbs) && (requester.verbs as string[]).includes("task.create.own"),
      "requester lists its verbs",
    );

    const held = await ctx.api("GET", `/api/users/${other.id}/roles`);
    expectStatus(held, [200], "get roles");
    expect(
      asRecords(held.json, "roles")
        .map((r) => r.name)
        .join() === "requester",
      "a new user holds the default requester role",
    );
    expectStatus(
      await ctx.api("GET", "/api/users/no-such-user/roles"),
      [404],
      "roles unknown user",
    );
    expectStatus(
      await ctx.api("GET", `/api/users/${other.id}/roles`, { apiKey: null }),
      [401],
      "roles unauth for a user",
    );

    const demoted = await ctx.api("PUT", `/api/users/${other.id}/roles`, {
      body: { roles: ["viewer"] },
    });
    expectStatus(demoted, [200], "set roles to viewer");
    expect(
      asRecords(demoted.json, "roles")
        .map((r) => r.name)
        .join() === "viewer",
      "set roles replaces the role set",
    );
    const roleRows = ctx.db.query<{ name: string }>(
      sql`SELECT r.name FROM principal_roles pr JOIN roles r ON r.id = pr."roleId"
       WHERE pr."principalType" = 'user' AND pr."principalId" = ${other.id}`,
    );
    expect(roleRows.map((r) => r.name).join() === "viewer", "the role change is persisted");
    const directory = await ctx.api("GET", "/api/users");
    expectStatus(directory, [200], "list users with RBAC role names");
    const directoryUser = asRecords(directory.json, "users").find((row) => row.id === other.id);
    expect(
      Bun.deepEquals(directoryUser?.roles, ["viewer"]),
      "directory row lists the user's RBAC roles",
    );
    expect(
      (await getUser(ctx, other.id)).recentEvents.some(
        (e) =>
          e.eventType === "profile_changed" &&
          Bun.deepEquals(e.before, { rbacRoles: ["requester"] }, true) &&
          Bun.deepEquals(e.after, { rbacRoles: ["viewer"] }, true),
      ),
      "the role change is on the identity timeline",
    );
    expectStatus(
      await ctx.api("PUT", `/api/users/${other.id}/roles`, { body: { roles: [] } }),
      [400],
      "set an empty role list",
    );
    expectStatus(
      await ctx.api("PUT", `/api/users/${other.id}/roles`, {
        body: { roles: ["admin", "viewer"] },
      }),
      [400],
      "set two primary roles",
    );
    expectStatus(
      await ctx.api("PUT", `/api/users/${other.id}/roles`, {
        body: { roles: ["viewer", "no-such-role"] },
      }),
      [400],
      "set an unknown role",
    );
    expectStatus(
      await ctx.api("PUT", `/api/users/${other.id}/roles`, {
        body: { roles: ["viewer"], extra: 1 },
      }),
      [400],
      "set roles with an unknown body key",
    );
    expectStatus(
      await ctx.api("PUT", "/api/users/no-such-user/roles", { body: { roles: ["viewer"] } }),
      [404],
      "set roles for an unknown user",
    );
    // Agents never change human roles, even with the shared key.
    const agentRes = await ctx.api("POST", "/api/agents", {
      body: { name: `platform-roles-${ctx.nonce}`, role: "worker", status: "online" },
    });
    expectStatus(agentRes, [201], "register role-probe agent");
    expectStatus(
      await ctx.api("PUT", `/api/users/${other.id}/roles`, {
        agentId: String(asRecord(agentRes.json).id),
        body: { roles: ["requester"] },
      }),
      [403],
      "an agent cannot set human roles",
    );
    expectStatus(
      await ctx.api("PUT", `/api/users/${other.id}/roles`, { body: { roles: ["admin"] } }),
      [200],
      "restore the admin role",
    );

    // ── invite leftovers: GET /invite/{code} and re-invite ───────────────────
    const email = `platform-invite-${ctx.nonce}@example.com`;
    expectStatus(
      await ctx.api("POST", "/api/invites", { body: { email: "not-an-email" } }),
      [400],
      "invite with an invalid email",
    );
    const invited = await ctx.api("POST", "/api/invites", { body: { email, role: "viewer" } });
    expectStatus(invited, [201], "invite as viewer");
    const invite = asRecord(invited.json);
    const invitedUser = userOf(invited.json);
    expect(invitedUser.status === "invited", "an invited user is in status invited");
    expect(
      ctx.db
        .query<{ name: string }>(
          sql`SELECT r.name FROM principal_roles pr JOIN roles r ON r.id = pr."roleId"
           WHERE pr."principalType" = 'user' AND pr."principalId" = ${invitedUser.id}`,
        )
        .map((r) => r.name)
        .join() === "viewer",
      "the invite assigns the requested role",
    );
    const code = new URL(String(invite.inviteUrl)).pathname.split("/").pop() ?? "";

    const opened = await ctx.api("GET", `/invite/${code}`, { apiKey: null, redirect: "manual" });
    expectStatus(opened, [302], "open the invite link");
    const location = new URL(opened.headers.get("location") ?? "http://invalid");
    expect(
      location.pathname === "/join" && location.hash === `#code=${code}`,
      "the link redirects to /join with the code",
    );
    expect(opened.headers.get("cache-control") === "no-store", "the redirect is not cacheable");
    expect(
      opened.headers.get("referrer-policy") === "no-referrer",
      "the redirect hides the referrer",
    );
    expectStatus(
      await ctx.api("GET", "/invite/short", { apiKey: null, redirect: "manual" }),
      [404],
      "open a malformed invite code",
    );

    // Re-inviting an invited user replaces the link and the role; the old code dies.
    const reinvited = await ctx.api("POST", "/api/invites", { body: { email, role: "requester" } });
    expectStatus(reinvited, [201], "re-invite");
    expect(userOf(reinvited.json).id === invitedUser.id, "a re-invite reuses the invited user");
    const newCode =
      new URL(String(asRecord(reinvited.json).inviteUrl)).pathname.split("/").pop() ?? "";
    expect(newCode !== code, "a re-invite mints a new code");
    expectStatus(
      await ctx.api("POST", "/api/invites/exchange", { apiKey: null, body: { code } }),
      [404],
      "the replaced code no longer exchanges",
    );
    const exchanged = await ctx.api("POST", "/api/invites/exchange", {
      apiKey: null,
      body: { code: newCode },
    });
    expectStatus(exchanged, [200], "the new code exchanges");
    expect(
      asRecord(exchanged.json).userId === invitedUser.id,
      "the exchange returns the invited user",
    );

    // ── delete (batched background job) ──────────────────────────────────────
    expectStatus(
      await ctx.api("DELETE", `/api/users/${other.id}`, { apiKey: null }),
      [401],
      "delete user unauth",
    );
    expectStatus(await ctx.api("DELETE", "/api/users/no-such-user"), [404], "delete unknown user");

    const delAdmin = await createUser(ctx, "del-admin", {
      email: `del-admin-${ctx.nonce}@example.com`,
    });
    expectStatus(
      await ctx.api("PUT", `/api/users/${delAdmin.id}/roles`, { body: { roles: ["admin"] } }),
      [200],
      "promote del-admin",
    );
    const delAdminMint = await ctx.api("POST", `/api/users/${delAdmin.id}/mcp-tokens`, {
      body: { label: "del-admin-token" },
    });
    expectStatus(delAdminMint, [200], "mint del-admin token");
    const delAdminToken = String(asRecord(delAdminMint.json).plaintext);

    const delRequester = await createUser(ctx, "del-requester", {
      email: `del-req-${ctx.nonce}@example.com`,
    });
    const delReqMint = await ctx.api("POST", `/api/users/${delRequester.id}/mcp-tokens`, {
      body: { label: "del-req-token" },
    });
    expectStatus(delReqMint, [200], "mint del-requester token");
    const delReqToken = String(asRecord(delReqMint.json).plaintext);

    const delAuditor = await createUser(ctx, "del-auditor", {
      email: `del-aud-${ctx.nonce}@example.com`,
    });
    expectStatus(
      await ctx.api("PUT", `/api/users/${delAuditor.id}/roles`, {
        body: { roles: ["requester", "auditor"] },
      }),
      [200],
      "grant auditor extra role to del-auditor",
    );

    const delVictimEmail = `del-victim-${ctx.nonce}@example.com`;
    const delVictimSlack = `UDEL${ctx.nonce}`;
    const delVictim = await createUser(ctx, "del-victim", {
      email: delVictimEmail,
      dailyBudgetUsd: 15,
      identities: [{ kind: "slack", externalId: delVictimSlack }],
    });
    const delVictimMint = await ctx.api("POST", `/api/users/${delVictim.id}/mcp-tokens`, {
      body: { label: "del-victim-token" },
    });
    expectStatus(delVictimMint, [200], "mint del-victim token");
    const delVictimToken = String(asRecord(delVictimMint.json).plaintext);
    expectStatus(
      await ctx.api("GET", "/api/whoami", { apiKey: delVictimToken }),
      [200],
      "del-victim token works before delete",
    );

    // Seed a private session owned by delVictim AND a named share for delVictim
    // on delAdmin's private session to verify privacy and share revocation over HTTP.
    const victimPrivateTaskRes = await ctx.api("POST", "/api/tasks", {
      apiKey: delVictimToken,
      body: { task: `Victim private session ${ctx.nonce}` },
    });
    expectStatus(victimPrivateTaskRes, [201], "create victim private session");
    const victimPrivateRootId = String(asRecord(victimPrivateTaskRes.json).id);

    // Seed a second private session owned by delVictim shared with write access to delRequester
    // so we verify a named editor can still post follow-ups after the owner is deleted (B12).
    const victimEditorTaskRes = await ctx.api("POST", "/api/tasks", {
      apiKey: delVictimToken,
      body: { task: `Victim shared editor session ${ctx.nonce}` },
    });
    expectStatus(victimEditorTaskRes, [201], "create victim editor session");
    const victimEditorRootId = String(asRecord(victimEditorTaskRes.json).id);
    expectStatus(
      await ctx.api("PUT", `/api/sessions/${victimEditorRootId}/shares`, {
        apiKey: delVictimToken,
        body: { everyone: "none", users: [{ userId: delRequester.id, access: "write" }] },
      }),
      [200],
      "share victim session with write access to delRequester",
    );

    const adminPrivateTaskRes = await ctx.api("POST", "/api/tasks", {
      apiKey: delAdminToken,
      body: { task: `Admin private session ${ctx.nonce}` },
    });
    expectStatus(adminPrivateTaskRes, [201], "create admin private session");
    const adminPrivateRootId = String(asRecord(adminPrivateTaskRes.json).id);
    expectStatus(
      await ctx.api("PUT", `/api/sessions/${adminPrivateRootId}/shares`, {
        apiKey: delAdminToken,
        body: { everyone: "none", users: [{ userId: delVictim.id, access: "read" }] },
      }),
      [200],
      "share admin private session with delVictim",
    );

    expectStatus(
      await ctx.api("DELETE", `/api/users/${delVictim.id}`, { apiKey: delReqToken }),
      [403],
      "non-admin cannot delete a user",
    );
    const selfDelete = await ctx.api("DELETE", `/api/users/${delAdmin.id}`, {
      apiKey: delAdminToken,
    });
    expectStatus(selfDelete, [400], "admin cannot self-delete");
    expect(asRecord(selfDelete.json).error === "self_delete", "self-delete reports self_delete");

    expectStatus(
      await ctx.api("DELETE", `/api/users/${delAuditor.id}`, { apiKey: delAdminToken }),
      [403],
      "admin user token cannot delete an auditor",
    );

    const queuedDelete = await ctx.api("DELETE", `/api/users/${delVictim.id}`, {
      apiKey: delAdminToken,
    });
    expectStatus(queuedDelete, [202], "admin queues background user delete");
    const deleteJob = asRecord(asRecord(queuedDelete.json).job);
    expect(deleteJob.sourceUserId === delVictim.id, "delete job names the victim");
    expect(deleteJob.targetUserId === null, "delete job has null targetUserId");

    // Phase A immediately revokes credentials, clears budget, and hides the user from listings.
    expectStatus(
      await ctx.api("GET", "/api/whoami", { apiKey: delVictimToken }),
      [401],
      "victim token is revoked immediately on delete",
    );
    const listAfterDelete = await ctx.api("GET", "/api/users?recentEvents=0");
    expectStatus(listAfterDelete, [200], "list users after delete");
    expect(
      !asRecords(listAfterDelete.json, "users").some((u) => u.id === delVictim.id),
      "deleting user disappears from GET /api/users immediately",
    );
    expect(
      ctx.db.get(
        sql`SELECT 1 AS one FROM budgets WHERE scope = 'user' AND scope_id = ${delVictim.id}`,
      ) === null,
      "delete removes the user budget mirror immediately",
    );

    let doneDelete = deleteJob;
    for (let attempt = 0; attempt < 100 && doneDelete.status !== "done"; attempt++) {
      expect(doneDelete.status !== "failed", `delete job failed: ${String(doneDelete.error)}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
      const polled = await ctx.api("GET", `/api/users/merge-jobs/${deleteJob.id}`);
      expectStatus(polled, [200], "poll the delete job");
      doneDelete = asRecord(asRecord(polled.json).job);
    }
    expect(doneDelete.status === "done", `delete job finished, got ${String(doneDelete.status)}`);
    expect(
      asRecord(doneDelete.progress)["delete-user"] === 1,
      "delete job counts the removed user row",
    );
    expectStatus(
      await ctx.api("GET", `/api/users/${delVictim.id}`),
      [404],
      "deleted user returns 404 after job completes",
    );

    // Victim's formerly private session stays private to unrelated non-admin viewers,
    // and victim's named share on admin's session did NOT become an everyone grant.
    expectStatus(
      await ctx.api("GET", `/api/sessions/${victimPrivateRootId}`, { apiKey: delReqToken }),
      [403],
      "unrelated viewer cannot access deleted owner's private session",
    );
    expectStatus(
      await ctx.api("POST", "/api/tasks", {
        apiKey: delReqToken,
        body: {
          task: `Follow-up on unshared deleted-owner session ${ctx.nonce}`,
          parentTaskId: victimPrivateRootId,
        },
      }),
      [403],
      "unrelated viewer cannot follow up on deleted owner's private session",
    );
    expectStatus(
      await ctx.api("POST", "/api/tasks", {
        apiKey: delReqToken,
        body: {
          task: `Editor follow-up on deleted-owner session ${ctx.nonce}`,
          parentTaskId: victimEditorRootId,
        },
      }),
      [201],
      "named editor can still post follow-ups after session owner is deleted",
    );
    expectStatus(
      await ctx.api("GET", `/api/sessions/${adminPrivateRootId}`, { apiKey: delReqToken }),
      [403],
      "revoked named share of deleted user does not become an everyone grant",
    );
    const adminSharesAfter = await ctx.api("GET", `/api/sessions/${adminPrivateRootId}/shares`, {
      apiKey: delAdminToken,
    });
    expectStatus(adminSharesAfter, [200], "read admin shares after victim delete");
    expect(
      asRecord(adminSharesAfter.json).everyone === "none" &&
        asRecords(adminSharesAfter.json, "users").length === 0,
      "deleted user's named share was revoked cleanly",
    );
    expect(
      ctx.db.get(
        sql`SELECT 1 AS one FROM principal_roles WHERE "principalType" = 'user' AND "principalId" = ${delVictim.id}`,
      ) === null,
      "delete removes polymorphic principal_roles rows",
    );

    // Operator key can delete a user holding an operator-granted auditor role.
    const auditorDelete = await ctx.api("DELETE", `/api/users/${delAuditor.id}`);
    expectStatus(auditorDelete, [202], "operator key deletes auditor");
    const auditorJobId = String(asRecord(asRecord(auditorDelete.json).job).id);
    const auditorGone = await pollUntil(async () => {
      const polled = await ctx.api("GET", `/api/users/merge-jobs/${auditorJobId}`);
      expectStatus(polled, [200], "poll auditor delete job");
      const current = asRecord(asRecord(polled.json).job);
      expect(current.status !== "failed", `auditor delete failed: ${String(current.error)}`);
      return current.status === "done";
    }, 15_000);
    expect(auditorGone, "auditor delete job completed");
    expectStatus(
      await ctx.api("GET", `/api/users/${delAuditor.id}`),
      [404],
      "deleted auditor returns 404",
    );
  },
};
