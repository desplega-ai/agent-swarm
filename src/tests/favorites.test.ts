import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import { unlink } from "node:fs/promises";
import { Readable } from "node:stream";
import {
  closeDb,
  createPage,
  createUser,
  getDb,
  getDbClient,
  initDb,
  listFavorites,
  listUserFavorites,
  setFavorite,
  setUserFavorite,
} from "../be/db";
import { handleFavorites } from "../http/favorites";
import { getPathSegments, parseQueryParams } from "../http/utils";
import type { HttpRequestAuth } from "../utils/request-auth-context";
import { setRequestAuth } from "../utils/request-auth-context";

const TEST_DB_PATH = "./test-favorites.sqlite";

function jsonReq(
  method: string,
  url: string,
  body?: unknown,
): Readable & { method: string; url: string; headers: Record<string, string> } {
  const raw = body === undefined ? "" : JSON.stringify(body);
  const req = Readable.from(raw ? [Buffer.from(raw)] : []) as Readable & {
    method: string;
    url: string;
    headers: Record<string, string>;
  };
  req.method = method;
  req.url = url;
  req.headers = { "content-type": "application/json" };
  return req;
}

const OPERATOR: HttpRequestAuth = { kind: "operator", fingerprint: "op:test-hosted-ui" };

/** One favorites call as the dashboard makes it, optionally naming its picked user. */
async function callFavorites(
  method: "GET" | "PUT",
  url: string,
  auth: HttpRequestAuth,
  opts: { body?: unknown; dashboardUserId?: string } = {},
) {
  const req = jsonReq(method, url, opts.body);
  if (opts.dashboardUserId) req.headers["x-swarm-user-id"] = opts.dashboardUserId;
  setRequestAuth(req, auth);
  const recorder = resRecorder();
  await handleFavorites(
    req,
    recorder.res as never,
    getPathSegments(req.url),
    parseQueryParams(req.url),
    undefined,
  );
  return recorder.result();
}

function resRecorder() {
  let statusCode = 200;
  const chunks: string[] = [];
  return {
    res: {
      setHeader: () => {},
      writeHead: (code: number) => {
        statusCode = code;
      },
      end: (chunk?: string) => {
        if (chunk) chunks.push(chunk);
      },
    },
    result: () => ({
      statusCode,
      body: chunks.length > 0 ? JSON.parse(chunks.join("")) : null,
    }),
  };
}

