/**
 * Integration tests for the operator-facing /api/users HTTP surface.
 *
 * Mirrors the kv-http.test.ts harness: spins up a real Bun.serve-compatible
 * Node http.Server with the same `handleCore → handleUsers` pipeline as the
 * production stack so we exercise:
 *   - the bearer-key gate (401 on missing/wrong key)
 *   - operator-actor fingerprinting (events tagged op:<16hex>)
 *   - route() factory matching for every endpoint
 *
 * Each test uses a fresh isolated SQLite file so identity-event tallies are
 * deterministic.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { unlink } from "node:fs/promises";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import {
  closeDb,
  createScheduledTask,
  createUser,
  createWorkflow,
  createWorkflowRun,
  getBudget,
  getDbClient,
  getScheduledTaskById,
  getWorkflowRun,
  initDb,
  updateWorkflowRun,
  upsertKv,
} from "../be/db";
import { ensureRbacSeedsSynced, setUserRoles } from "../be/rbac-roles";
import {
  clearUserMergeRetryTimersForTests,
  getUserMergeJob,
  runUserMergeJobs,
} from "../be/user-merge-jobs";
import { fingerprintApiKey, linkIdentity } from "../be/users";
import { handleCore } from "../http/core";
import { handleUsers } from "../http/users";
import { getPathSegments, parseQueryParams } from "../http/utils";
import { listenOnFreePort } from "./test-net";

const TEST_DB_PATH = "./test-http-users.sqlite";
const API_KEY = "example-test-users-key";

async function removeDbFiles(path: string): Promise<void> {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await unlink(path + suffix);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

function createTestServer(apiKey: string): Server {
  return createHttpServer(async (req: IncomingMessage, res: ServerResponse) => {
    const myAgentId = req.headers["x-agent-id"] as string | undefined;
    const handled = await handleCore(req, res, myAgentId, apiKey);
    if (handled) return;
    const pathSegments = getPathSegments(req.url || "");
    const queryParams = parseQueryParams(req.url || "");
    const ok = await handleUsers(req, res, pathSegments, queryParams);
    if (!ok) {
      res.writeHead(404);
      res.end("Not Found");
    }
  });
}

let server: Server;
let port: number;
const ORIGINAL_API_KEY = process.env.AGENT_SWARM_API_KEY;

beforeAll(async () => {
  await removeDbFiles(TEST_DB_PATH);
  initDb(TEST_DB_PATH);
  // operator-actor reads getApiKey() which uses AGENT_SWARM_API_KEY env.
  process.env.AGENT_SWARM_API_KEY = API_KEY;
  server = createTestServer(API_KEY);
  port = await listenOnFreePort(server);
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  closeDb();
  await removeDbFiles(TEST_DB_PATH);
  if (ORIGINAL_API_KEY === undefined) {
    delete process.env.AGENT_SWARM_API_KEY;
  } else {
    process.env.AGENT_SWARM_API_KEY = ORIGINAL_API_KEY;
  }
});

beforeEach(async () => {
  // A merge test's background job must not outlive the test, nor its retry timer.
  clearUserMergeRetryTimersForTests();
  await runUserMergeJobs();
  // Clean slate between tests for deterministic event counts.
  const client = getDbClient();
  await client.run("DELETE FROM user_merge_jobs");
  await client.run("DELETE FROM user_identity_events");
  await client.run("DELETE FROM user_external_ids");
  await client.run("DELETE FROM user_tokens");
  await client.run("DELETE FROM workflow_run_steps");
  await client.run("DELETE FROM workflow_runs");
  await client.run("DELETE FROM workflows");
  await client.run("DELETE FROM scheduled_tasks");
  await client.run("DELETE FROM users");
  await client.run("DELETE FROM budgets");
  await client.run("DELETE FROM kv_entries");
});

function url(path: string): string {
  return `http://localhost:${port}${path}`;
}

function authedFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${API_KEY}`,
    "Content-Type": "application/json",
    ...((init.headers as Record<string, string>) ?? {}),
  };
  return fetch(url(path), { ...init, headers });
}

const OPERATOR_FP = fingerprintApiKey(API_KEY); // "op:<16hex>"

describe("auth", () => {
  test("GET /api/users without Authorization → 401", async () => {
    const r = await fetch(url("/api/users"));
    expect(r.status).toBe(401);
  });

  test("GET /api/users with wrong key → 401", async () => {
    const r = await fetch(url("/api/users"), {
      headers: { Authorization: "Bearer not-the-key" },
    });
    expect(r.status).toBe(401);
  });

  test("GET /api/users with valid key → 200", async () => {
    const r = await authedFetch("/api/users");
    expect(r.status).toBe(200);
  });
});

describe("GET /api/users", () => {
  test("returns users composed with identities, tokens, recentEvents and roles", async () => {
    const u = await createUser({ name: "Composed", email: "c@x.com" });
    await linkIdentity(u.id, "slack", "U_COMP", { kind: "operator", id: OPERATOR_FP });

    const r = await authedFetch("/api/users");
    expect(r.status).toBe(200);
    const body = (await r.json()) as { users: Array<Record<string, unknown>> };
    expect(body.users.length).toBe(1);
    const row = body.users[0]!;
    expect(row.id).toBe(u.id);
    expect(row.identities).toEqual([{ kind: "slack", externalId: "U_COMP" }]);
    expect(row.tokens).toEqual([]);
    expect(row.roles).toEqual(["admin"]);
    const events = row.recentEvents as Array<{ eventType: string }>;
    expect(events.map((e) => e.eventType)).toContain("identity_added");

    // The list reads a fixed number of statements as the number of users grows.
    const client = getDbClient();
    const statements = async () => {
      const spies = [spyOn(client, "query"), spyOn(client, "get"), spyOn(client, "run")];
      try {
        const response = await authedFetch("/api/users");
        expect(response.status).toBe(200);
        const users = ((await response.json()) as { users: Array<{ id: string; roles: string[] }> })
          .users;
        return { users, count: spies.reduce((n, spy) => n + spy.mock.calls.length, 0) };
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    };
    const one = await statements();
    for (const name of ["Second", "Third"]) {
      const other = await createUser({ name });
      await linkIdentity(other.id, "slack", `U_${name}`, { kind: "operator", id: OPERATOR_FP });
    }
    const three = await statements();
    expect(one.users.length).toBe(1);
    expect(three.users.length).toBe(3);
    expect(three.count).toBe(one.count);
    // The list includes roles alongside the single-user fields.
    for (const { roles, ...listed } of three.users) {
      expect(roles).toEqual(["admin"]);
      const single = await authedFetch(`/api/users/${listed.id}?recentEvents=5`);
      expect(listed).toEqual(((await single.json()) as { user: unknown }).user);
    }
  });

  test("recentEvents=0 returns no events, on the list and on a single user", async () => {
    const u = await createUser({ name: "Quiet", email: "quiet@x.com" });
    await linkIdentity(u.id, "slack", "U_QUIET", { kind: "operator", id: OPERATOR_FP });

    const list = await authedFetch("/api/users?recentEvents=0");
    expect(list.status).toBe(200);
    const { users } = (await list.json()) as { users: Array<{ recentEvents: unknown[] }> };
    expect(users[0]?.recentEvents).toEqual([]);

    const one = await authedFetch(`/api/users/${u.id}?recentEvents=0`);
    expect(one.status).toBe(200);
    expect(((await one.json()) as { user: { recentEvents: unknown[] } }).user.recentEvents).toEqual(
      [],
    );

    const limited = await authedFetch(`/api/users/${u.id}?recentEvents=1`);
    expect(
      ((await limited.json()) as { user: { recentEvents: unknown[] } }).user.recentEvents.length,
    ).toBe(1);
  });
});

describe("POST /api/users", () => {
  test("email is optional, and valid email addresses are accepted", async () => {
    for (const email of [undefined, "taras+swarm@example.com"]) {
      const response = await authedFetch("/api/users", {
        method: "POST",
        body: JSON.stringify({ name: "Optional email", email, role: "engineer" }),
      });
      expect(response.status).toBe(200);
      const { user } = await response.json();
      expect(user.email ?? null).toBe(email ?? null);
      expect(user.role).toBe("engineer");
    }
  });

  test("invalid email is rejected before a user is created", async () => {
    for (const email of ["", "not-an-email", "tester@dev", null]) {
      const response = await authedFetch("/api/users", {
        method: "POST",
        body: JSON.stringify({ name: "Invalid email", email }),
      });
      expect(response.status).toBe(400);
      expect(await response.text()).toContain("email");
    }
    expect(await getDbClient().get<{ n: number }>("SELECT COUNT(*) AS n FROM users")).toEqual({
      n: 0,
    });
  });

  test("a duplicate email answers 409 user_exists without SQLite text", async () => {
    const first = await authedFetch("/api/users", {
      method: "POST",
      body: JSON.stringify({ name: "First", email: "dupe@example.com" }),
    });
    expect(first.status).toBe(200);
    const second = await authedFetch("/api/users", {
      method: "POST",
      body: JSON.stringify({ name: "Second", email: "dupe@example.com" }),
    });
    expect(second.status).toBe(409);
    const text = await second.text();
    expect(JSON.parse(text)).toEqual({ error: "user_exists" });
    expect(text).not.toContain("UNIQUE");
    expect(await getDbClient().get<{ n: number }>("SELECT COUNT(*) AS n FROM users")).toEqual({
      n: 1,
    });
  });

  test("creates user + links identities + budget event, all tagged op:<fp>", async () => {
    const r = await authedFetch("/api/users", {
      method: "POST",
      body: JSON.stringify({
        name: "Tester",
        email: "tester@dev.example",
        dailyBudgetUsd: 5,
        identities: [
          { kind: "slack", externalId: "U_QA1" },
          { kind: "github", externalId: "qa-tester" },
        ],
      }),
    });
    expect(r.status).toBe(200);
    const { user } = (await r.json()) as {
      user: {
        id: string;
        identities: Array<{ kind: string; externalId: string }>;
        recentEvents: Array<{ eventType: string; actor: string }>;
      };
    };
    expect(user.identities).toEqual([
      { kind: "github", externalId: "qa-tester" },
      { kind: "slack", externalId: "U_QA1" },
    ]);
    // All operator-driven events MUST be tagged operator:<fingerprint>.
    for (const ev of user.recentEvents) {
      expect(ev.actor).toBe(`operator:${OPERATOR_FP}`);
    }
    expect(user.recentEvents.map((e) => e.eventType)).toContain("budget_changed");
    expect(
      user.recentEvents.map((e) => e.eventType).filter((t) => t === "identity_added").length,
    ).toBe(2);
  });
});

describe("PATCH /api/users/:id", () => {
  test("validates email when present and permits profile updates without email", async () => {
    const user = await createUser({ name: "Email validation", email: "old@example.com" });
    for (const email of ["", "invalid", "tester@dev"]) {
      const response = await authedFetch(`/api/users/${user.id}`, {
        method: "PATCH",
        body: JSON.stringify({ email }),
      });
      expect(response.status).toBe(400);
      expect(await response.text()).toContain("email");
    }
    const unchanged = await authedFetch(`/api/users/${user.id}`);
    expect((await unchanged.json()).user.email).toBe("old@example.com");
    for (const patch of [{ role: "founder" }, { email: "new+swarm@example.com" }]) {
      const response = await authedFetch(`/api/users/${user.id}`, {
        method: "PATCH",
        body: JSON.stringify(patch),
      });
      expect(response.status).toBe(200);
      expect((await response.json()).user).toMatchObject(patch);
    }
  });

  test("null clears the primary email", async () => {
    const user = await createUser({ name: "Clear email", email: "clear@example.com" });
    const response = await authedFetch(`/api/users/${user.id}`, {
      method: "PATCH",
      body: JSON.stringify({ email: null }),
    });
    expect(response.status).toBe(200);
    expect((await response.json()).user.email ?? null).toBeNull();
    const reloaded = await authedFetch(`/api/users/${user.id}`);
    expect((await reloaded.json()).user.email ?? null).toBeNull();
  });

  test("dailyBudgetUsd mirrors into user-scoped budgets and null removes the mirror", async () => {
    const create = await authedFetch("/api/users", {
      method: "POST",
      body: JSON.stringify({
        name: "Budget Mirror",
        dailyBudgetUsd: 1.25,
      }),
    });
    expect(create.status).toBe(200);
    const { user } = (await create.json()) as { user: { id: string } };
    expect((await getBudget("user", user.id))?.dailyBudgetUsd).toBe(1.25);

    const update = await authedFetch(`/api/users/${user.id}`, {
      method: "PATCH",
      body: JSON.stringify({ dailyBudgetUsd: 2.5 }),
    });
    expect(update.status).toBe(200);
    expect((await getBudget("user", user.id))?.dailyBudgetUsd).toBe(2.5);

    const remove = await authedFetch(`/api/users/${user.id}`, {
      method: "PATCH",
      body: JSON.stringify({ dailyBudgetUsd: null }),
    });
    expect(remove.status).toBe(200);
    expect(await getBudget("user", user.id)).toBeNull();
  });

  test("budget / status / emailAliases diffs each emit the right event types", async () => {
    const u = await createUser({
      name: "Patcher",
      email: "p@x.com",
      emailAliases: ["a1@x.com"],
      dailyBudgetUsd: 10,
      status: "active",
    });
    // A second active admin, so suspending Patcher does not hit the last-admin guard.
    await createUser({ name: "Other admin", email: "other-admin@x.com", status: "active" });

    const r = await authedFetch(`/api/users/${u.id}`, {
      method: "PATCH",
      body: JSON.stringify({
        dailyBudgetUsd: 20,
        status: "suspended",
        emailAliases: ["a2@x.com"], // a1 removed, a2 added
      }),
    });
    expect(r.status).toBe(200);

    const events = await getDbClient().query<{ eventType: string }>(
      "SELECT eventType FROM user_identity_events WHERE userId = ? ORDER BY rowid",
      [u.id],
    );
    const types = events.map((e) => e.eventType);
    expect(types).toContain("budget_changed");
    expect(types).toContain("status_changed");
    expect(types).toContain("email_added");
    expect(types).toContain("email_removed");
  });

  test("identities complete-list diff adds + removes", async () => {
    const u = await createUser({ name: "IdDiff" });
    await linkIdentity(u.id, "slack", "U_OLD", { kind: "operator", id: OPERATOR_FP });

    const r = await authedFetch(`/api/users/${u.id}`, {
      method: "PATCH",
      body: JSON.stringify({
        identities: [{ kind: "github", externalId: "newone" }],
      }),
    });
    expect(r.status).toBe(200);
    const { user } = (await r.json()) as {
      user: { identities: Array<{ kind: string; externalId: string }> };
    };
    expect(user.identities).toEqual([{ kind: "github", externalId: "newone" }]);
  });

  test("404 for non-existent user", async () => {
    const r = await authedFetch("/api/users/nope", {
      method: "PATCH",
      body: JSON.stringify({ name: "X" }),
    });
    expect(r.status).toBe(404);
  });

  test("profile_changed events fire for name / role / notes / timezone / preferredChannel edits", async () => {
    const u = await createUser({
      name: "Old",
      email: "old@x.com",
      role: "viewer",
      notes: "before",
      preferredChannel: "slack",
      timezone: "UTC",
    });

    const r = await authedFetch(`/api/users/${u.id}`, {
      method: "PATCH",
      body: JSON.stringify({
        name: "New",
        role: "admin",
        notes: "after",
        timezone: "America/New_York",
        preferredChannel: "email",
      }),
    });
    expect(r.status).toBe(200);

    const events = await getDbClient().query<{ eventType: string; afterJson: string | null }>(
      "SELECT eventType, afterJson FROM user_identity_events WHERE userId = ? AND eventType = 'profile_changed' ORDER BY rowid",
      [u.id],
    );
    const fields = events
      .map((e) => (e.afterJson ? Object.keys(JSON.parse(e.afterJson))[0] : null))
      .filter((f): f is string => !!f);
    expect(fields).toContain("name");
    expect(fields).toContain("role");
    expect(fields).toContain("notes");
    expect(fields).toContain("timezone");
    expect(fields).toContain("preferredChannel");
  });

  test("profile_changed does NOT fire when value is unchanged", async () => {
    const u = await createUser({ name: "Same", role: "admin" });
    const r = await authedFetch(`/api/users/${u.id}`, {
      method: "PATCH",
      // role unchanged, only emit no events for it; status doesn't change here either
      body: JSON.stringify({ role: "admin", name: "Renamed" }),
    });
    expect(r.status).toBe(200);
    const events = await getDbClient().query<{ afterJson: string | null }>(
      "SELECT afterJson FROM user_identity_events WHERE userId = ? AND eventType = 'profile_changed'",
      [u.id],
    );
    const fields = events
      .map((e) => (e.afterJson ? Object.keys(JSON.parse(e.afterJson))[0] : null))
      .filter((f): f is string => !!f);
    expect(fields).toContain("name");
    expect(fields).not.toContain("role");
  });

  test("comms merges into metadata.comms and preserves sibling metadata keys", async () => {
    const u = await createUser({ name: "CommsMerge", metadata: { customerId: "abc123" } });

    const r = await authedFetch(`/api/users/${u.id}`, {
      method: "PATCH",
      body: JSON.stringify({
        comms: { tone: "casual", verbosity: "short" },
      }),
    });
    expect(r.status).toBe(200);
    const { user } = (await r.json()) as { user: { metadata: Record<string, unknown> | null } };
    expect(user.metadata).toEqual({
      customerId: "abc123",
      comms: { tone: "casual", verbosity: "short" },
    });
  });

  test("comms: null removes only the comms key", async () => {
    const u = await createUser({
      name: "CommsRemove",
      metadata: { customerId: "abc123", comms: { tone: "formal" } },
    });

    const r = await authedFetch(`/api/users/${u.id}`, {
      method: "PATCH",
      body: JSON.stringify({ comms: null }),
    });
    expect(r.status).toBe(200);
    const { user } = (await r.json()) as { user: { metadata: Record<string, unknown> | null } };
    expect(user.metadata).toEqual({ customerId: "abc123" });
  });

  test("comms combined with metadata applies metadata first then comms", async () => {
    const u = await createUser({ name: "CommsWithMetadata", metadata: { customerId: "abc123" } });

    const r = await authedFetch(`/api/users/${u.id}`, {
      method: "PATCH",
      body: JSON.stringify({
        metadata: { region: "eu" },
        comms: { tone: "formal" },
      }),
    });
    expect(r.status).toBe(200);
    const { user } = (await r.json()) as { user: { metadata: Record<string, unknown> | null } };
    expect(user.metadata).toEqual({
      region: "eu",
      comms: { tone: "formal" },
    });
  });
});

describe("identity link/unlink", () => {
  test("POST then DELETE round-trips", async () => {
    const u = await createUser({ name: "RoundTrip" });

    const add = await authedFetch(`/api/users/${u.id}/identities`, {
      method: "POST",
      body: JSON.stringify({ kind: "github", externalId: "rt-gh" }),
    });
    expect(add.status).toBe(200);
    const addBody = (await add.json()) as {
      identities: Array<{ kind: string; externalId: string }>;
    };
    expect(addBody.identities).toContainEqual({ kind: "github", externalId: "rt-gh" });

    const del = await authedFetch(`/api/users/${u.id}/identities/github/rt-gh`, {
      method: "DELETE",
    });
    expect(del.status).toBe(200);
    const delBody = (await del.json()) as {
      identities: Array<{ kind: string; externalId: string }>;
    };
    expect(delBody.identities).toEqual([]);
  });

  test("linking a taken identity answers 409 identity_taken without SQLite text", async () => {
    const owner = await createUser({ name: "Owner" });
    const other = await createUser({ name: "Other" });
    const link = (userId: string) =>
      authedFetch(`/api/users/${userId}/identities`, {
        method: "POST",
        body: JSON.stringify({ kind: "slack", externalId: "U_TAKEN" }),
      });
    expect((await link(owner.id)).status).toBe(200);

    for (const userId of [owner.id, other.id]) {
      const collision = await link(userId);
      expect(collision.status).toBe(409);
      const text = await collision.text();
      expect(JSON.parse(text)).toEqual({ error: "identity_taken" });
      expect(text).not.toContain("UNIQUE");
    }
    const rows = await getDbClient().query<{ userId: string }>(
      "SELECT userId FROM user_external_ids WHERE kind = 'slack' AND externalId = 'U_TAKEN'",
    );
    expect(rows).toEqual([{ userId: owner.id }]);
  });

  test("DELETE with URL-encoded externalId removes the literal identity", async () => {
    // Webhook auto-link can store an externalId containing `@` (AgentMail
    // email-as-id, Linear `@handle`). The UI sends the path URL-encoded; the
    // handler must decode before SELECT/DELETE or the row sticks around.
    const u = await createUser({ name: "DecodeDelete" });
    const literal = "@deletable";

    const add = await authedFetch(`/api/users/${u.id}/identities`, {
      method: "POST",
      body: JSON.stringify({ kind: "slack", externalId: literal }),
    });
    expect(add.status).toBe(200);

    const del = await authedFetch(
      `/api/users/${u.id}/identities/slack/${encodeURIComponent(literal)}`,
      { method: "DELETE" },
    );
    expect(del.status).toBe(200);
    const delBody = (await del.json()) as {
      identities: Array<{ kind: string; externalId: string }>;
    };
    // Before the fix this still passed but the underlying row was never
    // touched — the SELECT for `%40deletable` found nothing. Verify the
    // literal-keyed row is actually gone by re-reading it.
    expect(delBody.identities.some((i) => i.externalId === literal)).toBe(false);
    const reread = await authedFetch(`/api/users/${u.id}`);
    const rb = (await reread.json()) as {
      user: { identities: Array<{ kind: string; externalId: string }> };
    };
    expect(rb.user.identities.some((i) => i.externalId === literal)).toBe(false);
  });
});

describe("GET /api/users/:id/events", () => {
  test("returns events DESC and respects limit + before cursor", async () => {
    const u = await createUser({ name: "EventList" });
    const actor = { kind: "operator" as const, id: OPERATOR_FP };
    // Emit a sequence of events with monotonically-increasing createdAt.
    await linkIdentity(u.id, "slack", "E1", actor);
    await linkIdentity(u.id, "slack", "E2", actor);
    await linkIdentity(u.id, "slack", "E3", actor);

    const r = await authedFetch(`/api/users/${u.id}/events?limit=2`);
    expect(r.status).toBe(200);
    const body = (await r.json()) as {
      events: Array<{ id: string; createdAt: string; eventType: string }>;
    };
    expect(body.events.length).toBe(2);
    // DESC: first event's createdAt >= second's.
    expect(body.events[0]!.createdAt >= body.events[1]!.createdAt).toBe(true);
    expect(body.events.every((e) => e.eventType === "identity_added")).toBe(true);
  });
});

describe("GET /api/users/unmapped", () => {
  test("groups :meta + :count entries and sorts by count DESC", async () => {
    // Seed two unmapped identities with different counts.
    const ns = "integration:unmapped:slack";
    await upsertKv({
      namespace: ns,
      key: "U_LOW:meta",
      value: { lastSeenAt: "2026-05-01T00:00:00Z", sampleEventType: "message" },
      valueType: "json",
    });
    await upsertKv({ namespace: ns, key: "U_LOW:count", value: 1, valueType: "integer" });
    await upsertKv({
      namespace: ns,
      key: "U_HIGH:meta",
      value: { lastSeenAt: "2026-05-15T00:00:00Z", sampleEventType: "message" },
      valueType: "json",
    });
    await upsertKv({ namespace: ns, key: "U_HIGH:count", value: 5, valueType: "integer" });

    const r = await authedFetch("/api/users/unmapped?kind=slack");
    expect(r.status).toBe(200);
    const body = (await r.json()) as {
      unmapped: Array<{
        kind: string;
        externalId: string;
        count: number;
        lastSeenAt: string | null;
      }>;
    };
    expect(body.unmapped.length).toBe(2);
    expect(body.unmapped[0]!.externalId).toBe("U_HIGH");
    expect(body.unmapped[0]!.count).toBe(5);
    expect(body.unmapped[1]!.externalId).toBe("U_LOW");
  });

  test("default unmapped list includes Kapso sender identities", async () => {
    const ns = "integration:unmapped:kapso";
    await upsertKv({
      namespace: ns,
      key: "34679077777:meta",
      value: { lastSeenAt: "2026-05-20T00:00:00Z", sampleEventType: "kapso.message.received" },
      valueType: "json",
    });
    await upsertKv({ namespace: ns, key: "34679077777:count", value: 1, valueType: "integer" });

    const r = await authedFetch("/api/users/unmapped");
    expect(r.status).toBe(200);
    const body = (await r.json()) as {
      unmapped: Array<{ kind: string; externalId: string }>;
    };
    expect(body.unmapped).toContainEqual(
      expect.objectContaining({ kind: "kapso", externalId: "34679077777" }),
    );
  });
});

describe("POST /api/users/unmapped/:kind/:externalId/resolve", () => {
  test("link-to-existing branch links + clears kv rows", async () => {
    const existing = await createUser({ name: "ExistingTarget" });
    const ns = "integration:unmapped:slack";
    await upsertKv({
      namespace: ns,
      key: "U_QA9:meta",
      value: { lastSeenAt: "x" },
      valueType: "json",
    });
    await upsertKv({ namespace: ns, key: "U_QA9:count", value: 3, valueType: "integer" });

    const r = await authedFetch("/api/users/unmapped/slack/U_QA9/resolve", {
      method: "POST",
      body: JSON.stringify({ userId: existing.id }),
    });
    expect(r.status).toBe(200);
    const { user } = (await r.json()) as {
      user: { id: string; identities: Array<{ kind: string; externalId: string }> };
    };
    expect(user.id).toBe(existing.id);
    expect(user.identities).toContainEqual({ kind: "slack", externalId: "U_QA9" });

    // kv rows gone.
    const listR = await authedFetch("/api/users/unmapped?kind=slack");
    const listBody = (await listR.json()) as { unmapped: unknown[] };
    expect(listBody.unmapped.length).toBe(0);
  });

  test("create-new branch creates the user + links + clears kv rows", async () => {
    const ns = "integration:unmapped:github";
    await upsertKv({
      namespace: ns,
      key: "ghuser:meta",
      value: { lastSeenAt: "x" },
      valueType: "json",
    });
    await upsertKv({ namespace: ns, key: "ghuser:count", value: 1, valueType: "integer" });

    const r = await authedFetch("/api/users/unmapped/github/ghuser/resolve", {
      method: "POST",
      body: JSON.stringify({ name: "GH User", email: "gh@example.com" }),
    });
    expect(r.status).toBe(200);
    const { user } = (await r.json()) as {
      user: { id: string; name: string; identities: Array<{ kind: string; externalId: string }> };
    };
    expect(user.name).toBe("GH User");
    expect(user.identities).toContainEqual({ kind: "github", externalId: "ghuser" });
  });

  test("create-new branch supports phone-only Kapso contacts without email", async () => {
    const ns = "integration:unmapped:kapso";
    await upsertKv({
      namespace: ns,
      key: "34679077777:meta",
      value: { lastSeenAt: "x", sampleEventType: "kapso.message.received" },
      valueType: "json",
    });
    await upsertKv({ namespace: ns, key: "34679077777:count", value: 1, valueType: "integer" });

    const r = await authedFetch("/api/users/unmapped/kapso/34679077777/resolve", {
      method: "POST",
      body: JSON.stringify({
        name: "Taras",
        notes: "WhatsApp: +34 679 077 777 (E.164: 34679077777)",
      }),
    });
    expect(r.status).toBe(200);
    const { user } = (await r.json()) as {
      user: {
        id: string;
        name: string;
        email?: string;
        notes?: string;
        identities: Array<{ kind: string; externalId: string }>;
      };
    };
    expect(user.name).toBe("Taras");
    expect(user.email).toBeUndefined();
    expect(user.notes).toContain("E.164: 34679077777");
    expect(user.identities).toContainEqual({ kind: "kapso", externalId: "34679077777" });
  });

  test("URL-encoded externalId is decoded — kv rows clear, identity stored decoded", async () => {
    // Mimics an AgentMail/Linear @handle entry that contains `@` (or any
    // URL-reserved char). Kv keys are written by the webhook with the literal
    // externalId; the path param arrives URL-encoded; the handler must decode
    // before linking AND before deleting the two kv rows.
    const ns = "integration:unmapped:slack";
    const literal = "@alexdev";
    await upsertKv({
      namespace: ns,
      key: `${literal}:meta`,
      value: { lastSeenAt: "2026-05-19T00:00:00Z", sampleEventType: "message" },
      valueType: "json",
    });
    await upsertKv({ namespace: ns, key: `${literal}:count`, value: 2, valueType: "integer" });

    const r = await authedFetch(
      `/api/users/unmapped/slack/${encodeURIComponent(literal)}/resolve`,
      {
        method: "POST",
        body: JSON.stringify({ name: "Alex Dev", email: "alexdev@example.com" }),
      },
    );
    expect(r.status).toBe(200);
    const { user } = (await r.json()) as {
      user: { identities: Array<{ kind: string; externalId: string }> };
    };
    // Identity stored DECODED.
    expect(user.identities).toContainEqual({ kind: "slack", externalId: literal });

    // Kv rows for the literal key are gone (the bug was: handler deleted
    // `%40alexdev:meta`/`%40alexdev:count` instead of the literal `@…` keys).
    const listR = await authedFetch("/api/users/unmapped?kind=slack");
    const listBody = (await listR.json()) as {
      unmapped: Array<{ externalId: string }>;
    };
    expect(listBody.unmapped.some((u) => u.externalId === literal)).toBe(false);
  });

  test("URL-encoded kind is decoded — identity stored decoded, kv rows clear", async () => {
    // A custom integration kind containing a URL-reserved char (`;`). The
    // webhook writes the kv namespace with the literal kind; the path param
    // arrives URL-encoded. The handler must decode `kind` before linking AND
    // before computing the kv namespace for the two deletes.
    const literalKind = "custom;crm";
    const ns = `integration:unmapped:${literalKind}`;
    const externalId = "CRM_42";
    await upsertKv({
      namespace: ns,
      key: `${externalId}:meta`,
      value: { lastSeenAt: "2026-05-19T00:00:00Z", sampleEventType: "lead" },
      valueType: "json",
    });
    await upsertKv({ namespace: ns, key: `${externalId}:count`, value: 4, valueType: "integer" });

    const r = await authedFetch(
      `/api/users/unmapped/${encodeURIComponent(literalKind)}/${externalId}/resolve`,
      {
        method: "POST",
        body: JSON.stringify({ name: "CRM User", email: "crm@example.com" }),
      },
    );
    expect(r.status).toBe(200);
    const { user } = (await r.json()) as {
      user: { identities: Array<{ kind: string; externalId: string }> };
    };
    // Identity stored with the DECODED kind (bug stored `custom%3Bcrm`).
    expect(user.identities).toContainEqual({ kind: literalKind, externalId });

    // Kv rows cleared — the bug computed `integration:unmapped:custom%3Bcrm`
    // so the literal-namespace rows were never deleted.
    const listR = await authedFetch(`/api/users/unmapped?kind=${encodeURIComponent(literalKind)}`);
    const listBody = (await listR.json()) as {
      unmapped: Array<{ externalId: string }>;
    };
    expect(listBody.unmapped.some((u) => u.externalId === externalId)).toBe(false);
  });
});

describe("POST /api/users/:id/merge", () => {
  type MergeResponse = {
    job: { id: string; status: string; sourceUserId: string; targetUserId: string };
  };

  test("202: moves identities, queues the job, the job removes the source", async () => {
    const target = await createUser({ name: "Target", email: "t@x.com" });
    const source = await createUser({
      name: "Source",
      email: "s@x.com",
      emailAliases: ["alt@x.com"],
    });
    const actor = { kind: "operator" as const, id: OPERATOR_FP };
    await linkIdentity(source.id, "slack", "U_SRC", actor);
    await linkIdentity(source.id, "github", "src-gh", actor);
    const workflow = await createWorkflow({
      name: `merge-user-workflow-${crypto.randomUUID()}`,
      definition: { nodes: [] },
    });
    const run = await createWorkflowRun({
      id: crypto.randomUUID(),
      workflowId: workflow.id,
      createdBy: source.id,
    });
    await updateWorkflowRun(run.id, {
      context: { swarm: { requestedByUserId: source.id }, retained: "value" },
    });
    const schedule = await createScheduledTask({
      name: `merge-user-schedule-${crypto.randomUUID()}`,
      intervalMs: 60_000,
      taskTemplate: "Run merged schedule",
      createdBy: source.id,
    });

    const r = await authedFetch(`/api/users/${target.id}/merge`, {
      method: "POST",
      body: JSON.stringify({ sourceUserId: source.id }),
    });
    expect(r.status).toBe(202);
    const { job } = (await r.json()) as MergeResponse;
    expect(job.sourceUserId).toBe(source.id);
    expect(job.targetUserId).toBe(target.id);
    expect(["pending", "running", "done"]).toContain(job.status);

    // The route's own kick drains the queue; wait for it.
    await runUserMergeJobs();
    const finished = await getUserMergeJob(job.id);
    expect(finished?.status).toBe("done");
    expect(finished?.error).toBeNull();
    expect(finished?.progress["workflow-context"]).toBe(1);
    expect(finished?.progress["scheduled_tasks.created_by"]).toBe(1);
    expect(finished?.progress["delete-user"]).toBe(1);

    const jobR = await authedFetch(`/api/users/merge-jobs/${job.id}`);
    expect(jobR.status).toBe(200);
    expect(((await jobR.json()) as MergeResponse).job.status).toBe("done");

    const targetR = await authedFetch(`/api/users/${target.id}`);
    const { user } = (await targetR.json()) as {
      user: {
        id: string;
        identities: Array<{ kind: string; externalId: string }>;
        emailAliases?: string[];
        recentEvents: Array<{ eventType: string }>;
      };
    };
    expect(user.id).toBe(target.id);
    // Source identities migrated.
    expect(user.identities).toContainEqual({ kind: "slack", externalId: "U_SRC" });
    expect(user.identities).toContainEqual({ kind: "github", externalId: "src-gh" });
    // Source email + aliases appended.
    expect(user.emailAliases ?? []).toContain("s@x.com");
    expect(user.emailAliases ?? []).toContain("alt@x.com");
    // manual_merge event present.
    expect(user.recentEvents.map((e) => e.eventType)).toContain("manual_merge");

    // Source user is gone.
    const sourceR = await authedFetch(`/api/users/${source.id}`);
    expect(sourceR.status).toBe(404);
    expect((await getWorkflowRun(run.id))?.createdBy).toBe(target.id);
    expect((await getWorkflowRun(run.id))?.context).toEqual({
      swarm: { requestedByUserId: target.id },
      retained: "value",
    });
    expect((await getScheduledTaskById(schedule.id))?.createdBy).toBe(target.id);
    expect((await getScheduledTaskById(schedule.id))?.updatedBy).toBe(target.id);
  });

  test("manual_merge event payload carries the source user's id/name", async () => {
    const target = await createUser({ name: "MergeTarget", email: "mt@x.com" });
    const source = await createUser({ name: "MergeSource", email: "ms@x.com" });

    const r = await authedFetch(`/api/users/${target.id}/merge`, {
      method: "POST",
      body: JSON.stringify({ sourceUserId: source.id }),
    });
    expect(r.status).toBe(202);
    const targetR = await authedFetch(`/api/users/${target.id}`);
    const { user } = (await targetR.json()) as {
      user: {
        recentEvents: Array<{
          eventType: string;
          after: { source?: { id?: string; name?: string; email?: string } } | null;
        }>;
      };
    };
    const mergeEvent = user.recentEvents.find((e) => e.eventType === "manual_merge");
    expect(mergeEvent).toBeDefined();
    // The deleted source user is snapshotted under `after.source` so the UI
    // can render "Merged manually from <source> → <target>".
    expect(mergeEvent!.after?.source?.id).toBe(source.id);
    expect(mergeEvent!.after?.source?.name).toBe("MergeSource");
    expect(mergeEvent!.after?.source?.email).toBe("ms@x.com");
  });

  test("rolls back identity moves when the short phase fails", async () => {
    const target = await createUser({ name: "RollbackTarget", email: "rollback-target@x.com" });
    const source = await createUser({ name: "RollbackSource", email: "rollback-source@x.com" });
    await linkIdentity(source.id, "slack", "U_MERGE_ROLLBACK", {
      kind: "operator",
      id: OPERATOR_FP,
    });
    // The merge mark is the last write of the short phase.
    await getDbClient().run(`CREATE TEMP TRIGGER fail_merge_mark
      BEFORE UPDATE OF mergedIntoUserId ON users WHEN NEW.id = '${source.id}'
      BEGIN SELECT RAISE(ABORT, 'forced merge failure'); END`);

    try {
      const response = await authedFetch(`/api/users/${target.id}/merge`, {
        method: "POST",
        body: JSON.stringify({ sourceUserId: source.id }),
      });
      expect(response.status).toBe(500);

      const identity = await getDbClient().get<{ userId: string }>(
        "SELECT userId FROM user_external_ids WHERE kind = ? AND externalId = ?",
        ["slack", "U_MERGE_ROLLBACK"],
      );
      expect(identity?.userId).toBe(source.id);
      expect(
        (
          await getDbClient().get<{ emailAliases: string }>(
            "SELECT emailAliases FROM users WHERE id = ?",
            [target.id],
          )
        )?.emailAliases,
      ).toBe("[]");
      expect(
        (
          await getDbClient().get<{ count: number }>(
            "SELECT COUNT(*) AS count FROM user_identity_events WHERE userId = ?",
            [target.id],
          )
        )?.count,
      ).toBe(0);
      expect(
        (
          await getDbClient().get<{ count: number }>(
            "SELECT COUNT(*) AS count FROM user_merge_jobs",
          )
        )?.count,
      ).toBe(0);
    } finally {
      await getDbClient().run("DROP TRIGGER fail_merge_mark");
    }
  });

  test("a job that fails waits for a retry with the error and keeps the short phase", async () => {
    const target = await createUser({ name: "FailTarget", email: "fail-target@x.com" });
    const source = await createUser({ name: "FailSource", email: "fail-source@x.com" });
    const workflow = await createWorkflow({
      name: `failed-job-${crypto.randomUUID()}`,
      definition: { nodes: [] },
    });
    const run = await createWorkflowRun({
      id: crypto.randomUUID(),
      workflowId: workflow.id,
      createdBy: source.id,
    });
    await linkIdentity(source.id, "slack", "U_MERGE_FAIL", { kind: "operator", id: OPERATOR_FP });
    await getDbClient().run(`CREATE TEMP TRIGGER fail_merge_source_delete
      BEFORE DELETE ON users WHEN OLD.id = '${source.id}'
      BEGIN SELECT RAISE(ABORT, 'forced merge failure'); END`);

    try {
      const response = await authedFetch(`/api/users/${target.id}/merge`, {
        method: "POST",
        body: JSON.stringify({ sourceUserId: source.id }),
      });
      expect(response.status).toBe(202);
      const { job } = (await response.json()) as MergeResponse;
      await runUserMergeJobs();

      // A failed attempt goes back to pending with a backoff; the error is kept.
      const failed = await getUserMergeJob(job.id);
      expect(failed?.status).toBe("pending");
      expect(failed?.attempts).toBe(1);
      expect(failed?.nextAttemptAt).not.toBeNull();
      expect(failed?.error).toContain("forced merge failure");
      // The short phase stays committed: identity moved, source marked.
      const identity = await getDbClient().get<{ userId: string }>(
        "SELECT userId FROM user_external_ids WHERE kind = ? AND externalId = ?",
        ["slack", "U_MERGE_FAIL"],
      );
      expect(identity?.userId).toBe(target.id);
      const sourceR = await authedFetch(`/api/users/${source.id}`);
      expect(sourceR.status).toBe(200);
      expect(
        ((await sourceR.json()) as { user: { mergedIntoUserId?: string } }).user.mergedIntoUserId,
      ).toBe(target.id);
      // The batches before the failure are committed too.
      expect((await getWorkflowRun(run.id))?.createdBy).toBe(target.id);
      const listR = await authedFetch("/api/users/merge-jobs?status=pending");
      expect(listR.status).toBe(200);
      expect(
        ((await listR.json()) as { jobs: Array<{ id: string }> }).jobs.map((j) => j.id),
      ).toContain(job.id);
    } finally {
      clearUserMergeRetryTimersForTests();
      await getDbClient().run("DROP TRIGGER fail_merge_source_delete");
    }
  });

  test("409 merge_in_progress while a job for the source or target is not done", async () => {
    const target = await createUser({ name: "BusyTarget", email: "busy-target@x.com" });
    const source = await createUser({ name: "BusySource", email: "busy-source@x.com" });
    const other = await createUser({ name: "BusyOther", email: "busy-other@x.com" });
    await getDbClient().run(`CREATE TEMP TRIGGER hold_merge_source_delete
      BEFORE DELETE ON users WHEN OLD.id = '${source.id}'
      BEGIN SELECT RAISE(ABORT, 'hold'); END`);
    try {
      const first = await authedFetch(`/api/users/${target.id}/merge`, {
        method: "POST",
        body: JSON.stringify({ sourceUserId: source.id }),
      });
      expect(first.status).toBe(202);
      await runUserMergeJobs();
      // The source carries the merge mark whatever the job's state.
      const again = await authedFetch(`/api/users/${other.id}/merge`, {
        method: "POST",
        body: JSON.stringify({ sourceUserId: source.id }),
      });
      expect(again.status).toBe(409);
      expect(((await again.json()) as { error: string }).error).toBe("merge_in_progress");
      const intoSource = await authedFetch(`/api/users/${source.id}/merge`, {
        method: "POST",
        body: JSON.stringify({ sourceUserId: other.id }),
      });
      expect(intoSource.status).toBe(409);
    } finally {
      clearUserMergeRetryTimersForTests();
      await getDbClient().run("DROP TRIGGER hold_merge_source_delete");
    }
  });

  test("GET /api/users/merge-jobs/:jobId → 404 for an unknown job", async () => {
    const r = await authedFetch("/api/users/merge-jobs/no-such-job");
    expect(r.status).toBe(404);
  });

  test("409 last_admin when the source is the only admin, and nothing is merged", async () => {
    await ensureRbacSeedsSynced({ quiet: true });
    const admin = await createUser({ name: "OnlyAdmin" });
    const viewer = await createUser({ name: "Viewer" });
    await setUserRoles(admin.id, ["admin"], null);
    await setUserRoles(viewer.id, ["viewer"], null);

    const r = await authedFetch(`/api/users/${viewer.id}/merge`, {
      method: "POST",
      body: JSON.stringify({ sourceUserId: admin.id }),
    });
    expect(r.status).toBe(409);
    expect(
      (
        await getDbClient().get<{ n: number }>("SELECT COUNT(*) AS n FROM users WHERE id = ?", [
          admin.id,
        ])
      )?.n,
    ).toBe(1);
  });

  test("merging an admin source succeeds when another admin remains", async () => {
    await ensureRbacSeedsSynced({ quiet: true });
    const keeper = await createUser({ name: "KeeperAdmin" });
    const source = await createUser({ name: "SourceAdmin" });
    const viewer = await createUser({ name: "Viewer2" });
    await setUserRoles(keeper.id, ["admin"], null);
    await setUserRoles(source.id, ["admin"], null);
    await setUserRoles(viewer.id, ["viewer"], null);

    const r = await authedFetch(`/api/users/${viewer.id}/merge`, {
      method: "POST",
      body: JSON.stringify({ sourceUserId: source.id }),
    });
    expect(r.status).toBe(202);
  });

  test("400 when target == source", async () => {
    const u = await createUser({ name: "Self" });
    const r = await authedFetch(`/api/users/${u.id}/merge`, {
      method: "POST",
      body: JSON.stringify({ sourceUserId: u.id }),
    });
    expect(r.status).toBe(400);
  });
});
