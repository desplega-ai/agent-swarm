import { beforeEach, describe, expect, mock, test } from "bun:test";

let version: string | undefined;
let devMode: boolean | undefined;
let healthError: Error | null;
let statsError: boolean;

mock.module("@/lib/semver", () => require("../../lib/semver"));
mock.module("./use-stats", () => ({
  useApiVersion: () => ({ data: version, isError: !!healthError, error: healthError }),
  useStats: () => ({ data: { devMode }, isError: statsError }),
}));

const { useFeatureGate } = await import("./use-feature-gate");

beforeEach(() => {
  version = "1.0.0";
  devMode = undefined;
  healthError = null;
  statsError = false;
});

describe("useFeatureGate", () => {
  test.each([undefined])("keeps version checks when dev mode is %s", (flag) => {
    devMode = flag;
    expect(useFeatureGate("2.0.0").supported).toBe(false);
    expect(useFeatureGate("1.0.0").supported).toBe(true);
  });

  test("a failed health refresh cannot bypass the gate with cached data", () => {
    devMode = true;
    healthError = new Error("API unavailable");
    expect(useFeatureGate("2.0.0")).toMatchObject({
      supported: false,
      isError: true,
      error: healthError,
    });
  });
});
