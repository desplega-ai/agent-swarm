import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { unlinkSync } from "node:fs";
import {
  closeDb,
  createAgent,
  createScheduledTask,
  createTaskExtended,
  createUser,
  createWorkflow,
  createWorkflowRun,
  deleteUser,
  getDbClient,
  getScheduledTaskById,
  getTaskById,
  getUserById,
  getWorkflowRun,
  initDb,
  updateWorkflowRun,
} from "../be/db";
import {
  findOrCreateUserByEmail,
  findUserByEmail,
  findUserByExternalId,
  fingerprintApiKey,
  type IdentityActor,
  linkIdentity,
  mintToken,
  resolveUserByToken,
  revokeToken,
  unlinkIdentity,
} from "../be/users";

const TEST_DB_PATH = "./test-user-identity.sqlite";

let leadAgent: Awaited<ReturnType<typeof createAgent>>;
let workerAgent: Awaited<ReturnType<typeof createAgent>>;

const SYSTEM_ACTOR: IdentityActor = { kind: "system", id: "test-suite" };
const OPERATOR_ACTOR: IdentityActor = { kind: "operator", id: "op:0000000000000000" };

async function eventsFor(userId: string): Promise<
  Array<{
    eventType: string;
    actor: string;
    beforeJson: string | null;
    afterJson: string | null;
  }>
> {
  // Order by createdAt then rowid — events emitted within the same
  // millisecond (synchronous bursts in tests) need a stable tiebreaker.
  return getDbClient().query<{
    eventType: string;
    actor: string;
    beforeJson: string | null;
    afterJson: string | null;
  }>(
    "SELECT eventType, actor, beforeJson, afterJson FROM user_identity_events WHERE userId = ? ORDER BY createdAt ASC, rowid ASC",
    [userId],
  );
}

beforeAll(async () => {
  // Best-effort cleanup of any lingering test DB from a previous crashed run.
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      unlinkSync(`${TEST_DB_PATH}${suffix}`);
    } catch {}
  }
  initDb(TEST_DB_PATH);
  leadAgent = await createAgent({ name: "TestLead", isLead: true, status: "idle" });
  workerAgent = await createAgent({ name: "TestWorker", isLead: false, status: "idle" });
});

afterAll(() => {
  closeDb();
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      unlinkSync(`${TEST_DB_PATH}${suffix}`);
    } catch {
      // ignore
    }
  }
});

describe("linkIdentity", () => {
  test("rejects duplicate (kind, externalId) — PK collision", async () => {
    const u1 = await createUser({ name: "Dup1" });
    const u2 = await createUser({ name: "Dup2" });
    await linkIdentity(u1.id, "slack", "U_DUP", SYSTEM_ACTOR);
    await expect(linkIdentity(u2.id, "slack", "U_DUP", SYSTEM_ACTOR)).rejects.toThrow();
  });
});

describe("unlinkIdentity", () => {
  test("removes the mapping and emits identity_removed", async () => {
    const u = await createUser({ name: "Unlink" });
    await linkIdentity(u.id, "slack", "U_UNLINK", SYSTEM_ACTOR);
    expect(await findUserByExternalId("slack", "U_UNLINK")).not.toBeNull();

    await unlinkIdentity(u.id, "slack", "U_UNLINK", SYSTEM_ACTOR);
    expect(await findUserByExternalId("slack", "U_UNLINK")).toBeNull();

    const events = await eventsFor(u.id);
    expect(events.map((e) => e.eventType)).toEqual(["identity_added", "identity_removed"]);
    expect(JSON.parse(events[1]!.beforeJson!)).toEqual({
      kind: "slack",
      externalId: "U_UNLINK",
    });
    expect(events[1]!.afterJson).toBeNull();
  });
});

