# Native local dashboard login (fork)

This is an opt-in self-hosted UI mode. The dashboard uses a same-origin API
proxy, a password per existing user, and the existing server-side RBAC.
No operator or long-lived MCP token is sent to the browser. The ordinary
dashboard/worker API-key flows are not removed.

## Private trial

Use the current stack configuration, then:

```sh
export WEB_AUTH_BOOTSTRAP_TOKEN="$(openssl rand -hex 32)"
export WEB_AUTH_ORIGIN=http://localhost:8080
docker compose -f docker-compose.example.yml -f docker-compose.local-auth.yml up -d --build
```

Open http://localhost:8080 on that machine. Choose **First-time setup** and
enter the one-time token from your own terminal, name, email, and a unique
password of 12–128 characters. Once consumed the bootstrap token cannot be
reused. If the swarm already has an active administrator, use that person's
existing email; setup cannot promote an existing restricted user. It also
cannot overwrite an existing web password. Remove the setup token from the
deployment after initialization (keep the same persisted database).

The example is for localhost testing. For a remote deployment, put TLS in
front of the dashboard, set WEB_AUTH_ORIGIN to the exact external HTTPS
origin (no trailing slash), and ensure API ports are private. Set
CORS_ALLOWED_ORIGINS when needed for that deployment's other clients. The
local UI image adds a reverse proxy to the existing API at api:3013.
Do not set browser VITE_API_KEY to the operator key. Keep the original
API_KEY and worker credentials private. Do not publish the bootstrap token
or password in compose, issues, logs or screenshots.

## Accounts

Sign in as the administrator and open People. Create users and assign their
existing roles; set or reset their password on their individual People page.
Setting a password on an invited user activates it and invalidates its unused
invite codes. Suspended and merged users cannot sign in. Password reset
revokes existing web sessions; independent MCP and worker credentials are
unchanged. Administrators must use the existing role rules, including
operator-granted role restrictions. Sign out revokes the current browser
session, not a user's other independent sessions.

Passwords use Argon2id hashes. Sessions use the existing random token
repository, expire after eight hours, and are stored in a Secure, HttpOnly,
SameSite=Strict host-only cookie. Cookie requests use a non-secret marker
in the Authorization header and check the configured browser origin for
writes. Login, bootstrap and logout require that origin. Native mode
disables persisted React Query data and removes legacy saved connection
credentials on this dashboard origin (not on other origins) so a different
account cannot restore the last account's data or an old global key. For an
existing installation, coordinate any operator-key rotation with workers
and integrations before changing that key. The server resolves roles and identity for every
request; session expiry and revocation use the existing user-token checks.

Rate limiting is per process (global, IP and account); for multi-replica
or internet-facing deployment, add a shared edge limiter. A successful
localhost test does not substitute for TLS/reverse-proxy testing. The
existing server integrations, hosted dashboard and worker API-key behavior
are not redesigned by this change. Native mode deliberately sandboxes
API-served HTML on the dashboard origin, even when opened directly; visual
HTML can display, but pages relying on the same-origin Browser SDK or popup
callbacks need an isolated preview origin and a dedicated handoff before
production replacement. Never remove this sandbox to make a preview work.
Use staging before
replacing production. The broader Docker Compose simplification is a
separate task.
