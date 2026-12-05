import type { ModelTier, ModelTierPreview } from "@/api/types";

/**
 * Model tier rows as `GET /api/models-catalog/tiers` returns them, for tests.
 * The defaults mirror `DEFAULT_MODEL_TIER_MAP` in `src/types.ts` (the shipped
 * tier config): a test that retunes a tier passes its own values.
 */
export const DEFAULT_TIER_VALUES: Record<string, Record<ModelTier, string>> = {
  claude: { smol: "haiku", regular: "sonnet", smart: "opus", ultra: "fable" },
  codex: {
    smol: "gpt-6-luna",
    regular: "gpt-6.1-terra",
    smart: "gpt-6.2-sol",
    ultra: "gpt-6.2-astra",
  },
  pi: {
    smol: "openrouter/deepseek/deepseek-v4.1-flash-1017",
    regular: "openrouter/deepseek/deepseek-v4.1-flash-1017",
    smart: "openrouter/moonshotai/kimi-k3.1-pro",
    ultra: "openrouter/anthropic/claude-opus-5.5",
  },
  opencode: {
    smol: "openrouter/deepseek/deepseek-v4.1-flash-1017",
    regular: "openrouter/deepseek/deepseek-v4.1-flash-1017",
    smart: "openrouter/moonshotai/kimi-k3.1-pro",
    ultra: "openrouter/anthropic/claude-opus-5.5",
  },
  dsh: {
    smol: "openrouter/deepseek/deepseek-v4.1-flash-1017",
    regular: "openrouter/deepseek/deepseek-v4.1-flash-1017",
    smart: "openrouter/moonshotai/kimi-k3.1-pro",
    ultra: "openrouter/anthropic/claude-opus-5.5",
  },
  devin: { smol: "devin", regular: "devin", smart: "devin", ultra: "devin" },
  amp: { smol: "low", regular: "medium", smart: "high", ultra: "ultra" },
  fx: {
    smol: "openrouter/deepseek/deepseek-v4.1-flash-1017",
    regular: "openrouter/deepseek/deepseek-v4.1-flash-1017",
    smart: "openrouter/moonshotai/kimi-k3.1-pro",
    ultra: "openrouter/anthropic/claude-opus-5.5",
  },
  antigravity: {
    smol: "gemini-4-hydrogen",
    regular: "gemini-4-carbon",
    smart: "gemini-4-neon",
    ultra: "claude-opus-5-5",
  },
};

const TIERS: ModelTier[] = ["smol", "regular", "smart", "ultra"];

/**
 * Tier rows for `values` (a provider to tier map, the shipped defaults when
 * omitted), each resolved to its value. `override` retunes single tiers:
 * `{ "codex:smart": "gpt-9" }` reads like `MODEL_TIER_CODEX_SMART=gpt-9`.
 */
export function tierRows(
  override: Record<string, string> = {},
  values: Record<string, Record<ModelTier, string>> = DEFAULT_TIER_VALUES,
): ModelTierPreview[] {
  return Object.entries(values).flatMap(([provider, byTier]) =>
    TIERS.map((tier) => {
      const configured = override[`${provider}:${tier}`] ?? null;
      const value = configured ?? byTier[tier];
      return {
        provider,
        tier,
        key: `MODEL_TIER_${provider.toUpperCase().replace(/-/g, "_")}_${tier.toUpperCase()}`,
        defaultValue: byTier[tier],
        configured,
        source: configured ? "tier-config" : "tier-default",
        resolvedModel: value,
        alias: null,
      } satisfies ModelTierPreview;
    }),
  );
}