describe("deleteUser", () => {
  test("clears requestedByUserId on tasks AND cascades user_external_ids", async () => {
    const user = await createUser({ name: "TaskOwner" });
    await linkIdentity(user.id, "slack", "U_TASKOWNER", SYSTEM_ACTOR);
    expect(await findUserByExternalId("slack", "U_TASKOWNER")).not.toBeNull();

    const task = await createTaskExtended("test task with user", {
      agentId: workerAgent.id,
      source: "slack",
      requestedByUserId: user.id,
    });
    await getDbClient().run("UPDATE agent_tasks SET created_by = ? WHERE id = ?", [
      user.id,
      task.id,
    ]);
    expect((await getTaskById(task.id))!.requestedByUserId).toBe(user.id);
    expect(
      (
        await getDbClient().get<{ created_by: string | null }>(
          "SELECT created_by FROM agent_tasks WHERE id = ?",
          [task.id],
        )
      )?.created_by,
    ).toBe(user.id);

    await deleteUser(user.id);
    expect((await getTaskById(task.id))!.requestedByUserId).toBeUndefined();
    expect(
      (
        await getDbClient().get<{ created_by: string | null }>(
          "SELECT created_by FROM agent_tasks WHERE id = ?",
          [task.id],
        )
      )?.created_by,
    ).toBeNull();
    // ON DELETE CASCADE on user_external_ids.userId should clear the mapping.
    expect(await findUserByExternalId("slack", "U_TASKOWNER")).toBeNull();
  });

  test("clears retained workflow run attribution before deleting the user", async () => {
    const user = await createUser({ name: "Workflow Trigger" });
    const workflow = await createWorkflow({
      name: `delete-user-workflow-${crypto.randomUUID()}`,
      definition: { nodes: [] },
    });
    const run = await createWorkflowRun({
      id: crypto.randomUUID(),
      workflowId: workflow.id,
      createdBy: user.id,
    });
    await updateWorkflowRun(run.id, {
      context: {
        swarm: { requestedByUserId: user.id, retained: "swarm-value" },
        retained: "root-value",
      },
    });

    expect(await deleteUser(user.id)).toBe(true);
    expect(await getUserById(user.id)).toBeNull();
    expect((await getWorkflowRun(run.id))?.createdBy).toBeUndefined();
    expect((await getWorkflowRun(run.id))?.context).toEqual({
      swarm: { retained: "swarm-value" },
      retained: "root-value",
    });
  });

  test("clears schedule attribution whose audit FKs were dropped by migration 103", async () => {
    const user = await createUser({ name: "Schedule Trigger" });
    const schedule = await createScheduledTask({
      name: `delete-user-schedule-${crypto.randomUUID()}`,
      intervalMs: 60_000,
      taskTemplate: "Run scheduled work",
      createdBy: user.id,
    });

    expect(await deleteUser(user.id)).toBe(true);
    expect((await getScheduledTaskById(schedule.id))?.createdBy).toBeUndefined();
    expect((await getScheduledTaskById(schedule.id))?.updatedBy).toBeUndefined();
  });
});

// ─── findUserByExternalId ─────────────────────────────────────────────────────

describe("findUserByExternalId", () => {
  let testUser: Awaited<ReturnType<typeof createUser>>;

  beforeAll(async () => {
    testUser = await createUser({
      name: "Resolve TestUser",
      email: "resolve-test@example.com",
    });
    await linkIdentity(testUser.id, "slack", "U_RESOLVE_SLACK", SYSTEM_ACTOR);
    await linkIdentity(testUser.id, "linear", "lin-resolve-uuid", SYSTEM_ACTOR);
    await linkIdentity(testUser.id, "github", "resolve-gh", SYSTEM_ACTOR);
    await linkIdentity(testUser.id, "gitlab", "resolve-gl", SYSTEM_ACTOR);
  });

  test("resolves by slack identity", async () => {
    const user = await findUserByExternalId("slack", "U_RESOLVE_SLACK");
    expect(user).toBeDefined();
    expect(user!.id).toBe(testUser.id);
  });

  test("kind is exact — slack externalId does not resolve under github", async () => {
    expect(await findUserByExternalId("github", "U_RESOLVE_SLACK")).toBeNull();
  });
});

