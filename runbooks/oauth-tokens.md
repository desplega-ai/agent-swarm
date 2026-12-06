# OAuth token runbook

Jira rotates refresh tokens. Use the default authorization for the provider when checking its connection.

## Invariants

The [refresh implementation](../src/oauth/ensure-token.ts) serializes refreshes per authorization and checks `tokenVersion` before saving.

- Do not use provider-specific refresh-token config overrides as normal operation. For Jira, replaying a consumed refresh token can invalidate the rotating-token chain.

## Getting an access token

Use the MCP tool instead of reading SQLite directly:

```json
{
  "tool": "get-oauth-access-token",
  "arguments": {
    "provider": "jira",
    "minValiditySeconds": 300
  }
}
```

The tool:

- accepts any configured OAuth provider slug,
- refreshes the provider token if it is inside the requested validity window,
- returns `accessToken` and `expiresAt`,
- registers the returned access token with the volatile secret scrubber,
- never returns the refresh token.

## Local Jira smoke test

Use a temporary database when testing OAuth flows from a laptop so real integration state is not mutated:

```bash
DATABASE_PATH=/tmp/agent-swarm-oauth-smoke.sqlite \
JIRA_REDIRECT_URI=http://localhost:3013/api/trackers/jira/callback \
bun run start:http
```

The redirect URI must exactly match one of the callback URLs configured in the Atlassian app. If the browser shows "callback URL is invalid", the server is deriving a callback URL that is not registered. Set `JIRA_REDIRECT_URI` explicitly, restart the API, and retry the dashboard's Jira **Authorize** button (or `GET /api/trackers/jira/authorize?format=json` with the swarm API key).

After consent, check status without printing tokens:

```bash
curl -s -H "Authorization: Bearer ${AGENT_SWARM_API_KEY:-123123}" \
  http://localhost:3013/api/trackers/jira/status | jq '{connected, expiresAt}'
```

Then call `get-oauth-access-token` with a validity window larger than the remaining lifetime to force one refresh. Verify only booleans/counts in ad-hoc scripts:

- the tool returned an access token,
- the default authorization has a higher `tokenVersion`,
- its expiry moved forward,
- `tracker-status` still reports connected.

Never paste token values, OAuth callback `code` or `state`, cloud IDs, account IDs, site URLs, or customer issue keys into logs, tickets, or chat.

## Troubleshooting

### `tracker-status` says disconnected

Check whether the provider app config exists and whether the OAuth callback completed. A missing row in `oauth_apps` means the environment was not loaded or the integration is disabled. Check whether the app has a default row in `oauth_authorizations` and whether that authorization is active.

### Refresh returns `invalid_grant` or `unauthorized_client`

For rotating providers, assume the stored refresh token may already have been consumed. Do not retry the same refresh token repeatedly. Re-auth the provider once, then verify that `tokenVersion` advances on the default authorization.

### Concurrent refresh errors

If two processes attempt the same refresh, inspect the lock for `authz:<authorizationId>` in `oauth_refresh_locks` and compare the API process clocks.

### Token appears in logs

All log/stdout/stderr egress should pass through `scrubSecrets`. HTTP request logs must redact query parameter values because OAuth callbacks carry temporary credentials in the query string. Add focused regression tests in `src/tests/secret-scrubber.test.ts` or `src/tests/http-log-scrubbing.test.ts` when expanding coverage.

## Related code

- `src/oauth/ensure-token.ts` — shared near-expiry refresh path.
- `src/oauth/wrapper.ts` — provider token exchange and persistence call.
- `src/be/db-queries/oauth.ts` — token CAS update and refresh lock helpers.
- `src/tools/oauth-access-token.ts` — MCP tool for provider access tokens.
- `src/utils/secret-scrubber.ts` — egress scrubbing and volatile access-token registration.
