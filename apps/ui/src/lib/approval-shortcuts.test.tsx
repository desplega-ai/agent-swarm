import { describe, expect, test } from "bun:test";
import { matchDetailShortcut, overlayBlocks } from "./approval-shortcuts";

/** A stand-in for an Element: `closest` matches when a selector part is in `matches`. */
function el(...matches: string[]) {
  return {
    closest: (selector: string) =>
      selector.split(", ").some((part) => matches.includes(part.trim())) || null,
  };
}

const input = el("input");
const textarea = el("textarea");
const page = el("section");

describe("matchDetailShortcut", () => {
  test("never fires single-key shortcuts inside a text field", () => {
    for (const target of [
      input,
      textarea,
      el('[contenteditable]:not([contenteditable="false"])'),
    ]) {
      for (const key of ["j", "k", "a", "r", "1", " ", "?", "ArrowDown", "Enter", "o"]) {
        expect(matchDetailShortcut({ key, target })).toBeNull();
      }
    }
  });

  test("leaves modified keys, IME composition, and open overlays alone", () => {
    expect(matchDetailShortcut({ key: "a", metaKey: true, target: page })).toBeNull();
    expect(matchDetailShortcut({ key: "a", altKey: true, target: page })).toBeNull();
    expect(matchDetailShortcut({ key: "a", isComposing: true, target: page })).toBeNull();
    expect(matchDetailShortcut({ key: "a", target: page }, { overlayOpen: true })).toBeNull();
    expect(matchDetailShortcut({ key: "a", defaultPrevented: true, target: page })).toBeNull();
  });

  test("a held key repeats movement only, never a decision or a submit", () => {
    for (const key of ["a", "r", "1", " ", "o", "?", "Escape", "Enter"]) {
      expect(matchDetailShortcut({ key, repeat: true, target: page })).toBeNull();
    }
    expect(
      matchDetailShortcut({ key: "Enter", metaKey: true, repeat: true, target: page }),
    ).toBeNull();
    expect(matchDetailShortcut({ key: "j", repeat: true, target: page })).toEqual({
      type: "next",
    });
    expect(matchDetailShortcut({ key: "ArrowUp", repeat: true, target: page })).toEqual({
      type: "prev",
    });
    expect(matchDetailShortcut({ key: "ArrowRight", repeat: true, target: page })).toEqual({
      type: "cursor",
      delta: 1,
    });
  });
});

describe("overlayBlocks", () => {
  const flowRoot = {};
  /** An open overlay that contains only the given nodes. */
  const overlay = (...nodes: unknown[]) => ({
    contains: (node: unknown) => nodes.includes(node),
    getAttribute: () => null as string | null,
  });

  test("another overlay (a select listbox, a second dialog) still blocks", () => {
    expect(overlayBlocks([overlay()], flowRoot)).toBe(true);
    expect(overlayBlocks([overlay(flowRoot), overlay()], flowRoot)).toBe(true);
  });

  test("a dialog with aria-modal=false blocks only the keys pressed in it", () => {
    const field = {};
    const card = { ...overlay(field), getAttribute: () => "false" };
    expect(overlayBlocks([card], flowRoot, page)).toBe(false);
    expect(overlayBlocks([card], flowRoot, field)).toBe(true);
    // The pages without a root wait until it is closed.
    expect(overlayBlocks([card], undefined, page)).toBe(true);
    // A form inside it still hears them.
    expect(overlayBlocks([{ ...card, contains: () => true }], flowRoot, field)).toBe(false);
  });
});
