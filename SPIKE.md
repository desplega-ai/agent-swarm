# Spike: one auth server for the swarm

Throwaway branch. It tests one idea: a small auth server per swarm, with the
swarm API and agent-fs both accepting its tokens, so a person signs in once in
a browser and never handles an API key.

It needs the `spike/auth-server` branch of `desplega-ai/agent-fs` next to it.

## What is in it

| Piece | Where | What it does |
|---|---|---|
| Auth server | `apps/auth/` (478 lines, own `package.json`) | OpenID Connect provider on better-auth 1.7.30 + `@better-auth/oauth-provider`. One process, one SQLite file. Login page, email-bound invites, signing keys, discovery. |
| Swarm API | `src/http/oidc-auth.ts`, 6 lines in `src/http/auth.ts`, `src/http/users.ts` | Verifies the auth server's access tokens (signature via JWKS, issuer, audience, `typ: at+jwt`, verified email) and maps them to a row in People. Invites are created at the auth server. `GET /api/auth/config` tells the dashboard where to sign in. |
| Dashboard | `apps/ui/src/lib/oidc-login.ts`, `components/auth/oidc-sign-in.tsx`, `pages/auth-callback/` | Authorization code + PKCE, refresh, re-login when the session ends. The build knows the API URL only. |
| agent-fs | other repo: `packages/server/src/oidc.ts`, `live/src/lib/oidc.ts` | Same token check with its own audience. The live app redirects to the auth server instead of asking for a key. |

API keys are untouched. `API_KEY`, per-user `aswt_` tokens and agent-fs `af_`
keys work as before. Without `SWARM_OIDC_ISSUER` / `AGENT_FS_OIDC_ISSUER` both
servers behave exactly as on main.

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

(cd agent-swarm && bun install && cd apps/auth && bun install)
(cd agent-fs && bun install && cd live && pnpm install)

cd agent-swarm
AGENT_FS_DIR=../agent-fs spike/run-native.sh start
```

`start` prints the five URLs and a one-time setup link for the operator
(`operator@swarm.test`). Open the link, choose a password, and you land on the
dashboard at http://localhost:5274 signed in.

```bash
spike/run-native.sh stop     # stop the five processes
spike/run-native.sh reset    # stop and delete all state (/tmp/swarm-auth-spike)
```

Ports: auth 3033, swarm API 3013, dashboard 5274, agent-fs API 7433, agent-fs
live 5173. Logs and state: `$SPIKE_RUN_DIR` (default `/tmp/swarm-auth-spike`).

### Try it by hand

1. Open the operator setup link. Choose a password. You are on the dashboard. Look at local storage: a token and a refresh token, no API key.
2. Open http://localhost:5173 in the same browser. You are in agent-fs with no key form.
3. Open a private window, go to http://localhost:5274, sign in with the email and password.
4. Go to http://localhost:5274/people and click Invite. Open the invite link in a private window. The email is fixed. Edit it in dev tools if you like: the account is still created for the invited address.
5. `curl -H "Authorization: Bearer $(cat /tmp/swarm-auth-spike/api-key.txt)" http://localhost:3013/api/whoami` still answers 200.

### Record the evidence again

```bash
spike/run-native.sh reset && AGENT_FS_DIR=../agent-fs spike/run-native.sh start
npx playwright install chromium
node spike/evidence.mjs ./spike-evidence
```

The script drives real browsers, checks 23 assertions, and writes screenshots,
one video per browser profile, `transcript.txt` and `results.json`. It exits
non-zero when an assertion fails. It needs a fresh stack because it uses the
operator setup link.

## What it proves

All 23 assertions passed on a fresh stack. No token check is faked: both APIs
verify the signature against the auth server's published keys.

1. **Browser login with no key.** The operator signs in on the dashboard. Browser storage holds a 15-minute access token and a refresh token. No request from the browser carried the API key.
2. **Same session opens agent-fs.** An agent-fs file link opens in the signed-in browser through a silent redirect. No credentials screen, no login screen.
3. **Second device.** A clean browser profile signs in with email and password and is the same person.
4. **Invite bound to the email.** The invite is created in the dashboard and redeemed at the auth server. With the email field changed in the page to another address, the account is still the invited address, with the invited role. No account exists for the typed address. The link works once.
5. **Agents keep working.** The swarm API key, a worker-style call (key plus `X-Agent-ID`) and an agent-fs `af_` key all still authenticate.

Negative controls, all refused with 401: a tampered signature, an edited email
claim, an agent-fs token sent to the swarm API, a swarm token sent to agent-fs,
no token. An auth-server account that was never invited to the swarm gets a
"not invited" page and no access.

## What it does not prove

- Docker compose was never executed.
- The old human paths are still open: operator-key login on `/setup` and the `X-Swarm-User-Id` header still work. A real migration turns them off for people.
- No sign-out button. No CLI login (device flow). No OAuth for MCP clients. No upstream login (Google, GitHub, SAML). Password login only.
- No email is sent. The invite link is shown in the dashboard, and holding it counts as proof of the address.
- The swarm API calls the auth server with a shared secret, not its own client credentials.
- Tokens live in local storage, like today's keys.
- The auth server runs on SQLite only. Postgres is untested.
- No tests were added. Existing tests were not updated for the new invite path.
- better-auth's OAuth provider plugin is young. Pin and review it before trusting it with production logins.

## Environment variables

| Service | Variable | Meaning |
|---|---|---|
| auth | `AUTH_URL` | Browser-facing URL. It is the token issuer. |
| auth | `AUTH_SECRET`, `AUTH_SERVICE_SECRET` | Cookie and key encryption secret. Secret the swarm API presents to create invites. |
| auth | `AUTH_BOOTSTRAP_EMAIL` | Operator email. A one-time setup link is printed on first start. |
| auth | `SWARM_API_URL`, `AGENT_FS_API_URL` | Token audiences. |
| auth | `SWARM_UI_URL`, `AGENT_FS_LIVE_URL` | The two browser apps (redirect targets, CORS). |
| swarm API | `SWARM_OIDC_ISSUER`, `SWARM_OIDC_AUDIENCE`, `SWARM_OIDC_CLIENT_ID` | Turn the token check on. |
| swarm API | `SWARM_OIDC_JWKS_URL`, `SWARM_AUTH_INTERNAL_URL` | Container-to-container URLs when the issuer is only reachable from the browser. |
| swarm API | `SWARM_AUTH_SERVICE_SECRET`, `SWARM_OPERATOR_EMAIL` | Invite creation. The email that becomes admin on first login. |
| dashboard build | `VITE_SWARM_API_URL` | The only thing baked into the build. |
| agent-fs | `AGENT_FS_OIDC_ISSUER`, `AGENT_FS_OIDC_AUDIENCE`, `AGENT_FS_OIDC_CLIENT_ID`, `AGENT_FS_OIDC_JWKS_URL` | Same, for agent-fs. |
| agent-fs live build | `VITE_DEFAULT_API_URL` | Server to sign in to when the link names none. |
