// Antigravity Google OAuth registration flows against `@emulators/google` (vercel-labs/emulate).
//
// The API restarts once with ANTIGRAVITY_OAUTH_BASE_URL pointed at the loopback Google
// emulator, then this scenario drives the full PKCE S256 registration lifecycle:
//   - RBAC: a non-lead worker token is refused (403) on POST /api/antigravity-oauth/auth.
//   - state guard: a mismatched OAuth state on /complete is rejected (400).
//   - cancel: DELETE /api/antigravity-oauth/auth/{flowId} tears down an active flow (404 on complete).
//   - register: POST /auth -> emulator consent form -> POST /complete -> encrypted swarm_config
//     row -> GET /accounts returns metadata without token leakage -> DELETE /accounts removes it.
import { createEmulator } from "emulate";
import { sql } from "../db";
import { asRecord, asRecords, asString, expect, expectStatus } from "../http";
import type { Scenario } from "../run";
import { retireAgent } from "./core-helpers";

/** High slot index reserved for this scenario so it never collides with slot 0 or platform-keys. */
const SLOT = 91;
const CONFIG_KEY = `antigravity_oauth_${SLOT}`;

async function approveEmulateGoogleConsent(
  emulateOrigin: string,
  authorizationUrl: string,
): Promise<string> {
  const pageRes = await fetch(authorizationUrl, { redirect: "manual" });
  expect(
    pageRes.status === 200,
    `emulator consent page answered ${pageRes.status} for ${authorizationUrl}`,
  );
  const html = await pageRes.text();

  const actionMatch = html.match(/<form[^>]*action="([^"]+)"/);
  expect(actionMatch?.[1], "emulator Google consent HTML had no form action");

  const form = new URLSearchParams();
  for (const match of html.matchAll(/<input[^>]*name="([^"]+)"[^>]*value="([^"]*)"/g)) {
    const name = match[1];
    const value = match[2] ?? "";
    if (name) form.set(name, value);
  }

  const submitRes = await fetch(new URL(actionMatch[1], emulateOrigin), {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form,
    redirect: "manual",
  });
  expect(submitRes.status === 302, `emulator consent submit answered ${submitRes.status}`);
  const location = submitRes.headers.get("location");
  expect(location, "emulator consent redirect had no Location header");
  return location;
}

