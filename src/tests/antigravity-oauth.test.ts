import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { createEmulator } from "emulate";
import {
  closeDb,
  createAgent,
  getAvailableKeyIndices,
  getDbClient,
  initDb,
  markKeyRateLimited,
  recordKeyUsage,
  upsertSwarmConfig,
} from "../be/db";
import { mintAgentToken } from "../be/users";
import {
  type AntigravityAccountsResponse,
  handleAntigravityOAuthAccounts,
} from "../http/antigravity-oauth-accounts";
import {
  handleAntigravityOAuthAuth,
  resetAntigravityAuthFlowsForTesting,
} from "../http/antigravity-oauth-auth";
import { _resetAutoReloadForTests, handleCore } from "../http/core";
import { getPathSegments, parseQueryParams } from "../http/utils";
import {
  countAntigravityOAuthPoolSlots,
  hasAntigravityOAuthPoolSlots,
  isAntigravityOAuthConfigKey,
  stripAntigravityOAuthPoolKeys,
} from "../providers/antigravity-oauth/env-keys";
import { resolveAntigravityOAuthBaseUrl } from "../providers/antigravity-oauth/flow";
import {
  deriveAntigravityKeySuffix,
  materializeAntigravityTokenFile,
  parseAntigravityCredentials,
  readAntigravityTokenFile,
  redactAntigravityTokens,
} from "../providers/antigravity-oauth/token-file";
import type { AntigravityOAuthCredentials } from "../providers/antigravity-oauth/types";

const API_KEY = "example-antigravity-oauth-operator";
let workerToken: string;
let workerId: string;
const tempDirs: string[] = [];

function makeTempDir(prefix = "antigravity-oauth-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeCreds(email: string, suffix = "1"): AntigravityOAuthCredentials {
  return {
    token: {
      access_token: `ya29.access-token-${suffix}`,
      token_type: "Bearer",
      refresh_token: `1//refresh-token-${suffix}`,
      expiry: new Date(Date.now() + 3_600_000).toISOString(),
    },
    auth_method: "consumer",
    id_token_email: email,
  };
}

async function apiRequest(
  path: string,
  opts: {
    method?: string;
    body?: unknown;
    bearer?: string;
    agentId?: string;
  } = {},
): Promise<Response> {
  const method = opts.method ?? "GET";
  const bearer = opts.bearer ?? API_KEY;
  const rawBody = opts.body !== undefined ? JSON.stringify(opts.body) : "";
  const req = Object.assign(Readable.from(rawBody ? [Buffer.from(rawBody)] : []), {
    method,
    url: path,
    headers: {
      authorization: `Bearer ${bearer}`,
      ...(rawBody ? { "content-type": "application/json" } : {}),
      ...(opts.agentId ? { "x-agent-id": opts.agentId } : {}),
    },
  }) as IncomingMessage;

  let status = 200;
  let body = "";
  const res = {
    setHeader: () => {},
    writeHead: (code: number) => {
      status = code;
    },
    end: (chunk?: string) => {
      body += chunk ?? "";
    },
  } as unknown as ServerResponse;

  const segments = getPathSegments(path);
  const query = parseQueryParams(path);

  if (!(await handleCore(req, res, opts.agentId, API_KEY))) {
    const handled =
      (await handleAntigravityOAuthAccounts(req, res, segments, query)) ||
      (await handleAntigravityOAuthAuth(req, res, segments, query));
    expect(handled).toBe(true);
  }
  return new Response(body, { status });
}

/**
 * Parse the first HTML `<form>` from Vercel `emulate`'s Google Sign-In consent
 * page and submit it with `redirect: "manual"` to obtain the real OAuth
 * callback URL (`Location` header containing `?code=...&state=...`).
 */
async function approveEmulateGoogleConsent(
  emulateOrigin: string,
  authorizationUrl: string,
): Promise<string> {
  const pageRes = await fetch(authorizationUrl, { redirect: "manual" });
  expect(pageRes.status).toBe(200);
  const html = await pageRes.text();

  const actionMatch = html.match(/<form[^>]*action="([^"]+)"/);
  expect(actionMatch?.[1]).toBeTruthy();

  const form = new URLSearchParams();
  for (const match of html.matchAll(/<input[^>]*name="([^"]+)"[^>]*value="([^"]*)"/g)) {
    form.set(match[1]!, match[2]!);
  }

  const submitRes = await fetch(new URL(actionMatch![1]!, emulateOrigin), {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form,
    redirect: "manual",
  });
  expect(submitRes.status).toBe(302);
  const location = submitRes.headers.get("location");
  expect(location).toBeTruthy();
  return location!;
}

beforeAll(async () => {
  initDb(":memory:");
  workerId = (await createAgent({ name: "agy-worker", isLead: false, status: "idle" })).id;
  workerToken = (await mintAgentToken(workerId)).plaintext;
});

beforeEach(async () => {
  await getDbClient().run("DELETE FROM swarm_config");
  await getDbClient().run("DELETE FROM api_key_status");
  await getDbClient().run("DELETE FROM kv_entries");
  await resetAntigravityAuthFlowsForTesting();
  delete process.env.ANTIGRAVITY_OAUTH_BASE_URL;
  delete process.env.AGY_BINARY;
});