// ─── findUserByEmail ──────────────────────────────────────────────────────────

describe("findUserByEmail", () => {
  test("matches primary email (case-insensitive)", async () => {
    const user = await createUser({
      name: "EmailPrimary",
      email: "primary@example.com",
    });
    expect((await findUserByEmail("primary@example.com"))!.id).toBe(user.id);
    expect((await findUserByEmail("PRIMARY@example.com"))!.id).toBe(user.id);
  });

  test("matches an emailAlias (case-insensitive)", async () => {
    const user = await createUser({
      name: "EmailAlias",
      email: "main@example.com",
      emailAliases: ["alt@example.com", "other@example.com"],
    });
    expect((await findUserByEmail("alt@example.com"))!.id).toBe(user.id);
    expect((await findUserByEmail("OTHER@EXAMPLE.COM"))!.id).toBe(user.id);
  });
});

// ─── findOrCreateUserByEmail ──────────────────────────────────────────────────

describe("findOrCreateUserByEmail", () => {
  test("creates a fresh user + emits identity_added when no match", async () => {
    const result = await findOrCreateUserByEmail(
      "new-foc@example.com",
      { name: "FocNew" },
      { kind: "system", id: "webhook:test" },
    );
    expect(result.created).toBe(true);
    expect(result.user.email).toBe("new-foc@example.com");
    expect(result.user.name).toBe("FocNew");
    const events = await eventsFor(result.user.id);
    expect(events.length).toBe(1);
    expect(events[0]!.eventType).toBe("identity_added");
    expect(events[0]!.actor).toBe("system:webhook:test");
  });

  test("returns the existing user + emits auto_merge on a second call", async () => {
    const first = await findOrCreateUserByEmail(
      "merge-foc@example.com",
      { name: "FocMerge" },
      SYSTEM_ACTOR,
    );
    expect(first.created).toBe(true);

    const second = await findOrCreateUserByEmail(
      "merge-foc@example.com",
      { name: "FocMergeRetry" },
      SYSTEM_ACTOR,
    );
    expect(second.created).toBe(false);
    expect(second.user.id).toBe(first.user.id);

    const events = await eventsFor(first.user.id);
    // identity_added (initial) + auto_merge (second call) = 2 events.
    expect(events.map((e) => e.eventType)).toEqual(["identity_added", "auto_merge"]);
  });
});

// ─── Tokens ───────────────────────────────────────────────────────────────────

describe("mintToken / revokeToken / resolveUserByToken", () => {
  test("mintToken returns aswt_-prefixed plaintext and stores hash + 4-char preview", async () => {
    const user = await createUser({ name: "TokenUser" });
    const { tokenId, plaintext } = await mintToken(user.id, "CI test", OPERATOR_ACTOR);

    expect(plaintext.startsWith("aswt_")).toBe(true);
    expect(plaintext.length).toBeGreaterThanOrEqual(25);
    expect(tokenId).toBeDefined();

    // Stored row should have hash != plaintext and preview = last 4 chars.
    const row = await getDbClient().get<{ tokenHash: string; tokenPreview: string }>(
      "SELECT tokenHash, tokenPreview FROM user_tokens WHERE id = ?",
      [tokenId],
    );
    expect(row).toBeDefined();
    expect(row!.tokenHash).not.toBe(plaintext);
    expect(row!.tokenHash.length).toBe(64); // sha256 hex
    expect(row!.tokenPreview).toBe(plaintext.slice(-4));

    // token_minted event landed with operator actor.
    const events = await eventsFor(user.id);
    expect(events.find((e) => e.eventType === "token_minted")).toBeDefined();
    expect(events.find((e) => e.eventType === "token_minted")!.actor).toBe(
      "operator:op:0000000000000000",
    );
  });

  test("resolveUserByToken returns the owning user and bumps lastUsedAt", async () => {
    const user = await createUser({ name: "ResolveTokenUser" });
    const { tokenId, plaintext } = await mintToken(user.id, null, OPERATOR_ACTOR);

    const resolved = await resolveUserByToken(plaintext);
    expect(resolved).not.toBeNull();
    expect(resolved!.id).toBe(user.id);

    const row = await getDbClient().get<{ lastUsedAt: string | null }>(
      "SELECT lastUsedAt FROM user_tokens WHERE id = ?",
      [tokenId],
    );
    expect(row!.lastUsedAt).not.toBeNull();
  });

  test("revokeToken sets revokedAt + emits token_revoked + resolveUserByToken returns null", async () => {
    const user = await createUser({ name: "RevokeUser" });
    const { tokenId, plaintext } = await mintToken(user.id, "to-revoke", OPERATOR_ACTOR);
    await revokeToken(tokenId, OPERATOR_ACTOR);

    const row = await getDbClient().get<{ revokedAt: string | null }>(
      "SELECT revokedAt FROM user_tokens WHERE id = ?",
      [tokenId],
    );
    expect(row!.revokedAt).not.toBeNull();

    expect(await resolveUserByToken(plaintext)).toBeNull();

    const events = await eventsFor(user.id);
    expect(events.map((e) => e.eventType)).toContain("token_revoked");
  });

  test("resolveUserByToken returns null for unknown plaintext", async () => {
    expect(await resolveUserByToken("aswt_unknown000000000000000000000")).toBeNull();
  });
});

