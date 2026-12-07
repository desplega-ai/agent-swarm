import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import {
  isRateLimitMessage,
  MAX_RATE_LIMIT_RESET_MS,
  parseStderrForErrors,
  redactRateLimitEvent,
  redactRateLimitEventLine,
  SessionErrorTracker,
  trackErrorFromJson,
} from "../utils/error-tracker";
import { parseModelLimitMessage } from "../utils/model-rate-limit-windows";

// Verbatim fixture from task fe35598c-8973-4728-a691-6d039d983101, session_logs line 0,
// 2026-09-24T02:05:41.040Z. The Fable weekly limit arrives as
// rateLimitType: "seven_day_overage_included".
const FIXTURE_FABLE_REJECTED = {
  type: "rate_limit_event",
  rate_limit_info: {
    status: "rejected",
    resetsAt: 1790467200, // seconds since epoch — 2026-09-27T00:00:00Z
    rateLimitType: "seven_day_overage_included",
    overageStatus: "rejected",
    overageDisabledReason: "group_zero_credit_limit",
    isUsingOverage: false,
    unifiedWindows: {
      five_hour: { utilization: 0.05, resetsAt: 1790217000 },
      seven_day: { utilization: 0.77, resetsAt: 1790467200 },
      seven_day_overage_included: { utilization: 1, resetsAt: 1790467200 },
    },
  },
  uuid: "347bea29-f868-47b4-a070-5a9ba117989e",
  session_id: "0a7b672e-3cd1-4fe6-a5fd-12dd8698f121",
};

describe("SessionErrorTracker — rate_limit_event processing", () => {
  test("captures allowed_warning telemetry without marking a cooldown", () => {
    const tracker = new SessionErrorTracker();
    tracker.processRateLimitEvent({
      type: "rate_limit_event",
      rate_limit_info: {
        status: "allowed_warning",
        resetsAt: 1781334000,
        rateLimitType: "seven_day",
        utilization: 0.82,
        isUsingOverage: false,
        surpassedThreshold: 0.75,
      },
    });

    expect(tracker.getRateLimitResetAt()).toBeUndefined();
    expect(tracker.getRateLimitWindows()).toEqual({
      seven_day: expect.objectContaining({
        status: "allowed_warning",
        resetsAt: 1781334000,
        utilization: 0.82,
        isUsingOverage: false,
        surpassedThreshold: 0.75,
      }),
    });
  });

  test("resetsAt treated as seconds, not milliseconds (unit conversion boundary)", () => {
    const tracker = new SessionErrorTracker();
    // A future resetsAt value (in seconds) — 1 hour from now
    const oneHourFromNowSec = Math.floor(Date.now() / 1000) + 3600;
    tracker.processRateLimitEvent({
      type: "rate_limit_event",
      rate_limit_info: {
        status: "rejected",
        resetsAt: oneHourFromNowSec,
      },
    });

    const result = tracker.getRateLimitResetAt();
    expect(result).toBeDefined();

    const parsedMs = new Date(result!).getTime();
    const nowMs = Date.now();
    // Should be ~1h from now (not 1970 if treated as ms, not year 57,000 if multiplied wrong)
    expect(parsedMs).toBeGreaterThanOrEqual(nowMs + 50 * 60_000); // at least 50 min from now
    expect(parsedMs).toBeLessThanOrEqual(nowMs + 70 * 60_000); // at most 70 min from now
  });

  test("status: allowed → does NOT stash (no cooldown needed)", () => {
    const tracker = new SessionErrorTracker();
    tracker.processRateLimitEvent({
      type: "rate_limit_event",
      rate_limit_info: { status: "allowed", resetsAt: 1779202200 },
    });
    expect(tracker.getRateLimitResetAt()).toBeUndefined();
  });

  test("resetsAt already in the past → clamped to now+60s (clock skew defense)", () => {
    const tracker = new SessionErrorTracker();
    // Use a known-past timestamp (year 2020)
    tracker.processRateLimitEvent({
      type: "rate_limit_event",
      rate_limit_info: { status: "rejected", resetsAt: 1577836800 }, // 2020-01-01T00:00:00Z
    });

    const result = tracker.getRateLimitResetAt();
    expect(result).toBeDefined();
    const parsedMs = new Date(result!).getTime();
    const nowMs = Date.now();
    expect(parsedMs).toBeGreaterThanOrEqual(nowMs + 59_000);
    expect(parsedMs).toBeLessThanOrEqual(nowMs + 65_000);
  });

  test("resetsAt absurdly far in future → clamped to now+7d (malformed defense)", () => {
    const tracker = new SessionErrorTracker();
    // Year 2099 in seconds
    tracker.processRateLimitEvent({
      type: "rate_limit_event",
      rate_limit_info: { status: "rejected", resetsAt: 4102444800 }, // 2100-01-01 in seconds
    });

    const result = tracker.getRateLimitResetAt();
    expect(result).toBeDefined();
    const parsedMs = new Date(result!).getTime();
    const nowMs = Date.now();
    const sevenDaysMs = MAX_RATE_LIMIT_RESET_MS;
    expect(parsedMs).toBeLessThanOrEqual(nowMs + sevenDaysMs + 1000); // within 7d (+1s tolerance)
  });

  test("legitimate weekly reset (~2 days out) is honored, not clamped to 6h", () => {
    const tracker = new SessionErrorTracker();
    const twoDaysFromNowSec = Math.floor(Date.now() / 1000) + 2 * 24 * 60 * 60;
    tracker.processRateLimitEvent({
      type: "rate_limit_event",
      rate_limit_info: { status: "rejected", resetsAt: twoDaysFromNowSec, rateLimitType: "weekly" },
    });

    const result = tracker.getRateLimitResetAt();
    expect(result).toBeDefined();
    const parsedMs = new Date(result!).getTime();
    const nowMs = Date.now();
    // The real reset is ~2 days out — must be honored, not capped at 6h.
    expect(parsedMs).toBeGreaterThan(nowMs + 6 * 60 * 60 * 1000);
    expect(parsedMs).toBeLessThanOrEqual(nowMs + 2 * 24 * 60 * 60 * 1000 + 1000);
  });
});

