import { describe, expect, test } from "bun:test";
import {
  CODEX_CREDITS_EXHAUSTED_COOLDOWN_MS,
  isCodexCreditsExhaustedMessage,
  isRateLimitMessage,
  MAX_RATE_LIMIT_RESET_MS,
  MIN_CODEX_CREDITS_EXHAUSTED_COOLDOWN_MS,
  parseCodexRateLimitResetTime,
  parseRateLimitResetTime,
  parseStderrForErrors,
  resolveCodexCreditsExhaustedCooldownMs,
  SessionErrorTracker,
  trackErrorFromJson,
} from "../utils/error-tracker";

describe("SessionErrorTracker — getRateLimitResetAt", () => {
  test("returns ISO string after a rejected rate_limit_event", () => {
    const tracker = new SessionErrorTracker();
    const futureResetsAtSec = Math.floor(Date.now() / 1000) + 3600;
    tracker.processRateLimitEvent({
      type: "rate_limit_event",
      rate_limit_info: { status: "rejected", resetsAt: futureResetsAtSec },
    });
    const result = tracker.getRateLimitResetAt();
    expect(result).toBeDefined();
    expect(() => new Date(result!).toISOString()).not.toThrow();
  });

  test("returns undefined after only allowed/allowed_warning events", () => {
    const tracker = new SessionErrorTracker();
    tracker.processRateLimitEvent({
      type: "rate_limit_event",
      rate_limit_info: { status: "allowed", resetsAt: 1779202200 },
    });
    tracker.processRateLimitEvent({
      type: "rate_limit_event",
      rate_limit_info: { status: "allowed_warning", resetsAt: 1779202200 },
    });
    expect(tracker.getRateLimitResetAt()).toBeUndefined();
  });
});

describe("SessionErrorTracker", () => {
  test("detects Claude CLI invalid --resume session errors as stale sessions", () => {
    const tracker = new SessionErrorTracker();
    trackErrorFromJson(
      {
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        errors: [
          'Error during execution: Error: --resume requires a valid session ID or session title when used with --print. Usage: claude -p --resume <session-id|title>. Provided value "ses_19c145de3ffeD9qLlntj8SRO28" is not a UUID and does not match any session title.',
        ],
      },
      tracker,
    );

    expect(tracker.isSessionNotFound()).toBe(true);
  });
});

describe("buildFailureReason", () => {
  test("returns rate limit message", () => {
    const tracker = new SessionErrorTracker();
    tracker.addApiError("rate_limit", "Too many requests");
    expect(tracker.buildFailureReason(1)).toBe("Rate limit hit: Too many requests");
  });

  test("returns authentication failed message", () => {
    const tracker = new SessionErrorTracker();
    tracker.addApiError("authentication_failed", "Invalid API key");
    expect(tracker.buildFailureReason(1)).toBe("Authentication failed: Invalid API key");
  });

  test("returns budget limit exceeded for result errors", () => {
    const tracker = new SessionErrorTracker();
    tracker.addResultError("error_max_budget_usd", ["$5.00 limit reached"]);
    expect(tracker.buildFailureReason(1)).toBe("Budget limit exceeded: $5.00 limit reached");
  });
});

describe("trackErrorFromJson", () => {
  test("tracks assistant message with API error", () => {
    const tracker = new SessionErrorTracker();
    trackErrorFromJson(
      {
        type: "assistant",
        message: {
          error: "rate_limit",
          content: [{ text: "Rate limit exceeded, please retry" }],
        },
      },
      tracker,
    );

    const errors = tracker.getErrors();
    expect(errors).toHaveLength(1);
    expect(errors[0]!.type).toBe("api_error");
    expect(errors[0]!.errorCategory).toBe("rate_limit");
    expect(errors[0]!.message).toBe("Rate limit exceeded, please retry");
  });

  test("tracks result events with is_error true", () => {
    const tracker = new SessionErrorTracker();
    trackErrorFromJson(
      {
        type: "result",
        is_error: true,
        subtype: "error_max_turns",
        errors: ["Max turns reached"],
      },
      tracker,
    );

    const errors = tracker.getErrors();
    expect(errors).toHaveLength(1);
    expect(errors[0]!.type).toBe("result_error");
    expect(errors[0]!.errorCategory).toBe("error_max_turns");
    expect(errors[0]!.message).toBe("Max turns reached");
  });

  test("ignores result events without is_error", () => {
    const tracker = new SessionErrorTracker();
    trackErrorFromJson({ type: "result", result: "All good" }, tracker);
    expect(tracker.hasErrors()).toBe(false);
  });

  test("rate_limit_event is not treated as an error signal", () => {
    const tracker = new SessionErrorTracker();
    trackErrorFromJson(
      {
        type: "rate_limit_event",
        rate_limit_info: { status: "rejected", resetsAt: 1779202200 },
      },
      tracker,
    );
    expect(tracker.hasErrors()).toBe(false);
  });
});

