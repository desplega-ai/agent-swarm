import { useEffect, useState } from "react";

/** A keyboard takes this much height or more. Browser bars take less. */
const KEYBOARD_MIN_HEIGHT = 200;
/** Longer than Safari needs to bring the keyboard and to move the page to the field. */
const COMES_MS = 500;

type Box = { top: number; height: number };

/** Whether the page is still at its start, and the field with the focus is over the keyboard. */
function showsField({ top, height }: Box) {
  const field = document.activeElement;
  if (!field || field === document.body) return true;
  return top === 0 && field.getBoundingClientRect().bottom <= height;
}

/**
 * The visual viewport box while the on-screen keyboard is open, else null.
 * A full screen on top of the page fills that box, so the keyboard shrinks it and the
 * composer stays in view (iOS does not resize `dvh` for the keyboard).
 *
 * With no keyboard that screen uses plain CSS (the top edge and `dvh`), as
 * the app shell does. The offset of the visual viewport is not used then:
 * browsers that hide their bars on scroll (Brave on iOS) report an offset
 * while the page still starts at the top, which moved the screen down and
 * showed the list above it.
 */
export function useKeyboardViewport() {
  const [box, setBox] = useState<Box | null>(null);
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    let isOpen = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = (): Box | null => {
      // Safari on iOS 27 shrinks `innerHeight` with the keyboard too. The page itself keeps its height.
      const full = Math.max(window.innerHeight, document.documentElement.clientHeight);
      // A zoom also makes the box smaller.
      const keyboard = full - viewport.height * viewport.scale > KEYBOARD_MIN_HEIGHT;
      return keyboard ? { top: viewport.offsetTop, height: viewport.height } : null;
    };
    const apply = () => {
      clearTimeout(timer);
      timer = undefined;
      const next = read();
      isOpen = next !== null;
      setBox((prev) => (prev?.top === next?.top && prev?.height === next?.height ? prev : next));
    };
    const update = () => {
      const next = read();
      if (next && timer) return;
      // The keyboard comes over the field, so Safari moves the page to it. If the page changes in
      // that time, the field goes out of view, or Safari moves a second time and too far.
      if (next && !isOpen && !showsField(next)) timer = setTimeout(apply, COMES_MS);
      else apply();
    };
    apply();
    viewport.addEventListener("resize", update);
    viewport.addEventListener("scroll", update);
    return () => {
      clearTimeout(timer);
      viewport.removeEventListener("resize", update);
      viewport.removeEventListener("scroll", update);
    };
  }, []);
  return box;
}
