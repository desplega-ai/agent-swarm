import { afterEach, describe, expect, test } from "bun:test";
import { isEnvFlagEnabled } from "../utils/env-flag";

describe("telemetry opt-in default", () => {
  const originalFlag = process.env.ANONYMIZED_TELEMETRY;

  afterEach(() => {
    if (originalFlag === undefined) delete process.env.ANONYMIZED_TELEMETRY;
    else process.env.ANONYMIZED_TELEMETRY = originalFlag;
  });

  test("defaults to disabled when ANONYMIZED_TELEMETRY is unset or empty", () => {
    expect(isEnvFlagEnabled("ANONYMIZED_TELEMETRY", false, {})).toBe(false);
    expect(isEnvFlagEnabled("ANONYMIZED_TELEMETRY", false, { ANONYMIZED_TELEMETRY: "" })).toBe(
      false,
    );
    expect(isEnvFlagEnabled("ANONYMIZED_TELEMETRY", false, { ANONYMIZED_TELEMETRY: "   " })).toBe(
      false,
    );
  });

  test("enables only on explicit truthy opt-in values", () => {
    expect(isEnvFlagEnabled("ANONYMIZED_TELEMETRY", false, { ANONYMIZED_TELEMETRY: "true" })).toBe(
      true,
    );
    expect(isEnvFlagEnabled("ANONYMIZED_TELEMETRY", false, { ANONYMIZED_TELEMETRY: "TRUE" })).toBe(
      true,
    );
    expect(isEnvFlagEnabled("ANONYMIZED_TELEMETRY", false, { ANONYMIZED_TELEMETRY: "1" })).toBe(
      true,
    );
  });

  test("stays disabled on falsy or unrecognized values", () => {
    expect(
      isEnvFlagEnabled("ANONYMIZED_TELEMETRY", false, { ANONYMIZED_TELEMETRY: "false" }),
    ).toBe(false);
    expect(isEnvFlagEnabled("ANONYMIZED_TELEMETRY", false, { ANONYMIZED_TELEMETRY: "0" })).toBe(
      false,
    );
    expect(isEnvFlagEnabled("ANONYMIZED_TELEMETRY", false, { ANONYMIZED_TELEMETRY: "maybe" })).toBe(
      false,
    );
  });
});
