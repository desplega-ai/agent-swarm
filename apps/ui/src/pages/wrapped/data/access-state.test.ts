import { describe, expect, test } from "bun:test";
import { isSwarmOldEnough, resolveWrappedAccess } from "./access-state";

describe("resolveWrappedAccess", () => {
  test("returns disabled in demo mode even when SQL access is allowed", () => {
    expect(
      resolveWrappedAccess({
        enabled: true,
        demoMode: true,
        canQuery: true,
        mayHaveFullAccess: true,
        probe: { data: "postgres", isError: false },
      }),
    ).toBe("disabled");
  });

  test("returns allowed when db-query probe succeeds outside demo mode", () => {
    expect(
      resolveWrappedAccess({
        enabled: true,
        demoMode: false,
        canQuery: true,
        mayHaveFullAccess: true,
        probe: { data: "sqlite", isError: false },
      }),
    ).toBe("allowed");
  });

  test("returns denied for non-admin without query access and on 403 probe error", () => {
    expect(
      resolveWrappedAccess({
        enabled: true,
        demoMode: false,
        canQuery: false,
        mayHaveFullAccess: false,
        probe: { isError: false },
      }),
    ).toBe("denied");

    expect(
      resolveWrappedAccess({
        enabled: true,
        demoMode: false,
        canQuery: true,
        mayHaveFullAccess: true,
        probe: { isError: true, error: new Error("Query failed (403): Forbidden") },
      }),
    ).toBe("denied");
  });
});

describe("isSwarmOldEnough", () => {
  const now = new Date("2026-12-10T12:00:00.000Z");

  test("a swarm whose first task is a week old surfaces Wrapped", () => {
    expect(isSwarmOldEnough("2026-12-03T12:00:00.000Z", now)).toBe(true);
    expect(isSwarmOldEnough("2025-12-23T02:09:14.650Z", now)).toBe(true);
  });

  test("a fresh swarm, an empty task table or an unreadable cell does not", () => {
    expect(isSwarmOldEnough("2026-12-03T12:00:00.001Z", now)).toBe(false);
    expect(isSwarmOldEnough(null, now)).toBe(false);
    expect(isSwarmOldEnough(undefined, now)).toBe(false);
    expect(isSwarmOldEnough("not a date", now)).toBe(false);
  });
});
