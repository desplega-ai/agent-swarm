import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDb, createTaskExtended, createUser, getDbClient, initDb, updateUser } from "../be/db";
import { ensureRbacSeedsSynced, setUserRoles } from "../be/rbac-roles";
import { getStorage } from "../be/storage";
import { mintToken } from "../be/users";
import { WEB_SESSION_LABEL } from "../be/web-login";
import { handleCore } from "../http/core";
import { handleSessions } from "../http/sessions";
import { handleUsers } from "../http/users";
import { getPathSegments, parseQueryParams } from "../http/utils";
import { handleWebLogin } from "../http/web-login";
import { WEB_COOKIE, WEB_SESSION_MARKER } from "../http/web-session";
import { listenOnFreePort } from "./test-net";

const key = "test-local-web-operator";
const setupToken = "test-setup-token-only-0123456789abcdef";
const adminPassword = "local test administrator password";
const memberPassword = "local test requester password";
const newPassword = "different local test password";
const dir = mkdtempSync(join(tmpdir(), "swarm-web-login-"));
const origin = "https://local-auth.test";
const previous = {
  WEB_AUTH_ORIGIN: process.env.WEB_AUTH_ORIGIN,
  WEB_AUTH_BOOTSTRAP_TOKEN: process.env.WEB_AUTH_BOOTSTRAP_TOKEN,
  AGENT_SWARM_API_KEY: process.env.AGENT_SWARM_API_KEY,
};
let server: Server;
let port: number;