afterEach(async () => {
  await resetAntigravityAuthFlowsForTesting();
  _resetAutoReloadForTests();
  delete process.env.ANTIGRAVITY_OAUTH_BASE_URL;
  delete process.env.AGY_BINARY;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

afterAll(() => {
  _resetAutoReloadForTests();
  closeDb();
});

describe("Antigravity OAuth helpers", () => {
  test("env-keys classifies, counts, and strips Antigravity OAuth keys", () => {
    expect(isAntigravityOAuthConfigKey("antigravity_oauth")).toBe(true);
    expect(isAntigravityOAuthConfigKey("antigravity_oauth_0")).toBe(true);
    expect(isAntigravityOAuthConfigKey("antigravity_oauth_12")).toBe(true);
    expect(isAntigravityOAuthConfigKey("antigravity_oauth_foo")).toBe(false);
    expect(isAntigravityOAuthConfigKey("codex_oauth_0")).toBe(false);

    expect(countAntigravityOAuthPoolSlots([])).toBe(0);
    expect(
      countAntigravityOAuthPoolSlots([
        { key: "antigravity_oauth_0", value: "{}" },
        { key: "antigravity_oauth_1", value: "{}" },
        { key: "antigravity_oauth", value: "{}" },
      ]),
    ).toBe(2);
    expect(hasAntigravityOAuthPoolSlots({ ANTIGRAVITY_OAUTH_POOL_SLOTS: "1" })).toBe(true);

    const stripped = stripAntigravityOAuthPoolKeys({
      antigravity_oauth: "secret",
      antigravity_oauth_0: "secret0",
      GEMINI_API_KEY: "keep",
    });
    expect(stripped).toEqual({ GEMINI_API_KEY: "keep" });
  });

  test("token-file parses nested & flat shapes, derives stable suffix, and redacts secrets", () => {
    const nested = parseAntigravityCredentials(makeCreds("taras@desplega.sh", "abc"));
    expect(nested?.id_token_email).toBe("taras@desplega.sh");
    const suffix = deriveAntigravityKeySuffix(nested!, 0);
    expect(suffix).toHaveLength(5);
    expect(deriveAntigravityKeySuffix(nested!, 0)).toBe(suffix);
    expect(deriveAntigravityKeySuffix(nested!, 1)).not.toBe(suffix);

    const flat = parseAntigravityCredentials(
      JSON.stringify({
        access_token: "ya29.flat-token",
        refresh_token: "1//flat-refresh",
        email: "flat@example.test",
      }),
    );
    expect(flat?.token.access_token).toBe("ya29.flat-token");
    expect(flat?.id_token_email).toBe("flat@example.test");

    const redacted = redactAntigravityTokens("failed for ya29.secret123 and 1//ref456", [
      "ya29.secret123",
      "1//ref456",
    ]);
    expect(redacted).not.toContain("ya29.secret123");
    expect(redacted).not.toContain("1//ref456");
  });

  test("unified credentials retain plan and settings through storage and CLI files", async () => {
    const home = makeTempDir();
    const profile = {
      ...makeCreds("business@example.test", "business"),
      auth_method: "gcp",
      unified: true,
      project_id: "test-project",
      region: "us",
      user_tier: "gcp-ge-standard-tier",
    };
    const parsed = parseAntigravityCredentials(JSON.stringify(profile));
    expect(parsed).toEqual(profile);
    const path = await materializeAntigravityTokenFile(home, parsed!);
    expect(path).toEndWith("antigravity-oauth-token-unified");
    await Bun.write(
      join(home, ".gemini", "antigravity-cli", "settings.json"),
      JSON.stringify({
        gcp: { project: "test-project", location: "us" },
      }),
    );
    const loaded = await readAntigravityTokenFile(home);
    expect(parseAntigravityCredentials(JSON.stringify(loaded))).toEqual({
      ...profile,
      gcp: { project: "test-project", location: "us" },
    });
  });

  test("resolveAntigravityOAuthBaseUrl allows only loopback http origins", () => {
    expect(resolveAntigravityOAuthBaseUrl("http://127.0.0.1:4321/extra")).toBe(
      "http://127.0.0.1:4321",
    );
    expect(resolveAntigravityOAuthBaseUrl("http://localhost:8080")).toBe("http://localhost:8080");
    expect(resolveAntigravityOAuthBaseUrl("https://evil.example")).toBeNull();
    expect(resolveAntigravityOAuthBaseUrl("http://10.0.0.5:8080")).toBeNull();
  });
});

describe("Antigravity OAuth end-to-end with Vercel emulate (google service)", () => {
  test("completes real Google OAuth2 PKCE S256 sign-in, lists slot without secrets, and deletes slot", async () => {
    const emulator = await createEmulator({ service: "google", port: 0 });
    try {
      process.env.ANTIGRAVITY_OAUTH_BASE_URL = emulator.url;

      // 1. Start OAuth flow.
      const startRes = await apiRequest("/api/antigravity-oauth/auth", {
        method: "POST",
        body: {},
      });
      expect(startRes.status).toBe(200);
      const started = (await startRes.json()) as {
        flowId: string;
        mode: string;
        authorizationUrl: string;
        expiresAt: string;
      };
      expect(started.mode).toBe("direct");
      expect(started.authorizationUrl).toStartWith(`${emulator.url}/o/oauth2/v2/auth`);

      // 2. Drive the real Google emulator consent screen to get the callback redirect URL.
      const redirectUrl = await approveEmulateGoogleConsent(emulator.url, started.authorizationUrl);
      expect(redirectUrl).toContain("code=");
      expect(redirectUrl).toContain("state=");

      // 3. Complete flow by pasting the full callback URL (real PKCE S256 token exchange + userinfo).
      const completeRes = await apiRequest(
        `/api/antigravity-oauth/auth/${started.flowId}/complete`,
        {
          method: "POST",
          body: { code: redirectUrl },
        },
      );
      expect(completeRes.status).toBe(200);
      const completed = (await completeRes.json()) as {
        status: string;
        slot: number;
        email: string | null;
      };
      expect(completed).toEqual({
        status: "complete",
        slot: 0,
        email: "testuser@gmail.com",
      });

      // 4. List accounts: verify metadata is returned and no raw OAuth tokens leak.
      const listRes = await apiRequest("/api/antigravity-oauth/accounts");
      expect(listRes.status).toBe(200);
      const listText = await listRes.text();
      expect(listText).not.toContain("access_token");
      expect(listText).not.toContain("refresh_token");
      const listJson = JSON.parse(listText) as AntigravityAccountsResponse;
      expect(listJson.accounts).toEqual([
        {
          slot: 0,
          configKey: "antigravity_oauth_0",
          suffix: expect.stringMatching(/^[A-Za-z0-9_-]{5}$/),
          email: "testuser@gmail.com",
          authMethod: "consumer",
          tier: null,
          status: "ok",
        },
      ]);

      // 5. Delete slot 0 and confirm empty list.
      const delRes = await apiRequest("/api/antigravity-oauth/accounts/0", {
        method: "DELETE",
      });
      expect(delRes.status).toBe(200);
      const afterDel = (await (
        await apiRequest("/api/antigravity-oauth/accounts")
      ).json()) as AntigravityAccountsResponse;
      expect(afterDel.accounts).toEqual([]);
    } finally {
      await emulator.close();
    }
  });

  test("rejects mismatched OAuth state on /complete", async () => {
    const emulator = await createEmulator({ service: "google", port: 0 });
    try {
      process.env.ANTIGRAVITY_OAUTH_BASE_URL = emulator.url;
      const startRes = await apiRequest("/api/antigravity-oauth/auth", {
        method: "POST",
        body: {},
      });
      const started = (await startRes.json()) as { flowId: string };

      const badRes = await apiRequest(`/api/antigravity-oauth/auth/${started.flowId}/complete`, {
        method: "POST",
        body: {
          code: "https://antigravity.google/oauth-callback?code=some-code&state=wrong-state",
        },
      });
      expect(badRes.status).toBe(400);
      expect(await badRes.text()).toContain("state mismatch");
    } finally {
      await emulator.close();
    }
  });
});

describe("Antigravity OAuth CLI-backed flow and accounts RBAC", () => {
  test("drives unified CLI sign-in with and without plan selection and cancels cleanly", async () => {
    const dir = makeTempDir("fake-agy-login-");
    const fakeAgy = join(dir, "agy");
    const pidFile = join(dir, "agy.pid");
    const bunPath = process.execPath;

    const script = `#!${bunPath}
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
if (process.argv.slice(2).join(" ") !== "login --no-browser") process.exit(98);
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));

// Verify API secrets never leak into the spawned agy login process env.
if (process.env.SECRETS_ENCRYPTION_KEY || process.env.API_KEY) {
  console.error("LEAKED_API_SECRET");
  process.exit(99);
}

console.log("Open this URL to sign in:");
console.log("https://accounts.google.com/o/oauth2/auth?client_id=test&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&state=cli-st");

const input = createInterface({input: process.stdin})[Symbol.asyncIterator]();
const code = (await input.next()).value?.trim();
if (!code) process.exit(1);
const business = code === "business-code";
if (business) {
  console.log("Select a plan for cli-user@example.test:");
  console.log("  1. Personal");
  console.log("  2. Gemini Enterprise");
  process.stdout.write("Enter plan number (1-2, or q to cancel): ");
  if ((await input.next()).value !== "2") process.exit(2);
}

const tokenDir = join(process.env.HOME || "", ".gemini", "antigravity-cli");
mkdirSync(tokenDir, { recursive: true });
writeFileSync(
  join(tokenDir, business ? "antigravity-oauth-token-unified" : "antigravity-oauth-token"),
  JSON.stringify({
    token: {
      access_token: "ya29.cli-access-" + code,
      token_type: "Bearer",
      refresh_token: "1//cli-refresh-" + code,
      expiry: new Date(Date.now() + 3600_000).toISOString(),
    },
    ...(business ? {
      auth_method: "gcp",
      unified: true,
      project_id: "test-project",
      region: "us",
      user_tier: "gcp-ge-standard-tier",
    } : { auth_method: "consumer" }),
    id_token_email: "cli-user@example.test",
  }),
);
if (business) {
  writeFileSync(join(tokenDir, "settings.json"), JSON.stringify({ gcp: { project: "test-project", location: "us" } }));
}
process.exit(0);
`;
    await Bun.write(fakeAgy, script);
    chmodSync(fakeAgy, 0o755);
    process.env.AGY_BINARY = fakeAgy;
    process.env.SECRETS_ENCRYPTION_KEY = "super-secret-api-encryption-key";
    try {
      // 1. Start CLI-backed flow and complete it.
      const startRes = await apiRequest("/api/antigravity-oauth/auth", {
        method: "POST",
        body: {},
      });
      expect(startRes.status).toBe(200);
      const started = (await startRes.json()) as {
        flowId: string;
        mode: string;
        authorizationUrl: string;
      };
      expect(started.mode).toBe("cli");
      expect(started.authorizationUrl).toContain("https://accounts.google.com/o/oauth2/auth?");

      const completeRes = await apiRequest(
        `/api/antigravity-oauth/auth/${started.flowId}/complete`,
        {
          method: "POST",
          body: { code: "4/cli-code-99", slot: 2 },
        },
      );
      expect(completeRes.status).toBe(200);
      const completed = (await completeRes.json()) as {
        status: string;
        slot: number;
        email: string | null;
      };
      expect(completed).toEqual({
        status: "complete",
        slot: 2,
        email: "cli-user@example.test",
      });

      const businessStart = await apiRequest("/api/antigravity-oauth/auth", {
        method: "POST",
        body: {},
      });
      expect(businessStart.status).toBe(200);
      const business = (await businessStart.json()) as { flowId: string };
      const completionPath = `/api/antigravity-oauth/auth/${business.flowId}/complete`;
      const choose = await apiRequest(completionPath, {
        method: "POST",
        body: { code: "business-code", slot: 3 },
      });
      expect(choose.status).toBe(200);
      expect(await choose.json()).toEqual({
        status: "select_plan",
        plans: ["Personal", "Gemini Enterprise"],
      });
      const invalid = await apiRequest(completionPath, { method: "POST", body: { plan: 3 } });
      expect(invalid.status).toBe(400);
      const chosen = await apiRequest(completionPath, { method: "POST", body: { plan: 2 } });
      expect(chosen.status).toBe(200);
      expect(await chosen.json()).toMatchObject({ status: "complete", slot: 3 });
      const accountsRes = await apiRequest("/api/antigravity-oauth/accounts");
      const accounts = (await accountsRes.json()) as AntigravityAccountsResponse;
      expect(accounts.accounts.find((account) => account.slot === 3)).toMatchObject({
        authMethod: "gcp",
        tier: "gcp-ge-standard-tier",
      });

      // Cancel at the plan prompt: the CLI exits and no later choice is accepted.
      const abandonedStart = await apiRequest("/api/antigravity-oauth/auth", {
        method: "POST",
        body: {},
      });
      const abandoned = (await abandonedStart.json()) as { flowId: string };
      const abandonedPath = `/api/antigravity-oauth/auth/${abandoned.flowId}`;
      const earlyPlan = await apiRequest(`${abandonedPath}/complete`, {
        method: "POST",
        body: { plan: 1 },
      });
      expect(earlyPlan.status).toBe(400);
      const prompted = await apiRequest(`${abandonedPath}/complete`, {
        method: "POST",
        body: { code: "business-code", slot: 4 },
      });
      expect(await prompted.json()).toMatchObject({ status: "select_plan" });
      const cliPid = Number(await Bun.file(pidFile).text());
      expect(() => process.kill(cliPid, 0)).not.toThrow();
      const abandonedCancel = await apiRequest(abandonedPath, { method: "DELETE" });
      expect(await abandonedCancel.json()).toEqual({ cancelled: true });
      expect(() => process.kill(cliPid, 0)).toThrow();
      const latePlan = await apiRequest(`${abandonedPath}/complete`, {
        method: "POST",
        body: { plan: 2 },
      });
      expect(latePlan.status).toBe(404);

      // 2. Start another flow and cancel it via DELETE.
      const start2 = (await (
        await apiRequest("/api/antigravity-oauth/auth", { method: "POST", body: {} })
      ).json()) as { flowId: string };
      const cancelRes = await apiRequest(`/api/antigravity-oauth/auth/${start2.flowId}`, {
        method: "DELETE",
      });
      expect(cancelRes.status).toBe(200);
      const afterCancel = await apiRequest(
        `/api/antigravity-oauth/auth/${start2.flowId}/complete`,
        {
          method: "POST",
          body: { code: "4/late" },
        },
      );
      expect(afterCancel.status).toBe(404);
    } finally {
      delete process.env.SECRETS_ENCRYPTION_KEY;
    }
  });

  test("keeps the account email out of every CLI sign-in error", async () => {
    const dir = makeTempDir("fake-agy-login-error-");
    const fakeAgy = join(dir, "agy");
    const modeFile = join(dir, "mode");
    await Bun.write(
      fakeAgy,
      `#!${process.execPath}
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
const mode = readFileSync(${JSON.stringify(modeFile)}, "utf8");
const fail = () => {
  console.error("Account private-user@example.test (login_hint=private-user%40example.test) was refused");
  process.exit(3);
};
if (mode === "start") fail();
console.log("https://accounts.google.com/o/oauth2/auth?client_id=test&state=cli-st");
const input = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
await input.next();
if (mode === "code") fail();
console.log("Select a plan for private-user@example.test:");
console.log("  1. Personal");
process.stdout.write("Enter plan number (1-1, or q to cancel): ");
await input.next();
fail();
`,
    );
    chmodSync(fakeAgy, 0o755);
    process.env.AGY_BINARY = fakeAgy;

    for (const mode of ["start", "code", "plan"]) {
      await Bun.write(modeFile, mode);
      let failed = await apiRequest("/api/antigravity-oauth/auth", { method: "POST", body: {} });
      if (mode !== "start") {
        expect(failed.status).toBe(200);
        const { flowId } = (await failed.json()) as { flowId: string };
        const path = `/api/antigravity-oauth/auth/${flowId}/complete`;
        failed = await apiRequest(path, { method: "POST", body: { code: "4/some-code" } });
        if (mode === "plan") {
          expect(await failed.json()).toEqual({ status: "select_plan", plans: ["Personal"] });
          failed = await apiRequest(path, { method: "POST", body: { plan: 1 } });
        }
      }
      expect(failed.status).toBe(502);
      const text = await failed.text();
      expect(text).toContain("was refused");
      expect(text).not.toContain("private-user");
      expect(text).not.toContain("example.test");
    }
  });

  test("keeps an account email that the CLI output splits out of the error", async () => {
    const dir = makeTempDir("fake-agy-login-split-");
    const fakeAgy = join(dir, "agy");
    const chunksFile = join(dir, "chunks.json");
    await Bun.write(
      fakeAgy,
      `#!${process.execPath}
import { readFileSync, writeSync } from "node:fs";
for (const [fd, text] of JSON.parse(readFileSync(${JSON.stringify(chunksFile)}, "utf8"))) {
  writeSync(fd, text);
  await Bun.sleep(20);
}
process.exit(3);
`,
    );
    chmodSync(fakeAgy, 0o755);
    process.env.AGY_BINARY = fakeAgy;

    // Only the address has the letters z and j, so any part of it that stays is visible.
    const address = "zjz-jz@jzj.zj";
    const splits = [3, 6, 7, 9]; // in the name, before the @, after the @, in the domain
    const breaks = [
      "\n",
      "\r\n",
      "  \r\n    ",
      " │\n│ ",
      "\x1b[0m\x1b[31m",
      "\x1b[K\n\x1b[2G",
      "\u200b",
    ];
    const refused = (email: string): [number, string][] => [
      [2, `Account ${email} (login) was refused\n`],
    ];
    const cases: [number, string][][] = [
      ...splits.flatMap((at) =>
        breaks.map((br) => refused(address.slice(0, at) + br + address.slice(at))),
      ),
      ...["zjz-jz%40\njzj.zj", "zjz-jz\r\n%40jzj.zj", "zjz-jz%4\n0jzj.zj", "zjz-jz%2540jzj.zj"].map(
        (email) => refused(`x (login_hint=${email})`),
      ),
      refused("zjz\n-jz\n@jz\nj.zj"),
      refused("zjz-jz @ jzj.zj"),
      refused("z'j&z=j@jzj.zj"),
      // The plan prompt wraps, also in its own text.
      [[2, "Select a plan for zjz-\njz@jzj\n.zj:\n  1. Personal\nThe plan was refused\n"]],
      [[2, "Select a plan\r\nfor zjz-jz@\r\njzj.zj:\r\n  1. Personal\r\nThe plan was refused\r\n"]],
      // The cut to 400 characters falls inside the address.
      [[2, `Account zjz-jz@\njzj.zj was refused ${"a".repeat(383)}`]],
      // The other stream writes in the middle of the address.
      [
        [1, "Account zjz-jz@"],
        [2, "The login was refused\n"],
        [1, "jzj.zj failed\n"],
      ],
      // The output buffer starts in the middle of the address.
      [[2, `zjz-jz@jzj.zj ${"\x1b[0m".repeat(4091)} was refused`]],
    ];

    for (const chunks of cases) {
      await Bun.write(chunksFile, JSON.stringify(chunks));
      const failed = await apiRequest("/api/antigravity-oauth/auth", { method: "POST", body: {} });
      const text = await failed.text();
      const label = JSON.stringify(chunks).slice(0, 200);
      expect(failed.status, label).toBe(502);
      expect(text, label).toContain("was refused");
      expect(text, label).not.toMatch(/[zj]/i);
    }
  }, 30_000);

  test("lists accounts in numeric slot order and rejects worker tokens", async () => {
    const secondCreds = makeCreds("second@example.test", "2");
    await upsertSwarmConfig({
      scope: "global",
      key: "antigravity_oauth_10",
      value: JSON.stringify(makeCreds("tenth@example.test", "10")),
      isSecret: true,
    });
    await upsertSwarmConfig({
      scope: "global",
      key: "antigravity_oauth_2",
      value: JSON.stringify(secondCreds),
      isSecret: true,
    });
    await recordKeyUsage("ANTIGRAVITY_OAUTH", deriveAntigravityKeySuffix(secondCreds, 2), 2, null);

    const listRes = await apiRequest("/api/antigravity-oauth/accounts");
    expect(listRes.status).toBe(200);
    const data = (await listRes.json()) as AntigravityAccountsResponse;
    expect(data.accounts.map((a) => a.slot)).toEqual([2, 10]);
    expect(data.accounts[0]?.status).toBe("ok");
    expect(data.accounts[1]?.status).toBe("unchecked");

    // Worker tokens are blocked from operator OAuth endpoints.
    const workerList = await apiRequest("/api/antigravity-oauth/accounts", {
      bearer: workerToken,
      agentId: workerId,
    });
    expect(workerList.status).toBe(403);

    const workerStart = await apiRequest("/api/antigravity-oauth/auth", {
      method: "POST",
      body: {},
      bearer: workerToken,
      agentId: workerId,
    });
    expect(workerStart.status).toBe(403);
  });

  test("deleting slot 0 removes both numbered and legacy antigravity_oauth keys atomically", async () => {
    await upsertSwarmConfig({
      scope: "global",
      key: "antigravity_oauth",
      value: JSON.stringify(makeCreds("legacy@example.test", "legacy")),
      isSecret: true,
    });
    await upsertSwarmConfig({
      scope: "global",
      key: "antigravity_oauth_0",
      value: JSON.stringify(makeCreds("numbered@example.test", "0")),
      isSecret: true,
    });

    const delRes = await apiRequest("/api/antigravity-oauth/accounts/0", { method: "DELETE" });
    expect(delRes.status).toBe(200);
    const delBody = (await delRes.json()) as AntigravityAccountsResponse;
    expect(delBody.accounts).toEqual([]);

    const listRes = await apiRequest("/api/antigravity-oauth/accounts");
    expect(listRes.status).toBe(200);
    expect(((await listRes.json()) as AntigravityAccountsResponse).accounts).toEqual([]);
  });

  test("POST /api/antigravity-oauth/accounts allocates slots atomically under concurrent logins", async () => {
    const [resA, resB] = await Promise.all([
      apiRequest("/api/antigravity-oauth/accounts", {
        method: "POST",
        body: { credentials: makeCreds("a@example.test", "a") },
      }),
      apiRequest("/api/antigravity-oauth/accounts", {
        method: "POST",
        body: { credentials: makeCreds("b@example.test", "b") },
      }),
    ]);

    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);
    const bodyA = (await resA.json()) as { slot: number };
    const bodyB = (await resB.json()) as { slot: number };
    expect([bodyA.slot, bodyB.slot].sort()).toEqual([0, 1]);
  });

  test("reserves concurrency capacity before spawning slow agy logins and releases it on failure", async () => {
    const dir = makeTempDir("agy-slow-start-");
    const spawnLog = join(dir, "spawns.log");
    const fakeAgy = join(dir, "fake-agy-slow");
    const script = `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(spawnLog)}, "spawn\\n");
await Bun.sleep(250);
console.log("Open: https://accounts.google.com/o/oauth2/auth?client_id=test&state=slow");
await Bun.sleep(30_000);
`;
    await Bun.write(fakeAgy, script);
    chmodSync(fakeAgy, 0o755);
    process.env.AGY_BINARY = fakeAgy;

    // Launch 10 overlapping starts while all are still waiting for the URL (limit is 8).
    const responses = await Promise.all(
      Array.from({ length: 10 }, () =>
        apiRequest("/api/antigravity-oauth/auth", { method: "POST", body: {} }),
      ),
    );
    const statuses = responses.map((r) => r.status).sort();
    expect(statuses.filter((s) => s === 200)).toHaveLength(8);
    expect(statuses.filter((s) => s === 429)).toHaveLength(2);

    const spawns = (await Bun.file(spawnLog).text()).trim().split("\n").filter(Boolean);
    expect(spawns).toHaveLength(8);

    await resetAntigravityAuthFlowsForTesting();

    // Failing binary releases capacity immediately so subsequent requests are not blocked.
    const failingAgy = join(dir, "fake-agy-fail");
    await Bun.write(failingAgy, "#!/usr/bin/env bun\nconsole.error('boom');\nprocess.exit(1);\n");
    chmodSync(failingAgy, 0o755);
    process.env.AGY_BINARY = failingAgy;

    for (let i = 0; i < 10; i++) {
      const res = await apiRequest("/api/antigravity-oauth/auth", { method: "POST", body: {} });
      expect(res.status).toBe(502);
    }
  });

  test("holds concurrency reservation during agy complete until the CLI process exits", async () => {
    const dir = makeTempDir("agy-slow-complete-");
    const fakeAgy = join(dir, "fake-agy-slow-complete");
    const script = `#!/usr/bin/env bun
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
console.log("Open: https://accounts.google.com/o/oauth2/auth?client_id=test&state=sc");
let code = "";
for await (const chunk of Bun.stdin.stream()) {
  code += new TextDecoder().decode(chunk);
  if (code.includes("\\n")) break;
}
await Bun.sleep(300);
const tokenDir = join(process.env.HOME || "", ".gemini", "antigravity-cli");
mkdirSync(tokenDir, { recursive: true });
writeFileSync(
  join(tokenDir, "antigravity-oauth-token"),
  JSON.stringify({
    token: {
      access_token: "ya29.complete-access-" + code.trim(),
      token_type: "Bearer",
      refresh_token: "1//complete-refresh-" + code.trim(),
      expiry: new Date(Date.now() + 3600_000).toISOString(),
    },
    auth_method: "consumer",
    id_token_email: "complete-cap@example.test",
  }),
);
process.exit(0);
`;
    await Bun.write(fakeAgy, script);
    chmodSync(fakeAgy, 0o755);
    process.env.AGY_BINARY = fakeAgy;

    // Start 8 flows to fill the concurrency cap.
    const started = await Promise.all(
      Array.from({ length: 8 }, async () => {
        const res = await apiRequest("/api/antigravity-oauth/auth", { method: "POST", body: {} });
        expect(res.status).toBe(200);
        return (await res.json()) as { flowId: string };
      }),
    );

    // Move all 8 into in-flight completion (each sleeps 300ms before exiting).
    const completions = started.map((flow, i) =>
      apiRequest(`/api/antigravity-oauth/auth/${flow.flowId}/complete`, {
        method: "POST",
        body: { code: `4/code-${i}` },
      }),
    );

    // Yield once so all 8 enter the completing state while their agy processes are still alive.
    await Bun.sleep(30);
    const overflow = await apiRequest("/api/antigravity-oauth/auth", { method: "POST", body: {} });
    expect(overflow.status).toBe(429);

    // Once completions finish and agy processes exit, capacity is released.
    const results = await Promise.all(completions);
    expect(results.every((r) => r.status === 200)).toBe(true);

    const after = await apiRequest("/api/antigravity-oauth/auth", { method: "POST", body: {} });
    expect(after.status).toBe(200);
  });

  test("replacing a spend-capped account in the same slot clears the prior cap on both sign-in paths", async () => {
    const futureIso = new Date(Date.now() + 3_600_000).toISOString();
    const accountA = makeCreds("capped-a@example.test", "a");
    const accountB = makeCreds("fresh-b@example.test", "b");

    // 1. Seed Account A in slot 0 and mark it spend-capped.
    const storeA = await apiRequest("/api/antigravity-oauth/accounts", {
      method: "POST",
      body: { credentials: accountA, slot: 0 },
    });
    expect(storeA.status).toBe(200);
    const suffixA = deriveAntigravityKeySuffix(accountA, 0);
    await markKeyRateLimited("ANTIGRAVITY_OAUTH", suffixA, 0, futureIso, "global", null, {
      limitUsd: 100,
      spendUsd: 100,
      resetsAt: futureIso,
    });
    const cappedBefore = await getAvailableKeyIndices(
      "ANTIGRAVITY_OAUTH",
      1,
      "global",
      null,
      undefined,
      [suffixA],
    );
    expect(cappedBefore.spendCappedIndices).toEqual([0]);
    expect(cappedBefore.availableIndices).toEqual([]);

    // 2. Replace slot 0 with Account B via POST /api/antigravity-oauth/accounts (CLI sign-in path).
    const storeB = await apiRequest("/api/antigravity-oauth/accounts", {
      method: "POST",
      body: { credentials: accountB, slot: 0 },
    });
    expect(storeB.status).toBe(200);
    const suffixB = deriveAntigravityKeySuffix(accountB, 0);
    const afterCliReplace = await getAvailableKeyIndices(
      "ANTIGRAVITY_OAUTH",
      1,
      "global",
      null,
      undefined,
      [suffixB],
    );
    expect(afterCliReplace.spendCappedIndices).toEqual([]);
    expect(afterCliReplace.availableIndices).toEqual([0]);
    // Verify the previous account's suffix AND an index-only query have no active cap.
    const priorAAfterCli = await getAvailableKeyIndices(
      "ANTIGRAVITY_OAUTH",
      1,
      "global",
      null,
      undefined,
      [suffixA],
    );
    expect(priorAAfterCli.spendCappedIndices).toEqual([]);
    const indexOnlyAfterCli = await getAvailableKeyIndices("ANTIGRAVITY_OAUTH", 1, "global", null);
    expect(indexOnlyAfterCli.spendCappedIndices).toEqual([]);
    expect(indexOnlyAfterCli.availableIndices).toEqual([0]);
    const listAfterCli = (await (
      await apiRequest("/api/antigravity-oauth/accounts")
    ).json()) as AntigravityAccountsResponse;
    expect(listAfterCli.accounts).toHaveLength(1);
    expect(listAfterCli.accounts[0]).toMatchObject({
      slot: 0,
      email: "fresh-b@example.test",
      status: "ok",
    });

    // 3. Spend-cap Account B, then replace slot 0 with Account C via dashboard OAuth complete path.
    await markKeyRateLimited("ANTIGRAVITY_OAUTH", suffixB, 0, futureIso, "global", null, {
      limitUsd: 50,
      spendUsd: 50,
      resetsAt: futureIso,
    });
    const server = await createEmulator({
      service: "google",
      port: 0,
      seed: {
        users: [{ email: "fresh-c@example.test", name: "Fresh C" }],
      },
    });
    process.env.ANTIGRAVITY_OAUTH_BASE_URL = server.url;
    try {
      const startRes = await apiRequest("/api/antigravity-oauth/auth", {
        method: "POST",
        body: {},
      });
      expect(startRes.status).toBe(200);
      const started = (await startRes.json()) as { flowId: string; authorizationUrl: string };
      const callbackUrl = await approveEmulateGoogleConsent(server.url, started.authorizationUrl);
      const completeRes = await apiRequest(
        `/api/antigravity-oauth/auth/${started.flowId}/complete`,
        {
          method: "POST",
          body: { code: callbackUrl, slot: 0 },
        },
      );
      expect(completeRes.status).toBe(200);
      const listAfterDashboard = (await (
        await apiRequest("/api/antigravity-oauth/accounts")
      ).json()) as AntigravityAccountsResponse;
      expect(listAfterDashboard.accounts).toHaveLength(1);
      expect(listAfterDashboard.accounts[0]).toMatchObject({
        slot: 0,
        email: "testuser@gmail.com",
        status: "ok",
      });
      const suffixC = listAfterDashboard.accounts[0]!.suffix!;
      const afterDashReplace = await getAvailableKeyIndices(
        "ANTIGRAVITY_OAUTH",
        1,
        "global",
        null,
        undefined,
        [suffixC],
      );
      expect(afterDashReplace.spendCappedIndices).toEqual([]);
      expect(afterDashReplace.availableIndices).toEqual([0]);
      // Verify previous suffix B AND an index-only query have no active cap.
      const priorBAfterDash = await getAvailableKeyIndices(
        "ANTIGRAVITY_OAUTH",
        1,
        "global",
        null,
        undefined,
        [suffixB],
      );
      expect(priorBAfterDash.spendCappedIndices).toEqual([]);
      const indexOnlyAfterDash = await getAvailableKeyIndices(
        "ANTIGRAVITY_OAUTH",
        1,
        "global",
        null,
      );
      expect(indexOnlyAfterDash.spendCappedIndices).toEqual([]);
      expect(indexOnlyAfterDash.availableIndices).toEqual([0]);
    } finally {
      await server.close();
    }
  });

  test("keeps concurrency reservation during async cancel teardown until agy exits", async () => {
    const dir = makeTempDir("agy-slow-cancel-");
    const fakeAgy = join(dir, "fake-agy-slow-cancel");
    // Trap SIGTERM and delay 250ms before exiting so cancel teardown is observably async.
    const script = `#!/usr/bin/env bun
process.on("SIGTERM", () => {
  setTimeout(() => process.exit(0), 250);
});
console.log("Open: https://accounts.google.com/o/oauth2/auth?client_id=test&state=slowcancel");
await Bun.sleep(30_000);
`;
    await Bun.write(fakeAgy, script);
    chmodSync(fakeAgy, 0o755);
    process.env.AGY_BINARY = fakeAgy;

    // Fill all 8 slots.
    const started = await Promise.all(
      Array.from({ length: 8 }, async () => {
        const res = await apiRequest("/api/antigravity-oauth/auth", { method: "POST", body: {} });
        expect(res.status).toBe(200);
        return (await res.json()) as { flowId: string };
      }),
    );

    // Start cancelling all 8 simultaneously (each takes 250ms to exit on SIGTERM).
    const cancels = started.map((flow) =>
      apiRequest(`/api/antigravity-oauth/auth/${flow.flowId}`, { method: "DELETE" }),
    );
    await Bun.sleep(30);

    // While all 8 processes are still shutting down, a 9th start must be rejected with 429.
    const duringTeardown = await apiRequest("/api/antigravity-oauth/auth", {
      method: "POST",
      body: {},
    });
    expect(duringTeardown.status).toBe(429);

    const cancelResults = await Promise.all(cancels);
    expect(cancelResults.every((r) => r.status === 200)).toBe(true);

    // Once teardown finishes and all processes exited, a new start succeeds.
    const afterTeardown = await apiRequest("/api/antigravity-oauth/auth", {
      method: "POST",
      body: {},
    });
    expect(afterTeardown.status).toBe(200);
  });

  test("honors cancellation during in-flight Google token exchange without saving the account", async () => {
    let tokenRequestStarted!: () => void;
    const tokenStarted = new Promise<void>((resolve) => {
      tokenRequestStarted = resolve;
    });
    const slowOAuth = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/oauth2/token") {
          tokenRequestStarted();
          await Bun.sleep(300);
          return Response.json({
            access_token: "ya29.cancelled-access",
            refresh_token: "1//cancelled-refresh",
            token_type: "Bearer",
            expires_in: 3600,
          });
        }
        if (url.pathname === "/oauth2/v2/userinfo") {
          return Response.json({ email: "must-not-save@example.test" });
        }
        return new Response("Not Found", { status: 404 });
      },
    });
    process.env.ANTIGRAVITY_OAUTH_BASE_URL = `http://127.0.0.1:${slowOAuth.port}`;
    try {
      const startRes = await apiRequest("/api/antigravity-oauth/auth", {
        method: "POST",
        body: {},
      });
      expect(startRes.status).toBe(200);
      const started = (await startRes.json()) as { flowId: string; authorizationUrl: string };
      const state = new URL(started.authorizationUrl).searchParams.get("state")!;

      const completePromise = apiRequest(`/api/antigravity-oauth/auth/${started.flowId}/complete`, {
        method: "POST",
        body: { code: `https://antigravity.google/oauth-callback?code=4/slow&state=${state}` },
      });
      await tokenStarted;

      const cancelRes = await apiRequest(`/api/antigravity-oauth/auth/${started.flowId}`, {
        method: "DELETE",
      });
      expect(cancelRes.status).toBe(200);
      expect((await cancelRes.json()) as { cancelled: boolean }).toEqual({ cancelled: true });

      const completeRes = await completePromise;
      expect(completeRes.status).toBe(409);

      const listRes = await apiRequest("/api/antigravity-oauth/accounts");
      expect(listRes.status).toBe(200);
      expect(((await listRes.json()) as AntigravityAccountsResponse).accounts).toEqual([]);
    } finally {
      slowOAuth.stop(true);
    }
  });
});