// ─── fingerprintApiKey ────────────────────────────────────────────────────────

describe("fingerprintApiKey", () => {
  test("returns op:<sha256-16-hex> format", () => {
    expect(fingerprintApiKey("some-key")).toMatch(/^op:[0-9a-f]{16}$/);
    expect(fingerprintApiKey("")).toMatch(/^op:[0-9a-f]{16}$/);
  });
});

// ─── requestedByUserId on tasks ───────────────────────────────────────────────

describe("requestedByUserId in tasks", () => {
  const requesterWasInherited = async (taskId: string): Promise<number | undefined> =>
    (
      await getDbClient().get<{ requestedByUserIdInherited: number }>(
        "SELECT requestedByUserIdInherited FROM agent_tasks WHERE id = ?",
        [taskId],
      )
    )?.requestedByUserIdInherited;

  test("createTaskExtended stores requestedByUserId", async () => {
    const user = await createUser({ name: "Requester" });
    const task = await createTaskExtended("task with requester", {
      agentId: workerAgent.id,
      source: "slack",
      requestedByUserId: user.id,
    });
    const fetched = await getTaskById(task.id);
    expect(fetched!.requestedByUserId).toBe(user.id);
    expect(await requesterWasInherited(task.id)).toBe(0);
    await deleteUser(user.id);
  });

  test("requestedByUserId inherits from parent task", async () => {
    const user = await createUser({ name: "ParentRequester" });
    const parent = await createTaskExtended("parent task", {
      agentId: leadAgent.id,
      source: "slack",
      requestedByUserId: user.id,
    });
    const child = await createTaskExtended("child task", {
      agentId: workerAgent.id,
      source: "mcp",
      parentTaskId: parent.id,
    });
    const fetchedChild = await getTaskById(child.id);
    expect(fetchedChild!.requestedByUserId).toBe(user.id);
    expect(await requesterWasInherited(child.id)).toBe(1);
    await deleteUser(user.id);
  });

  test("explicit requestedByUserId overrides parent inheritance", async () => {
    const user1 = await createUser({ name: "User1" });
    const user2 = await createUser({ name: "User2" });
    const parent = await createTaskExtended("parent", {
      agentId: leadAgent.id,
      source: "slack",
      requestedByUserId: user1.id,
    });
    const child = await createTaskExtended("child", {
      agentId: workerAgent.id,
      source: "mcp",
      parentTaskId: parent.id,
      requestedByUserId: user2.id,
    });
    expect((await getTaskById(child.id))!.requestedByUserId).toBe(user2.id);
    expect(await requesterWasInherited(child.id)).toBe(0);
    await deleteUser(user1.id);
    await deleteUser(user2.id);
  });
});
