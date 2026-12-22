import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  closeDb,
  createAgent,
  createSessionCost,
  getAvailableKeyIndices,
  getDbClient,
  getKeyStatuses,
  getSessionCostSummary,
  initDb,
  upsertSwarmConfig,
} from "../be/db";
import { currentKeyWindows } from "../be/key-window-usage";
import { handleApiKeys } from "../http/api-keys";
import { refreshPlanQuotas } from "../http/plan-quota";
import { getPathSegments, parseQueryParams } from "../http/utils";

const DAY_MS = 86_400_000;
const EXCHANGED = "exchanged-access-token-value";
const EXCHANGE_URL = "https://api2.cursor.sh/auth/exchange_user_api_key";
const USAGE_URL = "https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage";
const WHOAMI_URL = "https://chat.mistral.ai/api/vibe/whoami";
const BUDGET_URL = "https://api.mistral.ai/v1/billing/budget";

const start = Date.now() - DAY_MS;
const end = start + 7 * DAY_MS;
/** The live answer of a Grok Build key (2026-12-22), with the texts removed. */
const grokUsage = {
  billingCycleStart: String(start),
  billingCycleEnd: String(end),
  planUsage: {
    remainingBonus: false,
    bonusTooltip: "",
    autoPercentUsed: 12.416034669555795,
    totalPercentUsed: 12.416034669555795,
  },
  spendLimitUsage: { limitType: "" },
  displayThreshold: 200,
  enabled: true,
};
/** From the tests of Mistral's Vibe CLI. Not a live answer. */
const vibeBudget = {
  usage_percentage: 42.5,
  initial_budget: 300,
  currency: "EUR",
  reset_at: new Date(end).toISOString(),
  payg_enabled: false,
};

let answers: Record<string, () => Response>;
let calls: Array<{ url: string; init: RequestInit }>;
let fetchSpy: ReturnType<typeof spyOn<typeof globalThis, "fetch">>;
let serial = 0;
const originalEnv = { grok: process.env.GROK_BUILD_API_KEY, mistral: process.env.MISTRAL_API_KEY };

/** A fresh key per test: the refresh reads one key at most every 5 minutes. */
async function store(keyType: string): Promise<string> {
  const key = `example-plan-key-${String(++serial).padStart(5, "0")}`;
  await upsertSwarmConfig({ scope: "global", key: keyType, value: key, isSecret: true });
  return key;
}
const json = (body: unknown) => () => Response.json(body);
async function windows(keyType: string) {
  return (await getKeyStatuses(keyType))[0]?.rateLimitWindows;
}
function auth(init: RequestInit) {
  return new Headers(init.headers).get("authorization");
}

beforeAll(() => initDb(":memory:"));
beforeEach(async () => {
  delete process.env.GROK_BUILD_API_KEY;
  delete process.env.MISTRAL_API_KEY;
  await getDbClient().run("DELETE FROM swarm_config");
  await getDbClient().run("DELETE FROM api_key_status");
  calls = [];
  answers = {
    [EXCHANGE_URL]: json({ accessToken: EXCHANGED, refreshToken: "exchanged-refresh" }),
    [USAGE_URL]: json(grokUsage),
    [WHOAMI_URL]: json({ plan_type: "CHAT", plan_name: "INDIVIDUAL" }),
    [BUDGET_URL]: json({ vibe_budget: vibeBudget }),
  };
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
    calls.push({ url: String(input), init: init ?? {} });
    return answers[String(input)]?.() ?? new Response("", { status: 404 });
  }) as typeof fetch);
});
afterEach(() => fetchSpy.mockRestore());
afterAll(() => {
  closeDb();
  if (originalEnv.grok !== undefined) process.env.GROK_BUILD_API_KEY = originalEnv.grok;
  if (originalEnv.mistral !== undefined) process.env.MISTRAL_API_KEY = originalEnv.mistral;
});

