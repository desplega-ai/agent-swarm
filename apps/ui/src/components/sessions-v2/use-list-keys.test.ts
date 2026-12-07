import { describe, expect, test } from "bun:test";
import { type ListKeyEvent, listKeyOf } from "./use-list-keys";

const list = { closest: () => null };

function keyEvent(key: string, extra: Partial<ListKeyEvent> = {}): ListKeyEvent {
  return {
    key,
    repeat: false,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    defaultPrevented: false,
    nativeEvent: { isComposing: false },
    target: list,
    currentTarget: list,
    ...extra,
  };
}

/** A focused child of the list that matches `selector` and nothing else. */
const childMatching = (selector: string) => ({
  closest: (asked: string) => (asked.includes(selector) ? {} : null),
});

describe("listKeyOf", () => {
  test("typing targets keep their keys, and Enter stays with a focused control", () => {
    expect(listKeyOf(keyEvent("j", { target: childMatching("input") }))).toBeNull();
    expect(listKeyOf(keyEvent("Enter", { target: childMatching("button") }))).toBeNull();
    expect(listKeyOf(keyEvent("e", { target: childMatching("button") }))).toBe("done");
  });
});
