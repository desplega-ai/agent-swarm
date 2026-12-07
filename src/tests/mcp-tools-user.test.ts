import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { closeDb, createAgent, createUser, getDbClient, initDb } from "../be/db";
import { getUserIdentities, type IdentityActor, linkIdentity } from "../be/users";
import { registerManageUserTool } from "../tools/manage-user";
import { registerResolveUserTool } from "../tools/resolve-user";

const TEST_DB_PATH = "./test-mcp-tools-user.sqlite";

const LEAD_ID = "11111111-1111-4111-8111-111111111111";
const WORKER_ID = "22222222-2222-4222-8222-222222222222";

const SYSTEM_ACTOR: IdentityActor = { kind: "system", id: "test" };

type RegisteredTool = {
  handler: (args: unknown, extra: unknown) => Promise<CallToolResult>;
};

/**
 * Invoke a registered MCP tool's handler directly. Mirrors the test pattern
 * used by `src/tests/update-profile-auth.test.ts`.
 */
async function callTool(
  server: McpServer,
  name: string,
  args: Record<string, unknown>,
  callerAgentId: string = LEAD_ID,
): Promise<CallToolResult> {
  const tools = (server as unknown as { _registeredTools: Record<string, RegisteredTool> })
    ._registeredTools;
  const tool = tools[name];
  if (!tool) throw new Error(`tool ${name} not registered`);
  const extra = {
    sessionId: "test-session",
    requestInfo: { headers: { "x-agent-id": callerAgentId } },
  };
  return tool.handler(args, extra);
}

function textOf(result: CallToolResult): string {
  const first = result.content?.[0];
  if (first && first.type === "text") return first.text;
  return "";
}

/**
 * Structured payload the registrar composes: `{ ...data, success, message,
 * details?, nudge? }` (see finalizeSwarmToolResult in src/tools/utils.ts).
 * Tool-specific data keys (status/unknown/ambiguous/candidates/externalIds/id/...)
 * are spread at the TOP LEVEL alongside the envelope keys — this is where the
 * machine-readable payload now lives ("never prose" = never ONLY in the text
 * channel; structuredContent is always populated).
 */
function structuredOf(result: CallToolResult): Record<string, unknown> {
  return (result.structuredContent ?? {}) as Record<string, unknown>;
}

function eventsFor(
  userId: string,
): Promise<Array<{ eventType: string; afterJson: string | null }>> {
  return getDbClient().query<{ eventType: string; afterJson: string | null }>(
    "SELECT eventType, afterJson FROM user_identity_events WHERE userId = ? ORDER BY createdAt ASC, rowid ASC",
    [userId],
  );
}

beforeAll(async () => {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await unlink(TEST_DB_PATH + suffix);
    } catch {}
  }
  closeDb();
  initDb(TEST_DB_PATH);
  await createAgent({ id: LEAD_ID, name: "Test Lead", isLead: true, status: "idle" });
  await createAgent({ id: WORKER_ID, name: "Test Worker", isLead: false, status: "idle" });
});

afterAll(async () => {
  closeDb();
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await unlink(TEST_DB_PATH + suffix);
    } catch {}
  }
});

