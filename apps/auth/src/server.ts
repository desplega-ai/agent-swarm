/**
 * SPIKE: Swarm Auth HTTP server. One process, one SQLite file.
 *
 *   /.well-known/openid-configuration   OIDC discovery (issuer = AUTH_URL)
 *   /api/auth/oauth2/{authorize,token,userinfo,...}, /api/auth/jwks   (better-auth)
 *   /login                              sign-in page (the only place a password is typed)
 *   /invite/:token                      redeem an invite: the email is fixed by the invite
 *   POST /internal/invites              swarm API -> create an invite bound to one email
 */
import { createHash, timingSafeEqual } from "node:crypto";
import {
  oauthProviderAuthServerMetadata,
  oauthProviderOpenIdConfigMetadata,
} from "@better-auth/oauth-provider";
import { getMigrations } from "better-auth/db/migration";
import { auth, CLIENTS, config, db, mailer } from "./auth";
import { invitePage, loginPage, messagePage, resetPage } from "./pages";

const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const sha256 = async (value: string): Promise<string> => {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Buffer.from(digest).toString("hex");
};
const normEmail = (email: string) => email.trim().toLowerCase();
/** Constant-time comparison of two secrets (compares digests, so lengths do not leak). */
const sameSecret = (a: string, b: string) =>
  timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());

async function migrate() {
  const { runMigrations } = await getMigrations(auth.options);
  await runMigrations();
  db.exec(`CREATE TABLE IF NOT EXISTS swarm_invite (
    token_hash TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    name TEXT,
    return_to TEXT,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER
  )`);
}

/** Idempotent seed of the two first-party public clients. No operator step. */
async function seedClients() {
  const ctx = await auth.$context;
  const clients = [
    {
      clientId: CLIENTS.swarmUi,
      name: "Swarm dashboard",
      redirectUris: [`${config.swarmUiUrl}/auth/callback`],
      resource: config.swarmApiUrl,
    },
    {
      clientId: CLIENTS.agentFsLive,
      name: "agent-fs",
      redirectUris: [`${config.agentFsLiveUrl}/auth/callback`],
      resource: config.agentFsApiUrl,
    },
  ];
  for (const c of clients) {
    const existing = await ctx.adapter.findOne<{ id: string }>({
      model: "oauthClient",
      where: [{ field: "clientId", value: c.clientId }],
    });
    const data = {
      clientId: c.clientId,
      name: c.name,
      redirectUris: c.redirectUris,
      tokenEndpointAuthMethod: "none", // public client: PKCE only, no secret in the browser
      grantTypes: ["authorization_code", "refresh_token"],
      responseTypes: ["code"],
      scopes: ["openid", "profile", "email", "offline_access"],
      skipConsent: true, // first-party
      requirePKCE: true,
      disabled: false,
      updatedAt: new Date(),
    };
    if (existing) {
      await ctx.adapter.update({
        model: "oauthClient",
        where: [{ field: "id", value: existing.id }],
        update: data,
      });
    } else {
      await ctx.adapter.create({ model: "oauthClient", data: { ...data, createdAt: new Date() } });
    }
    const link = await ctx.adapter.findOne({
      model: "oauthClientResource",
      where: [
        { field: "clientId", value: c.clientId },
        { field: "resourceId", value: c.resource },
      ],
    });
    if (!link) {
      await ctx.adapter.create({
        model: "oauthClientResource",
        data: { clientId: c.clientId, resourceId: c.resource, createdAt: new Date() },
      });
    }
  }
}

async function createInvite(input: { email: string; name?: string; returnTo?: string }) {
  const token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
  const now = Date.now();
  db.query(
    "INSERT INTO swarm_invite (token_hash, email, name, return_to, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(
    await sha256(token),
    normEmail(input.email),
    input.name ?? null,
    input.returnTo ?? null,
    now,
    now + INVITE_TTL_MS,
  );
  const url = `${config.url}/invite/${token}`;
  // The link goes to the invited address and nowhere else. Without mail config it is printed to stdout.
  const emailed = await mailer.send("invite", normEmail(input.email), { url });
  // shortcut: the link is still returned to the inviter when it was emailed, so the dashboard
  // can show it. Drop `url` when `emailed` once email is the only accepted proof of the address.
  return { url, emailed, expiresAt: new Date(now + INVITE_TTL_MS).toISOString() };
}

type InviteRow = {
  token_hash: string;
  email: string;
  name: string | null;
  return_to: string | null;
  expires_at: number;
  used_at: number | null;
};

async function findInvite(token: string): Promise<InviteRow | null> {
  const row = db
    .query("SELECT * FROM swarm_invite WHERE token_hash = ?")
    .get(await sha256(token)) as InviteRow | null;
  if (!row || row.used_at || row.expires_at < Date.now()) return null;
  return row;
}

/** Only first-party app origins are valid post-invite destinations (no open redirect). */
function safeReturnTo(value: string | null | undefined): string {
  if (value) {
    try {
      const origin = new URL(value).origin;
      if (origin === config.swarmUiUrl || origin === config.agentFsLiveUrl) return value;
    } catch {}
  }
  return config.swarmUiUrl;
}

