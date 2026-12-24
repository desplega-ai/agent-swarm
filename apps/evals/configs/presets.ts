import { canarySuiteScenarioIds, SUITE_SCENARIO_VERSIONS } from "../scenarios/suite.ts";
import type { ConfigPreset } from "../src/types.ts";

/**
 * Named quick-run config sets (v7.7 item 1 — shape FROZEN in src/types.ts).
 * Array order = display order in the new-run dialog (frontier, challengers,
 * oss, claude-family, budget). Served verbatim as GET /api/presets; the CLI
 * expands `--preset <id>` through expandPresetSelection() below. Membership
 * is enforced by src/registry.test.ts: ids unique, configIds non-empty, every
 * entry resolves in the catalog.
 */
export const CONFIG_PRESETS: ConfigPreset[] = [
  {
    id: "frontier",
    label: "Frontier",
    description: "Strongest current models across all four harnesses.",
    configIds: [
      "claude-fable",
      "claude-opus",
      "claude-sonnet",
      "pi-deepseek-pro",
      "pi-gemini-pro",
      // Round-9 expansion: top proprietary-API additions (AA II 57 / 55).
      "pi-qwen3.7-max",
      "pi-minimax-m3",
      "codex-5.6-sol",
    ],
  },
  {
    // Round-9 expansion: the proprietary-API lift's strongest new entries.
    id: "challengers",
    label: "Challengers",
    description: "New proprietary-API contenders (Alibaba, MiniMax, xAI, Mistral) — pi variants.",
    configIds: [
      "pi-qwen3.7-max",
      "pi-minimax-m3",
      "pi-qwen3.7-plus",
      "pi-grok-4.3",
      "pi-mistral-medium-3.5",
    ],
  },
  {
    id: "oss",
    label: "OSS",
    description: "Newest open-weight models across pi + opencode (gemini excluded — proprietary).",
    configIds: [
      "pi-deepseek-pro",
      "pi-deepseek-flash",
      "pi-gpt-oss-120b",
      "pi-kimi-k2.5",
      "pi-minimax-m2.5",
      "pi-qwen-coder",
      "pi-glm-flash",
      // Round-8 OSS refresh (AA snapshot 2026-06-12).
      "pi-kimi-k2.6",
      "pi-glm-5.1",
      "pi-mimo-v2.5-pro",
      "pi-mimo-v2.5",
      "pi-nemotron-3-ultra",
      // Round-9 expansion: open-weight additions (MiniMax-M3, Qwen3.7 Max/Plus,
      // Grok 4.3, Mistral Medium 3.5 and Mercury 2 are open_weights: false).
      "pi-hy3-preview",
      "pi-step-3.7-flash",
      // Round-10 leaderboard additions: the open-weight pair (Gemini 3.5 Flash,
      // Qwen3.6 Plus, Grok Build 0.1 and Owl Alpha are open_weights: false).
      "pi-nemotron-3-super",
      "pi-minimax-m2.7",
      "opencode-deepseek-flash",
      "opencode-deepseek-pro",
      "opencode-kimi-k2.5",
      "opencode-minimax-m2.5",
      "opencode-qwen-coder",
      "opencode-glm-flash",
      "opencode-kimi-k2.6",
      "opencode-glm-5.1",
      "opencode-mimo-v2.5-pro",
      "opencode-mimo-v2.5",
      "opencode-nemotron-3-ultra",
      "opencode-hy3-preview",
      "opencode-step-3.7-flash",
      // Round-10 leaderboard additions — opencode twins.
      "opencode-nemotron-3-super",
      "opencode-minimax-m2.7",
    ],
  },
  {
    id: "claude-family",
    label: "Claude Family",
    description: "Same-family tier ladder — haiku up through fable 5.2.",
    configIds: [
      "claude-haiku",
      "claude-sonnet",
      "claude-opus-4.7",
      "claude-opus-4.8",
      "claude-fable",
      "claude-fable-5.2",
    ],
  },
  {
    id: "budget",
    label: "Budget",
    description: "Cheap smoke set for quick sanity runs.",
    configIds: ["claude-haiku", "pi-deepseek-flash", "pi-gemini-flash", "codex-5.6-luna"],
  },
  // Phase 3 (swarm-evals plan v2): the scheduled tiers. Pinned config ids, not
  // `latest:` aliases, so a model change is a deliberate edit here. No config
  // carries a default reasoning effort, so each runs at its harness default and
  // the attempt records the effort the harness reported applying. The caps are
  // enforced by the runner (see src/cost/billing.ts for what counts as metered).
  {
    id: "nightly-canary",
    label: "Nightly canary",
    description:
      "Opus 5.6 + Codex 6 luna on the 9 public single-run scenarios and the 3 lead-rule scenarios, 3 repeats, $5.50 metered cap.",
    // 72 attempts. Measured on run-202610101239-cf30b8 (2026-10-10, codex metered on
    // the deploy): $0.0685 metered per attempt (E2B + judge + luna tokens), so the 54
    // public attempts are ~$3.70. The 18 lead-rule attempts (no judge, subscription
    // tokens) are E2B only: ~$0.41 per config measured on Opus 5.5 (2026-12-09 pilot;
    // the busy-worker scenario holds 3 sandboxes ~8 min), ~$0.82 a night. Cap = that
    // total plus ~20%. The old $2 cap stopped the 2026-10-10 run at 31/54.
    configIds: ["claude-opus-5.6", "codex-6-luna"],
    runDefaults: { attemptsPerCell: 3, maxMeteredUsd: 5.5 },
    scenarioSet: "canary",
  },
  {
    id: "weekly-matrix",
    label: "Weekly matrix",
    description:
      "Canary configs + Sonnet 5.6 + Codex 6.2 sol + Codex 6.3 astra + DeepSeek V4.1 Flash 1214 on the whole suite (solo baselines and held-out included), 5 repeats, $32 metered cap.",
    // Claude and Codex run on subscription, so the cap is mostly E2B time and the
    // judge. Weekly metered $ per config (mean of the 2026-11-22 and 2026-11-29
    // matrices; 6.2 sol taken as 6.1 sol, astra as sol x 1.04 from the 2026-10-25
    // matrix that ran codex-6-astra; DeepSeek 1017 as V4.1 Flash with its ~0.6
    // token share at the 1017 list price): opus 4.10, sonnet 2.71, sol 4.72, astra
    // ~4.91, luna 4.83, DeepSeek ~5.55 (tokens included) = ~$26.8; the cap is that
    // plus ~20%. With Codex metered (EVALS_SWARM_API_URL/KEY unset) Codex tokens
    // alone exceed it and this cap stops the run early. Keep the pins on the
    // newest snapshot release of each family: registry.test.ts fails otherwise.
    configIds: [
      "claude-opus-5.6",
      "claude-sonnet-5.6",
      "codex-6.2-sol",
      "codex-6.3-astra",
      "codex-6-luna",
      "pi-deepseek-v4.1-flash-1214",
    ],
    runDefaults: { attemptsPerCell: 5, maxMeteredUsd: 32 },
  },
  {
    id: "helmcode",
    label: "Helmcode",
    description:
      "The five Helmcode-served models on the pi harness, reached direct (HELMCODE_API_KEY), whole suite, 3 repeats, $20 metered cap.",
    configIds: [
      "pi-helmcode-deepseek-v4-flash",
      "pi-helmcode-glm5.3",
      "pi-helmcode-glm5.3-flash",
      "pi-helmcode-qwen3.6",
      "pi-helmcode-gemma4",
    ],
    runDefaults: { attemptsPerCell: 3, maxMeteredUsd: 20 },
  },
];