export const antigravityEmulateOAuth: Scenario = {
  name: "antigravity-emulate-oauth",
  order: 692.5,
  async run(ctx) {
    const emulator = await createEmulator({ service: "google", port: 0 });
    // The emulator binds 127.0.0.1; its advertised url says localhost.
    const origin = `http://127.0.0.1:${new URL(emulator.url).port}`;
    let workerId: string | undefined;

    try {
      await ctx.restartSut({
        env: {
          ANTIGRAVITY_OAUTH_BASE_URL: origin,
        },
      });

      // RBAC: a non-lead worker token cannot start an Antigravity OAuth flow.
      const createdWorker = await ctx.api("POST", "/api/agents", {
        body: { name: `zz-agy-oauth-${ctx.nonce}`, role: "worker", status: "online" },
      });
      expectStatus(createdWorker, [201], "register worker for antigravity oauth RBAC check");
      workerId = asString(asRecord(createdWorker.json).id, "worker id");
      const minted = await ctx.api("POST", `/api/agents/${workerId}/token`, { body: {} });
      expectStatus(minted, [200], "mint worker token for antigravity oauth RBAC check");
      const workerToken = asString(asRecord(minted.json).plaintext, "worker token");

      expectStatus(
        await ctx.api("POST", "/api/antigravity-oauth/auth", {
          apiKey: workerToken,
          body: {},
        }),
        [403],
        "non-lead worker cannot start antigravity oauth flow",
      );

      // State mismatch guard: mismatched state in callback URL returns 400.
      const mismatchStart = await ctx.api("POST", "/api/antigravity-oauth/auth", { body: {} });
      expectStatus(mismatchStart, [200], "start flow for state mismatch test");
      const mismatchFlow = asRecord(mismatchStart.json);
      expect(mismatchFlow.mode === "direct", `expected direct mode, got ${mismatchStart.text}`);
      const mismatchFlowId = asString(mismatchFlow.flowId, "mismatch flowId");
      expectStatus(
        await ctx.api("POST", `/api/antigravity-oauth/auth/${mismatchFlowId}/complete`, {
          body: {
            code: "https://antigravity.google/oauth-callback?code=fake-code&state=wrong-state",
          },
        }),
        [400],
        "mismatched OAuth state rejected",
      );

      // Cancellation: DELETE cancels an active flow and subsequent complete returns 404.
      const cancelStart = await ctx.api("POST", "/api/antigravity-oauth/auth", { body: {} });
      expectStatus(cancelStart, [200], "start flow for cancel test");
      const cancelFlowId = asString(asRecord(cancelStart.json).flowId, "cancel flowId");
      const cancelled = await ctx.api("DELETE", `/api/antigravity-oauth/auth/${cancelFlowId}`);
      expectStatus(cancelled, [200], "cancel active antigravity flow");
      expect(
        asRecord(cancelled.json).cancelled === true,
        `expected cancelled=true, got ${cancelled.text}`,
      );
      expectStatus(
        await ctx.api("POST", `/api/antigravity-oauth/auth/${cancelFlowId}/complete`, {
          body: { code: "any-code" },
        }),
        [404],
        "completing a cancelled flow returns 404",
      );

      // Happy path: start -> Google emulator consent -> complete -> encrypted DB -> list -> delete.
      const started = await ctx.api("POST", "/api/antigravity-oauth/auth", { body: {} });
      expectStatus(started, [200], "start antigravity direct oauth flow");
      const startBody = asRecord(started.json);
      const flowId = asString(startBody.flowId, "flowId");
      const authorizationUrl = asString(startBody.authorizationUrl, "authorizationUrl");
      expect(startBody.mode === "direct", `expected direct mode, got ${started.text}`);
      expect(
        authorizationUrl.startsWith(`${origin}/o/oauth2/v2/auth`),
        `authorizationUrl must point at emulator (${origin}): ${authorizationUrl}`,
      );
      const parsedAuth = new URL(authorizationUrl);
      expect(
        parsedAuth.searchParams.get("code_challenge_method") === "S256",
        "authorizationUrl must use PKCE S256",
      );

      const redirectUrl = await approveEmulateGoogleConsent(origin, authorizationUrl);
      expect(
        redirectUrl.includes("code=") && redirectUrl.includes("state="),
        `callback redirect missing code/state: ${redirectUrl}`,
      );

      const completed = await ctx.api("POST", `/api/antigravity-oauth/auth/${flowId}/complete`, {
        body: { code: redirectUrl, slot: SLOT },
      });
      expectStatus(completed, [200], "complete antigravity direct oauth flow");
      const completedBody = asRecord(completed.json);
      expect(completedBody.status === "complete", `unexpected status: ${completed.text}`);
      expect(completedBody.slot === SLOT, `expected slot ${SLOT}, got ${completed.text}`);
      expect(
        completedBody.email === "testuser@gmail.com",
        `expected testuser@gmail.com, got ${completed.text}`,
      );

      // Database check: credentials are stored as an encrypted global secret.
      const row = ctx.db.get<{ key: string; value: string; isSecret: number; encrypted: number }>(
        sql`SELECT key, value, "isSecret", encrypted FROM swarm_config WHERE scope = 'global' AND key = ${CONFIG_KEY}`,
      );
      expect(row, `swarm_config row ${CONFIG_KEY} was not persisted`);
      expect(row.isSecret === 1, `${CONFIG_KEY} must be marked isSecret=1`);
      expect(row.encrypted === 1, `${CONFIG_KEY} must be stored encrypted`);
      expect(
        !row.value.includes("access_token") && !row.value.includes("refresh_token"),
        `${CONFIG_KEY} must not store plaintext tokens`,
      );

      // Read-side check: GET /accounts exposes metadata and status without leaking tokens.
      const listed = await ctx.api("GET", "/api/antigravity-oauth/accounts");
      expectStatus(listed, [200], "list antigravity accounts after registration");
      expect(
        !listed.text.includes("access_token") && !listed.text.includes("refresh_token"),
        "GET /api/antigravity-oauth/accounts must never return raw OAuth tokens",
      );
      const accounts = asRecords(listed.json, "accounts");
      const registered = accounts.find((a) => a.slot === SLOT);
      expect(registered, `registered slot ${SLOT} missing from GET /accounts: ${listed.text}`);
      expect(registered.configKey === CONFIG_KEY, `wrong configKey: ${JSON.stringify(registered)}`);
      expect(
        registered.email === "testuser@gmail.com",
        `wrong email: ${JSON.stringify(registered)}`,
      );
      expect(
        registered.authMethod === "consumer",
        `wrong authMethod: ${JSON.stringify(registered)}`,
      );
      expect(registered.status === "ok", `wrong status: ${JSON.stringify(registered)}`);

      // Delete slot and confirm removal from both API and DB.
      const deleted = await ctx.api("DELETE", `/api/antigravity-oauth/accounts/${SLOT}`);
      expectStatus(deleted, [200], "delete registered antigravity slot");
      const remaining = asRecords(deleted.json, "accounts");
      expect(
        !remaining.some((a) => a.slot === SLOT),
        `deleted slot ${SLOT} still listed: ${deleted.text}`,
      );
      const afterDeleteRow = ctx.db.get<{ key: string }>(
        sql`SELECT key FROM swarm_config WHERE scope = 'global' AND key = ${CONFIG_KEY}`,
      );
      expect(!afterDeleteRow, `${CONFIG_KEY} row must be deleted after DELETE /accounts/${SLOT}`);
    } finally {
      await ctx.api("DELETE", `/api/antigravity-oauth/accounts/${SLOT}`).catch(() => undefined);
      if (workerId) {
        await ctx.api("DELETE", `/api/agents/${workerId}/token`).catch(() => undefined);
        await retireAgent(ctx, workerId).catch(() => undefined);
      }
      await ctx.restartSut();
      await emulator.close();
    }
  },
};
