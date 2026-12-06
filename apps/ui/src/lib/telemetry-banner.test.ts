import { describe, expect, test } from "bun:test";
import { showTelemetryBanner } from "./telemetry-banner";

const NOW = Date.parse("2026-10-12T10:00:00.000Z");
const base = { telemetryEnabled: false, isAdmin: true, dismissedAt: null, nowMs: NOW };

describe("showTelemetryBanner", () => {
  test("shows only to admins while telemetry is off", () => {
    expect(showTelemetryBanner(base)).toBe(true);
    expect(showTelemetryBanner({ ...base, isAdmin: false })).toBe(false);
    expect(showTelemetryBanner({ ...base, telemetryEnabled: true })).toBe(false);
    // Loading, or a server that predates the field.
    expect(showTelemetryBanner({ ...base, telemetryEnabled: undefined })).toBe(false);
  });
});
