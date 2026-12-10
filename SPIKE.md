# Spike: one auth server for the swarm

Throwaway branch. It tests one idea: a small auth server per swarm, with the
swarm API and agent-fs both accepting its tokens, so a person signs in once in
a browser and never handles an API key.

It needs the `spike/auth-server` branch of `desplega-ai/agent-fs` next to it.

## What is in it

| Piece | Where | What it does |
|---|---|---|
| Auth server | `apps/auth/` (own `package.json`) | OpenID Connect provider on better-auth 1.7.30 + `@better-auth/oauth-provider`. One process, one SQLite file. Login page, email-bound invites, sign-in links, password reset, signing keys, discovery. |
| Mailer | `packages/mailer/` (one file, 5 tests) | `createMailer().send(template, to, { url })`. Templates: `invite`, `magic-link`, `password-reset`. Wraps `@opencoredev/email-sdk` 3.1.0 (SMTP or Resend). With no mail config it prints the link to stdout. |
| Swarm API | `src/http/oidc-auth.ts`, 6 lines in `src/http/auth.ts`, `src/http/users.ts` | Verifies the auth server's access tokens (signature via JWKS, issuer, audience, `typ: at+jwt`, verified email) and maps them to a row in People. Invites are created at the auth server. `GET /api/auth/config` tells the dashboard where to sign in. |
| Dashboard | `apps/ui/src/lib/oidc-login.ts`, `components/auth/oidc-sign-in.tsx`, `pages/auth-callback/` | Authorization code + PKCE, refresh, re-login when the session ends. The build knows the API URL only. |
| agent-fs | other repo: `packages/server/src/oidc.ts`, `live/src/lib/oidc.ts` | Same token check with its own audience. The live app redirects to the auth server instead of asking for a key. |

API keys are untouched. `API_KEY`, per-user `aswt_` tokens and agent-fs `af_`
keys work as before. Without `SWARM_OIDC_ISSUER` / `AGENT_FS_OIDC_ISSUER` both
servers behave exactly as on main.

## Email

Email is opt-in. Set `MAIL_FROM` and one transport on the auth server:

| Variable | Example |
|---|---|
| `MAIL_FROM` | `Swarm <no-reply@example.com>` |
| `MAIL_SMTP_URL` | `smtp://user:pass@smtp.example.com:587`, or `smtps://` for port 465 |
| `MAIL_RESEND_API_KEY` | a Resend key, used when no SMTP URL is set |

With none of them set, the auth server prints each link to stdout
(`[mailer] invite link for ada@example.com: http://...`) and everything else
works the same. A transport without `MAIL_FROM` stops the server at boot. A send
that fails is logged with the link, so the operator can pass it on by hand.

Three emails exist:

- **Invite.** Sent to the invited address when the invite is created. The link still creates the account for that address only.
- **Sign-in link.** "Email me a sign-in link" on the login page. Works once, for 5 minutes, for existing accounts only.
- **Password reset.** "Forgot password?" on the login page. Works once, for 1 hour. It signs out the account's other sessions.

An address with no account gets the same answer on the page and no email.

The auth server imports `@desplega/mailer` and never the email library. To swap
the library, change `packages/mailer/src/index.ts`. The package sits outside the
auth server so the swarm API can use it later.

### About the library

