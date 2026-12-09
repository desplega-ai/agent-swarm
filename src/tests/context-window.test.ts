import { describe, expect, test } from "bun:test";
import {
  clampContextPercent,
  computeContextUsed,
  computeContextUsedUnified,
  getContextWindowSize,
} from "../utils/context-window";

describe("getContextWindowSize", () => {
  test("prefers the live harness window over the API catalog maximum", () => {
    expect(getContextWindowSize("gpt-5.6-luna", 272_000)).toBe(272_000);
    expect(getContextWindowSize("openai-codex/gpt-5.6-luna", 272_000)).toBe(272_000);
    expect(getContextWindowSize("unknown-model", 64_000)).toBe(64_000);
  });

  test("ignores missing or invalid live windows", () => {
    for (const window of [undefined, null, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(getContextWindowSize("gpt-5.6-luna", window)).toBe(
        getContextWindowSize("gpt-5.6-luna"),
      );
    }
  });

  test("returns 200K for Haiku 4.5 and 1M for the haiku shortname (Haiku 5.5)", () => {
    expect(getContextWindowSize("claude-haiku-4-5")).toBe(200_000);
    expect(getContextWindowSize("haiku")).toBe(1_000_000);
  });

  test("reads a ChatGPT subscription id's window from its OpenAI id, as codex does", () => {
    expect(getContextWindowSize("openai-codex/gpt-5.6-luna")).toBe(
      getContextWindowSize("gpt-5.6-luna"),
    );
    expect(getContextWindowSize("openai-codex/gpt-5.6-luna")).not.toBe(200_000);
  });

  test("returns 200K default for unknown models", () => {
    expect(getContextWindowSize("unknown-model")).toBe(200_000);
    expect(getContextWindowSize("")).toBe(200_000);
  });

  test("Phase 4: dated full ids resolve via date-suffix stripping", () => {
    // The regression this fixes: pre-Phase 4 these all fell to the 200k
    // default, wildly understating opus/sonnet 4.x context.
    expect(getContextWindowSize("claude-sonnet-4-6-20251004")).toBe(1_000_000);
    expect(getContextWindowSize("claude-opus-4-7-20251201")).toBe(1_000_000);
    expect(getContextWindowSize("claude-haiku-4-5-20251001")).toBe(200_000);
  });
});

describe("computeContextUsed", () => {
  test("sums all token fields", () => {
    expect(
      computeContextUsed({
        input_tokens: 1000,
        cache_creation_input_tokens: 500,
        cache_read_input_tokens: 200,
      }),
    ).toBe(1700);
  });
});

describe("computeContextUsedUnified (Phase 9 unified formula)", () => {
  test("sums input + cache_read + cache_create + output", () => {
    expect(
      computeContextUsedUnified({
        inputTokens: 1000,
        cacheReadTokens: 200,
        cacheCreateTokens: 300,
        outputTokens: 500,
      }),
    ).toBe(2000);
  });
});

describe("clampContextPercent (Phase 9)", () => {
  test("returns the clamped percent for valid inputs", () => {
    expect(clampContextPercent(50_000, 200_000)).toBe(25);
    expect(clampContextPercent(0, 200_000)).toBe(0);
  });

  test("clamps to [0, 100]", () => {
    expect(clampContextPercent(500_000, 200_000)).toBe(100);
    expect(clampContextPercent(-10, 200_000)).toBe(0);
  });

  test("returns null for missing/zero/negative total (no divide-by-zero NaN)", () => {
    expect(clampContextPercent(100, 0)).toBeNull();
    expect(clampContextPercent(100, null)).toBeNull();
    expect(clampContextPercent(100, undefined)).toBeNull();
    expect(clampContextPercent(100, -1)).toBeNull();
  });
});