/**
 * Presets whose runs get the regression check and one Slack summary when they
 * finish (Phase 9). A run started from any other preset is an ordinary run.
 */
export const SCHEDULED_PRESET_IDS: readonly string[] = ["nightly-canary", "weekly-matrix"];

/** Scenario ids POST /api/runs runs for a preset when the caller names none. */
export function presetScenarioIds(presetId: string): string[] {
  const preset = CONFIG_PRESETS.find((p) => p.id === presetId);
  if (!preset) throw new Error(`unknown preset "${presetId}"`);
  return preset.scenarioSet === "canary"
    ? canarySuiteScenarioIds()
    : Object.keys(SUITE_SCENARIO_VERSIONS);
}

/**
 * Run plan implied by the named presets: per field, the first preset (flag
 * order) that sets it wins. Unknown ids throw, like expandPresetSelection.
 */
export function presetRunDefaults(presetIds: string[]): {
  attemptsPerCell?: number;
  maxMeteredUsd?: number;
} {
  const byId = new Map(CONFIG_PRESETS.map((p) => [p.id, p]));
  const out: { attemptsPerCell?: number; maxMeteredUsd?: number } = {};
  for (const id of presetIds) {
    const preset = byId.get(id);
    if (!preset) {
      throw new Error(
        `unknown preset "${id}" (available: ${CONFIG_PRESETS.map((p) => p.id).join(", ")})`,
      );
    }
    out.attemptsPerCell ??= preset.runDefaults?.attemptsPerCell;
    out.maxMeteredUsd ??= preset.runDefaults?.maxMeteredUsd;
  }
  return out;
}

/**
 * Frozen CLI expansion (v7.7 item 1): flag-order presets' config ids first
 * (flattened), then explicit --configs ids; deduped keeping the FIRST
 * occurrence. Unknown preset ids throw — callers validate before any DB write.
 */
export function expandPresetSelection(presetIds: string[], explicitConfigIds: string[]): string[] {
  const byId = new Map(CONFIG_PRESETS.map((p) => [p.id, p]));
  const expanded: string[] = [];
  for (const id of presetIds) {
    const preset = byId.get(id);
    if (!preset) {
      throw new Error(
        `unknown preset "${id}" (available: ${CONFIG_PRESETS.map((p) => p.id).join(", ")})`,
      );
    }
    expanded.push(...preset.configIds);
  }
  // Set iteration preserves first-insertion order → dedupe-keep-first.
  return [...new Set([...expanded, ...explicitConfigIds])];
}