test("a Grok Build key that never ran gets its plan share and reset", async () => {
  const key = await store("GROK_BUILD_API_KEY");
  await refreshPlanQuotas();
  expect(await windows("GROK_BUILD_API_KEY")).toEqual({
    "grok:plan": {
      status: "allowed",
      utilization: 12.416034669555795 / 100,
      resetsAt: Math.floor(end / 1000),
      durationMins: 10080,
      label: "Plan",
      source: "grok",
      lastSeenAt: expect.any(String),
    },
  });
  expect(calls.map((call) => [call.url, auth(call.init), call.init.redirect])).toEqual([
    [EXCHANGE_URL, `Bearer ${key}`, "manual"],
    [USAGE_URL, `Bearer ${EXCHANGED}`, "manual"],
  ]);
  const [row] = await getKeyStatuses("GROK_BUILD_API_KEY");
  expect(JSON.stringify(row)).not.toContain(EXCHANGED);
  expect(currentKeyWindows([row!], Date.now())[0]).toMatchObject({
    modelScope: { kind: "account" },
    unavailableReason: null,
  });

  // The dashboard polls every 10 seconds. The provider is asked once.
  await refreshPlanQuotas();
  expect(calls).toHaveLength(2);
});

test("a Mistral key on a Vibe plan gets its monthly share and reset", async () => {
  const key = await store("MISTRAL_API_KEY");
  await refreshPlanQuotas();
  expect(await windows("MISTRAL_API_KEY")).toEqual({
    "mistral:plan": {
      status: "allowed",
      utilization: 0.425,
      resetsAt: Math.floor(end / 1000),
      label: "Monthly",
      source: "mistral",
      lastSeenAt: expect.any(String),
    },
  });
  expect(calls.map((call) => [call.url, auth(call.init), call.init.redirect])).toEqual([
    [WHOAMI_URL, `Bearer ${key}`, "manual"],
    [BUDGET_URL, `Bearer ${key}`, "manual"],
  ]);
});

test("a fully used plan does not block the key", async () => {
  await store("GROK_BUILD_API_KEY");
  answers[USAGE_URL] = json({ ...grokUsage, planUsage: { totalPercentUsed: 100 } });
  await refreshPlanQuotas();
  const [row] = await getKeyStatuses("GROK_BUILD_API_KEY");
  expect(row).toMatchObject({ status: "available", rateLimitedUntil: null, lastUsedAt: null });
  expect((await getAvailableKeyIndices("GROK_BUILD_API_KEY", 1)).availableIndices).toEqual([0]);
});

const redirect = () =>
  new Response(null, { status: 302, headers: { location: "https://elsewhere.example/" } });
const refusals: Array<[string, string, string, () => Response]> = [
  [
    "Grok refuses the key",
    "GROK_BUILD_API_KEY",
    EXCHANGE_URL,
    () => new Response("no", { status: 401 }),
  ],
  ["Grok sends no token", "GROK_BUILD_API_KEY", EXCHANGE_URL, json({})],
  ["Grok redirects the exchange", "GROK_BUILD_API_KEY", EXCHANGE_URL, redirect],
  [
    "Grok refuses the usage read",
    "GROK_BUILD_API_KEY",
    USAGE_URL,
    () => new Response("no", { status: 403 }),
  ],
  [
    "Grok sends no percentage",
    "GROK_BUILD_API_KEY",
    USAGE_URL,
    json({ ...grokUsage, planUsage: {} }),
  ],
  ["Grok sends no plan", "GROK_BUILD_API_KEY", USAGE_URL, json({})],
  [
    "Mistral refuses the key",
    "MISTRAL_API_KEY",
    WHOAMI_URL,
    () => new Response("no", { status: 401 }),
  ],
  ["a Mistral key bills per token", "MISTRAL_API_KEY", WHOAMI_URL, json({ plan_type: "API" })],
  [
    "Mistral refuses the budget read",
    "MISTRAL_API_KEY",
    BUDGET_URL,
    () => new Response("no", { status: 403 }),
  ],
  ["Mistral redirects the budget read", "MISTRAL_API_KEY", BUDGET_URL, redirect],
  ["Mistral sends no budget", "MISTRAL_API_KEY", BUDGET_URL, json({ api_budget: vibeBudget })],
  [
    "a Mistral plan has no allowance",
    "MISTRAL_API_KEY",
    BUDGET_URL,
    json({ vibe_budget: { ...vibeBudget, initial_budget: 0 } }),
  ],
  ["Mistral answers with a page", "MISTRAL_API_KEY", BUDGET_URL, () => new Response("<html>")],
];
test.each(refusals)("stores nothing when %s", async (_name, keyType, url, answer) => {
  await store(keyType);
  answers[url] = answer;
  await refreshPlanQuotas();
  expect(calls.at(-1)?.url).toBe(url);
  expect(await getKeyStatuses(keyType)).toEqual([]);
});