beforeAll(async () => {
  process.env.WEB_AUTH_ORIGIN = origin;
  process.env.WEB_AUTH_BOOTSTRAP_TOKEN = setupToken;
  process.env.AGENT_SWARM_API_KEY = key;
  initDb(join(dir, "test.sqlite"));
  await ensureRbacSeedsSynced({ quiet: true });
  server = createServer(async (req, res) => {
    try {
      if (await handleCore(req, res, undefined, key)) return;
      const segments = getPathSegments(req.url || "");
      const query = parseQueryParams(req.url || "");
      if (await handleWebLogin(req, res, segments, query)) return;
      if (await handleSessions(req, res, segments, query)) return;
      if (await handleUsers(req, res, segments, query)) return;
      res.writeHead(404).end();
    } catch (error) {
      console.error(error);
      res.writeHead(500).end();
    }
  });
  port = await listenOnFreePort(server, "127.0.0.1");
});
afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  closeDb();
  rmSync(dir, { recursive: true, force: true });
  for (const [name, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

function call(
  path: string,
  method = "GET",
  body?: unknown,
  cookie?: string,
  bearer = WEB_SESSION_MARKER,
  requestOrigin: string | null = origin,
) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (bearer) headers.Authorization = `Bearer ${bearer}`;
  if (requestOrigin) headers.Origin = requestOrigin;
  if (cookie) headers.Cookie = cookie;
  return fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function cookieOf(response: Response): string {
  const header = response.headers.get("set-cookie");
  expect(header).toContain("HttpOnly");
  expect(header).toContain("Secure");
  expect(header).toContain("SameSite=Strict");
  expect(header).toContain("Max-Age=28800");
  expect(header).toStartWith(WEB_COOKIE + "=");
  return header!.split(";")[0]!;
}

describe("native web authentication through the HTTP gate", () => {
  test("one-time setup, individual roles, origin, reset, expiry, logout and legacy API credentials", async () => {
    expect((await call("/api/whoami")).status).toBe(401);
    const capability = await call("/api/auth/status");
    expect(await capability.json()).toEqual({
      enabled: true,
      authenticated: false,
      userId: null,
      bootstrapAvailable: true,
    });
    const body = {
      name: "Test admin",
      email: "admin@local.test",
      password: adminPassword,
      bootstrapToken: setupToken,
    };
    expect(
      (await call("/api/auth/bootstrap", "POST", { ...body, bootstrapToken: "wrong" })).status,
    ).toBe(401);
    expect(
      (
        await call(
          "/api/auth/bootstrap",
          "POST",
          body,
          undefined,
          WEB_SESSION_MARKER,
          "https://evil.test",
        )
      ).status,
    ).toBe(403);
    const setup = await call("/api/auth/bootstrap", "POST", body);
    expect(setup.status).toBe(200);
    const adminCookie = cookieOf(setup);
    expect(await setup.json()).toEqual({ ok: true });
    expect((await call("/api/auth/bootstrap", "POST", body)).status).toBe(409);
    const admin = await (await call("/api/whoami", "GET", undefined, adminCookie)).json();
    expect(admin.kind).toBe("user");
    expect(admin.grants.grantsAll).toBe(true);
    expect(admin.user.email).toBe(body.email);
    const credential = await getStorage().repos.users.getWebPassword(admin.user.id);
    expect(credential?.passwordHash).toStartWith("$argon2id$");
    expect(credential?.passwordHash).not.toContain(adminPassword);
    expect(JSON.stringify(admin)).not.toContain("passwordHash");

    const member = await createUser({
      name: "Requester",
      email: "member@local.test",
      status: "invited",
    });
    await setUserRoles(member.id, ["requester"], null);
    const passwordPath = `/api/auth/users/${member.id}/password`;
    expect(
      (
        await call(
          passwordPath,
          "PUT",
          { password: memberPassword },
          adminCookie,
          WEB_SESSION_MARKER,
          "https://evil.test",
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await call(
          passwordPath,
          "PUT",
          { password: memberPassword },
          adminCookie,
          WEB_SESSION_MARKER,
          null,
        )
      ).status,
    ).toBe(401);
    expect(
      (await call(passwordPath, "PUT", { password: memberPassword }, adminCookie)).status,
    ).toBe(200);

    const invalid = await call("/api/auth/login", "POST", {
      email: member.email,
      password: "wrong",
    });
    expect(invalid.status).toBe(401);
    const logged = await call("/api/auth/login", "POST", {
      email: member.email,
      password: memberPassword,
    });
    expect(logged.status).toBe(200);
    const memberCookie = cookieOf(logged);
    const who = await (await call("/api/whoami", "GET", undefined, memberCookie)).json();
    expect(who.user.id).toBe(member.id);
    expect(who.grants.grantsAll).toBe(false);
    expect(who.grants.roles).toEqual(["requester"]);

    // The cookie authenticates the owner, independently of the conversation lifecycle.
    const task = await createTaskExtended("private web chat", {
      requestedByUserId: member.id,
      source: "ui",
    });
    await getDbClient().run("UPDATE agent_tasks SET status = 'completed' WHERE id = ?", [task.id]);
    const sessionPath = `/api/sessions/${task.id}`;
    expect((await call(sessionPath, "DELETE", undefined, adminCookie)).status).toBe(403);
    expect((await call(sessionPath, "DELETE", undefined, memberCookie)).status).toBe(200);
    expect((await call("/api/whoami", "GET", undefined, memberCookie)).status).toBe(200);

    expect(
      (
        await call(
          `/api/auth/users/${admin.user.id}/password`,
          "PUT",
          { password: newPassword },
          memberCookie,
        )
      ).status,
    ).toBe(403);

    const mcp = await mintToken(member.id, "external client", { kind: "operator", id: "test" });
    expect((await call(passwordPath, "PUT", { password: newPassword }, adminCookie)).status).toBe(
      200,
    );
    expect((await call("/api/whoami", "GET", undefined, memberCookie)).status).toBe(401);
    expect((await call("/api/whoami", "GET", undefined, undefined, mcp.plaintext)).status).toBe(
      200,
    );
    const secondLogin = await call("/api/auth/login", "POST", {
      email: member.email,
      password: newPassword,
    });
    expect(secondLogin.status).toBe(200);
    const secondCookie = cookieOf(secondLogin);
    const logout = await call("/api/auth/logout", "POST", undefined, secondCookie);
    expect(logout.status).toBe(200);
    expect(logout.headers.get("set-cookie")).toContain("Max-Age=0");
    expect((await call("/api/whoami", "GET", undefined, secondCookie)).status).toBe(401);

    // Confirm server-side expiration, not just a browser cookie lifetime.
    await getDbClient().run(
      'UPDATE user_tokens SET "expiresAt" = ? WHERE "userId" = ? AND label = ?',
      ["2000-01-01T00:00:00.000Z", admin.user.id, WEB_SESSION_LABEL],
    );
    expect((await call("/api/whoami", "GET", undefined, adminCookie)).status).toBe(401);
    await updateUser(member.id, { status: "suspended" });
    expect(
      (await call("/api/auth/login", "POST", { email: member.email, password: newPassword }))
        .status,
    ).toBe(401);
    expect((await call("/api/whoami", "GET", undefined, undefined, key)).status).toBe(200);
  }, 30000);
});