describe("SessionErrorTracker — model-scoped rejection (Fable weekly window)", () => {
  afterEach(() => {
    setSystemTime();
  });

  test("Fable rejection sets getModelRateLimit and never sets getRateLimitResetAt", () => {
    setSystemTime(new Date("2026-09-24T02:05:41.040Z"));
    const tracker = new SessionErrorTracker();
    tracker.processRateLimitEvent(FIXTURE_FABLE_REJECTED);

    expect(tracker.getRateLimitResetAt()).toBeUndefined();
    expect(tracker.getModelRateLimit()).toEqual({
      window: "seven_day_overage_included",
      model: "fable",
      resetAt: "2026-09-27T00:00:00.000Z",
      observedAt: "2026-09-24T02:05:41.040Z",
    });
    // The telemetry entry for the same event carries the same observation time.
    expect(tracker.getRateLimitWindows()?.seven_day_overage_included?.lastSeenAt).toBe(
      "2026-09-24T02:05:41.040Z",
    );
  });

  test("Fable rejection still records the 3-key unified window telemetry", () => {
    setSystemTime(new Date("2026-09-24T02:05:41.040Z"));
    const tracker = new SessionErrorTracker();
    tracker.processRateLimitEvent(FIXTURE_FABLE_REJECTED);

    const windows = tracker.getRateLimitWindows();
    expect(windows).toBeDefined();
    expect(Object.keys(windows!)).toHaveLength(3);
    expect(windows!.five_hour?.utilization).toBe(0.05);
    expect(windows!.seven_day?.utilization).toBe(0.77);
    expect(windows!.seven_day_overage_included?.status).toBe("rejected");
    // The top-level entry (written for the same rateLimitType) has no
    // utilization of its own — it must merge over the unified entry's
    // utilization: 1 rather than overwrite it away.
    expect(windows!.seven_day_overage_included?.utilization).toBe(1);
    expect(windows!.seven_day_overage_included?.resetsAt).toBe(1790467200);
  });

  test("a model-scoped rejection followed by a key-wide rejection keeps both blocks", () => {
    const tracker = new SessionErrorTracker();
    const resetsAtSec = Math.floor(Date.now() / 1000) + 3600;
    tracker.processRateLimitEvent({
      type: "rate_limit_event",
      rate_limit_info: {
        status: "rejected",
        resetsAt: resetsAtSec,
        rateLimitType: "seven_day_overage_included",
      },
    });
    expect(tracker.getModelRateLimit()).toBeDefined();

    tracker.processRateLimitEvent({
      type: "rate_limit_event",
      rate_limit_info: { status: "rejected", resetsAt: resetsAtSec, rateLimitType: "five_hour" },
    });

    expect(tracker.getModelRateLimit()?.window).toBe("seven_day_overage_included");
    expect(tracker.getRateLimitResetAt()).toBe(new Date(resetsAtSec * 1000).toISOString());
  });

  test("a key-wide rejection followed by a model-scoped rejection keeps the key-wide block", () => {
    const tracker = new SessionErrorTracker();
    const resetsAtSec = Math.floor(Date.now() / 1000) + 3600;
    tracker.processRateLimitEvent({
      type: "rate_limit_event",
      rate_limit_info: { status: "rejected", resetsAt: resetsAtSec, rateLimitType: "five_hour" },
    });
    expect(tracker.getRateLimitResetAt()).toBeDefined();

    tracker.processRateLimitEvent({
      type: "rate_limit_event",
      rate_limit_info: {
        status: "rejected",
        resetsAt: resetsAtSec,
        rateLimitType: "seven_day_overage_included",
      },
    });

    // Independent windows: the Fable rejection is no evidence that the
    // five-hour window recovered, so both constraints stay effective.
    expect(tracker.getRateLimitResetAt()).toBe(new Date(resetsAtSec * 1000).toISOString());
    expect(tracker.getModelRateLimit()?.window).toBe("seven_day_overage_included");
  });

  test("two rejected key-wide windows → the later reset wins (the key waits for both)", () => {
    const tracker = new SessionErrorTracker();
    const fiveHourSec = Math.floor(Date.now() / 1000) + 3600;
    const sevenDaySec = Math.floor(Date.now() / 1000) + 2 * 24 * 3600;
    tracker.processRateLimitEvent({
      type: "rate_limit_event",
      rate_limit_info: { status: "rejected", resetsAt: sevenDaySec, rateLimitType: "seven_day" },
    });
    tracker.processRateLimitEvent({
      type: "rate_limit_event",
      rate_limit_info: { status: "rejected", resetsAt: fiveHourSec, rateLimitType: "five_hour" },
    });

    expect(tracker.getRateLimitResetAt()).toBe(new Date(sevenDaySec * 1000).toISOString());
  });

  test("a non-rejected event for the same window is its explicit recovery", () => {
    const tracker = new SessionErrorTracker();
    const resetsAtSec = Math.floor(Date.now() / 1000) + 3600;
    tracker.processRateLimitEvent({
      type: "rate_limit_event",
      rate_limit_info: { status: "rejected", resetsAt: resetsAtSec, rateLimitType: "five_hour" },
    });
    tracker.processRateLimitEvent({
      type: "rate_limit_event",
      rate_limit_info: {
        status: "rejected",
        resetsAt: resetsAtSec,
        rateLimitType: "seven_day_overage_included",
      },
    });

    // Recovery of another window leaves the five-hour block in place.
    tracker.processRateLimitEvent({
      type: "rate_limit_event",
      rate_limit_info: { status: "allowed", resetsAt: resetsAtSec, rateLimitType: "seven_day" },
    });
    expect(tracker.getRateLimitResetAt()).toBeDefined();

    tracker.processRateLimitEvent({
      type: "rate_limit_event",
      rate_limit_info: { status: "allowed", resetsAt: resetsAtSec, rateLimitType: "five_hour" },
    });
    expect(tracker.getRateLimitResetAt()).toBeUndefined();
    expect(tracker.getModelRateLimit()).toBeDefined();

    tracker.processRateLimitEvent({
      type: "rate_limit_event",
      rate_limit_info: {
        status: "allowed",
        resetsAt: resetsAtSec,
        rateLimitType: "seven_day_overage_included",
      },
    });
    expect(tracker.getModelRateLimit()).toBeUndefined();
  });
});

