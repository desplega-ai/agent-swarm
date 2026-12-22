/**
 * Plan usage that Grok and Mistral serve to the pool key itself, so the number
 * shows before the key runs a task. A refused, failed or incomplete read stores
 * nothing: the dashboard then shows no number. The windows are display only,
 * key selection reads other window names.
 */
import { z } from "zod";
import { recordKeyRateLimitWindows } from "../be/db";
import { keySuffix } from "../utils/credentials";
import type { RateLimitWindowInfo, RateLimitWindowTelemetry } from "../utils/error-tracker";
import { MISTRAL_PLAN_WINDOW } from "../utils/subscription-plans";
import { readPool } from "./pool-keys";

const READ_TIMEOUT_MS = 5_000;
/** Below the 15 minutes after which the dashboard marks a window stale. */
const REFRESH_MS = 5 * 60_000;
/** Longest window the key status API accepts. */
const MAX_DURATION_MINS = 576_000;

const GROK_BUILD_API = "https://api2.cursor.sh";

const grokExchangeSchema = z.object({ accessToken: z.string().min(1) });
/** Cycle times are epoch milliseconds in a string. */
const grokUsageSchema = z.object({
  billingCycleStart: z.coerce.number().optional(),
  billingCycleEnd: z.coerce.number().optional(),
  planUsage: z.object({ totalPercentUsed: z.number().min(0) }),
});
const mistralWhoamiSchema = z.object({ plan_type: z.literal("CHAT") });
const mistralBudgetSchema = z.object({
  vibe_budget: z.object({
    usage_percentage: z.number().min(0),
    initial_budget: z.number().positive(),
    reset_at: z.string().nullish(),
  }),
});

async function fetchJson(url: string, token: string, init: RequestInit = {}): Promise<unknown> {
  const res = await fetch(url, {
    ...init,
    headers: { ...init.headers, Authorization: `Bearer ${token}` },
    // A followed redirect could carry the token to another host.
    redirect: "manual",
    signal: AbortSignal.timeout(READ_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

function planWindow(
  percentUsed: number,
  resetMs: number,
  rest: Pick<RateLimitWindowInfo, "source" | "label" | "durationMins">,
): RateLimitWindowInfo {
  // NaN when the date is absent or outside the range of Date.
  const reset = new Date(resetMs).getTime();
  return {
    status: "allowed",
    utilization: percentUsed / 100,
    lastSeenAt: new Date().toISOString(),
    ...rest,
    ...(reset > 0 ? { resetsAt: Math.floor(reset / 1000) } : {}),
  };
}

async function readGrokPlan(key: string): Promise<RateLimitWindowTelemetry> {
  const post = (path: string, token: string) =>
    fetchJson(`${GROK_BUILD_API}${path}`, token, {
      method: "POST",
      body: "{}",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "X-Cursor-Client-Type": "cli",
      },
    });
  const { accessToken } = grokExchangeSchema.parse(await post("/auth/exchange_user_api_key", key));
  const usage = grokUsageSchema.parse(
    await post("/aiserver.v1.DashboardService/GetCurrentPeriodUsage", accessToken),
  );
  const { billingCycleStart: start = Number.NaN, billingCycleEnd: end = Number.NaN } = usage;
  const durationMins = Math.round((end - start) / 60_000);
  return {
    "grok:plan": planWindow(usage.planUsage.totalPercentUsed, end, {
      source: "grok",
      label: "Plan",
      ...(durationMins > 0 && durationMins <= MAX_DURATION_MINS ? { durationMins } : {}),
    }),
  };
}

async function readMistralPlan(key: string): Promise<RateLimitWindowTelemetry> {
  // The budget belongs to the organization: a pay-as-you-go key of it gets the
  // number too. Only a `CHAT` key spends the plan (the same rule as Vibe's own CLI).
  mistralWhoamiSchema.parse(await fetchJson("https://chat.mistral.ai/api/vibe/whoami", key));
  const { vibe_budget: budget } = mistralBudgetSchema.parse(
    await fetchJson("https://api.mistral.ai/v1/billing/budget", key),
  );
  return {
    [MISTRAL_PLAN_WINDOW]: planWindow(
      budget.usage_percentage,
      Date.parse(budget.reset_at ?? ""),
      // No duration: the API sends the reset but not the start of the month.
      { source: "mistral", label: "Monthly" },
    ),
  };
}

const READERS = { GROK_BUILD_API_KEY: readGrokPlan, MISTRAL_API_KEY: readMistralPlan };
const lastReadAt = new Map<string, number>();

/**
 * Read the plan usage of each global pool key, at most once per `REFRESH_MS`.
 * shortcut: agent-scoped keys are not read, add them when someone runs a plan on one.
 */
export async function refreshPlanQuotas(): Promise<void> {
  for (const [keyType, read] of Object.entries(READERS)) {
    const { members } = await readPool(keyType);
    await Promise.all(
      members.map(async (key, keyIndex) => {
        const suffix = keySuffix(key);
        const id = `${keyType}:${suffix}`;
        if (Date.now() - (lastReadAt.get(id) ?? 0) < REFRESH_MS) return;
        lastReadAt.set(id, Date.now());
        const windows = await read(key).catch(() => undefined);
        if (windows) await recordKeyRateLimitWindows(keyType, suffix, keyIndex, windows);
      }),
    );
  }
}
