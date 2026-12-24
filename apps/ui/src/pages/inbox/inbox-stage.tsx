/**
 * The scroll area of the inbox. The open item stays in the middle of the screen, and what is
 * above and below it fades out at the edges.
 */

import { ArrowDown, ArrowUp } from "lucide-react";
import {
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Button } from "@/components/ui/button";

/** The height of the fade. A tall item starts right under it. */
const EDGE = 44;
const MOVE_MS = 340;

export function CenterStage({
  target,
  label,
  children,
}: {
  /** The open item. */
  target: RefObject<HTMLElement | null>;
  /** Names the item in the button that goes back to it. */
  label: string;
  children: ReactNode;
}) {
  const scroller = useRef<HTMLDivElement | null>(null);
  const top = useRef<HTMLDivElement | null>(null);
  const body = useRef<HTMLDivElement | null>(null);
  const bottom = useRef<HTMLDivElement | null>(null);
  /** The item holds its place, until the person scrolls. */
  const held = useRef(true);
  const frame = useRef<number | null>(null);
  const [away, setAway] = useState<"up" | "down" | null>(null);

  /**
   * Sets the free space around the content. Returns the scroll position that
   * puts the item `y` pixels under the top edge, and the `y` it should have.
   */
  const measure = useCallback(() => {
    const [view, item, content] = [scroller.current, target.current, body.current];
    if (!view || !item || !content || !top.current || !bottom.current) return null;
    const room = view.clientHeight;
    const box = item.getBoundingClientRect();
    const all = content.getBoundingClientRect();
    const above = box.top - all.top;
    const fits = box.height <= room - EDGE * 2;
    const center = fits ? (room - box.height) / 2 : EDGE;
    // Room to bring the item to its place, also when little stands around it.
    const before = Math.max(EDGE, center - above);
    const after = Math.max(EDGE, room - center - (all.bottom - box.top));
    top.current.style.height = `${before}px`;
    bottom.current.style.height = `${after}px`;
    // The part of the item that must stay in view: a field in use, or any control of a tall item.
    const focus = document.activeElement;
    const inside = focus instanceof HTMLElement && focus !== item && item.contains(focus);
    const typing = inside && focus.matches('input, textarea, [contenteditable="true"]');
    return {
      y: center,
      focus: inside && (typing || !fits) ? focus : null,
      now: box.top - view.getBoundingClientRect().top,
      scrollFor: (to: number) => before + above - to,
    };
  }, [target]);

  const stop = useCallback(() => {
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
  }, []);

  /** Moves back to the item. Measures again in each frame: the item can grow during the move. */
  const glide = useCallback(() => {
    stop();
    const from = measure()?.now;
    const view = scroller.current;
    if (from === undefined || !view) return;
    const calm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const start = performance.now();
    const tick = (time: number) => {
      const at = measure();
      if (!at) return;
      const part = calm ? 1 : Math.min(Math.max((time - start) / MOVE_MS, 0), 1);
      const eased = 1 - (1 - part) ** 3;
      view.scrollTop = at.scrollFor(from + (at.y - from) * eased);
      frame.current = part < 1 ? requestAnimationFrame(tick) : null;
    };
    frame.current = requestAnimationFrame(tick);
  }, [measure, stop]);

  useLayoutEffect(() => {
    const view = scroller.current;
    if (!view) return;
    const place = () => {
      if (frame.current !== null) return;
      const at = measure();
      if (!at) return;
      if (at.focus) {
        // Do not move the page under someone who answers. Only keep the whole control in view.
        const box = at.focus.getBoundingClientRect();
        const under = box.bottom - (view.getBoundingClientRect().bottom - EDGE);
        if (under > 0) view.scrollTop += under;
        return;
      }
      if (held.current) view.scrollTop = at.scrollFor(at.y);
    };
    place();
    const observer = new ResizeObserver(place);
    for (const element of [view, body.current, target.current])
      if (element) observer.observe(element);
    // A field can grow while someone types in it: take the center back after.
    const left = () =>
      requestAnimationFrame(() => {
        if (held.current && !measure()?.focus) glide();
      });
    view.addEventListener("focusout", left);
    return () => {
      stop();
      observer.disconnect();
      view.removeEventListener("focusout", left);
    };
  }, [measure, target, glide, stop]);

  useEffect(() => {
    const [view, item] = [scroller.current, target.current];
    if (!view || !item) return;
    const release = () => {
      stop();
      held.current = false;
    };
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry) return;
        const under = entry.boundingClientRect.top > (entry.rootBounds?.top ?? 0);
        setAway(entry.isIntersecting ? null : under ? "down" : "up");
      },
      { root: view, rootMargin: "-15% 0px -15% 0px" },
    );
    observer.observe(item);
    view.addEventListener("wheel", release, { passive: true });
    view.addEventListener("touchmove", release, { passive: true });
    return () => {
      observer.disconnect();
      view.removeEventListener("wheel", release);
      view.removeEventListener("touchmove", release);
    };
  }, [target, stop]);

  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
      <div
        ref={scroller}
        className="min-h-0 flex-1 overflow-y-auto [mask-image:linear-gradient(to_bottom,transparent,black_2.5rem,black_calc(100%-2.5rem),transparent)] [overflow-anchor:none] [scrollbar-gutter:auto] [scrollbar-width:none]"
      >
        <div ref={top} aria-hidden />
        <div ref={body}>{children}</div>
        <div ref={bottom} aria-hidden />
      </div>
      {away ? (
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            held.current = true;
            glide();
          }}
          className="hit-area absolute bottom-5 left-1/2 z-10 max-w-[80%] -translate-x-1/2 bg-popover shadow-lg dark:bg-popover"
        >
          {away === "up" ? <ArrowUp /> : <ArrowDown />}
          <span className="truncate">{label}</span>
        </Button>
      ) : null}
    </div>
  );
}
