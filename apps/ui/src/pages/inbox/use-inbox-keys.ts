import { useIsPresent } from "motion/react";
import { useKeyboardShortcuts } from "@/components/shared/questions/keyboard";
import { isTypingTarget } from "@/lib/approval-shortcuts";

/**
 * Single keys of the inbox. They do nothing while a person types, holds a modifier or has a menu
 * open, and an item that leaves does not hear them any more. A handler returns false when its key
 * does not apply now.
 */
export function useInboxKeys(keys: Record<string, (() => unknown) | undefined>) {
  useKeyboardShortcuts(
    (event, { overlayOpen }) => {
      if (event.defaultPrevented || event.isComposing || event.repeat || overlayOpen) return null;
      if (event.metaKey || event.ctrlKey || event.altKey || isTypingTarget(event.target))
        return null;
      return keys[event.key] ?? null;
    },
    (run) => run() !== false,
    useIsPresent(),
  );
}