// Verbatim fixture from task 91175100-349d-4284-a0c1-c41d17ddf8fa, session_logs line 4,
// 2026-09-30. Fable on a Claude Team standard seat: rejected, no rateLimitType,
// errorCode "credits_required".
const FIXTURE_CREDITS_REQUIRED = {
  type: "rate_limit_event",
  rate_limit_info: {
    status: "rejected",
    resetsAt: 1790812800,
    overageDisabledReason: "member_zero_credit_limit",
    isUsingOverage: false,
    errorCode: "credits_required",
    canUserPurchaseCredits: false,
    hasChargeableSavedPaymentMethod: true,
  },
  uuid: "bff51e54-9777-458a-aceb-b50aaa4255b5",
  session_id: "9d326326-0c59-4b00-b819-b9b7dd3bf99f",
};

describe("SessionErrorTracker — credits_required rejection", () => {
  test("credits_required is a seat mismatch, never a key-wide or model-scoped limit", () => {
    const tracker = new SessionErrorTracker();
    tracker.processRateLimitEvent(FIXTURE_CREDITS_REQUIRED);
    expect(tracker.getRateLimitResetAt()).toBeUndefined();
    expect(tracker.getModelRateLimit()).toBeUndefined();
    expect(tracker.getCreditsRequired()?.overageDisabledReason).toBe("member_zero_credit_limit");
  });

  test("a rejected event with no rateLimitType and no errorCode stays key-wide", () => {
    const tracker = new SessionErrorTracker();
    const { errorCode: _errorCode, ...info } = FIXTURE_CREDITS_REQUIRED.rate_limit_info;
    tracker.processRateLimitEvent({ ...FIXTURE_CREDITS_REQUIRED, rate_limit_info: info });
    expect(tracker.getRateLimitResetAt()).toBeDefined();
    expect(tracker.getCreditsRequired()).toBeUndefined();
  });
});