describe("parseStderrForErrors", () => {
  test("detects rate limit errors", () => {
    const tracker = new SessionErrorTracker();
    parseStderrForErrors("Rate limit exceeded for model", tracker);

    expect(tracker.getErrors()).toHaveLength(1);
    expect(tracker.getErrors()[0]!.message).toBe("Rate limit exceeded for model");
  });

  test("detects 'hit your limit' as rate limit error", () => {
    const tracker = new SessionErrorTracker();
    parseStderrForErrors("You've hit your limit for the day", tracker);

    expect(tracker.hasErrors()).toBe(true);
    expect(tracker.getErrors()).toHaveLength(1);
    expect(tracker.getErrors()[0]!.type).toBe("stderr_error");
    expect(tracker.getErrors()[0]!.message).toBe("You've hit your limit for the day");
  });
});

describe("parseRateLimitResetTime", () => {
  test("parses 'resets 3pm (UTC)' format", () => {
    const result = parseRateLimitResetTime(
      "Rate limit hit: You've hit your limit · resets 3pm (UTC)",
    );
    expect(result).toBeDefined();
    const parsed = new Date(result!);
    expect(parsed.getUTCHours()).toBe(15);
    expect(parsed.getUTCMinutes()).toBe(0);
  });

  test("parses 'resets 12am (UTC)' as midnight", () => {
    const result = parseRateLimitResetTime("resets 12am (UTC)");
    expect(result).toBeDefined();
    const parsed = new Date(result!);
    expect(parsed.getUTCHours()).toBe(0);
  });

  test("parses 'resets May 14, 5pm (UTC)' with date prefix", () => {
    const result = parseRateLimitResetTime("You've hit your limit · resets May 14, 5pm (UTC)");
    expect(result).toBeDefined();
    const parsed = new Date(result!);
    expect(parsed.getUTCMonth()).toBe(4); // May = index 4
    expect(parsed.getUTCDate()).toBe(14);
    expect(parsed.getUTCHours()).toBe(17);
    expect(parsed.getUTCMinutes()).toBe(0);
  });

  test("dated reset in the past rolls to next year", () => {
    const now = new Date();
    // Pick a month/day in the past relative to "now"
    const pastMonth = now.getUTCMonth() === 0 ? "December" : "January";
    const result = parseRateLimitResetTime(`resets ${pastMonth} 1, 12pm (UTC)`);
    expect(result).toBeDefined();
    const parsed = new Date(result!);
    expect(parsed.getTime()).toBeGreaterThan(now.getTime());
  });

  test("parses 'retry after N seconds'", () => {
    const before = Date.now();
    const result = parseRateLimitResetTime("Rate limited. retry after 60 seconds");
    expect(result).toBeDefined();
    const parsed = new Date(result!).getTime();
    expect(parsed).toBeGreaterThanOrEqual(before + 59_000);
    expect(parsed).toBeLessThanOrEqual(before + 62_000);
  });

  test("parses 'wait N minutes'", () => {
    const before = Date.now();
    const result = parseRateLimitResetTime("Please wait 5 minutes before retrying");
    expect(result).toBeDefined();
    const parsed = new Date(result!).getTime();
    expect(parsed).toBeGreaterThanOrEqual(before + 4 * 60_000);
    expect(parsed).toBeLessThanOrEqual(before + 6 * 60_000);
  });

  test("rejects unreasonable durations", () => {
    // More than 24 hours in seconds
    expect(parseRateLimitResetTime("retry after 100000 seconds")).toBeUndefined();
    // More than 24 hours in minutes
    expect(parseRateLimitResetTime("wait 2000 minutes")).toBeUndefined();
  });
});

