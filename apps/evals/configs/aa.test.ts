import { describe, expect, test } from "bun:test";
import {
  AA_ROWS_BY_MODEL,
  AA_UNMATCHED_CONFIG_IDS,
  CONFIG_AA_ROWS,
  getAaForConfig,
  parseAaTsv,
} from "./aa.ts";
import { configs } from "./index.ts";

const CATALOG_IDS = new Set(configs.map((c) => c.id));

describe("AA mapping completeness (v7.6 item D, frozen)", () => {
  test("mapped and unmatched are disjoint and together cover the full catalog", () => {
    const mapped = new Set(Object.keys(CONFIG_AA_ROWS));
    const unmatched = new Set(Object.keys(AA_UNMATCHED_CONFIG_IDS));
    for (const id of mapped) expect(unmatched.has(id)).toBe(false);
    for (const id of CATALOG_IDS) {
      expect(mapped.has(id) || unmatched.has(id)).toBe(true);
    }
    expect(mapped.size + unmatched.size).toBe(configs.length);
  });

  test("getAaForConfig: matched ids carry the block, unmatched + unknown ids are null", () => {
    for (const [id, { sourceRow }] of Object.entries(CONFIG_AA_ROWS)) {
      expect(getAaForConfig(id)?.sourceRow).toBe(sourceRow);
    }
    for (const id of Object.keys(AA_UNMATCHED_CONFIG_IDS)) {
      expect(getAaForConfig(id)).toBeNull();
    }
    expect(getAaForConfig("no-such-config")).toBeNull();
  });

  test("configs sharing a model share the AA row (pi/opencode twins, opus alias)", () => {
    expect(getAaForConfig("claude-opus")?.sourceRow).toBe(
      getAaForConfig("claude-opus-4.8")?.sourceRow ?? "",
    );
    for (const short of [
      "deepseek-flash",
      "deepseek-pro",
      "gemini-flash",
      "qwen-coder",
      "kimi-k2.6",
      "glm-5.1",
      "mimo-v2.5-pro",
      "mimo-v2.5",
      "nemotron-3-ultra",
      // Round-9 expansion (gemini-flash-lite: the pi twin joined in round 9).
      "minimax-m3",
      "qwen3.7-max",
      "qwen3.7-plus",
      "grok-4.3",
      "mistral-medium-3.5",
      "hy3-preview",
      "step-3.7-flash",
      "mercury-2",
      "gemini-flash-lite",
      // Round-10 leaderboard additions.
      "gemini-3.5-flash",
      "nemotron-3-super",
      "minimax-m2.7",
      "qwen3.6-plus",
    ]) {
      expect(getAaForConfig(`pi-${short}`)?.sourceRow).toBe(
        getAaForConfig(`opencode-${short}`)?.sourceRow ?? "",
      );
    }
  });
});

describe("AA TSV parse rules (frozen)", () => {
  test("'0.00' parses as 0, not null — '--' is the only null marker", () => {
    expect(AA_ROWS_BY_MODEL.get("Command A+")?.blendedUsdPer1M).toBe(0);
  });

  test("parseAaTsv: inline fixture covers '--', provisional and raw strings", () => {
    const tsv = [
      "model\tcontext_window\tcreator\taa_intelligence_index\tblended_usd_per_1m\tmedian_tokens_per_s\tlatency_first_chunk_s\ttotal_response_s",
      "Fixture Model\t922k\tAcme\t35*\t0.52\t--\t1.25\t--",
    ].join("\n");
    const rows = parseAaTsv(tsv);
    expect(rows.get("Fixture Model")).toEqual({
      model: "Fixture Model",
      contextWindow: "922k",
      creator: "Acme",
      intelligenceIndex: 35,
      blendedUsdPer1M: 0.52,
      medianTokensPerS: null,
      latencyFirstChunkS: 1.25,
      totalResponseS: null,
      provisional: true,
    });
  });

  test("parseAaTsv rejects header drift, bad cells and duplicate rows", () => {
    expect(() => parseAaTsv("model\tonly_two_cols\nA\t1")).toThrow("unexpected header");
    const header =
      "model\tcontext_window\tcreator\taa_intelligence_index\tblended_usd_per_1m\tmedian_tokens_per_s\tlatency_first_chunk_s\ttotal_response_s";
    expect(() => parseAaTsv(`${header}\nA\t1M\tAcme\tnope\t1\t1\t1\t1`)).toThrow("non-numeric");
    expect(() => parseAaTsv(`${header}\nA\t1M\tAcme\t1\t1\t1\t1`)).toThrow("cells");
    const row = "A\t1M\tAcme\t1\t1\t1\t1\t1";
    expect(() => parseAaTsv(`${header}\n${row}\n${row}`)).toThrow("duplicate");
  });
});
