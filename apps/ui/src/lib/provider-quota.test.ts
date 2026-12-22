import { describe, expect, test } from "bun:test";
import type { ApiKeyStatus, ProviderAccountTelemetry, SubscriptionPlan } from "../api/types";
import {
  currentQuotaWindows,
  planDisplay,
  quotaLabel,
  quotaPace,
  quotaRemaining,
  quotaWarning,
  usageCreditsLabel,
} from "./provider-quota";

const NOW = Date.parse("2026-11-08T12:00:00Z");
const H = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();
const sec = (ms: number) => Math.floor(ms / 1000);

function row(
  windows: ApiKeyStatus["rateLimitWindows"],
  extra: Partial<ApiKeyStatus> = {},
): ApiKeyStatus {
  return {
    id: extra.id ?? "status-global",
    keyType: "CLAUDE_CODE_OAUTH_TOKEN",
    keySuffix: "a91f2",
    scope: "global",
    scopeId: "",
    provider: "claude",
    rateLimitWindows: windows,
    ...extra,
  } as ApiKeyStatus;
}

const names = (statuses: ApiKeyStatus[], now = NOW) =>
  currentQuotaWindows(statuses, now).map((w) => w.name);

describe("current quota windows", () => {
  test("Claude credit rejection does not change the included quota", () => {
    const [window] = currentQuotaWindows(
      [
        row({
          seven_day: {
            status: "allowed",
            utilization: 0.5,
            lastSeenAt: iso(NOW),
            resetsAt: sec(NOW + H),
            overageStatus: "rejected",
            overageDisabledReason: "group_zero_credit_limit",
            isUsingOverage: false,
          },
        }),
      ],
      NOW,
    );
    expect(window).toMatchObject({ percent: 50, limited: false, overageStatus: "rejected" });
    expect(usageCreditsLabel(window!)).toBe(
      "Usage credits: rejected · group zero credit limit · not in use",
    );
  });
  test("a passed reset hides the window; the boundary itself counts as passed", () => {
    const status = row({
      five_hour: {
        status: "allowed",
        utilization: 0.87,
        resetsAt: sec(NOW - 187 * H),
        lastSeenAt: iso(NOW - 192 * H),
      },
      seven_day: {
        status: "allowed",
        utilization: 0.64,
        resetsAt: sec(NOW + 3 * H),
        lastSeenAt: iso(NOW - 6 * 60_000),
      },
    });
    // A verified Ultra account keeps only its current weekly window.
    expect(names([status])).toEqual(["7 d"]);
    expect(names([status], NOW + 3 * H)).toEqual([]);
    expect(names([status], NOW + 3 * H - 1)).toEqual(["7 d"]);
  });

  test("an expired newer report hides an older report with a later reset", () => {
    const fresh = row({
      five_hour: {
        status: "allowed",
        utilization: 0.9,
        resetsAt: sec(NOW - 1),
        lastSeenAt: iso(NOW),
      },
    });
    const older = row(
      {
        five_hour: {
          status: "allowed",
          utilization: 0.3,
          resetsAt: sec(NOW + H),
          lastSeenAt: iso(NOW - H),
        },
      },
      { id: "status-agent", scope: "agent" },
    );
    expect(currentQuotaWindows([fresh, older], NOW)).toEqual([]);
    expect(currentQuotaWindows([older, fresh], NOW)).toEqual([]);
  });

  test("a newer explicit slot removal on any row hides an older report of that slot", () => {
    const codex = { keyType: "CODEX_OAUTH", provider: "codex" } as const;
    const removal: ProviderAccountTelemetry = {
      source: "codex",
      observedAt: iso(NOW - 4 * 60_000),
      limits: {
        codex: {
          observedAt: iso(NOW - 4 * 60_000),
          windowRemovedAt: { secondary: iso(NOW - 4 * 60_000) },
        },
      },
    };
    const global = row({}, { ...codex, providerAccount: removal });
    const secondary = (seen: number) => ({
      "codex:codex:secondary": {
        source: "codex" as const,
        limitId: "codex",
        status: "allowed",
        utilization: 0.71,
        durationMins: 300,
        resetsAt: sec(NOW + 3 * H),
        lastSeenAt: iso(seen),
      },
    });
    const older = row(secondary(NOW - 40 * 60_000), { ...codex, id: "a", scope: "agent" });
    expect(currentQuotaWindows([global, older], NOW)).toEqual([]);
    const newer = row(secondary(NOW - 60_000), { ...codex, id: "a", scope: "agent" });
    expect(currentQuotaWindows([global, newer], NOW).map((w) => w.name)).toEqual(["5 h"]);
  });
});

