import { describe, expect, test } from "bun:test";
import { resolveWrappedAccess } from "./access-state";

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
