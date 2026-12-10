/**
 * SPIKE: the per-swarm auth server ("Swarm Auth").
 *
 * A separate process/container from the swarm API. It owns credentials, browser
 * sessions, OAuth clients and the signing keys. It does NOT own people, roles or
 * org membership: those stay in the swarm API (People) and in agent-fs (org
 * members). Resource servers validate its JWT access tokens offline via JWKS.
 */
import { Database } from "bun:sqlite";
import { oauthProvider } from "@better-auth/oauth-provider";
import { createMailer } from "@desplega/mailer";
import { betterAuth } from "better-auth";
import { jwt, magicLink } from "better-auth/plugins";

const required = (name: string, fallback?: string): string => {
  const v = process.env[name] ?? fallback;
  if (!v) throw new Error(`[auth] missing env ${name}`);
  return v;
};

export const config = {
  port: Number(process.env.AUTH_PORT ?? 3033),
  /** Public URL of this server. It is also the OIDC issuer. */
  url: required("AUTH_URL", "http://localhost:3033").replace(/\/$/, ""),
  secret: required("AUTH_SECRET"),
  dbPath: process.env.AUTH_DB_PATH ?? "./auth.sqlite",
  /** Resource servers (RFC 8707 resource indicators, become the `aud` claim). */
  swarmApiUrl: required("SWARM_API_URL", "http://localhost:3013").replace(/\/$/, ""),
  agentFsApiUrl: required("AGENT_FS_API_URL", "http://localhost:7433").replace(/\/$/, ""),
  /** First-party browser apps (public clients, PKCE). */
  swarmUiUrl: required("SWARM_UI_URL", "http://localhost:5274").replace(/\/$/, ""),
  agentFsLiveUrl: required("AGENT_FS_LIVE_URL", "http://localhost:5173").replace(/\/$/, ""),
  /** Shared secret the swarm API uses to create invites. shortcut: static secret, upgrade to a client_credentials client with an `invites:write` scope. */
  serviceSecret: required("AUTH_SERVICE_SECRET"),
  /** The operator. Gets a one-time setup link in the logs on first boot. */
  bootstrapEmail: (process.env.AUTH_BOOTSTRAP_EMAIL ?? "").trim().toLowerCase(),
};

export const CLIENTS = {
  swarmUi: "swarm-ui",
  agentFsLive: "agent-fs-live",
} as const;

export const db = new Database(config.dbPath, { create: true });
db.exec("PRAGMA journal_mode = WAL;");

/** Opt-in email. With no MAIL_* config every link is printed to stdout instead. */
export const mailer = createMailer();

export const auth = betterAuth({
  baseURL: config.url,
  secret: config.secret,
  database: db,
  // Login and invite pages are same-origin. The two SPAs only ever talk to
  // /oauth2/token and the discovery documents (CORS handled in server.ts).
  trustedOrigins: [config.swarmUiUrl, config.agentFsLiveUrl],
  emailAndPassword: {
    enabled: true,
    // No open sign-up: an account exists only because an invite was redeemed.
    disableSignUp: true,
    minPasswordLength: 8,
    sendResetPassword: async ({ user, url }) => {
      await mailer.send("password-reset", user.email, { url });
    },
    // A reset means the old password may be known to someone else: end their sessions too.
    revokeSessionsOnPasswordReset: true,
  },
  session: { expiresIn: 60 * 60 * 24 * 30 },
  disabledPaths: ["/token"],
  plugins: [
    magicLink({
      // Same rule as passwords: no account without a redeemed invite.
      disableSignUp: true,
      storeToken: "hashed",
      sendMagicLink: async ({ email, url }, ctx) => {
        // better-auth calls this for any address. Mail (or log) a link only for a real account.
        const known = await (ctx?.context ?? (await auth.$context)).internalAdapter.findUserByEmail(
          email,
        );
        if (known) await mailer.send("magic-link", known.user.email, { url });
      },
    }),
    jwt({ disableSettingJwtHeader: true, jwt: { issuer: config.url } }),
    oauthProvider({
      loginPage: "/login",
      consentPage: "/consent",
      scopes: ["openid", "profile", "email", "offline_access"],
      resources: [
        { identifier: config.swarmApiUrl, name: "Swarm API" },
        { identifier: config.agentFsApiUrl, name: "agent-fs API" },
      ],
      // First-party clients: fixed ids, not editable through the client CRUD endpoints.
      cachedTrustedClients: new Set(Object.values(CLIENTS)),
      // Local dev runs on http://localhost. Production must be https.
      allowInsecureRedirectUri: (url) => ["localhost", "127.0.0.1"].includes(url.hostname),
      accessTokenExpiresIn: 60 * 15,
      // Resource servers map the token to their own user row by verified email,
      // so the access token carries it and no userinfo round trip is needed.
      customAccessTokenClaims: async ({ user }) =>
        user
          ? { email: user.email, email_verified: user.emailVerified === true, name: user.name }
          : {},
    }),
  ],
});
