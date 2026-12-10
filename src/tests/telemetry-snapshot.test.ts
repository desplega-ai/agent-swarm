import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import {
  closeDb,
  createAgent,
  createTaskExtended,
  createUser,
  getDbClient,
  initDb,
} from "../be/db";
import { attachRole, detachRole } from "../be/rbac-roles";
import { linkIdentity, mintToken, revokeToken } from "../be/users";
import { _resetTelemetryStateForTests, initTelemetry } from "../telemetry";
import { emitOrgSnapshotIfDue, LAST_SNAPSHOT_KEY } from "../telemetry-snapshot";

// initTelemetry no-ops when ANONYMIZED_TELEMETRY=false, and the CI env may set it.
process.env.ANONYMIZED_TELEMETRY = "true";

const TEST_DB_PATH = "./test-telemetry-snapshot.sqlite";
const ACTOR = { kind: "system", id: "telemetry-snapshot-test" } as const;
const DAY_MS = 24 * 60 * 60_000;

async function removeTestDb(): Promise<void> {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await unlink(TEST_DB_PATH + suffix);
    } catch {
      // File does not exist.
    }
  }
}

function memoryConfig(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  return {
    store,
    get: async (key: string) => store.get(key),
    set: async (key: string, value: string) => {
      store.set(key, value);
    },
  };
}

/** Fixture: 3 active users, 1 suspended, 1 invited, 2 agents, 1 live sheet, 1 old board. */
async function seedFixture() {
  const admin = await createUser({ name: "Admin Person", email: "admin.person@corp.example" });
  const tokenUser = await createUser({ name: "Token Person" });
  const revokedUser = await createUser({ name: "Revoked Person" });
  const suspended = await createUser({
    name: "Suspended Person",
    email: "suspended@corp.example",
    status: "suspended",
  });
  const invited = await createUser({ name: "Invited Person", status: "invited" });
  for (const user of [tokenUser, revokedUser, suspended, invited]) {
    await detachRole(user.id, "admin");
    await attachRole(user.id, "requester");
  }

  await mintToken(tokenUser.id, "live", ACTOR);
  const revoked = await mintToken(revokedUser.id, "revoked", ACTOR);
  const revokedRow = await getDbClient().get<{ id: string }>(
    "SELECT id FROM user_tokens WHERE userId = ?",
    [revokedUser.id],
  );
  await revokeToken(revokedRow?.id ?? revoked.tokenId, ACTOR);

  await linkIdentity(admin.id, "slack", "U-ADMIN", ACTOR);
  await linkIdentity(admin.id, "github", "admin-gh", ACTOR);
  await linkIdentity(tokenUser.id, "composio", "c-1", ACTOR);
  await linkIdentity(tokenUser.id, "kapso", "k-1", ACTOR);
  await linkIdentity(revokedUser.id, "jira", "j-1", ACTOR);
  await linkIdentity(revokedUser.id, "linear", "l-1", ACTOR);
  await linkIdentity(revokedUser.id, "gitlab", "g-1", ACTOR);
  // A suspended user's links and an invited user's links do not count.
  await linkIdentity(suspended.id, "slack", "U-SUSPENDED", ACTOR);

  await createAgent({
    id: "aaaa0000-0000-4000-8000-0000000000a1",
    name: "A1",
    isLead: true,
    status: "idle",
  });
  await createAgent({
    id: "bbbb0000-0000-4000-8000-0000000000b1",
    name: "B1",
    isLead: false,
    status: "idle",
  });

  // Two recent tasks by one user, one recent by another, one old by a third.
  const recentA = await createTaskExtended("recent a", { requestedByUserId: admin.id });
  await createTaskExtended("recent a again", { requestedByUserId: admin.id });
  await createTaskExtended("recent b", { requestedByUserId: revokedUser.id });
  const old = await createTaskExtended("old", { requestedByUserId: tokenUser.id });
  await getDbClient().run("UPDATE agent_tasks SET createdAt = ? WHERE id = ?", [
    new Date(Date.now() - 10 * DAY_MS).toISOString(),
    old.id,
  ]);
  expect(recentA.id).toBeTruthy();

  // A recent sheet, a deleted sheet and an old board: only live ones count.
  const now = new Date().toISOString();
  const oldIso = new Date(Date.now() - 10 * DAY_MS).toISOString();
  const insertObject = (
    id: string,
    kind: string,
    path: string,
    at: string,
    deletedAt: string | null,
  ) =>
    getDbClient().run(
      `INSERT INTO primitive_objects (id, kind, orgId, driveId, path, title, createdAt, updatedAt, deletedAt)
       VALUES (?, ?, 'org', 'drive', ?, 'Secret Plan', ?, ?, ?)`,
      [id, kind, path, at, at, deletedAt],
    );
  await insertObject("sheet-live", "sheet", "plans/secret-plan.sheet.json", now, null);
  await insertObject("sheet-gone", "sheet", "plans/gone.sheet.json", now, now);
  await insertObject("board-old", "board", "plans/old.excalidraw", oldIso, null);
  return { admin, tokenUser, revokedUser, suspended, invited };
}