test("a missing or unusable reset keeps the percentage", async () => {
  await store("GROK_BUILD_API_KEY");
  answers[USAGE_URL] = json({ billingCycleEnd: "1e300", planUsage: { totalPercentUsed: 5 } });
  await store("MISTRAL_API_KEY");
  answers[BUDGET_URL] = json({ vibe_budget: { ...vibeBudget, reset_at: null } });
  await refreshPlanQuotas();
  const grok = (await windows("GROK_BUILD_API_KEY"))!["grok:plan"]!;
  const mistral = (await windows("MISTRAL_API_KEY"))!["mistral:plan"]!;
  expect([grok.utilization, grok.resetsAt, grok.durationMins]).toEqual([
    0.05,
    undefined,
    undefined,
  ]);
  expect([mistral.utilization, mistral.resetsAt]).toEqual([0.425, undefined]);
});

test("the key status route answers before the provider does", async () => {
  await store("GROK_BUILD_API_KEY");
  const asked = Promise.withResolvers<void>();
  const held = Promise.withResolvers<Response>();
  fetchSpy.mockImplementation((async () => {
    asked.resolve();
    return held.promise;
  }) as unknown as typeof fetch);
  let body = "";
  const res = {
    setHeader() {},
    writeHead() {},
    end(chunk?: string) {
      body += chunk ?? "";
    },
  };
  await handleApiKeys(
    { method: "GET", url: "/api/keys/status", headers: {} } as IncomingMessage,
    res as unknown as ServerResponse,
    getPathSegments("/api/keys/status"),
    parseQueryParams("/api/keys/status"),
  );
  expect(JSON.parse(body)).toEqual({ success: true, keys: [] });
  await asked.promise;
  held.resolve(new Response("", { status: 500 }));
});

test("Usage counts a Mistral key as a subscription only when it is on a plan", async () => {
  const planKey = await store("MISTRAL_API_KEY");
  const agentId = crypto.randomUUID();
  await createAgent({ id: agentId, name: "Vibe worker", isLead: false, status: "idle" });
  for (const suffix of [planKey.slice(-5), "payg1"]) {
    await createSessionCost({
      sessionId: crypto.randomUUID(),
      agentId,
      credentialKeyType: "MISTRAL_API_KEY",
      credentialKeySuffix: suffix,
      totalCostUsd: 2,
      durationMs: 1,
      numTurns: 1,
      model: "mistral-large",
    });
  }
  const before = await getSessionCostSummary({ agentId });
  expect(before.byCredential.map((row) => row.subscription)).toEqual([false, false]);
  expect(before.totals.subscriptionCostUsd).toBe(0);

  await refreshPlanQuotas();
  const after = await getSessionCostSummary({ agentId });
  expect(
    Object.fromEntries(after.byCredential.map((row) => [row.keySuffix, row.subscription])),
  ).toEqual({ [planKey.slice(-5)]: true, payg1: false });
  expect(after.totals.subscriptionCostUsd).toBeGreaterThan(0);
});
