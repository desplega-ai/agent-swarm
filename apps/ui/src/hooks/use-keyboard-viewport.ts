import { useEffect, useState } from "react";

/** A keyboard takes this much height or more. Browser bars take less. */
const KEYBOARD_MIN_HEIGHT = 200;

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
  const [box, setBox] = useState<{ top: number; height: number } | null>(null);
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const update = () => {
      // Safari on iOS 27 shrinks `innerHeight` with the keyboard too. The page itself keeps its height.
      const full = Math.max(window.innerHeight, document.documentElement.clientHeight);
      // A zoom also makes the box smaller.
      const keyboard = full - viewport.height * viewport.scale > KEYBOARD_MIN_HEIGHT;
      setBox((prev) => {
        if (!keyboard) return null;
        if (prev && prev.top === viewport.offsetTop && prev.height === viewport.height) return prev;
        return { top: viewport.offsetTop, height: viewport.height };
      });
    };
    update();
    viewport.addEventListener("resize", update);
    viewport.addEventListener("scroll", update);
    return () => {
      viewport.removeEventListener("resize", update);
      viewport.removeEventListener("scroll", update);
    };
  }, []);
  return box;
}