describe("antigravity quota windows", () => {
  test("each model group reads as its own bar", () => {
    const w = (limitId: string, label: string, durationMins: number, utilization: number) => ({
      status: "allowed",
      utilization,
      lastSeenAt: iso(NOW),
      source: "antigravity" as const,
      limitId,
      label,
      durationMins,
    });
    const windows = currentQuotaWindows(
      [
        row(
          {
            "antigravity:gemini-5h": w("gemini-5h", "Gemini Models", 300, 0.15),
            "antigravity:gemini-weekly": w("gemini-weekly", "Gemini Models", 10080, 0.51),
            "antigravity:3p-5h": w("3p-5h", "Claude and GPT models", 300, 0),
            "antigravity:3p-weekly": w("3p-weekly", "Claude and GPT models", 10080, 0),
          },
          { keyType: "ANTIGRAVITY_OAUTH", provider: "antigravity" },
        ),
      ],
      NOW,
    );
    expect(windows.map((x) => [quotaLabel(x), x.percent])).toEqual([
      ["Claude and GPT models 5 h", 0],
      ["Gemini Models 5 h", 15],
      ["Weekly · Claude and GPT models", 0],
      ["Weekly · Gemini Models", 51],
    ]);
  });
});

describe("Grok and Mistral plan windows", () => {
  test("show the used share and the reset, with or without a window length", () => {
    const w = (source: "grok" | "mistral", label: string, utilization: number) => ({
      status: "allowed",
      utilization,
      lastSeenAt: iso(NOW),
      source,
      label,
      resetsAt: NOW / 1000 + 86_400,
    });
    const grok = row(
      { "grok:plan": { ...w("grok", "Plan", 0.12416), durationMins: 10080 } },
      { keyType: "GROK_BUILD_API_KEY", provider: "grok" },
    );
    const mistral = row(
      { "mistral:plan": w("mistral", "Monthly", 0.425) },
      { keyType: "MISTRAL_API_KEY", provider: "vibe" },
    );
    for (const [status, label, percent] of [
      [grok, "Weekly · Plan", 12],
      [mistral, "Monthly", 43],
    ] as const) {
      const [window] = currentQuotaWindows([status], NOW);
      expect(window).toMatchObject({ percent, limited: false, resetsAtMs: NOW + 86_400_000 });
      expect(quotaLabel(window!)).toBe(label);
    }
  });
});

describe("plan display", () => {
  const plans = [
    { id: "claude_max_20x", label: "Claude Ultra", keyType: "CLAUDE_CODE_OAUTH_TOKEN" },
    { id: "chatgpt_pro", label: "ChatGPT Pro 200", keyType: "CODEX_OAUTH" },
    { id: "chatgpt_plus", label: "ChatGPT Plus", keyType: "CODEX_OAUTH" },
    { id: "chatgpt_business", label: "ChatGPT Business, standard seat", keyType: "CODEX_OAUTH" },
  ] as SubscriptionPlan[];
  const key = (
    plan: string | null,
    planSource: ApiKeyStatus["planSource"],
    planRaw: string | null,
  ) => ({
    keyType: plan?.startsWith("claude") ? "CLAUDE_CODE_OAUTH_TOKEN" : "CODEX_OAUTH",
    plan,
    planSource,
    planRaw,
  });

  test("raw Pro claims never become a priced tier", () => {
    for (const raw of ["pro", "prolite", "promax"]) {
      expect(planDisplay(key(null, null, raw), plans)).toEqual({
        known: true,
        uncertain: true,
        label: "ChatGPT Pro",
        note: "Price tier unknown",
        raw,
      });
    }
    expect(planDisplay(key(null, null, "enterprise"), plans)).toMatchObject({
      label: "ChatGPT Enterprise",
      note: null,
    });
    // An unambiguous claim names its catalog plan.
    expect(planDisplay(key(null, null, "plus"), plans)).toMatchObject({
      label: "ChatGPT Plus",
      note: "Detected",
    });
    expect(planDisplay(key(null, null, "team"), plans)).toMatchObject({
      label: "ChatGPT Business, standard seat",
      note: "Detected",
    });
    expect(planDisplay(key(null, null, null), plans)).toMatchObject({
      known: false,
      label: "No plan set",
    });
  });
});

describe("compact quota values", () => {
  test("remaining allowance clamps provider overage and negative readings", () => {
    expect(quotaRemaining(64)).toBe(36);
    expect(quotaRemaining(125)).toBe(0);
    expect(quotaRemaining(-5)).toBe(100);
  });
});

describe("quota staleness and warning", () => {
  test("a rejected window warns as rate limited until its reset", () => {
    expect(quotaWarning({ limited: true, resetsAtMs: NOW + H, overageStatus: "rejected" })).toEqual(
      { kind: "limited", untilMs: NOW + H },
    );
    expect(quotaWarning({ limited: true, resetsAtMs: null })).toEqual({
      kind: "limited",
      untilMs: null,
    });
  });
});

describe("quota pace", () => {
  const WEEK = 10080;
  // Reset 4.2 days out: 40% of a 7-day window has passed.
  const weekly = (percent: number | null) => ({
    percent,
    durationMins: WEEK,
    resetsAtMs: NOW + 4.2 * 24 * H,
  });

  test("use above even pace is an overage, below it a shortage", () => {
    expect(quotaPace(weekly(52), NOW)).toMatchObject({
      expected: 40,
      delta: 12,
      status: "overage",
      label: "Overage +12%",
    });
    expect(quotaPace(weekly(20), NOW)).toMatchObject({
      delta: -20,
      status: "shortage",
      label: "Shortage -20%",
    });
    expect(quotaPace(weekly(52), NOW)?.tip).toContain("run out before the reset");
    expect(quotaPace(weekly(20), NOW)?.tip).toContain("go unused by the reset");
  });
});