describe("resolve-user MCP tool (new {kind, externalId, email} shape)", () => {
  const server = new McpServer({ name: "test-resolve-user", version: "1.0.0" });
  registerResolveUserTool(server);

  test("matches by (kind, externalId) → findUserByExternalId hit", async () => {
    const user = await createUser({ name: "Slack User One", email: "one@example.com" });
    await linkIdentity(user.id, "slack", "U_SLACK_ONE", SYSTEM_ACTOR);

    const result = await callTool(server, "resolve-user", {
      kind: "slack",
      externalId: "U_SLACK_ONE",
    });

    const text = textOf(result);
    expect(text).toContain(user.id);
    expect(text).toContain("Slack User One");
    expect(result.isError).toBe(false);
    expect(structuredOf(result)).toMatchObject({
      success: true,
      id: user.id,
      name: "Slack User One",
    });
  });

  test("matches by email → findUserByEmail hit (primary + alias)", async () => {
    const user = await createUser({
      name: "Email User",
      email: "primary@example.com",
      emailAliases: ["alias@example.com"],
    });

    const byPrimary = await callTool(server, "resolve-user", { email: "primary@example.com" });
    expect(textOf(byPrimary)).toContain(user.id);
    expect(byPrimary.isError).toBe(false);
    expect(structuredOf(byPrimary)).toMatchObject({ success: true, id: user.id });

    const byAlias = await callTool(server, "resolve-user", { email: "alias@example.com" });
    expect(textOf(byAlias)).toContain(user.id);
    expect(byAlias.isError).toBe(false);
    expect(structuredOf(byAlias)).toMatchObject({ success: true, id: user.id });
  });

  test("returns a structured {status: 'unknown', ...} payload when nothing matches — machine-readable via structuredContent, not prose-only", async () => {
    const result = await callTool(server, "resolve-user", {
      kind: "slack",
      externalId: "U_DOES_NOT_EXIST",
    });
    // A miss is a successful, honest lookup outcome — not a tool failure.
    expect(result.isError).toBe(false);
    // NEW CONTRACT (SwarmToolResult): the {status, kind, externalId} payload is
    // spread at the top level of structuredContent alongside the envelope
    // (success/message), not embedded as a JSON blob inside content[0].text.
    expect(structuredOf(result)).toMatchObject({
      success: true,
      status: "unknown",
      kind: "slack",
      externalId: "U_DOES_NOT_EXIST",
    });
    // Prose summary still shows up in the text channel for harnesses that
    // only read content.text.
    expect(textOf(result)).toContain('No user found for slack="U_DOES_NOT_EXIST"');
  });

  test("userId lookup returns user profile with externalIds", async () => {
    const user = await createUser({ name: "User ID Lookup", email: "uidlookup@example.com" });
    await linkIdentity(user.id, "linear", "L_UIDLOOKUP", SYSTEM_ACTOR);

    const result = await callTool(server, "resolve-user", { userId: user.id });
    const parsed = structuredOf(result);
    expect(parsed.id).toBe(user.id);
    expect(parsed.name).toBe("User ID Lookup");
    expect(parsed.externalIds).toHaveLength(1);
    expect((parsed.externalIds as unknown[])[0]).toMatchObject({
      kind: "linear",
      externalId: "L_UIDLOOKUP",
    });
  });

  test("name lookup: single exact match resolves to the user profile", async () => {
    const user = await createUser({ name: "Zbigniew Solo", email: "zbigniew@example.com" });

    const result = await callTool(server, "resolve-user", { name: "Zbigniew Solo" });
    const parsed = structuredOf(result);
    expect(parsed.id).toBe(user.id);
    expect(parsed.name).toBe("Zbigniew Solo");
  });

  test("name lookup: single first-token prefix match resolves to the user profile", async () => {
    const user = await createUser({
      name: "Priyanka Unique Prefix",
      email: "priyanka@example.com",
    });

    const result = await callTool(server, "resolve-user", { name: "Priyanka" });
    const parsed = structuredOf(result);
    expect(parsed.id).toBe(user.id);
  });

  test("name lookup: multiple matches return {status: 'ambiguous', candidates: [...]} — never a guess", async () => {
    const a = await createUser({ name: "Alberto Maurel", email: "alberto.maurel@example.com" });
    const b = await createUser({ name: "Alberto Dubois", email: "alberto.dubois@example.com" });

    const result = await callTool(server, "resolve-user", { name: "Alberto" });
    const parsed = structuredOf(result);
    expect(parsed.status).toBe("ambiguous");
    expect(parsed.message).toMatch(/AMBIGUOUS/);
    const candidateIds = (parsed.candidates as Array<{ userId: string }>)
      .map((c) => c.userId)
      .sort();
    expect(candidateIds).toEqual([a.id, b.id].sort());
    // The "never guess" message must also reach harnesses that only read text.
    expect(textOf(result)).toMatch(/AMBIGUOUS/);
  });
});