describe("redactRateLimitEvent — seat payload egress", () => {
  test("drops the seat billing fields and keeps the rest", () => {
    const redacted = redactRateLimitEvent(FIXTURE_CREDITS_REQUIRED);
    expect(redacted.rate_limit_info).toEqual({
      status: "rejected",
      resetsAt: FIXTURE_CREDITS_REQUIRED.rate_limit_info.resetsAt,
      isUsingOverage: false,
      errorCode: "credits_required",
    });
    expect(redacted.uuid).toBe(FIXTURE_CREDITS_REQUIRED.uuid);
    // The original message is not mutated.
    expect(FIXTURE_CREDITS_REQUIRED.rate_limit_info.overageDisabledReason).toBe(
      "member_zero_credit_limit",
    );
  });

  test("the line form redacts JSON and returns other lines byte for byte", () => {
    const line = redactRateLimitEventLine(JSON.stringify(FIXTURE_CREDITS_REQUIRED));
    expect(line).not.toContain("overageDisabledReason");
    expect(line).toContain('"errorCode":"credits_required"');
    const other = '{"type":"assistant",  "message":{}}';
    expect(redactRateLimitEventLine(other)).toBe(other);
    const plainEvent = '{"type":"rate_limit_event","rate_limit_info":{"status":"allowed"}}';
    expect(redactRateLimitEventLine(plainEvent)).toBe(plainEvent);
  });
});

describe("trackErrorFromJson — rate_limit_event routing", () => {
  test("routes rate_limit_event to processRateLimitEvent, stashes reset time", () => {
    const tracker = new SessionErrorTracker();
    const futureResetsAtSec = Math.floor(Date.now() / 1000) + 3600;

    trackErrorFromJson(
      {
        type: "rate_limit_event",
        rate_limit_info: { status: "rejected", resetsAt: futureResetsAtSec },
      },
      tracker,
    );

    expect(tracker.getRateLimitResetAt()).toBeDefined();
    // rate_limit_event itself is NOT an error signal — it's informational
    expect(tracker.hasErrors()).toBe(false);
  });
});

describe("isRateLimitMessage — shared matcher (runner gate + stderr parser)", () => {
  test.each([
    "You've hit your weekly limit · resets May 28, 5pm (UTC)",
    "Claude usage limit reached",
    "rate limit exceeded",
    "429 Too Many Requests",
    "Error: too many requests, slow down",
  ])("matches rate-limit signal: %s", (msg) => {
    expect(isRateLimitMessage(msg)).toBe(true);
  });

  test.each([
    "No conversation found with session ID abc",
    "Read 4290 bytes from stream",
  ])("does NOT match non-rate-limit text: %s", (msg) => {
    expect(isRateLimitMessage(msg)).toBe(false);
  });

  test("parseStderrForErrors flags a weekly-limit stderr line as an error", () => {
    const tracker = new SessionErrorTracker();
    parseStderrForErrors("You've hit your weekly limit · resets May 28, 5pm (UTC)", tracker);
    expect(tracker.hasErrors()).toBe(true);
  });

  test("a stderr-only Fable limit message is captured, so failureReason carries the model-limit signal", () => {
    const tracker = new SessionErrorTracker();
    parseStderrForErrors(
      "You've reached your Fable limit. Switch to another model to continue.",
      tracker,
    );

    // Not classified as a generic rate-limit signal — must never widen the
    // key-wide matcher for this text.
    expect(isRateLimitMessage("You've reached your Fable limit. Switch to another model")).toBe(
      false,
    );
    expect(tracker.hasErrors()).toBe(true);

    const failureReason = tracker.buildFailureReason(1);
    expect(parseModelLimitMessage(failureReason)).toBe("fable");
  });
});

test("Claude quota telemetry preserves bounded overage details and excludes payment metadata", () => {
  const tracker = new SessionErrorTracker();
  tracker.processRateLimitEvent({
    type: "rate_limit_event",
    rate_limit_info: {
      status: "allowed",
      rateLimitType: "seven_day",
      overageStatus: "rejected",
      overageDisabledReason: "group_zero_credit_limit",
      isUsingOverage: false,
      canUserPurchaseCredits: true,
      hasChargeableSavedPaymentMethod: true,
    },
  });
  const windows = tracker.getRateLimitWindows();
  expect(windows?.seven_day?.durationMins).toBe(10080);
  expect(windows?.seven_day?.overageStatus).toBe("rejected");
  expect(windows?.seven_day?.overageDisabledReason).toBe("group_zero_credit_limit");
  expect(JSON.stringify(windows)).not.toContain("Payment");
  expect(JSON.stringify(windows)).not.toContain("Purchase");
});
