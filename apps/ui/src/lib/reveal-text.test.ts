import { describe, expect, test } from "bun:test";
import { nextRevealLength, REVEAL_STEP_MS } from "./reveal-text";

describe("nextRevealLength", () => {
  test("shows the whole text when no time is left", () => {
    const text = "alpha beta gamma";
    expect(nextRevealLength(text, 0, REVEAL_STEP_MS)).toBe(text.length);
    expect(nextRevealLength(text, 0, -500)).toBe(text.length);
  });
});