describe("manage-user MCP tool (identities array)", () => {
  const server = new McpServer({ name: "test-manage-user", version: "1.0.0" });
  registerManageUserTool(server);

  test("create with identities[] → user created + linkIdentity per entry + identity_added events", async () => {
    const result = await callTool(server, "manage-user", {
      action: "create",
      name: "Identities Create",
      email: "ic@example.com",
      identities: [
        { kind: "slack", externalId: "U_IC" },
        { kind: "linear", externalId: "L_IC" },
      ],
    });

    const text = textOf(result);
    expect(text).toContain("User created:");
    const match = text.match(/"id":\s*"([^"]+)"/);
    expect(match).not.toBeNull();
    const userId = match![1];

    // Verify identities are linked.
    const idents = await getUserIdentities(userId);
    expect(idents).toHaveLength(2);
    const kinds = idents.map((i) => `${i.kind}:${i.externalId}`).sort();
    expect(kinds).toEqual(["linear:L_IC", "slack:U_IC"]);

    // Two `identity_added` events were emitted via linkIdentity().
    const events = await eventsFor(userId);
    const added = events.filter((e) => e.eventType === "identity_added");
    expect(added).toHaveLength(2);
  });

  test("update with identities diff → add one + remove one emits correct events", async () => {
    const created = await callTool(server, "manage-user", {
      action: "create",
      name: "Identities Diff",
      identities: [{ kind: "slack", externalId: "U_DIFF" }],
    });
    const userId = textOf(created).match(/"id":\s*"([^"]+)"/)![1];
    const baselineEventCount = (await eventsFor(userId)).length;

    // Now update: keep slack, drop nothing yet — desired set has slack + add github.
    await callTool(server, "manage-user", {
      action: "update",
      userId,
      identities: [
        { kind: "slack", externalId: "U_DIFF" },
        { kind: "github", externalId: "gh_diff" },
      ],
    });
    let idents = await getUserIdentities(userId);
    expect(idents.map((i) => `${i.kind}:${i.externalId}`).sort()).toEqual([
      "github:gh_diff",
      "slack:U_DIFF",
    ]);

    // Next update: drop slack, keep github. Diff = remove slack.
    await callTool(server, "manage-user", {
      action: "update",
      userId,
      identities: [{ kind: "github", externalId: "gh_diff" }],
    });
    idents = await getUserIdentities(userId);
    expect(idents.map((i) => `${i.kind}:${i.externalId}`)).toEqual(["github:gh_diff"]);

    const events = (await eventsFor(userId)).slice(baselineEventCount);
    const added = events.filter((e) => e.eventType === "identity_added");
    const removed = events.filter((e) => e.eventType === "identity_removed");
    // First update: added github. Second update: removed slack.
    expect(added).toHaveLength(1);
    expect(removed).toHaveLength(1);
    expect(added[0]!.afterJson).toContain("github");
    expect(removed[0]!.afterJson).toBeNull();
  });

  test("update with emailAliases diff emits email_added / email_removed", async () => {
    const created = await callTool(server, "manage-user", {
      action: "create",
      name: "Alias Diff",
      email: "ad@example.com",
      emailAliases: ["a@example.com"],
    });
    const userId = textOf(created).match(/"id":\s*"([^"]+)"/)![1];
    const baselineEventCount = (await eventsFor(userId)).length;

    // Update aliases: remove a@, add b@.
    await callTool(server, "manage-user", {
      action: "update",
      userId,
      emailAliases: ["b@example.com"],
    });

    const events = (await eventsFor(userId)).slice(baselineEventCount);
    const added = events.filter((e) => e.eventType === "email_added");
    const removed = events.filter((e) => e.eventType === "email_removed");
    expect(added).toHaveLength(1);
    expect(removed).toHaveLength(1);
    expect(added[0]!.afterJson).toContain("b@example.com");
  });

  test("non-lead caller is rejected", async () => {
    const result = await callTool(server, "manage-user", { action: "list" }, WORKER_ID);
    // NEW CONTRACT: failures set isError=true (derived from ok=false) and
    // structuredContent.success=false — not just prose in content.text.
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("Only the lead agent");
    expect(structuredOf(result)).toMatchObject({ success: false });
  });

  test("tone-only update preserves language, verbosity and sibling metadata keys", async () => {
    const created = await createUser({
      name: "Comms Merge",
      metadata: {
        customerId: "abc123",
        comms: { tone: "formal", language: "English", verbosity: "short" },
      },
    });

    const result = await callTool(server, "manage-user", {
      action: "update",
      userId: created.id,
      comms: { tone: "casual" },
    });

    expect(result.isError).toBe(false);
    const user = structuredOf(result).user as { metadata: Record<string, unknown> | null };
    expect(user.metadata).toEqual({
      customerId: "abc123",
      comms: { tone: "casual", language: "English", verbosity: "short" },
    });
  });

  test.each([
    "create",
    "update",
  ])("%s applies explicit metadata before the comms patch", async (action) => {
    const created =
      action === "update"
        ? await createUser({
            name: "Comms Original",
            metadata: { replaced: true, comms: { language: "Spanish" } },
          })
        : undefined;
    const result = await callTool(server, "manage-user", {
      action,
      userId: created?.id,
      name: "Comms Metadata First",
      metadata: {
        customerId: "abc123",
        comms: { tone: "formal", language: "English", verbosity: "short" },
      },
      comms: { tone: "casual", verbosity: null },
    });

    expect(result.isError).toBe(false);
    const user = structuredOf(result).user as { metadata: Record<string, unknown> | null };
    expect(user.metadata).toEqual({
      customerId: "abc123",
      comms: { tone: "casual", language: "English" },
    });
  });

  test("update with comms: null removes only the comms key", async () => {
    const created = await createUser({
      name: "Comms Remove",
      metadata: { customerId: "abc123", comms: { tone: "formal" } },
    });

    const result = await callTool(server, "manage-user", {
      action: "update",
      userId: created.id,
      comms: null,
    });

    expect(result.isError).toBe(false);
    const user = structuredOf(result).user as { metadata: Record<string, unknown> | null };
    expect(user.metadata).toEqual({ customerId: "abc123" });
  });
});