describe("isCodexCreditsExhaustedMessage", () => {
  const CANONICAL =
    "Your workspace is out of credits. Ask your workspace owner to refill in order to continue.";

  test("returns true for the canonical credits-exhausted message", () => {
    expect(isCodexCreditsExhaustedMessage(CANONICAL)).toBe(true);
  });

  test("returns false for unrelated errors", () => {
    expect(isCodexCreditsExhaustedMessage("No conversation found with session ID abc123")).toBe(
      false,
    );
    expect(isCodexCreditsExhaustedMessage("Authentication failed")).toBe(false);
    expect(isCodexCreditsExhaustedMessage("Rate limit exceeded")).toBe(false);
    expect(isCodexCreditsExhaustedMessage("Connection timeout")).toBe(false);
  });

  test("returns false for bare 'refill' without qualifying context", () => {
    expect(isCodexCreditsExhaustedMessage("Please refill your coffee")).toBe(false);
  });
});

describe("isRateLimitMessage — Codex credits-exhausted integration", () => {
  const CANONICAL =
    "Your workspace is out of credits. Ask your workspace owner to refill in order to continue.";

  test("returns true for canonical Codex credits-exhausted message", () => {
    expect(isRateLimitMessage(CANONICAL)).toBe(true);
  });

  test("still returns true for standard rate-limit messages", () => {
    expect(isRateLimitMessage("Rate limit exceeded")).toBe(true);
    expect(isRateLimitMessage("429 Too Many Requests")).toBe(true);
    expect(isRateLimitMessage("You've hit your weekly limit")).toBe(true);
  });

  test("returns false for a model-scoped Fable limit message — must not trigger a key-wide mark", () => {
    expect(
      isRateLimitMessage("You've reached your Fable limit. Switch to another model to continue."),
    ).toBe(false);
  });
});

describe("resolveCodexCreditsExhaustedCooldownMs", () => {
  test("absent (undefined) → default constant", () => {
    expect(resolveCodexCreditsExhaustedCooldownMs(undefined)).toBe(
      CODEX_CREDITS_EXHAUSTED_COOLDOWN_MS,
    );
  });

  test("valid in-range string (30m) → parsed value", () => {
    expect(resolveCodexCreditsExhaustedCooldownMs("1800000")).toBe(1_800_000);
  });

  test("below floor → clamped to MIN", () => {
    expect(resolveCodexCreditsExhaustedCooldownMs("1000")).toBe(
      MIN_CODEX_CREDITS_EXHAUSTED_COOLDOWN_MS,
    );
  });

  test("above ceiling (8d) → clamped to MAX", () => {
    expect(resolveCodexCreditsExhaustedCooldownMs(String(8 * 24 * 60 * 60 * 1000))).toBe(
      MAX_RATE_LIMIT_RESET_MS,
    );
  });

  test("partial-numeric strings → default constant (not silently truncated)", () => {
    for (const bad of ["60000ms", "1.5", "123abc", "1e5"]) {
      expect(resolveCodexCreditsExhaustedCooldownMs(bad)).toBe(CODEX_CREDITS_EXHAUSTED_COOLDOWN_MS);
    }
  });
});

describe("Codex/Claude coexistence — single tracker handles both providers", () => {
  test("parseCodexRateLimitResetTime does not interfere with parseRateLimitResetTime fixtures", () => {
    // Claude format: "resets 3pm (UTC)" — must NOT be matched by Codex parser
    expect(parseCodexRateLimitResetTime("resets 3pm (UTC)")).toBeUndefined();
    // Codex format: "try again at 8:35 PM" — must NOT be matched by Claude parser
    expect(parseRateLimitResetTime("try again at 8:35 PM.")).toBeUndefined();
  });
});