async function redeemInvite(token: string, form: { name: string; password: string }) {
  const invite = await findInvite(token);
  if (!invite) return { error: "This invite link is invalid, expired or already used." };
  if (form.password.length < 8) return { error: "Password must be at least 8 characters." };
  const ctx = await auth.$context;
  // The email comes from the invite row, never from the request body.
  const email = invite.email;
  // Single use: claim the invite before creating the account.
  const claimed = db
    .query("UPDATE swarm_invite SET used_at = ? WHERE token_hash = ? AND used_at IS NULL")
    .run(Date.now(), invite.token_hash);
  if (claimed.changes !== 1) return { error: "This invite link was already used." };
  const existing = await ctx.internalAdapter.findUserByEmail(email);
  if (existing) return { error: `An account for ${email} already exists. Sign in instead.` };
  const user = await ctx.internalAdapter.createUser({
    email,
    name: form.name.trim() || invite.name || email.split("@")[0],
    // The invite link is the proof of control: with mail configured it was sent to this address.
    emailVerified: true,
  });
  await ctx.internalAdapter.linkAccount({
    userId: user.id,
    providerId: "credential",
    accountId: user.id,
    password: await ctx.password.hash(form.password),
  });
  return { email, returnTo: safeReturnTo(invite.return_to) };
}

async function bootstrap() {
  if (!config.bootstrapEmail) return;
  const ctx = await auth.$context;
  if (await ctx.internalAdapter.findUserByEmail(config.bootstrapEmail)) return;
  const invite = await createInvite({ email: config.bootstrapEmail, returnTo: config.swarmUiUrl });
  console.log(
    `\n[auth] First run. Set up the operator account (${config.bootstrapEmail}):\n[auth]   ${invite.url}\n`,
  );
  if (process.env.AUTH_BOOTSTRAP_LINK_FILE) {
    await Bun.write(process.env.AUTH_BOOTSTRAP_LINK_FILE, invite.url);
  }
}

const spaOrigins = new Set([config.swarmUiUrl, config.agentFsLiveUrl]);
function cors(req: Request, res: Response): Response {
  const origin = req.headers.get("origin");
  if (!origin || !spaOrigins.has(origin)) return res;
  const headers = new Headers(res.headers);
  headers.set("Access-Control-Allow-Origin", origin);
  headers.set("Vary", "Origin");
  headers.set("Access-Control-Allow-Headers", "content-type, authorization");
  headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

const html = (body: string, status = 200) =>
  new Response(body, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
    },
  });
const json = (body: unknown, status = 200) => Response.json(body, { status });

const openIdConfig = oauthProviderOpenIdConfigMetadata(auth, {
  headers: { "Access-Control-Allow-Origin": "*" },
});
const authServerMetadata = oauthProviderAuthServerMetadata(auth, {
  headers: { "Access-Control-Allow-Origin": "*" },
});

await migrate();
await seedClients();
await bootstrap();

Bun.serve({
  port: config.port,
  hostname: process.env.AUTH_BIND_HOST ?? "0.0.0.0",
  async fetch(req) {
    const url = new URL(req.url);
    const path = url.pathname;

    if (path === "/healthz") return json({ ok: true, issuer: config.url });
    if (path === "/.well-known/openid-configuration") return openIdConfig(req);
    if (path === "/.well-known/oauth-authorization-server") return authServerMetadata(req);

    if (path.startsWith("/api/auth/")) {
      if (req.method === "OPTIONS") return cors(req, new Response(null, { status: 204 }));
      return cors(req, await auth.handler(req));
    }

    if (path === "/login" && req.method === "GET") return html(loginPage());
    if (path === "/reset-password" && req.method === "GET") {
      return html(
        resetPage({
          token: url.searchParams.get("token") ?? "",
          returnTo: safeReturnTo(url.searchParams.get("return_to")),
        }),
      );
    }
    if (path === "/consent") {
      return html(
        messagePage(
          "Consent",
          "This client is not a first-party app. Third-party consent is out of scope for the spike.",
        ),
        501,
      );
    }

    // Service call from the swarm API: create an invite bound to one email.
    if (path === "/internal/invites" && req.method === "POST") {
      if (!sameSecret(req.headers.get("authorization") ?? "", `Bearer ${config.serviceSecret}`)) {
        return json({ error: "unauthorized" }, 401);
      }
      const body = (await req.json().catch(() => null)) as {
        email?: string;
        name?: string;
        returnTo?: string;
      } | null;
      if (!body?.email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(body.email)) {
        return json({ error: "email required" }, 400);
      }
      return json(
        await createInvite({ email: body.email, name: body.name, returnTo: body.returnTo }),
        201,
      );
    }

    const inviteMatch = path.match(/^\/invite\/([A-Za-z0-9_-]{20,})$/);
    if (inviteMatch) {
      const token = inviteMatch[1] as string;
      if (req.method === "GET") {
        const invite = await findInvite(token);
        if (!invite)
          return html(
            messagePage(
              "Invite not valid",
              "This invite link is invalid, expired or already used.",
            ),
            410,
          );
        return html(invitePage({ email: invite.email, name: invite.name ?? "" }));
      }
      if (req.method === "POST") {
        const body = (await req.json().catch(() => ({}))) as { name?: string; password?: string };
        const result = await redeemInvite(token, {
          name: body.name ?? "",
          password: body.password ?? "",
        });
        return json(result, "error" in result ? 400 : 200);
      }
    }

    if (path === "/") return html(messagePage("Swarm Auth", `Issuer: ${config.url}`));
    return json({ error: "not_found" }, 404);
  },
});

console.log(
  mailer.enabled
    ? "[auth] email is on: invite, sign-in and reset links are mailed"
    : "[auth] email is off (no MAIL_* config): invite, sign-in and reset links are printed here",
);
console.log(`[auth] issuer ${config.url} listening on :${config.port} (db ${config.dbPath})`);
