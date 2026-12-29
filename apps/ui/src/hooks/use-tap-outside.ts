import { useRef } from "react";

/** The click of this touch does not come. */
function stopClick() {
  const done = new AbortController();
  const options = { capture: true, signal: done.signal };
  const end = (touch: TouchEvent) => {
    if (touch.cancelable) touch.preventDefault();
    done.abort();
  };
  document.addEventListener("touchend", end, { ...options, passive: false });
  // The touch became a scroll and had no end of its own: the next one is a new tap.
  document.addEventListener("pointerdown", () => done.abort(), options);
}

/**
 * For the content of a menu that blocks the page while it is open: a tap outside only closes it.
 * Radix closes the menu when the finger comes down, and from then on the page takes presses again.
 * The click of the same tap comes later, so it would press what lies under the finger. The click of
 * a mouse does not do this.
 */
export function useTapOutside(onCloseAutoFocus?: (event: Event) => void) {
  const tapped = useRef(false);
  return {
    onPointerDownOutside: (event: CustomEvent<{ originalEvent: PointerEvent }>) => {
      tapped.current = event.detail.originalEvent.pointerType === "touch";
      if (tapped.current) stopClick();
    },
    onCloseAutoFocus: (event: Event) => {
      onCloseAutoFocus?.(event);
      // As after a tap on the page, no button has the focus. Safari would draw a ring around it.
      if (tapped.current) event.preventDefault();
      tapped.current = false;
    },
  };
}
