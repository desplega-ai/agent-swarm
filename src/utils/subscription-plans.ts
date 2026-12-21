/**
 * Flat-rate subscription plans behind pooled OAuth credentials, with list
 * prices, so the usage page can compare them with the API-priced cost of the
 * sessions they ran.
 *
 * Detection: a Codex (ChatGPT) token carries the plan in its JWT
 * (`chatgpt_plan_type`), see `codexPlanFromClaim`. A Claude token from
 * `claude setup-token` has only the `user:inference` scope, so Anthropic's
 * `/api/oauth/profile` answers 403 (checked 2026-09-25). The Claude plan is
 * unknown unless the operator selects it. Historical estimates remain uncertain.
 */

import type { ModelFamily } from "./model-rate-limit-windows";

export interface SubscriptionPlan {
  id: string;
  label: string;
  /** Credential pool var the plan applies to. */
  keyType:
    | "CLAUDE_CODE_OAUTH_TOKEN"
    | "CODEX_OAUTH"
    | "ANTIGRAVITY_OAUTH"
    | "GROK_BUILD_API_KEY"
    | "MISTRAL_API_KEY";
  /** Monthly list price in USD, billed monthly. */
  monthlyUsd: number;
  /** Model families the plan cannot run. Absent means the plan runs every family. */
  excludedModelFamilies?: readonly ModelFamily[];
}

/**
 * List prices from claude.com/pricing, chatgpt.com/pricing, and antigravity.google, checked 2026-12-06.
 * Grok Build prices from docs.grok.com (X Subscription and legacy Cursor plans), checked 2026-12-22.
 */
export const SUBSCRIPTION_PLANS_CHECKED_AT = "2026-12-06";

export const SUBSCRIPTION_PLANS: readonly SubscriptionPlan[] = [
  { id: "claude_pro", label: "Claude Pro", keyType: "CLAUDE_CODE_OAUTH_TOKEN", monthlyUsd: 20 },
  {
    id: "claude_max_5x",
    label: "Claude Max",
    keyType: "CLAUDE_CODE_OAUTH_TOKEN",
    monthlyUsd: 100,
  },
  {
    id: "claude_max_20x",
    label: "Claude Ultra",
    keyType: "CLAUDE_CODE_OAUTH_TOKEN",
    monthlyUsd: 200,
  },
  {
    id: "claude_team_standard",
    label: "Claude Team, standard seat",
    keyType: "CLAUDE_CODE_OAUTH_TOKEN",
    monthlyUsd: 25,
    // Preserve the existing routing policy. This label update does not
    // establish whether paid usage credits permit a model.
    excludedModelFamilies: ["fable"],
  },
  {
    id: "claude_team_premium",
    label: "Claude Team, premium seat",
    keyType: "CLAUDE_CODE_OAUTH_TOKEN",
    monthlyUsd: 125,
  },
  { id: "chatgpt_go", label: "ChatGPT Go", keyType: "CODEX_OAUTH", monthlyUsd: 8 },
  { id: "chatgpt_plus", label: "ChatGPT Plus", keyType: "CODEX_OAUTH", monthlyUsd: 20 },
  { id: "chatgpt_pro_5x", label: "ChatGPT Pro 100", keyType: "CODEX_OAUTH", monthlyUsd: 100 },
  { id: "chatgpt_pro", label: "ChatGPT Pro 200", keyType: "CODEX_OAUTH", monthlyUsd: 200 },
  { id: "chatgpt_pro_500", label: "ChatGPT Pro 500", keyType: "CODEX_OAUTH", monthlyUsd: 500 },
  {
    id: "chatgpt_business",
    label: "ChatGPT Business, standard seat",
    keyType: "CODEX_OAUTH",
    monthlyUsd: 25,
  },
  {
    id: "chatgpt_business_premium",
    label: "ChatGPT Business, premium seat",
    keyType: "CODEX_OAUTH",
    monthlyUsd: 125,
  },
  {
    id: "google_ai_pro",
    label: "Google AI Pro",
    keyType: "ANTIGRAVITY_OAUTH",
    monthlyUsd: 20,
  },
  {
    id: "google_ai_ultra_5x",
    label: "Google AI Ultra 5x",
    keyType: "ANTIGRAVITY_OAUTH",
    monthlyUsd: 100,
  },
  {
    id: "google_ai_ultra",
    label: "Google AI Ultra 20x",
    keyType: "ANTIGRAVITY_OAUTH",
    monthlyUsd: 200,
  },
  {
    id: "gemini_enterprise_standard",
    label: "Gemini Enterprise Standard",
    keyType: "ANTIGRAVITY_OAUTH",
    monthlyUsd: 35,
  },
  {
    id: "gemini_enterprise_plus",
    label: "Gemini Enterprise Plus",
    keyType: "ANTIGRAVITY_OAUTH",
    monthlyUsd: 60,
  },
  { id: "x_plus", label: "X Subscription Plus", keyType: "GROK_BUILD_API_KEY", monthlyUsd: 8 },
  {
    id: "x_premium",
    label: "X Subscription Premium",
    keyType: "GROK_BUILD_API_KEY",
    monthlyUsd: 30,
  },
  { id: "x_super", label: "X Subscription Super", keyType: "GROK_BUILD_API_KEY", monthlyUsd: 100 },
  { id: "x_ultra", label: "X Subscription Ultra", keyType: "GROK_BUILD_API_KEY", monthlyUsd: 200 },
  { id: "cursor_pro", label: "Cursor Pro (legacy)", keyType: "GROK_BUILD_API_KEY", monthlyUsd: 20 },
  {
    id: "cursor_pro_plus",
    label: "Cursor Pro+ (legacy)",
    keyType: "GROK_BUILD_API_KEY",
    monthlyUsd: 60,
  },
  {
    id: "cursor_ultra",
    label: "Cursor Ultra (legacy)",
    keyType: "GROK_BUILD_API_KEY",
    monthlyUsd: 200,
  },
  // Mistral's plans carry the Vibe allowance a Vibe CLI key draws on
  // (mistral.ai/pricing, checked 2026-12-21). Team is per seat, two at least.
  { id: "mistral_free", label: "Mistral Free", keyType: "MISTRAL_API_KEY", monthlyUsd: 0 },
  { id: "mistral_pro", label: "Mistral Pro", keyType: "MISTRAL_API_KEY", monthlyUsd: 14.99 },
  {
    id: "mistral_team",
    label: "Mistral Team, per seat",
    keyType: "MISTRAL_API_KEY",
    monthlyUsd: 24.99,
  },
];

