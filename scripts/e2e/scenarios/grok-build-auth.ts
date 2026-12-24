// Grok Build browser sign-in: the real `@cursor/sdk` login against a loopback backend.
//
// The API restarts once with CURSOR_BACKEND_URL and CURSOR_WEBSITE_URL pointed at the mock.
// "Approve in the browser" is the mock's `approved` flag, so the scenario covers what the API
// does before and after the approval, not the provider's own page.
import { asRecord, asRecords, asString, expect, expectStatus, pollUntil } from "../http";
import type { Scenario } from "../run";
import { retireAgent } from "./core-helpers";
import { jsonResponse, startMockServer } from "./platform-helpers";

const POOL = "/api/config/pool-keys?key=GROK_BUILD_API_KEY";
const DAY_MS = 24 * 60 * 60 * 1_000;

/** One protobuf message with a single short string field. */
const protoString = (field: number, value: string) =>
  new Response(new Uint8Array([(field << 3) | 2, value.length, ...Buffer.from(value)]), {
    headers: { "Content-Type": "application/proto" },
  });

export const grokBuildAuth: Scenario = {
  name: "grok-build-auth",
  order: 692.7,
  async run(ctx) {
    const provider = { approved: false, plan: true };
    const mintedKey = `grok-build-${ctx.nonce}-minted`;
    const jwtPart = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const exp = Math.floor(Date.now() / 1_000) + 3_600;
    const session = `${jwtPart({ alg: "none" })}.${jwtPart({ sub: "e2e", exp })}.e2e`;
    const backend = startMockServer((request) => {
      if (request.path === "/auth/poll") {
        return provider.approved
          ? jsonResponse({ accessToken: session, refreshToken: session })
          : jsonResponse({ error: "pending" }, 404);
      }
      if (request.path.endsWith("/CreateUserApiKey")) return protoString(1, mintedKey);
      if (request.path.endsWith("/GetMe")) return protoString(3, "plan-owner@example.com");
      if (request.path === "/v1/models") {
        return provider.plan
          ? jsonResponse({ items: [{ id: "grok-4.7", displayName: "Grok 4.7" }] })
          : jsonResponse({ code: "plan_required", message: "A paid plan is required." }, 403);
      }
      return jsonResponse({ accessToken: session, refreshToken: session });
    });
    const poolKeys = async () => asRecords((await ctx.api("GET", POOL)).json, "keys");
    const start = async () => {
      const started = await ctx.api("POST", "/api/grok-build/auth", { body: {} });
      expectStatus(started, [200], "start grok build sign-in");
      const body = asRecord(started.json);
      const url = asString(body.authorizationUrl, "authorizationUrl");
      expect(
        url.startsWith(`${backend.origin}/loginDeepControl?`),
        `the sign-in URL must open the provider page: ${url}`,
      );
      return asString(body.flowId, "flowId");
    };
    const settled = async (flowId: string) => {
      let text = "";
      let body: Record<string, unknown> = {};
      const done = await pollUntil(async () => {
        const response = await ctx.api("GET", `/api/grok-build/auth/${flowId}`);
        expectStatus(response, [200], "read grok build sign-in");
        text = response.text;
        body = asRecord(response.json);
        return body.status !== "pending";
      }, 30_000);
      expect(done, `the sign-in never settled: ${text}`);
      expect(!text.includes(mintedKey), "a sign-in response must never carry the minted key");
      return body;
    };
    let workerId: string | undefined;
    try {
      await ctx.restartSut({
        env: { CURSOR_BACKEND_URL: backend.origin, CURSOR_WEBSITE_URL: backend.origin },
      });

      // ── guards ─────────────────────────────────────────────────────────────
      const unknown = `/api/grok-build/auth/${crypto.randomUUID()}`;
      for (const [method, path] of [
        ["POST", "/api/grok-build/auth"],
        ["GET", unknown],
        ["DELETE", unknown],
      ] as const) {
        expectStatus(await ctx.api(method, path, { apiKey: null }), [401], `${method} unauth`);
      }
      const worker = await ctx.api("POST", "/api/agents", {
        body: { name: `zz-grok-auth-${ctx.nonce}`, role: "worker", status: "online" },
      });
      expectStatus(worker, [201], "register worker for the grok build RBAC check");
      workerId = asString(asRecord(worker.json).id, "worker id");
      const token = await ctx.api("POST", `/api/agents/${workerId}/token`, { body: {} });
      const apiKey = asString(asRecord(token.json).plaintext, "worker token");
      expectStatus(
        await ctx.api("POST", "/api/grok-build/auth", { apiKey, body: {} }),
        [403],
        "a non-lead worker cannot start a sign-in",
      );
      expectStatus(await ctx.api("GET", unknown, { apiKey }), [403], "worker cannot read a flow");
      const lost = await ctx.api("GET", unknown);
      expect(asRecord(lost.json).status === "expired", `unknown flow reads expired: ${lost.text}`);

      // ── cancel: an approval that arrives later is not saved ────────────────
      const cancelled = await start();
      const pending = asRecord((await ctx.api("GET", `/api/grok-build/auth/${cancelled}`)).json);
      expect(pending.status === "pending", `expected pending, got ${JSON.stringify(pending)}`);
      const cancel = await ctx.api("DELETE", `/api/grok-build/auth/${cancelled}`);
      expect(asRecord(cancel.json).cancelled === true, `cancel failed: ${cancel.text}`);
      provider.approved = true;
      expect((await settled(cancelled)).status === "cancelled", "a cancelled flow stays cancelled");
      const again = await ctx.api("DELETE", `/api/grok-build/auth/${cancelled}`);
      expect(asRecord(again.json).cancelled === false, "a second cancel reports false");

      // ── an account without a paid plan: nothing is saved ──────────────────
      provider.plan = false;
      const unpaid = await settled(await start());
      expect(unpaid.status === "failed", `expected failed, got ${JSON.stringify(unpaid)}`);
      expect(
        String(unpaid.error).includes("no paid plan"),
        `the error must name the plan: ${unpaid.error}`,
      );
      const pasted = await ctx.api("POST", "/api/config/pool-keys", {
        body: { key: "GROK_BUILD_API_KEY", value: mintedKey },
      });
      expectStatus(pasted, [422], "a pasted key without a plan is refused");
      expect((await poolKeys()).length === 0, "no key is stored before a successful sign-in");

      // ── approve: the key lands in the pool with its expiry ────────────────
      provider.plan = true;
      const done = await settled(await start());
      expect(done.status === "complete", `expected complete, got ${JSON.stringify(done)}`);
      expect(done.email === "plan-owner@example.com", `wrong email: ${JSON.stringify(done)}`);
      const daysLeft = (Date.parse(String(done.keyExpiresAt)) - Date.now()) / DAY_MS;
      expect(daysLeft > 89 && daysLeft < 91, `expected a 90 day key, got ${daysLeft} days`);
      const [stored, ...others] = await poolKeys();
      expect(
        others.length === 0 &&
          stored?.status === "ok" &&
          stored.suffix === mintedKey.slice(-5) &&
          stored.expiresAt === done.keyExpiresAt,
        `the pool must hold the minted key: ${JSON.stringify(stored)}`,
      );
      const admission = await ctx.api(
        "GET",
        `/api/keys/available?keyType=GROK_BUILD_API_KEY&totalKeys=1&keySuffixes=${mintedKey.slice(-5)}`,
      );
      expectStatus(admission, [200], "read the minted key's admission");
      const { availableIndices, expiredIndices } = asRecord(admission.json);
      expect(
        JSON.stringify([availableIndices, expiredIndices]) === "[[0],[]]",
        `a fresh minted key must be available and not expired: ${admission.text}`,
      );
    } finally {
      await ctx
        .api("DELETE", `${POOL}&index=0&suffix=${mintedKey.slice(-5)}`)
        .catch(() => undefined);
      if (workerId) {
        await ctx.api("DELETE", `/api/agents/${workerId}/token`).catch(() => undefined);
        await retireAgent(ctx, workerId).catch(() => undefined);
      }
      await ctx.restartSut();
      backend.stop();
    }
  },
};
