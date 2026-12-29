/** Where the focus goes, so that the keyboard and a screen reader go on from the open item. */

import { useIsPresent } from "motion/react";
import { useEffect, useRef } from "react";

/** The open item, or the words in its place. */
const ITEM = "[data-inbox-card], [data-no-match]";
/** What goes away with an item: also its answers, and the lines with Undo. */
const LEAVES = "[data-inbox-stage], [data-inbox-answer], [data-no-match], output";

/** The one before can still be on its way out. */
const openItem = () => [...document.querySelectorAll<HTMLElement>(ITEM)].at(-1);

export function focusItem() {
  openItem()?.focus({ preventScroll: true });
}

/** Gives the focus back. When nothing had it, or when its item left, the open item takes it. */
export function focusBack(from: Element | null) {
  const item = from?.closest(ITEM);
  const isThere = from?.isConnected && from !== document.body && (!item || item === openItem());
  if (isThere && from instanceof HTMLElement) from.focus({ preventScroll: true });
  else focusItem();
}

/** For a dialog that a key opens: it has no button to give the focus back to. */
export function focusItemAfter(event: Event) {
  event.preventDefault();
  focusItem();
}

/** Takes the focus when it was on the item that leaves, or on the page around it. */
export function useTakesFocus<T extends HTMLElement>() {
  const ref = useRef<T | null>(null);
  // J and then K: the item on its way out comes back, and it does not mount again.
  const isPresent = useIsPresent();
  useEffect(() => {
    if (!isPresent) return;
    const focused = document.activeElement;
    if (focused?.contains(ref.current) || focused?.closest(LEAVES))
      ref.current?.focus({ preventScroll: true });
  }, [isPresent]);
  return ref;
}
