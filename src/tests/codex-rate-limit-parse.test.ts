import { describe, expect, test } from "bun:test";
import {
  MAX_RATE_LIMIT_RESET_MS,
  parseCodexRateLimitResetTime,
  SessionErrorTracker,
} from "../utils/error-tracker";

// Verbatim from Linear CAI-1284 issue body (Team/Business plan fixture)
const VERBATIM_ERROR_MESSAGE =
  "You've hit your usage limit. To get more access now, send a request to your admin or try again at 8:35 PM.";

describe("parseCodexRateLimitResetTime — verbatim CAI-1284 fixture", () => {
  test("parses '8:35 PM' as 20:35 UTC same day when now is 18:00 UTC", () => {
    const now = new Date("2026-05-25T18:00:00Z");
    const result = parseCodexRateLimitResetTime(VERBATIM_ERROR_MESSAGE, now);
    expect(result).toBe("2026-05-25T20:35:00.000Z");
  });

  test("rolls to next day when 'now' is past the parsed wall-clock", () => {
    const now = new Date("2026-05-25T21:00:00Z"); // 9:00 PM UTC — past 8:35 PM
    const result = parseCodexRateLimitResetTime(VERBATIM_ERROR_MESSAGE, now);
    expect(result).toBe("2026-05-26T20:35:00.000Z");
  });

  test("clock-skew regression: 30s past 8:35 PM does NOT roll to tomorrow (CAI-1284)", () => {
    // Worker receives the usage-limit event 30 seconds after the wall-clock reset time.
    // Should stay same-day; clampRateLimitResetMs applies now+60s floor instead.
    const now = new Date("2026-05-25T20:35:30Z");
    const result = parseCodexRateLimitResetTime(VERBATIM_ERROR_MESSAGE, now);
    expect(result).toBe("2026-05-25T20:35:00.000Z");
  });
});

describe("parseCodexRateLimitResetTime — same-day format variants", () => {
  test.each([
    // [time string, expected ISO, now ISO]
    ["12:00 AM", "2026-05-25T00:00:00.000Z", "2026-05-25T00:00:00Z"], // midnight == now: within skew, stays same day
    ["12:00 PM", "2026-05-25T12:00:00.000Z", "2026-05-25T00:00:00Z"], // noon: future
    ["1:00 PM", "2026-05-25T13:00:00.000Z", "2026-05-25T00:00:00Z"],
  ])("'Try again at %s.' → %s", (time, expected, nowISO) => {
    const now = new Date(nowISO);
    const msg = `You've hit your usage limit. Try again at ${time}.`;
    expect(parseCodexRateLimitResetTime(msg, now)).toBe(expected);
  });
});

describe("parseCodexRateLimitResetTime — different-day format", () => {
  test("'May 26th, 2026 8:35 PM' parses with ordinal suffix", () => {
    const now = new Date("2026-05-25T22:00:00Z");
    const msg =
      "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), " +
      "visit https://chatgpt.com/codex/settings/usage to purchase more credits or " +
      "try again at May 26th, 2026 8:35 PM.";
    expect(parseCodexRateLimitResetTime(msg, now)).toBe("2026-05-26T20:35:00.000Z");
  });
});

describe("parseCodexRateLimitResetTime — negative cases", () => {
  test("'Try again later.' (no time) → undefined", () => {
    const msg = "You've hit your usage limit. Try again later.";
    expect(parseCodexRateLimitResetTime(msg)).toBeUndefined();
  });

  test("workspace-credit-depleted (no retry suffix at all) → undefined", () => {
    expect(
      parseCodexRateLimitResetTime("Your workspace is out of credits. Add credits to continue."),
    ).toBeUndefined();
  });
});

describe("parseCodexRateLimitResetTime — invalid component rejection (CAI-1284 review)", () => {
  const now = new Date("2026-05-25T18:00:00Z");

  test("'Try again at 99:99 PM.' → undefined (hour and minute out of range)", () => {
    expect(
      parseCodexRateLimitResetTime("usage limit. Try again at 99:99 PM.", now),
    ).toBeUndefined();
  });
});

describe("SessionErrorTracker — Codex usage-limit integration", () => {
  test("stashes clamped reset time from verbatim CAI-1284 fixture", () => {
    const tracker = new SessionErrorTracker();
    tracker.processCodexUsageLimitMessage(VERBATIM_ERROR_MESSAGE);
    const iso = tracker.getRateLimitResetAt();
    expect(iso).toBeDefined();
    const ms = new Date(iso!).getTime();
    const nowMs = Date.now();
    // Bounded to [now+60s, now+7d]. The same-day wall-clock fixture may be >6h away.
    expect(ms).toBeGreaterThanOrEqual(nowMs + 59_000);
    expect(ms).toBeLessThanOrEqual(nowMs + MAX_RATE_LIMIT_RESET_MS + 1000);
  });

  test("non-usage-limit error does not stash", () => {
    const tracker = new SessionErrorTracker();
    tracker.processCodexUsageLimitMessage("Connection failed.");
    expect(tracker.getRateLimitResetAt()).toBeUndefined();
  });

  test("workspace-credit message does not stash (no parseable time)", () => {
    const tracker = new SessionErrorTracker();
    tracker.processCodexUsageLimitMessage(
      "Your workspace is out of credits. Add credits to continue.",
    );
    expect(tracker.getRateLimitResetAt()).toBeUndefined();
  });
});