/** Credential types billed as a flat subscription rather than per token. */
export const SUBSCRIPTION_KEY_TYPES: readonly string[] = [
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CODEX_OAUTH",
  "ANTIGRAVITY_OAUTH",
  "GROK_BUILD_API_KEY",
];

/**
 * Credential types that hold either kind of key: a subscription key once a plan
 * is set on it, else pay-as-you-go. `MISTRAL_API_KEY` takes a Vibe CLI key,
 * which bills the plan's Vibe allowance, or a Mistral Studio key, billed per
 * token; the variable cannot tell them apart.
 */
export const PLAN_SUBSCRIPTION_KEY_TYPES: readonly string[] = ["MISTRAL_API_KEY"];

/** Whether a credential is billed as a flat subscription: by its type, or by the plan set on it. */
export function isSubscriptionCredential(
  keyType: string | null | undefined,
  plan: string | null | undefined,
): boolean {
  if (!keyType) return false;
  if (SUBSCRIPTION_KEY_TYPES.includes(keyType)) return true;
  return PLAN_SUBSCRIPTION_KEY_TYPES.includes(keyType) && !!plan;
}

export function isSubscriptionPlanId(id: string): boolean {
  return SUBSCRIPTION_PLANS.some((plan) => plan.id === id);
}

/**
 * Whether a key on `plan` can run `family`. Fails open: a null plan, a plan
 * id the map does not know, or an undefined family returns true. Returns
 * false only when the plan record lists the family in `excludedModelFamilies`.
 */
export function planAllowsModelFamily(
  plan: string | null | undefined,
  family: ModelFamily | undefined,
): boolean {
  if (!plan || !family) return true;
  const record = SUBSCRIPTION_PLANS.find((p) => p.id === plan);
  if (!record?.excludedModelFamilies) return true;
  return !record.excludedModelFamilies.includes(family);
}

/** Map only unambiguous claims to priced plans. Preserve raw Pro identities separately. */
export function codexPlanFromClaim(claim: string | null | undefined): string | null {
  switch (claim?.toLowerCase()) {
    case "go":
      return "chatgpt_go";
    case "plus":
      return "chatgpt_plus";
    case "team":
    case "business":
      return "chatgpt_business";
    default:
      return null;
  }
}
