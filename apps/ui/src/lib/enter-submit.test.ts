import { describe, expect, test } from "bun:test";
import { type EnterKeyDownEvent, shouldSubmitOnEnterKeyDown } from "./enter-submit";

function keyDown(overrides: Partial<EnterKeyDownEvent> = {}): EnterKeyDownEvent {
  return {
    key: "Enter",
    shiftKey: false,
    metaKey: false,
    ctrlKey: false,
    isComposing: false,
    keyCode: 13,
    ...overrides,
  };
}

describe("shouldSubmitOnEnterKeyDown", () => {
  test("desktop: plain Enter submits", () => {
    expect(shouldSubmitOnEnterKeyDown(keyDown(), false)).toBe(true);
  });

  test("desktop: Shift+Enter inserts a newline, does not submit", () => {
    expect(shouldSubmitOnEnterKeyDown(keyDown({ shiftKey: true }), false)).toBe(false);
  });

  test("touch device: plain Enter inserts a newline, does not submit", () => {
    expect(shouldSubmitOnEnterKeyDown(keyDown(), true)).toBe(false);
  });

  test("IME composition never submits, on any device", () => {
    expect(shouldSubmitOnEnterKeyDown(keyDown({ isComposing: true }), false)).toBe(false);
    expect(shouldSubmitOnEnterKeyDown(keyDown({ isComposing: true }), true)).toBe(false);
    expect(shouldSubmitOnEnterKeyDown(keyDown({ keyCode: 229 }), false)).toBe(false);
  });
});
