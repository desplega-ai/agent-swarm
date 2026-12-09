/**
 * Coverage for password-protected Pages auth (#8) and admin password visibility (#10):
 *   - No WWW-Authenticate header is ever sent on /p/:id, /p/:id.json, or /p/:id/unlock.
 *   - Browser navigations (Accept: text/html) get a clean HTML password form on 401.
 *   - Programmatic clients still work with ?key= and Authorization: Basic headers.
 *   - POST /p/:id/unlock verifies the password, mints the HttpOnly cookie, and returns clean errors.
 *   - New/reset page passwords persist an AES-256-GCM encrypted copy without ever leaking it
 *     in list/get/resolve/meta/public JSON responses.
 *   - GET /api/pages/:id/password is gated to human admins / operator only, returns
 *     `{ password: null, viewable: false }` for legacy bcrypt-only pages, and updates on reset.
 *   - Switching authMode away from "password" clears passwordEncrypted to NULL.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import { unlink } from "node:fs/promises";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { closeDb, createAgent, createUser, getDbClient, getPagePassword, initDb } from "../be/db";
import { setUserRoles } from "../be/rbac-roles";
import { mintToken } from "../be/users";
import { handleCore } from "../http/core";
import { handlePages } from "../http/pages";
import { handlePagesPublic } from "../http/pages-public";
import { getPathSegments, parseQueryParams } from "../http/utils";
import { signPageSession } from "../utils/page-session";
import { listenOnFreePort } from "./test-net";

const TEST_DB_PATH = "./test-pages-password-auth.sqlite";
const API_KEY = "example-test-pages-pw-auth-key-98765";
let BASE = "";

function createTestServer(): Server {
  return createHttpServer(async (req: IncomingMessage, res: ServerResponse) => {
    const pathSegments = getPathSegments(req.url || "");
    const queryParams = parseQueryParams(req.url || "");
    const myAgentId = req.headers["x-agent-id"] as string | undefined;
    if (await handleCore(req, res, myAgentId, API_KEY)) return;
    if (await handlePagesPublic(req, res, pathSegments, queryParams)) return;
    if (await handlePages(req, res, pathSegments, queryParams, myAgentId)) return;
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  });
}

function basicAuth(password: string): string {
  return `Basic ${Buffer.from(`viewer:${password}`).toString("base64")}`;
}

function cookiePair(setCookie: string | null): string {
  expect(setCookie).toBeTruthy();
  return setCookie!.split(";")[0]!;
}

describe("Password-protected Pages auth and admin password visibility", () => {
  let server: Server;
  let ownerAgentId = "";
  let leadAgentId = "";
  let adminToken = "";
  let requesterToken = "";

  const opHeaders = (extra: Record<string, string> = {}) => ({
    Authorization: `Bearer ${API_KEY}`,
    "Content-Type": "application/json",
    ...extra,
  });

  beforeAll(async () => {
    process.env.PAGE_SESSION_SECRET = "example-test-pages-pw-auth-session-secret";
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        await unlink(`${TEST_DB_PATH}${suffix}`);
      } catch {}
    }
    initDb(TEST_DB_PATH);

    const owner = await createAgent({ name: "pw-owner", isLead: false, status: "idle" });
    ownerAgentId = owner.id;
    const lead = await createAgent({ name: "pw-lead", isLead: true, status: "idle" });
    leadAgentId = lead.id;

    const adminUser = await createUser({ name: "Admin Alice" });
    await setUserRoles(adminUser.id, ["admin"], null);
    adminToken = (await mintToken(adminUser.id, "admin-key", { type: "operator" })).plaintext;

    const requesterUser = await createUser({ name: "Requester Bob" });
    await setUserRoles(requesterUser.id, ["requester"], null);
    requesterToken = (await mintToken(requesterUser.id, "requester-key", { type: "operator" }))
      .plaintext;

    server = createTestServer();
    const port = await listenOnFreePort(server);
    BASE = `http://localhost:${port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeDb();
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        await unlink(`${TEST_DB_PATH}${suffix}`);
      } catch {}
    }
  });

  async function createPasswordPage(
    slug: string,
    password: string,
    extra: Record<string, unknown> = {},
  ): Promise<string> {
    const res = await fetch(`${BASE}/api/pages`, {
      method: "POST",
      headers: opHeaders({ "X-Agent-ID": ownerAgentId }),
      body: JSON.stringify({
        slug,
        title: `Secret ${slug}`,
        contentType: "text/html",
        authMode: "password",
        password,
        body: `<h1>Unlocked ${slug}</h1>`,
        ...extra,
      }),
    });
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  }

  test("never sends WWW-Authenticate on /p/:id, /p/:id.json, or /p/:id/unlock", async () => {
    const id = await createPasswordPage("no-basic-popup", "correct-horse-battery");

    const jsonNoAuth = await fetch(`${BASE}/p/${id}.json`);
    expect(jsonNoAuth.status).toBe(401);
    expect(jsonNoAuth.headers.get("www-authenticate")).toBeNull();
    expect(await jsonNoAuth.json()).toEqual({ error: "password required" });

    const jsonWrong = await fetch(`${BASE}/p/${id}.json?key=wrong`);
    expect(jsonWrong.status).toBe(401);
    expect(jsonWrong.headers.get("www-authenticate")).toBeNull();
    expect(await jsonWrong.json()).toEqual({ error: "incorrect password" });

    const apiWrong = await fetch(`${BASE}/p/${id}?key=wrong`, {
      headers: { Accept: "*/*" },
    });
    expect(apiWrong.status).toBe(401);
    expect(apiWrong.headers.get("www-authenticate")).toBeNull();
    expect(await apiWrong.json()).toEqual({ error: "incorrect password" });

    const basicWrong = await fetch(`${BASE}/p/${id}`, {
      headers: { Accept: "*/*", Authorization: basicAuth("wrong") },
    });
    expect(basicWrong.status).toBe(401);
    expect(basicWrong.headers.get("www-authenticate")).toBeNull();
    expect(await basicWrong.json()).toEqual({ error: "incorrect password" });

    const unlockWrong = await fetch(`${BASE}/p/${id}/unlock`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "wrong" }),
    });
    expect(unlockWrong.status).toBe(401);
    expect(unlockWrong.headers.get("www-authenticate")).toBeNull();
    expect(await unlockWrong.json()).toEqual({ error: "incorrect password" });
  });

  test("browser navigation to /p/:id renders an HTML password form without leaking page content", async () => {
    const id = await createPasswordPage("browser-prompt", "secret-browser-pass");

    const prompt = await fetch(`${BASE}/p/${id}`, {
      headers: {
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Sec-Fetch-Dest": "document",
      },
    });
    expect(prompt.status).toBe(401);
    expect(prompt.headers.get("www-authenticate")).toBeNull();
    expect(prompt.headers.get("content-type")).toContain("text/html");
    const html = await prompt.text();
    expect(html).toContain("Password required");
    expect(html).toContain(`/p/${id}/unlock`);
    expect(html).not.toContain("Unlocked browser-prompt");
    expect(html).not.toContain("Secret browser-prompt");

    const wrongHtml = await fetch(`${BASE}/p/${id}?key=nope`, {
      headers: { Accept: "text/html" },
    });
    expect(wrongHtml.status).toBe(401);
    expect(wrongHtml.headers.get("www-authenticate")).toBeNull();
    expect(await wrongHtml.text()).toContain("Incorrect password");
  });

  test("POST /p/:id/unlock verifies password and mints a working session cookie (JSON and form)", async () => {
    const password = "unlock-via-endpoint-42";
    const id = await createPasswordPage("unlock-flow", password);

    const unlocked = await fetch(`${BASE}/p/${id}/unlock`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password }),
    });
    expect(unlocked.status).toBe(200);
    expect(unlocked.headers.get("cache-control")).toBe("no-store");
    expect(await unlocked.json()).toEqual({ ok: true });
    const cookie = cookiePair(unlocked.headers.get("set-cookie"));
    expect(cookie.startsWith(`page_session_${id}=`)).toBe(true);

    const pageRes = await fetch(`${BASE}/p/${id}`, { headers: { Cookie: cookie } });
    expect(pageRes.status).toBe(200);
    expect(await pageRes.text()).toContain("Unlocked unlock-flow");

    const jsonRes = await fetch(`${BASE}/p/${id}.json`, { headers: { Cookie: cookie } });
    expect(jsonRes.status).toBe(200);
    const meta = (await jsonRes.json()) as Record<string, unknown>;
    expect(meta.id).toBe(id);
    expect(meta).not.toHaveProperty("passwordEncrypted");
    expect(meta).not.toHaveProperty("passwordHash");

    // Non-JS form fallback also works.
    const formWrong = await fetch(`${BASE}/p/${id}/unlock`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "password=bad",
      redirect: "manual",
    });
    expect(formWrong.status).toBe(401);
    expect(formWrong.headers.get("www-authenticate")).toBeNull();
    expect(await formWrong.text()).toContain("Incorrect password");

    const formOk = await fetch(`${BASE}/p/${id}/unlock`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: `password=${encodeURIComponent(password)}`,
      redirect: "manual",
    });
    expect(formOk.status).toBe(303);
    expect(formOk.headers.get("location")).toBe(`/p/${id}`);
    expect(formOk.headers.get("set-cookie")).toContain(`page_session_${id}=`);
  });

  test("preserves backward compatibility for programmatic Authorization: Basic and ?key=", async () => {
    const password = "compat-basic-pw";
    const id = await createPasswordPage("compat-basic", password);

    const viaBasic = await fetch(`${BASE}/p/${id}`, {
      headers: { Authorization: basicAuth(password) },
    });
    expect(viaBasic.status).toBe(200);
    expect(viaBasic.headers.get("set-cookie")).toContain(`page_session_${id}=`);
    expect(await viaBasic.text()).toContain("Unlocked compat-basic");

    const viaQuery = await fetch(`${BASE}/p/${id}?key=${encodeURIComponent(password)}`);
    expect(viaQuery.status).toBe(200);
    expect(await viaQuery.text()).toContain("Unlocked compat-basic");
  });

  test("POST /p/:id/unlock rejects non-password pages with 400", async () => {
    const res = await fetch(`${BASE}/api/pages`, {
      method: "POST",
      headers: opHeaders({ "X-Agent-ID": ownerAgentId }),
      body: JSON.stringify({
        slug: "authed-no-unlock",
        title: "Authed",
        contentType: "text/html",
        authMode: "authed",
        body: "<p>authed</p>",
      }),
    });
    const { id } = (await res.json()) as { id: string };

    const unlock = await fetch(`${BASE}/p/${id}/unlock`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "anything" }),
    });
    expect(unlock.status).toBe(400);
  });

  test("stores encrypted password, never leaks it on page reads, and gates GET /api/pages/:id/password to admins", async () => {
    const password = "top-secret-page-pass-99";
    const id = await createPasswordPage("encrypted-pw", password);

    // Raw DB holds ciphertext, never plaintext.
    const rawRow = await getDbClient().get<{ passwordEncrypted: string | null }>(
      `SELECT "passwordEncrypted" FROM pages WHERE id = ?`,
      [id],
    );
    expect(rawRow?.passwordEncrypted).toBeTruthy();
    expect(rawRow?.passwordEncrypted).not.toBe(password);
    expect(await getPagePassword(id)).toEqual({
      authMode: "password",
      password,
      viewable: true,
    });

    // None of the standard page endpoints ever leak passwordEncrypted or plaintext.
    for (const path of [
      `/api/pages`,
      `/api/pages?fields=full`,
      `/api/pages/${id}`,
      `/api/pages/${id}/meta`,
      `/api/pages/resolve?slug=encrypted-pw`,
    ]) {
      const res = await fetch(`${BASE}${path}`, { headers: opHeaders() });
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).not.toContain("passwordEncrypted");
      expect(text).not.toContain(password);
    }

    // GET /api/pages/:id exposes the safe boolean hasViewablePassword: true.
    const detail = (await (
      await fetch(`${BASE}/api/pages/${id}`, { headers: opHeaders() })
    ).json()) as { hasViewablePassword?: boolean };
    expect(detail.hasViewablePassword).toBe(true);

    // Operator (no X-Agent-ID) can reveal.
    const opReveal = await fetch(`${BASE}/api/pages/${id}/password`, {
      headers: { Authorization: `Bearer ${API_KEY}` },
    });
    expect(opReveal.status).toBe(200);
    expect(opReveal.headers.get("cache-control")).toBe("no-store");
    expect(await opReveal.json()).toEqual({ password, viewable: true });

    // Admin user can reveal.
    const adminReveal = await fetch(`${BASE}/api/pages/${id}/password`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(adminReveal.status).toBe(200);
    expect(await adminReveal.json()).toEqual({ password, viewable: true });

    // Non-admin user is denied (403).
    const requesterReveal = await fetch(`${BASE}/api/pages/${id}/password`, {
      headers: { Authorization: `Bearer ${requesterToken}` },
    });
    expect(requesterReveal.status).toBe(403);

    // Worker and lead agents with X-Agent-ID are denied (403).
    for (const agent of [ownerAgentId, leadAgentId]) {
      const agentReveal = await fetch(`${BASE}/api/pages/${id}/password`, {
        headers: { Authorization: `Bearer ${API_KEY}`, "X-Agent-ID": agent },
      });
      expect(agentReveal.status).toBe(403);
    }

    // Guest page session is denied (403).
    const guestSession = await signPageSession({
      pageId: id,
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    const guestReveal = await fetch(`${BASE}/api/pages/${id}/password`, {
      headers: {
        Authorization: `Bearer ${API_KEY}`,
        "X-Page-Session": guestSession,
        "X-Page-Id": id,
      },
    });
    expect(guestReveal.status).toBe(403);
  });

  test("legacy bcrypt-only page returns viewable: false and becomes viewable after admin reset", async () => {
    const legacyPassword = "legacy-bcrypt-only-pw";
    const id = await createPasswordPage("legacy-pw", legacyPassword);

    // Simulate a pre-migration page: clear passwordEncrypted while keeping passwordHash.
    await getDbClient().run(`UPDATE pages SET "passwordEncrypted" = NULL WHERE id = ?`, [id]);

    const detailBefore = (await (
      await fetch(`${BASE}/api/pages/${id}`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      })
    ).json()) as { hasViewablePassword?: boolean };
    expect(detailBefore.hasViewablePassword).toBe(false);

    const legacyReveal = await fetch(`${BASE}/api/pages/${id}/password`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(legacyReveal.status).toBe(200);
    expect(await legacyReveal.json()).toEqual({ password: null, viewable: false });

    // Non-admin cannot reset the password via PUT /api/pages/:id.
    const requesterReset = await fetch(`${BASE}/api/pages/${id}`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${requesterToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ password: "should-not-apply" }),
    });
    expect(requesterReset.status).toBe(403);

    // Admin resets the password via PUT /api/pages/:id.
    const newPassword = "fresh-reset-password-2026";
    const adminReset = await fetch(`${BASE}/api/pages/${id}`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${adminToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ password: newPassword }),
    });
    expect(adminReset.status).toBe(200);

    // Immediately viewable and copyable for admins.
    const afterReveal = await fetch(`${BASE}/api/pages/${id}/password`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(afterReveal.status).toBe(200);
    expect(await afterReveal.json()).toEqual({ password: newPassword, viewable: true });

    // Old password fails; new password unlocks cleanly.
    const oldTry = await fetch(`${BASE}/p/${id}/unlock`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: legacyPassword }),
    });
    expect(oldTry.status).toBe(401);

    const newTry = await fetch(`${BASE}/p/${id}/unlock`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: newPassword }),
    });
    expect(newTry.status).toBe(200);
  });

  test("switching authMode away from password clears passwordEncrypted to NULL", async () => {
    const id = await createPasswordPage("clear-on-mode-change", "temporary-secret");

    const before = await getDbClient().get<{ passwordEncrypted: string | null }>(
      `SELECT "passwordEncrypted" FROM pages WHERE id = ?`,
      [id],
    );
    expect(before?.passwordEncrypted).toBeTruthy();

    // Update only authMode to "public" without sending password: null.
    const update = await fetch(`${BASE}/api/pages/${id}`, {
      method: "PUT",
      headers: opHeaders(),
      body: JSON.stringify({ authMode: "public" }),
    });
    expect(update.status).toBe(200);

    const after = await getDbClient().get<{ passwordEncrypted: string | null }>(
      `SELECT "passwordEncrypted" FROM pages WHERE id = ?`,
      [id],
    );
    expect(after?.passwordEncrypted).toBeNull();

    // Password endpoint now rejects with 400 because the page is no longer password-protected.
    const reveal = await fetch(`${BASE}/api/pages/${id}/password`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(reveal.status).toBe(400);
  });

  test("GET /api/pages/:id/password returns 404 for unknown page", async () => {
    const res = await fetch(`${BASE}/api/pages/${crypto.randomUUID()}/password`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(res.status).toBe(404);
  });
});