describe("favorites and page slug resolution", () => {
  beforeAll(async () => {
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        await unlink(`${TEST_DB_PATH}${suffix}`);
      } catch {}
    }
    initDb(TEST_DB_PATH);
  });

  afterAll(async () => {
    closeDb();
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        await unlink(`${TEST_DB_PATH}${suffix}`);
      } catch {}
    }
  });
  test("dashboard users on the shared operator key keep separate favorites", async () => {
    const alice = await createUser({ name: "Dashboard Alice" });
    const bob = await createUser({ name: "Dashboard Bob" });
    const put = (dashboardUserId: string | undefined, itemId: string) =>
      callFavorites("PUT", "/api/favorites", OPERATOR, {
        body: { itemType: "workflow", itemId, favorite: true },
        dashboardUserId,
      });
    const list = async (dashboardUserId?: string) =>
      (
        await callFavorites("GET", "/api/favorites?itemType=workflow", OPERATOR, {
          dashboardUserId,
        })
      ).body.favoriteIds;

    expect((await put(alice.id, "wf-alice")).statusCode).toBe(200);
    expect((await put(bob.id, "wf-bob")).statusCode).toBe(200);

    expect(await list(alice.id)).toEqual(["wf-alice"]);
    expect(await list(bob.id)).toEqual(["wf-bob"]);
    // A tab with no picked user keeps the shared operator set, untouched.
    expect(await list()).not.toContain("wf-alice");
    expect(await list()).not.toContain("wf-bob");

    const [row] = await listFavorites({ favoriteScope: `user:${alice.id}`, itemType: "workflow" });
    expect(row).toMatchObject({ userId: alice.id, createdBy: alice.id });
  });

  test("the dashboard user header is ignored without operator dashboard auth", async () => {
    const alice = await createUser({ name: "Token Alice" });
    const mallory = await createUser({ name: "Token Mallory" });
    // A user token cannot write into another user's favorites.
    const res = await callFavorites(
      "PUT",
      "/api/favorites",
      { kind: "user", userId: mallory.id, user: mallory },
      {
        body: { itemType: "page", itemId: "spoofed-page", favorite: true },
        dashboardUserId: alice.id,
      },
    );
    expect(res.statusCode).toBe(200);
    expect(await listUserFavorites({ userId: alice.id, itemType: "page" })).toHaveLength(0);
    expect(
      (await listUserFavorites({ userId: mallory.id, itemType: "page" })).map((f) => f.itemId),
    ).toEqual(["spoofed-page"]);

    // An agent-authored page session runs on the operator key; it gets no user scope.
    await callFavorites(
      "PUT",
      "/api/favorites",
      { ...OPERATOR, page: { id: "page-x", executionAgentId: "agent-x" } },
      {
        body: { itemType: "page", itemId: "page-session-page", favorite: true },
        dashboardUserId: alice.id,
      },
    );
    expect(await listUserFavorites({ userId: alice.id, itemType: "page" })).toHaveLength(0);
  });

  test("an unknown or suspended dashboard user falls back to the operator set", async () => {
    const suspended = await createUser({ name: "Suspended Dashboard User" });
    await getDbClient().run("UPDATE users SET status = 'suspended' WHERE id = ?", [suspended.id]);
    for (const dashboardUserId of [suspended.id, "no-such-user"]) {
      const res = await callFavorites("PUT", "/api/favorites", OPERATOR, {
        body: { itemType: "schedule", itemId: `fallback-${dashboardUserId}`, favorite: true },
        dashboardUserId,
      });
      expect(res.body.row).toMatchObject({ itemId: `fallback-${dashboardUserId}` });
      expect(res.body.row.userId).toBeUndefined();
    }
    expect(await listUserFavorites({ userId: suspended.id })).toHaveLength(0);
  });

  test("migration 205 copies shared operator favorites to each active user and drops orphans", async () => {
    const db = getDbClient();
    await db.run("DELETE FROM user_favorites");
    const active = await createUser({ name: "Migrated Active" });
    const suspended = await createUser({ name: "Migrated Suspended" });
    await db.run("UPDATE users SET status = 'suspended' WHERE id = ?", [suspended.id]);
    const page = await createPage({
      agentId: "agent-migrate",
      slug: `migrated-${crypto.randomUUID().slice(0, 8)}`,
      title: "Migrated",
      contentType: "text/html",
      authMode: "public",
      body: "<p>x</p>",
    });
    await setFavorite({
      favoriteScope: "operator",
      itemType: "page",
      itemId: page.id,
      favorite: true,
    });
    await setFavorite({
      favoriteScope: "operator",
      itemType: "workflow",
      itemId: "gone-workflow",
      favorite: true,
    });
    // An existing per-user row is kept as is.
    await setUserFavorite({ userId: active.id, itemType: "page", itemId: page.id, favorite: true });

    getDb().exec(
      await Bun.file(
        new URL("../be/migrations/205_favorites_per_dashboard_user.sql", import.meta.url),
      ).text(),
    );

    expect((await listFavorites({ favoriteScope: "operator" })).map((f) => f.itemId)).toEqual([
      page.id,
    ]);
    expect(
      (await listUserFavorites({ userId: active.id })).map((f) => [f.itemType, f.itemId]),
    ).toEqual([["page", page.id]]);
    expect(await listUserFavorites({ userId: suspended.id })).toHaveLength(0);
  });
});
