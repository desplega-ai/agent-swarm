import type { HarnessConfig } from "../src/types.ts";

/**
 * The harness-config axis of the eval matrix. Models are deliberately cheap:
 * evals measure orchestration capability across harnesses, not peak model
 * quality. (pi/opencode cross-provider runs use deepseek-v4-flash per the
 * standing repo convention.)
 *
 * Catalog contract (v6 §0.14, frozen):
 * - ids match /^(claude|pi|opencode|codex)-[a-z0-9][a-z0-9.-]*$/ — `<short>`
 *   drops the vendor path (deepseek-pro, not deepseek-deepseek-v4-pro).
 * - NO `env` blocks: provider creds are injected at boot exclusively by
 *   `credentialsForConfig` (src/swarm/sandbox.ts) — openrouter/-prefixed
 *   models get OPENROUTER_API_KEY only; never put a secret value here.
 * - `modelTier` stays unset: tier-resolved configs would grade a moving target.
 * - DEFAULT_CONFIG_IDS stays the curated trio regardless of catalog size.
 */
export const configs: HarnessConfig[] = [
  {
    id: "claude-haiku",
    label: "Claude Code / haiku",
    provider: "claude",
    modelAlias: "latest:anthropic/haiku",
  },
  {
    id: "claude-sonnet",
    label: "Claude Code / sonnet",
    provider: "claude",
    modelAlias: "latest:anthropic/sonnet",
  },
  {
    id: "claude-opus",
    label: "Claude Code / opus (latest)",
    provider: "claude",
    modelAlias: "latest:anthropic/opus",
  },
  {
    id: "claude-opus-4.6",
    label: "Claude Code / opus 4.6",
    provider: "claude",
    model: "claude-opus-4-6",
  },
  {
    id: "claude-opus-4.7",
    label: "Claude Code / opus 4.7",
    provider: "claude",
    model: "claude-opus-4-7",
  },
  {
    id: "claude-opus-4.8",
    label: "Claude Code / opus 4.8",
    provider: "claude",
    model: "claude-opus-4-8",
  },
  {
    id: "claude-sonnet-4.6",
    label: "Claude Code / sonnet 4.6",
    provider: "claude",
    model: "claude-sonnet-4-6",
  },
  {
    id: "claude-sonnet-5",
    label: "Claude Code / sonnet 5",
    provider: "claude",
    model: "claude-sonnet-5",
  },
  {
    id: "claude-sonnet-5.5",
    label: "Claude Code / sonnet 5.5",
    provider: "claude",
    model: "claude-sonnet-5-5",
  },
  {
    id: "claude-fable",
    label: "Claude Code / fable 5",
    provider: "claude",
    // Pinned concrete id (round-7 item 4) — bare "fable" would grade a moving
    // target. Historical rows with model "fable" resolve at read time (v7 §8).
    model: "claude-fable-5",
  },
  // Round-12 September 2026 refresh: concrete ids pinned so each config grades
  // one model, independent of where the bare aliases resolve today.
  {
    id: "claude-opus-5",
    label: "Claude Code / opus 5",
    provider: "claude",
    model: "claude-opus-5",
  },
  {
    id: "claude-opus-5.5",
    label: "Claude Code / opus 5.5",
    provider: "claude",
    model: "claude-opus-5-5",
  },
  {
    id: "claude-fable-5.1",
    label: "Claude Code / fable 5.1",
    provider: "claude",
    model: "claude-fable-5-1",
  },
  {
    id: "claude-haiku-4.5",
    label: "Claude Code / haiku 4.5",
    provider: "claude",
    model: "claude-haiku-4-5-20251001",
  },
  {
    id: "pi-deepseek-flash",
    label: "pi-mono / DeepSeek v4 flash (OpenRouter)",
    provider: "pi",
    model: "openrouter/deepseek/deepseek-v4-flash",
  },
  {
    id: "pi-deepseek-pro",
    label: "pi-mono / DeepSeek v4 pro (OpenRouter)",
    provider: "pi",
    model: "openrouter/deepseek/deepseek-v4-pro",
  },
  {
    id: "pi-gemini-flash",
    label: "pi-mono / Gemini 3 flash (OpenRouter)",
    provider: "pi",
    model: "openrouter/google/gemini-3-flash-preview",
  },
  {
    // v7.7 item 1: frontier-preset member. The preview slug IS the OpenRouter
    // id (modelsdev openrouter section: "Gemini 3.1 Pro Preview", priced) —
    // the bare gemini-3.1-pro id is a different, non-OpenRouter entry.
    id: "pi-gemini-pro",
    label: "pi-mono / Gemini 3.1 Pro Preview (OpenRouter)",
    provider: "pi",
    model: "openrouter/google/gemini-3.1-pro-preview",
  },
  {
    id: "pi-glm-flash",
    label: "pi-mono / GLM 4.7 flash (OpenRouter)",
    provider: "pi",
    model: "openrouter/z-ai/glm-4.7-flash",
  },
  {
    id: "pi-qwen-coder",
    label: "pi-mono / Qwen3 Coder next (OpenRouter)",
    provider: "pi",
    model: "openrouter/qwen/qwen3-coder-next",
  },
  {
    id: "pi-minimax-m2.5",
    label: "pi-mono / MiniMax M2.5 (OpenRouter)",
    provider: "pi",
    model: "openrouter/minimax/minimax-m2.5",
  },
  {
    id: "pi-kimi-k2.5",
    label: "pi-mono / Kimi K2.5 (OpenRouter)",
    provider: "pi",
    model: "openrouter/moonshotai/kimi-k2.5",
  },
  {
    id: "pi-gpt-oss-120b",
    label: "pi-mono / GPT-OSS 120B (OpenRouter)",
    provider: "pi",
    model: "openrouter/openai/gpt-oss-120b",
  },
  // Round-8 OSS refresh (AA snapshot 2026-06-12). Every slug verified against
  // src/be/modelsdev-cache.json openrouter section with open_weights: true.
  // Skipped from the same AA cut: MiniMax-M3, Qwen3.7 Max/Plus (slugs exist
  // but open_weights: false — API-only, not OSS).
  {
    id: "pi-kimi-k2.6",
    label: "pi-mono / Kimi K2.6 (OpenRouter)",
    provider: "pi",
    model: "openrouter/moonshotai/kimi-k2.6",
  },
  {
    id: "pi-glm-5.1",
    label: "pi-mono / GLM 5.1 (OpenRouter)",
    provider: "pi",
    model: "openrouter/z-ai/glm-5.1",
  },
  {
    id: "pi-mimo-v2.5-pro",
    label: "pi-mono / MiMo V2.5 Pro (OpenRouter)",
    provider: "pi",
    model: "openrouter/xiaomi/mimo-v2.5-pro",
  },
  {
    id: "pi-mimo-v2.5",
    label: "pi-mono / MiMo V2.5 (OpenRouter)",
    provider: "pi",
    model: "openrouter/xiaomi/mimo-v2.5",
  },
  {
    // Paid slug, not the ":free" twin — free-tier rate limits would starve runs.
    id: "pi-nemotron-3-ultra",
    label: "pi-mono / Nemotron 3 Ultra (OpenRouter)",
    provider: "pi",
    model: "openrouter/nvidia/nemotron-3-ultra-550b-a55b",
  },
  // Round-9 expansion (AA snapshot 2026-06-12): proprietary-API models are now
  // welcome — this lifts the round-8 open-weights-only filter and brings in the
  // previously-skipped MiniMax-M3 and Qwen3.7 Max/Plus (open_weights: false).
  // Every slug verified against src/be/modelsdev-cache.json openrouter section
  // with tool_call: true.
  {
    id: "pi-minimax-m3",
    label: "pi-mono / MiniMax M3 (OpenRouter)",
    provider: "pi",
    model: "openrouter/minimax/minimax-m3",
  },
  {
    id: "pi-qwen3.7-max",
    label: "pi-mono / Qwen3.7 Max (OpenRouter)",
    provider: "pi",
    model: "openrouter/qwen/qwen3.7-max",
  },
  {
    id: "pi-qwen3.7-plus",
    label: "pi-mono / Qwen3.7 Plus (OpenRouter)",
    provider: "pi",
    model: "openrouter/qwen/qwen3.7-plus",
  },
  {
    id: "pi-grok-4.3",
    label: "pi-mono / Grok 4.3 (OpenRouter)",
    provider: "pi",
    model: "openrouter/x-ai/grok-4.3",
  },
  {
    // The cache slug really is mistral-medium-3-5 (dashes) while the display
    // name is "Mistral Medium 3.5" — don't "fix" the slug to dots.
    id: "pi-mistral-medium-3.5",
    label: "pi-mono / Mistral Medium 3.5 (OpenRouter)",
    provider: "pi",
    model: "openrouter/mistralai/mistral-medium-3-5",
  },
  {
    id: "pi-hy3-preview",
    label: "pi-mono / Tencent Hy3 preview (OpenRouter)",
    provider: "pi",
    model: "openrouter/tencent/hy3-preview",
  },
  {
    // Speed pick: 381 tok/s median in the AA snapshot.
    id: "pi-step-3.7-flash",
    label: "pi-mono / Step 3.7 Flash (OpenRouter)",
    provider: "pi",
    model: "openrouter/stepfun/step-3.7-flash",
  },
  {
    // Speed pick: Inception's diffusion LM, 745 tok/s median in the AA snapshot.
    id: "pi-mercury-2",
    label: "pi-mono / Mercury 2 (OpenRouter)",
    provider: "pi",
    model: "openrouter/inception/mercury-2",
  },
  {
    // Twin completion: opencode-gemini-flash-lite predates the pi/opencode
    // twin convention — same model, pi side.
    id: "pi-gemini-flash-lite",
    label: "pi-mono / Gemini 3.1 flash lite (OpenRouter)",
    provider: "pi",
    model: "openrouter/google/gemini-3.1-flash-lite",
  },
  // Round-10 leaderboard additions (Hermes Agent + OpenClaw agent-usage
  // top-20s, 2026-06): models with heavy real-world agent usage missing from
  // the catalog. Every slug verified against src/be/modelsdev-cache.json
  // openrouter section with tool_call: true; ":free" variants skipped.
  // Skipped from the same leaderboard cut as superseded by catalog entries:
  // Step 3.5 Flash (step-3.7-flash), Gemini 2.5 Flash / Flash Lite
  // (gemini-3-flash-preview / gemini-3.1-flash-lite), GLM 4.5 Air
  // (glm-4.7-flash / glm-5.1), MiniMax M2.5 (already present).
  {
    // xAI's coding/build-focused line — distinct model from Grok 4.3.
    id: "pi-grok-build-0.1",
    label: "pi-mono / Grok Build 0.1 (OpenRouter)",
    provider: "pi",
    model: "openrouter/x-ai/grok-build-0.1",
  },
  {
    // OpenRouter's own stealth/alpha model (#1 on Hermes Agent by tokens) —
    // the vendor segment really is "openrouter", hence the doubled prefix.
    id: "pi-owl-alpha",
    label: "pi-mono / Owl Alpha (OpenRouter)",
    provider: "pi",
    model: "openrouter/openrouter/owl-alpha",
  },
  {
    id: "pi-gemini-3.5-flash",
    label: "pi-mono / Gemini 3.5 Flash (OpenRouter)",
    provider: "pi",
    model: "openrouter/google/gemini-3.5-flash",
  },
  {
    // Paid slug, not the ":free" twin — free-tier rate limits would starve runs.
    id: "pi-nemotron-3-super",
    label: "pi-mono / Nemotron 3 Super (OpenRouter)",
    provider: "pi",
    model: "openrouter/nvidia/nemotron-3-super-120b-a12b",
  },
  {
    // Previously skipped as superseded by M3, but top-8 by usage on both
    // leaderboards — usage earns it a slot alongside M2.5/M3.
    id: "pi-minimax-m2.7",
    label: "pi-mono / MiniMax M2.7 (OpenRouter)",
    provider: "pi",
    model: "openrouter/minimax/minimax-m2.7",
  },
  {
    // Previously skipped for the 3.7 line, but carries 189B tokens/month of
    // agent usage — kept alongside qwen3.7-plus.
    id: "pi-qwen3.6-plus",
    label: "pi-mono / Qwen3.6 Plus (OpenRouter)",
    provider: "pi",
    model: "openrouter/qwen/qwen3.6-plus",
  },
  // Round-11 June 2026 catalog refresh. Every slug is present in both
  // models.dev and OpenRouter and supports tool calls; paid slugs only.
  {
    id: "pi-glm-5.2",
    label: "pi-mono / GLM 5.2 (OpenRouter)",
    provider: "pi",
    model: "openrouter/z-ai/glm-5.2",
  },
  {
    id: "pi-kimi-k2.7-code",
    label: "pi-mono / Kimi K2.7 Code (OpenRouter)",
    provider: "pi",
    model: "openrouter/moonshotai/kimi-k2.7-code",
  },
  {
    id: "pi-grok-4.20",
    label: "pi-mono / Grok 4.20 (OpenRouter)",
    provider: "pi",
    model: "openrouter/x-ai/grok-4.20",
  },
  {
    id: "pi-qwen3.5-397b",
    label: "pi-mono / Qwen3.5 397B A17B (OpenRouter)",
    provider: "pi",
    model: "openrouter/qwen/qwen3.5-397b-a17b",
  },
  {
    id: "pi-mistral-large-2512",
    label: "pi-mono / Mistral Large 2512 (OpenRouter)",
    provider: "pi",
    model: "openrouter/mistralai/mistral-large-2512",
  },
  {
    id: "pi-llama-4-maverick",
    label: "pi-mono / Llama 4 Maverick (OpenRouter)",
    provider: "pi",
    model: "openrouter/meta-llama/llama-4-maverick",
  },
  // Round-12 September 2026 refresh: newest tool-capable family members on the
  // live OpenRouter list (2026-09-28), all present in the models.dev snapshot.
  // Paid slugs only. Skipped premium variants: glm-5.3-prime, qwen3.8-max-prime.
  // Moving alias: each run pins the newest reviewed DeepSeek V4.x Flash at creation.
  {
    id: "pi-latest-deepseek-v4",
    label: "pi-mono / latest DeepSeek V4.x Flash (OpenRouter)",
    provider: "pi",
    modelAlias: "latest:openrouter/deepseek/deepseek-v4*-flash",
  },
  {
    id: "pi-deepseek-v4.1-flash",
    label: "pi-mono / DeepSeek V4.1 Flash (OpenRouter)",
    provider: "pi",
    model: "openrouter/deepseek/deepseek-v4.1-flash",
  },
  // 2026-10-17 dated DeepSeek V4.1 Flash release (the swarm's smol tier model).
  {
    id: "pi-deepseek-v4.1-flash-1017",
    label: "pi-mono / DeepSeek V4.1 Flash 1017 (OpenRouter)",
    provider: "pi",
    model: "openrouter/deepseek/deepseek-v4.1-flash-1017",
  },
  {
    id: "pi-glm-5.3",
    label: "pi-mono / GLM 5.3 (OpenRouter)",
    provider: "pi",
    model: "openrouter/z-ai/glm-5.3",
  },
  {
    id: "pi-glm-5.3-flash",
    label: "pi-mono / GLM 5.3 Flash (OpenRouter)",
    provider: "pi",
    model: "openrouter/z-ai/glm-5.3-flash",
  },
  {
    id: "pi-qwen3.8-max-0902",
    label: "pi-mono / Qwen3.8 Max 0902 (OpenRouter)",
    provider: "pi",
    model: "openrouter/qwen/qwen3.8-max-0902",
  },
  {
    id: "pi-qwen3.8-flash",
    label: "pi-mono / Qwen3.8 Flash (OpenRouter)",
    provider: "pi",
    model: "openrouter/qwen/qwen3.8-flash",
  },
  {
    id: "pi-kimi-k3",
    label: "pi-mono / Kimi K3 (OpenRouter)",
    provider: "pi",
    model: "openrouter/moonshotai/kimi-k3",
  },
  {
    id: "pi-gemini-3.8-flash",
    label: "pi-mono / Gemini 3.8 Flash (OpenRouter)",
    provider: "pi",
    model: "openrouter/google/gemini-3.8-flash",
  },
  {
    id: "pi-grok-4.7",
    label: "pi-mono / Grok 4.7 (OpenRouter)",
    provider: "pi",
    model: "openrouter/x-ai/grok-4.7",
  },
  {
    id: "pi-mimo-v2.6-pro",
    label: "pi-mono / MiMo V2.6 Pro (OpenRouter)",
    provider: "pi",
    model: "openrouter/xiaomi/mimo-v2.6-pro",
  },
  {
    id: "pi-mimo-v2.6-flash",
    label: "pi-mono / MiMo V2.6 Flash (OpenRouter)",
    provider: "pi",
    model: "openrouter/xiaomi/mimo-v2.6-flash",
  },
  {
    id: "pi-mercury-2.5",
    label: "pi-mono / Mercury 2.5 (OpenRouter)",
    provider: "pi",
    model: "openrouter/inception/mercury-2.5",
  },
  {
    id: "pi-nemotron-3.5-lightning",
    label: "pi-mono / Nemotron 3.5 Lightning (OpenRouter)",
    provider: "pi",
    model: "openrouter/nvidia/nemotron-3.5-lightning",
  },
  // Helmcode direct (OpenAI-compatible, HELMCODE_API_KEY): the five registry
  // models in packages/model-catalog, reached without OpenRouter. The prefix
  // routes the key in credentialsForConfig.
  {
    id: "pi-helmcode-deepseek-v4-flash",
    label: "pi-mono / DeepSeek V4.1 Flash (Helmcode)",
    provider: "pi",
    model: "helmcode/deepseek-v4-flash",
  },
  {
    id: "pi-helmcode-glm5.3",
    label: "pi-mono / GLM 5.3 (Helmcode)",
    provider: "pi",
    model: "helmcode/glm5.3",
  },
  {
    id: "pi-helmcode-glm5.3-flash",
    label: "pi-mono / GLM 5.3 Flash (Helmcode)",
    provider: "pi",
    model: "helmcode/glm5.3-flash",
  },
  {
    id: "pi-helmcode-qwen3.6",
    label: "pi-mono / Qwen3.6 (Helmcode)",
    provider: "pi",
    model: "helmcode/qwen3.6",
  },
  {
    id: "pi-helmcode-gemma4",
    label: "pi-mono / Gemma 4 (Helmcode)",
    provider: "pi",
    model: "helmcode/gemma4",
  },
  {
    id: "opencode-gemini-flash",
    label: "opencode / Gemini 3 flash (OpenRouter)",
    provider: "opencode",
    model: "openrouter/google/gemini-3-flash-preview",
  },
  {
    id: "opencode-deepseek-flash",
    label: "opencode / DeepSeek v4 flash (OpenRouter)",
    provider: "opencode",
    model: "openrouter/deepseek/deepseek-v4-flash",
  },
  {
    id: "opencode-deepseek-pro",
    label: "opencode / DeepSeek v4 pro (OpenRouter)",
    provider: "opencode",
    model: "openrouter/deepseek/deepseek-v4-pro",
  },
  {
    id: "opencode-glm-flash",
    label: "opencode / GLM 4.7 flash (OpenRouter)",
    provider: "opencode",
    model: "openrouter/z-ai/glm-4.7-flash",
  },
  {
    id: "opencode-qwen-coder",
    label: "opencode / Qwen3 Coder next (OpenRouter)",
    provider: "opencode",
    model: "openrouter/qwen/qwen3-coder-next",
  },
  {
    id: "opencode-minimax-m2.5",
    label: "opencode / MiniMax M2.5 (OpenRouter)",
    provider: "opencode",
    model: "openrouter/minimax/minimax-m2.5",
  },
  {
    id: "opencode-kimi-k2.5",
    label: "opencode / Kimi K2.5 (OpenRouter)",
    provider: "opencode",
    model: "openrouter/moonshotai/kimi-k2.5",
  },
  {
    id: "opencode-gemini-flash-lite",
    label: "opencode / Gemini 3.1 flash lite (OpenRouter)",
    provider: "opencode",
    model: "openrouter/google/gemini-3.1-flash-lite",
  },
  // Round-8 OSS refresh — opencode twins of the pi- entries above.
  {
    id: "opencode-kimi-k2.6",
    label: "opencode / Kimi K2.6 (OpenRouter)",
    provider: "opencode",
    model: "openrouter/moonshotai/kimi-k2.6",
  },
  {
    id: "opencode-glm-5.1",
    label: "opencode / GLM 5.1 (OpenRouter)",
    provider: "opencode",
    model: "openrouter/z-ai/glm-5.1",
  },
  {
    id: "opencode-mimo-v2.5-pro",
    label: "opencode / MiMo V2.5 Pro (OpenRouter)",
    provider: "opencode",
    model: "openrouter/xiaomi/mimo-v2.5-pro",
  },
  {
    id: "opencode-mimo-v2.5",
    label: "opencode / MiMo V2.5 (OpenRouter)",
    provider: "opencode",
    model: "openrouter/xiaomi/mimo-v2.5",
  },
  {
    // Paid slug, not the ":free" twin — free-tier rate limits would starve runs.
    id: "opencode-nemotron-3-ultra",
    label: "opencode / Nemotron 3 Ultra (OpenRouter)",
    provider: "opencode",
    model: "openrouter/nvidia/nemotron-3-ultra-550b-a55b",
  },
  // Round-9 expansion — opencode twins of the pi- entries above
  // (pi-gemini-flash-lite has no twin here: opencode-gemini-flash-lite exists).
  {
    id: "opencode-minimax-m3",
    label: "opencode / MiniMax M3 (OpenRouter)",
    provider: "opencode",
    model: "openrouter/minimax/minimax-m3",
  },
  {
    id: "opencode-qwen3.7-max",
    label: "opencode / Qwen3.7 Max (OpenRouter)",
    provider: "opencode",
    model: "openrouter/qwen/qwen3.7-max",
  },
  {
    id: "opencode-qwen3.7-plus",
    label: "opencode / Qwen3.7 Plus (OpenRouter)",
    provider: "opencode",
    model: "openrouter/qwen/qwen3.7-plus",
  },
  {
    id: "opencode-grok-4.3",
    label: "opencode / Grok 4.3 (OpenRouter)",
    provider: "opencode",
    model: "openrouter/x-ai/grok-4.3",
  },
  {
    // Dashed slug — see the pi- twin's note.
    id: "opencode-mistral-medium-3.5",
    label: "opencode / Mistral Medium 3.5 (OpenRouter)",
    provider: "opencode",
    model: "openrouter/mistralai/mistral-medium-3-5",
  },
  {
    id: "opencode-hy3-preview",
    label: "opencode / Tencent Hy3 preview (OpenRouter)",
    provider: "opencode",
    model: "openrouter/tencent/hy3-preview",
  },
  {
    id: "opencode-step-3.7-flash",
    label: "opencode / Step 3.7 Flash (OpenRouter)",
    provider: "opencode",
    model: "openrouter/stepfun/step-3.7-flash",
  },
  {
    id: "opencode-mercury-2",
    label: "opencode / Mercury 2 (OpenRouter)",
    provider: "opencode",
    model: "openrouter/inception/mercury-2",
  },
  // Round-10 leaderboard additions — opencode twins of the pi- entries above.
  {
    id: "opencode-grok-build-0.1",
    label: "opencode / Grok Build 0.1 (OpenRouter)",
    provider: "opencode",
    model: "openrouter/x-ai/grok-build-0.1",
  },
  {
    // Doubled prefix is correct — see the pi- twin's note.
    id: "opencode-owl-alpha",
    label: "opencode / Owl Alpha (OpenRouter)",
    provider: "opencode",
    model: "openrouter/openrouter/owl-alpha",
  },
  {
    id: "opencode-gemini-3.5-flash",
    label: "opencode / Gemini 3.5 Flash (OpenRouter)",
    provider: "opencode",
    model: "openrouter/google/gemini-3.5-flash",
  },
  {
    // Paid slug, not the ":free" twin — free-tier rate limits would starve runs.
    id: "opencode-nemotron-3-super",
    label: "opencode / Nemotron 3 Super (OpenRouter)",
    provider: "opencode",
    model: "openrouter/nvidia/nemotron-3-super-120b-a12b",
  },
  {
    id: "opencode-minimax-m2.7",
    label: "opencode / MiniMax M2.7 (OpenRouter)",
    provider: "opencode",
    model: "openrouter/minimax/minimax-m2.7",
  },
  {
    id: "opencode-qwen3.6-plus",
    label: "opencode / Qwen3.6 Plus (OpenRouter)",
    provider: "opencode",
    model: "openrouter/qwen/qwen3.6-plus",
  },
  // Round-11 June 2026 catalog refresh — opencode twins of the pi entries above.
  {
    id: "opencode-glm-5.2",
    label: "opencode / GLM 5.2 (OpenRouter)",
    provider: "opencode",
    model: "openrouter/z-ai/glm-5.2",
  },
  {
    id: "opencode-kimi-k2.7-code",
    label: "opencode / Kimi K2.7 Code (OpenRouter)",
    provider: "opencode",
    model: "openrouter/moonshotai/kimi-k2.7-code",
  },
  {
    id: "opencode-grok-4.20",
    label: "opencode / Grok 4.20 (OpenRouter)",
    provider: "opencode",
    model: "openrouter/x-ai/grok-4.20",
  },
  {
    id: "opencode-qwen3.5-397b",
    label: "opencode / Qwen3.5 397B A17B (OpenRouter)",
    provider: "opencode",
    model: "openrouter/qwen/qwen3.5-397b-a17b",
  },
  {
    id: "opencode-mistral-large-2512",
    label: "opencode / Mistral Large 2512 (OpenRouter)",
    provider: "opencode",
    model: "openrouter/mistralai/mistral-large-2512",
  },
  {
    id: "opencode-llama-4-maverick",
    label: "opencode / Llama 4 Maverick (OpenRouter)",
    provider: "opencode",
    model: "openrouter/meta-llama/llama-4-maverick",
  },
  // Round-12 September 2026 refresh — opencode twins of the pi entries above.
  {
    id: "opencode-deepseek-v4.1-flash",
    label: "opencode / DeepSeek V4.1 Flash (OpenRouter)",
    provider: "opencode",
    model: "openrouter/deepseek/deepseek-v4.1-flash",
  },
  {
    id: "opencode-glm-5.3",
    label: "opencode / GLM 5.3 (OpenRouter)",
    provider: "opencode",
    model: "openrouter/z-ai/glm-5.3",
  },
  {
    id: "opencode-glm-5.3-flash",
    label: "opencode / GLM 5.3 Flash (OpenRouter)",
    provider: "opencode",
    model: "openrouter/z-ai/glm-5.3-flash",
  },
  {
    id: "opencode-qwen3.8-max-0902",
    label: "opencode / Qwen3.8 Max 0902 (OpenRouter)",
    provider: "opencode",
    model: "openrouter/qwen/qwen3.8-max-0902",
  },
  {
    id: "opencode-qwen3.8-flash",
    label: "opencode / Qwen3.8 Flash (OpenRouter)",
    provider: "opencode",
    model: "openrouter/qwen/qwen3.8-flash",
  },
  {
    id: "opencode-kimi-k3",
    label: "opencode / Kimi K3 (OpenRouter)",
    provider: "opencode",
    model: "openrouter/moonshotai/kimi-k3",
  },
  {
    id: "opencode-gemini-3.8-flash",
    label: "opencode / Gemini 3.8 Flash (OpenRouter)",
    provider: "opencode",
    model: "openrouter/google/gemini-3.8-flash",
  },
  {
    id: "opencode-grok-4.7",
    label: "opencode / Grok 4.7 (OpenRouter)",
    provider: "opencode",
    model: "openrouter/x-ai/grok-4.7",
  },
  {
    id: "opencode-mimo-v2.6-pro",
    label: "opencode / MiMo V2.6 Pro (OpenRouter)",
    provider: "opencode",
    model: "openrouter/xiaomi/mimo-v2.6-pro",
  },
  {
    id: "opencode-mimo-v2.6-flash",
    label: "opencode / MiMo V2.6 Flash (OpenRouter)",
    provider: "opencode",
    model: "openrouter/xiaomi/mimo-v2.6-flash",
  },
  {
    id: "opencode-mercury-2.5",
    label: "opencode / Mercury 2.5 (OpenRouter)",
    provider: "opencode",
    model: "openrouter/inception/mercury-2.5",
  },
  {
    id: "opencode-nemotron-3.5-lightning",
    label: "opencode / Nemotron 3.5 Lightning (OpenRouter)",
    provider: "opencode",
    model: "openrouter/nvidia/nemotron-3.5-lightning",
  },
  {
    id: "codex-5.6-sol",
    label: "Codex / gpt-5.6-sol",
    provider: "codex",
    model: "gpt-5.6-sol",
  },
  {
    id: "codex-5.6-terra",
    label: "Codex / gpt-5.6-terra",
    provider: "codex",
    model: "gpt-5.6-terra",
  },
  {
    id: "codex-5.6-luna",
    label: "Codex / gpt-5.6-luna",
    provider: "codex",
    model: "gpt-5.6-luna",
  },
  {
    id: "codex-5.4-mini",
    label: "Codex / gpt-5.4-mini",
    provider: "codex",
    model: "gpt-5.4-mini",
  },
  {
    id: "codex-5.4",
    label: "Codex / gpt-5.4",
    provider: "codex",
    model: "gpt-5.4",
  },
  {
    id: "codex-5.5",
    label: "Codex / gpt-5.5",
    provider: "codex",
    model: "gpt-5.5",
  },
  {
    id: "codex-5.5-pro",
    label: "Codex / gpt-5.5-pro",
    provider: "codex",
    model: "gpt-5.5-pro",
  },
  // Round-12 September 2026 refresh: GPT-6 tiers from src/providers/codex-models.ts.
  {
    id: "codex-6-astra",
    label: "Codex / gpt-6-astra",
    provider: "codex",
    model: "gpt-6-astra",
  },
  {
    id: "codex-6-sol",
    label: "Codex / gpt-6-sol",
    provider: "codex",
    model: "gpt-6-sol",
  },
  {
    id: "codex-6-luna",
    label: "Codex / gpt-6-luna",
    provider: "codex",
    model: "gpt-6-luna",
  },
  // Round-13 (2026-09-30): the catalog's two codex ids with no config. The
  // "every codex model has a config" test in index.test.ts catches the next one.
  {
    id: "codex-6.1-sol",
    label: "Codex / gpt-6.1-sol",
    provider: "codex",
    model: "gpt-6.1-sol",
  },
  {
    id: "codex-5.6",
    label: "Codex / gpt-5.6",
    provider: "codex",
    model: "gpt-5.6",
  },
  // 2026-10-27 snapshot refresh: models.dev added gpt-6.1-terra.
  {
    id: "codex-6.1-terra",
    label: "Codex / gpt-6.1-terra",
    provider: "codex",
    model: "gpt-6.1-terra",
  },
  // 2026-11-17 snapshot refresh: models.dev added gpt-6.2-sol and gpt-6.2-astra.
  {
    id: "codex-6.2-sol",
    label: "Codex / gpt-6.2-sol",
    provider: "codex",
    model: "gpt-6.2-sol",
  },
  {
    id: "codex-6.2-astra",
    label: "Codex / gpt-6.2-astra",
    provider: "codex",
    model: "gpt-6.2-astra",
  },
  // 2026-12-14 snapshot refresh: models.dev added gpt-6.3-astra.
  {
    id: "codex-6.3-astra",
    label: "Codex / gpt-6.3-astra",
    provider: "codex",
    model: "gpt-6.3-astra",
  },
  // 2026-12-21 snapshot refresh: models.dev added Opus 5.6, Sonnet 5.6 and DeepSeek V4.1 Flash 1214.
  {
    id: "claude-opus-5.6",
    label: "Claude Code / opus 5.6",
    provider: "claude",
    model: "claude-opus-5-6",
  },
  {
    id: "claude-sonnet-5.6",
    label: "Claude Code / sonnet 5.6",
    provider: "claude",
    model: "claude-sonnet-5-6",
  },
  {
    id: "pi-deepseek-v4.1-flash-1214",
    label: "pi-mono / DeepSeek V4.1 Flash 1214 (OpenRouter)",
    provider: "pi",
    model: "openrouter/deepseek/deepseek-v4.1-flash-1214",
  },
  // 2026-12-22: the claude and cursor `ultra` tier defaults moved to Fable 5.2.
  {
    id: "claude-fable-5.2",
    label: "Claude Code / fable 5.2",
    provider: "claude",
    model: "claude-fable-5-2",
  },
];

export const DEFAULT_CONFIG_IDS = ["claude-haiku", "pi-deepseek-flash", "opencode-gemini-flash"];
