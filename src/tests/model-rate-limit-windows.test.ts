import { describe, expect, test } from "bun:test";
import {
  activeModelBlock,
  FABLE_WINDOW,
  isModelScopedWindow,
  modelFamilyOf,
  parseCreditsRequiredMessage,
  parseModelLimitMessage,
  windowForModelFamily,
} from "../utils/model-rate-limit-windows";

describe("modelFamilyOf", () => {
  test.each([
    ["claude-fable-5-1", "fable"],
    ["opus", "opus"],
    ["claude-sonnet-5", "sonnet"],
    ["haiku", "haiku"],
    ["claude-fable-5-1[1m]", "fable"],
  ] as const)("modelFamilyOf(%s) is %s", (model, family) => {
    expect(modelFamilyOf(model)).toBe(family);
  });

  test.each(["gpt-5.1"])("modelFamilyOf(%s) is undefined", (model) => {
    expect(modelFamilyOf(model)).toBeUndefined();
  });
});

describe("windowForModelFamily", () => {
  test("fable maps to the Fable window constant", () => {
    expect(windowForModelFamily("fable")).toBe(FABLE_WINDOW);
    expect(FABLE_WINDOW).toBe("seven_day_overage_included");
  });
});

describe("parseModelLimitMessage", () => {
  test("matches the Fable failure text", () => {
    expect(
      parseModelLimitMessage(
        "You've reached your Fable limit. Switch to another model to continue.",
      ),
    ).toBe("fable");
  });

  test("does not match the generic weekly-limit text", () => {
    expect(
      parseModelLimitMessage("You've hit your weekly limit · resets May 28, 5pm (UTC)"),
    ).toBeUndefined();
  });
});

describe("activeModelBlock", () => {
  test("returns the entry when resetsAt is in the future and status is rejected", () => {
    const nowMs = Date.now();
    const resetsAtSec = Math.floor(nowMs / 1000) + 3600;
    const result = activeModelBlock(
      { [FABLE_WINDOW]: { status: "rejected", resetsAt: resetsAtSec } },
      "fable",
      nowMs,
    );
    expect(result).toEqual({ window: FABLE_WINDOW, resetsAt: resetsAtSec });
  });

  test("returns undefined when resetsAt is in the past", () => {
    const nowMs = Date.now();
    const resetsAtSec = Math.floor(nowMs / 1000) - 3600;
    const result = activeModelBlock(
      { [FABLE_WINDOW]: { status: "rejected", resetsAt: resetsAtSec } },
      "fable",
      nowMs,
    );
    expect(result).toBeUndefined();
  });

  test("returns undefined for a non-rejected status", () => {
    const nowMs = Date.now();
    const resetsAtSec = Math.floor(nowMs / 1000) + 3600;
    const result = activeModelBlock(
      { [FABLE_WINDOW]: { status: "allowed_warning", resetsAt: resetsAtSec } },
      "fable",
      nowMs,
    );
    expect(result).toBeUndefined();
  });
});

describe("isModelScopedWindow", () => {
  test.each([FABLE_WINDOW])("%s is model-scoped", (type) => {
    expect(isModelScopedWindow(type)).toBe(true);
  });

  test.each(["five_hour"])("%s is not model-scoped", (type) => {
    expect(isModelScopedWindow(type)).toBe(false);
  });
});

describe("parseCreditsRequiredMessage", () => {
  test("matches the observed CLI failure text", () => {
    expect(
      parseCreditsRequiredMessage(
        "Fable 5.1 requires usage credits. Switch to another model to continue.",
      ),
    ).toBe("fable");
  });

  test("does not match a model window limit", () => {
    expect(parseCreditsRequiredMessage("You've reached your Fable limit.")).toBeUndefined();
  });
});