describe("org snapshot", () => {
  const originalFetch = globalThis.fetch;
  let sent: Array<{ event: string; properties: Record<string, unknown> }>;

  beforeEach(async () => {
    closeDb();
    await removeTestDb();
    initDb(TEST_DB_PATH);
    _resetTelemetryStateForTests();
    process.env.ANONYMIZED_TELEMETRY = "true";
    sent = [];
    globalThis.fetch = (async (_url: string, init?: { body?: string }) => {
      if (init?.body) sent.push(JSON.parse(init.body));
      return new Response(null, { status: 204 });
    }) as typeof fetch;
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    process.env.ANONYMIZED_TELEMETRY = "true";
    _resetTelemetryStateForTests();
    closeDb();
    await removeTestDb();
  });

  async function boot(config = memoryConfig({ telemetry_installation_id: "install_snapshot" })) {
    await initTelemetry("api-server", config.get, config.set, { generateIfMissing: true });
    return config;
  }

  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

  test("the payload has no @, no email local part, no name and no raw user ID", async () => {
    const { admin, tokenUser } = await seedFixture();
    const config = await boot();
    expect(await emitOrgSnapshotIfDue({ getConfig: config.get, setConfig: config.set })).toBe(true);
    await tick();

    // Seeding fires task events after boot; only the snapshot is under test.
    const snapshots = sent.filter((e) => e.event === "org.snapshot");
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]?.properties).toMatchObject({
      users_total: 3,
      agents_total: 2,
      sheets_total: 1,
      sheets_created_7d: 1,
      sheets_edited_7d: 1,
      boards_total: 1,
      boards_created_7d: 0,
      boards_edited_7d: 0,
    });
    const text = JSON.stringify(snapshots[0]);
    expect(text).not.toContain("@");
    for (const secret of [
      admin.id,
      tokenUser.id,
      "admin.person",
      "Admin Person",
      "corp.example",
      "secret-plan",
      "Secret Plan",
    ]) {
      expect(text).not.toContain(secret);
    }
  });

  test("one send per 24 hours, across a simulated restart", async () => {
    await seedFixture();
    const config = await boot();
    const t0 = Date.parse("2026-10-01T00:00:00.000Z");
    const deps = (now: number) => ({
      getConfig: config.get,
      setConfig: config.set,
      now: () => now,
    });

    expect(await emitOrgSnapshotIfDue(deps(t0))).toBe(true);
    expect(config.store.get(LAST_SNAPSHOT_KEY)).toBe(new Date(t0).toISOString());
    expect(await emitOrgSnapshotIfDue(deps(t0 + 60_000))).toBe(false);

    // Restart: module state is gone, the stored timestamp is what remains.
    _resetTelemetryStateForTests();
    await boot(config);
    expect(await emitOrgSnapshotIfDue(deps(t0 + DAY_MS - 60_000))).toBe(false);
    expect(await emitOrgSnapshotIfDue(deps(t0 + DAY_MS + 60_000))).toBe(true);
    await tick();
    expect(sent.filter((e) => e.event === "org.snapshot")).toHaveLength(2);
  });

  // A proxy still on the old catalog answers 400 unknown_property for the six
  // object counts. The snapshot must still arrive with the fields it knows.
  function oldCatalogProxy(code = "unknown_property") {
    globalThis.fetch = (async (_url: string, init?: { body?: string }) => {
      const body = JSON.parse(init?.body ?? "{}");
      sent.push(body);
      if (body.event === "org.snapshot" && "sheets_total" in body.properties) {
        return Response.json({ code, message: "rejected" }, { status: 400 });
      }
      return new Response(null, { status: 204 });
    }) as typeof fetch;
  }
  const OBJECT_COUNT_KEYS = [
    "sheets_total",
    "sheets_created_7d",
    "sheets_edited_7d",
    "boards_total",
    "boards_created_7d",
    "boards_edited_7d",
  ];

  test("an old-catalog proxy still gets the snapshot, without the object counts", async () => {
    await seedFixture();
    const config = await boot();
    oldCatalogProxy();
    expect(await emitOrgSnapshotIfDue({ getConfig: config.get, setConfig: config.set })).toBe(true);
    await tick();

    const snapshots = sent.filter((e) => e.event === "org.snapshot");
    expect(snapshots).toHaveLength(2);
    expect(snapshots[0]?.properties).toHaveProperty("sheets_total", 1);
    const retry = snapshots[1]?.properties ?? {};
    expect(retry).toMatchObject({ users_total: 3, agents_total: 2 });
    for (const key of OBJECT_COUNT_KEYS) expect(retry).not.toHaveProperty(key);
  });

  test("any other 400 is not retried", async () => {
    await seedFixture();
    const config = await boot();
    oldCatalogProxy("invalid_property");
    expect(await emitOrgSnapshotIfDue({ getConfig: config.get, setConfig: config.set })).toBe(true);
    await tick();
    expect(sent.filter((e) => e.event === "org.snapshot")).toHaveLength(1);
  });

  test("nothing is sent or recorded when opted out", async () => {
    await seedFixture();
    process.env.ANONYMIZED_TELEMETRY = "false";
    const config = await boot(memoryConfig());
    expect(await emitOrgSnapshotIfDue({ getConfig: config.get, setConfig: config.set })).toBe(
      false,
    );
    await tick();
    expect(sent).toEqual([]);
    expect(config.store.has(LAST_SNAPSHOT_KEY)).toBe(false);
  });
});
