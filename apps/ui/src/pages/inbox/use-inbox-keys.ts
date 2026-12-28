import { useIsPresent } from "motion/react";
import { type RefObject, useRef } from "react";
import {
  MOD,
  type ShortcutGroup,
  useKeyboardShortcuts,
} from "@/components/shared/questions/keyboard";
import { isTypingTarget, type ShortcutKeyEvent } from "@/lib/approval-shortcuts";

/** Only these go on while you hold them. A held answer would also answer the next item. */
const MOVES = new Set(["j", "k", "ArrowDown", "ArrowUp"]);

/**
 * Single keys of the inbox. They do nothing while a person types, holds a modifier or has a menu
 * open, and an item that leaves does not hear them any more. A handler returns false when its key
 * does not apply now. With a `root`, the menu or the list around it hears them.
 */
export function useInboxKeys(
  keys: Record<string, ((event: KeyboardEvent) => unknown) | undefined>,
  root?: RefObject<HTMLElement | null>,
) {
  // The whole page listens, also next to the feedback card.
  const page = useRef(document.body);
  useKeyboardShortcuts(
    (event: ShortcutKeyEvent & { shiftKey?: boolean }, { overlayOpen }) => {
      if (event.defaultPrevented || event.isComposing || overlayOpen) return null;
      if (event.metaKey || event.ctrlKey || event.altKey || isTypingTarget(event.target))
        return null;
      // Caps Lock gives a capital letter without Shift.
      const isLetter = event.key.length === 1 && !event.shiftKey;
      const key = isLetter ? event.key.toLowerCase() : event.key;
      if (event.repeat && !MOVES.has(key)) return null;
      return keys[key] ?? null;
    },
    (run, event) => run(event) !== false,
    useIsPresent(),
    root ?? page,
  );
}

/** The rows of the key sheet: only what works for this person. */
export function keySheetGroups(
  may: Record<"start" | "discard" | "mute", boolean>,
): ShortcutGroup[] {
  return [
    {
      title: "Move",
      rows: [
        { keys: ["J", "↓"], label: "Next, hold to go on" },
        { keys: ["K", "↑"], label: "Previous" },
        { keys: ["F"], label: "Filter" },
        { keys: ["O"], label: "Open the session" },
        { keys: ["D"], label: "Details" },
        { keys: ["↵"], label: "The things of a stack, one by one" },
        { keys: ["Esc"], label: "Go back to the stack or the queue, or close the side panel" },
      ],
    },
    {
      title: "List",
      rows: [
        { keys: ["Q"], label: "Open or close the list" },
        { keys: ["/"], label: "Search" },
        { keys: ["↵"], label: "Open the thing" },
        { keys: ["→", "←"], label: "Open and fold a stack" },
        { keys: ["Home", "End"], label: "First and last" },
        { keys: ["X"], label: "Select. From a card, it opens the list" },
        { keys: ["Shift"], label: "With a click, select all up to there" },
        { keys: [MOD, "A"], label: "Select all" },
        {
          keys: ["E", "L", ...(may.discard ? ["Backspace"] : [])],
          label: "As on a card, for all that is selected",
        },
        { keys: ["Esc"], label: "Clear the selection, then the search, then close the list" },
      ],
    },
    {
      title: "Answer",
      rows: [
        { keys: ["1", "to", "9"], label: "Pick an answer" },
        { keys: ["↓", "↑"], label: "Of several questions, the next and the previous one" },
        { keys: [MOD, "↵"], label: "Send it" },
        { keys: ["Space", "X"], label: "Check a line of a stack" },
        { keys: ["A"], label: "The main button. On a question, Approve" },
        { keys: ["R"], label: "Reply. On a question, Reject" },
        { keys: ["↵"], label: "Send the reply. With Shift, a new line" },
        ...(may.start ? [{ keys: ["C"], label: "Cite the selected text in the reply" }] : []),
        { keys: ["E"], label: "Done" },
        { keys: ["L"], label: "Later" },
        ...(may.discard ? [{ keys: ["Backspace"], label: "Discard a question" }] : []),
        ...(may.mute ? [{ keys: ["M"], label: "Mute the workflow that asks" }] : []),
        { keys: ["Z"], label: "Undo, step by step" },
      ],
    },
    {
      title: "More",
      rows: [
        ...(may.start ? [{ keys: ["N", "C"], label: "New task" }] : []),
        { keys: ["?"], label: "All keys" },
      ],
    },
  ];
}