`@opencoredev/email-sdk` 3.1.0 (https://email-sdk.dev), checked 2026-12-10:

- MIT. SMTP and Resend adapters exist, 27 adapters in total. One runtime dependency (Nodemailer).
- Young: first release 2026-05-30, three major versions since July. One npm maintainer, who wrote about 85% of the commits. Commits land daily.
- Four old releases (0.6.3 to 1.0.0) were AGPL-3.0. Every release since 1.0.1 is MIT. The version is pinned exactly.
- It reports usage to its author's PostHog on every send unless told not to. The mailer passes `telemetry: false`. A send through the mailer made zero HTTP requests.

It fits behind a wrapper. For SMTP and Resend only, Nodemailer alone would do
the same job with an older, larger maintainer base. The wrapper keeps that swap
at one file.

## Run it

### Docker compose (written, not executed)

```bash
cp spike/.env.example .env      # then replace the three secrets
docker compose -f docker-compose.auth-spike.yml up --build
docker compose -f docker-compose.auth-spike.yml logs auth | grep invite/   # operator setup link
```

The machine this was written on has no Docker daemon, so this file has never
been run. The `Dockerfile.auth` steps were replayed by hand and work. Expect to
fix small things on the first `up`. Everything below was run.

### Plain processes (how the evidence was recorded)

Needs bun 1.4+, node 22, pnpm.

```bash
# both checkouts on spike/auth-server, side by side
git clone -b spike/auth-server https://github.com/desplega-ai/agent-swarm.git
git clone -b spike/auth-server https://github.com/desplega-ai/agent-fs.git

(cd agent-swarm && bun install && cd apps/auth && bun install)   # run the second install again after editing packages/mailer
(cd agent-fs && bun install && cd live && pnpm install)

cd agent-swarm
AGENT_FS_DIR=../agent-fs spike/run-native.sh start
```

`start` prints the five URLs and a one-time setup link for the operator
(`operator@swarm.test`). Open the link, choose a password, and you land on the
dashboard at http://localhost:5274 signed in.

```bash
# with email: a local SMTP catcher (mailpit binary), inbox at http://localhost:8025
MAILPIT_BIN=/path/to/mailpit AGENT_FS_DIR=../agent-fs spike/run-native.sh start

spike/run-native.sh stop     # stop the processes
spike/run-native.sh reset    # stop and delete all state (/tmp/swarm-auth-spike)
```

Ports: auth 3033, swarm API 3013, dashboard 5274, agent-fs API 7433, agent-fs
live 5173. Logs and state: `$SPIKE_RUN_DIR` (default `/tmp/swarm-auth-spike`).

### Try it by hand

1. Open the operator setup link, and a stack started with `MAILPIT_BIN`. For the last five
checks it starts a second auth server on port 3034 with no mail config. Choose a password. You are on the dashboard. Look at local storage: a token and a refresh token, no API key.
2. Open http://localhost:5173 in the same browser. You are in agent-fs with no key form.
3. Open a private window, go to http://localhost:5274, sign in with the email and password.
4. Go to http://localhost:5274/people and click Invite. Open the invite link in a private window. The email is fixed. Edit it in dev tools if you like: the account is still created for the invited address.
5. With mailpit on: on the login page type the email and click "Email me a sign-in link" or "Forgot password?". Open http://localhost:8025 and click the link in the email.
6. `curl -H "Authorization: Bearer $(cat /tmp/swarm-auth-spike/api-key.txt)" http://localhost:3013/api/whoami` still answers 200.

### Record the evidence again

```bash
spike/run-native.sh reset && MAILPIT_BIN=/path/to/mailpit AGENT_FS_DIR=../agent-fs spike/run-native.sh start
npx playwright install chromium
node spike/evidence.mjs ./spike-evidence
```

Mailpit is one binary from https://github.com/axllent/mailpit/releases (v1.34.1 here).

The script drives real browsers, checks 39 assertions, and writes screenshots,
one video per browser profile, `transcript.txt` and `results.json`. It exits
non-zero when an assertion fails. It needs a fresh stack because it uses the
operator setup link.

## What it proves

All 39 assertions passed on a fresh stack: the 23 from the first round, unchanged, and 16 for email. No token check is faked: both APIs
verify the signature against the auth server's published keys.

1. **Browser login with no key.** The operator signs in on the dashboard. Browser storage holds a 15-minute access token and a refresh token. No request from the browser carried the API key.
2. **Same session opens agent-fs.** An agent-fs file link opens in the signed-in browser through a silent redirect. No credentials screen, no login screen.
3. **Second device.** A clean browser profile signs in with email and password and is the same person.
4. **Invite bound to the email.** The invite is created in the dashboard and redeemed at the auth server. With the email field changed in the page to another address, the account is still the invited address, with the invited role. No account exists for the typed address. The link works once.
5. **Agents keep working.** The swarm API key, a worker-style call (key plus `X-Agent-ID`) and an agent-fs `af_` key all still authenticate.

6. **Invite by email.** An invite created through the swarm API arrives in the inbox, addressed to the invited person only. The mailed link is the invite link, and opening it signs that person in on the dashboard.
7. **Sign-in link.** A clean browser asks for a link, opens it from the inbox, and is on the dashboard with no password typed. The link works once. An address with no account gets the same answer and no email.
8. **Password reset.** The mailed link opens the new-password page. The new password signs in, the old one gets 401, and the link works once.
9. **No mail config.** A second auth server with no `MAIL_*` variables starts, prints the invite, sign-in and reset links to stdout, and sends nothing. The printed invite link creates the account and the printed sign-in link opens a session.

Negative controls, all refused with 401: a tampered signature, an edited email
claim, an agent-fs token sent to the swarm API, a swarm token sent to agent-fs,
no token. An auth-server account that was never invited to the swarm gets a
"not invited" page and no access.

## What it does not prove

- Docker compose was never executed.
- The old human paths are still open: operator-key login on `/setup` and the `X-Swarm-User-Id` header still work. A real migration turns them off for people.
- No sign-out button. No CLI login (device flow). No OAuth for MCP clients. No upstream login (Google, GitHub, SAML). Password login only.
- The invite link is still returned to the inviter and shown in the dashboard, even when it was emailed. So an admin can redeem an invite for someone else's address. Hide the link when email is on to close that.
- Resend was not run: no key here. Only SMTP was run, against mailpit. No real provider, no deliverability check (SPF, DKIM, spam folders).
- The emails are plain: fixed English text, no branding, no swarm name.
- No rate limit on "email me a link" was tested. better-auth limits it to 5 per minute only when `NODE_ENV=production`.
- The dashboard's invite dialog does not say "emailed". The swarm API's own invite text still says no email is sent.
- The swarm API calls the auth server with a shared secret, not its own client credentials.
- Tokens live in local storage, like today's keys.
- The auth server runs on SQLite only. Postgres is untested.
- Only the mailer has tests. Existing tests were not updated for the new invite path.
- better-auth's OAuth provider plugin is young. Pin and review it before trusting it with production logins.

## Environment variables

| Service | Variable | Meaning |
|---|---|---|
| auth | `AUTH_URL` | Browser-facing URL. It is the token issuer. |
| auth | `AUTH_SECRET`, `AUTH_SERVICE_SECRET` | Cookie and key encryption secret. Secret the swarm API presents to create invites. |
| auth | `AUTH_BOOTSTRAP_EMAIL` | Operator email. A one-time setup link is printed on first start. |
| auth | `SWARM_API_URL`, `AGENT_FS_API_URL` | Token audiences. |
| auth | `SWARM_UI_URL`, `AGENT_FS_LIVE_URL` | The two browser apps (redirect targets, CORS). |
| auth | `MAIL_FROM`, `MAIL_SMTP_URL`, `MAIL_RESEND_API_KEY` | Optional email. See Email above. |
| swarm API | `SWARM_OIDC_ISSUER`, `SWARM_OIDC_AUDIENCE`, `SWARM_OIDC_CLIENT_ID` | Turn the token check on. |
| swarm API | `SWARM_OIDC_JWKS_URL`, `SWARM_AUTH_INTERNAL_URL` | Container-to-container URLs when the issuer is only reachable from the browser. |
| swarm API | `SWARM_AUTH_SERVICE_SECRET`, `SWARM_OPERATOR_EMAIL` | Invite creation. The email that becomes admin on first login. |
| dashboard build | `VITE_SWARM_API_URL` | The only thing baked into the build. |
| agent-fs | `AGENT_FS_OIDC_ISSUER`, `AGENT_FS_OIDC_AUDIENCE`, `AGENT_FS_OIDC_CLIENT_ID`, `AGENT_FS_OIDC_JWKS_URL` | Same, for agent-fs. |
| agent-fs live build | `VITE_DEFAULT_API_URL` | Server to sign in to when the link names none. |
