/**
 * The scroll area of the inbox. The open item stays in the middle of the screen, and what is
 * above and below it fades out at the edges. A part of the history that you open takes the
 * screen, and the item takes it back when you close it.
 */

import { ArrowDown, ArrowUp } from "lucide-react";
import {
  createContext,
  type ReactNode,
  type RefObject,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Button } from "@/components/ui/button";
import { useIsPhone } from "@/hooks/use-mobile";
import { isTypingTarget } from "@/lib/approval-shortcuts";

/** The height of the fade. A tall item starts right under it. A phone has less room to give. */
const EDGE = { phone: 16, wide: 44 };
const MOVE_MS = 340;
const SCROLL_KEYS = [" ", "PageUp", "PageDown", "Home", "End", "ArrowUp", "ArrowDown"];

const StageFocus = createContext<(part: HTMLElement | null) => void>(() => {});

/** Shows a part of the history, or a line of a tall item. `null` goes back to the item. */
export const useStageFocus = () => useContext(StageFocus);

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
  /** What holds its place: the item, a part above it, or nothing after a move by the person. */
  const held = useRef<"item" | HTMLElement | null>("item");
  /**
   * A person wrote in what sticks, or goes through a list of questions: from then on, the item stays
   * until the view has another height.
   */
  const still = useRef(false);
  const height = useRef(0);
  /** The scroll position at which the item is at the top edge. */
  const start = useRef(0);
  const frame = useRef<number | null>(null);
  const [away, setAway] = useState<"up" | "down" | null>(null);
  const edge = EDGE[useIsPhone() ? "phone" : "wide"];

  /**
   * Sets the free space around the content. Returns the scroll position that
   * puts the item `y` pixels under the top edge, and the `y` it should have: an open part of
   * the history moves the item down only as far as its first line needs, and a line of a tall item
   * moves it up.
   */
  const measure = useCallback(() => {
    const [view, item, content] = [scroller.current, target.current, body.current];
    if (!view || !item || !content || !top.current || !bottom.current) return null;
    const room = view.clientHeight;
    const box = item.getBoundingClientRect();
    const all = content.getBoundingClientRect();
    const above = box.top - all.top;
    const fits = box.height <= room - edge * 2;
    // Whole pixels: a scroll has no halves, so the item would move a little when the story comes.
    const center = fits ? Math.round((room - box.height) / 2) : edge;
    const edgeY = view.getBoundingClientRect().top;
    const now = box.top - edgeY;
    const text = item.querySelector("[data-sticks]")?.previousElementSibling ?? item;
    const end = text.getBoundingClientRect().bottom - edgeY;
    if (
      view.querySelector(
        "[data-sticks] :is(textarea, [role=textbox]):focus, li[data-question-index]:focus-within",
      )
    )
      still.current = true;
    // Room to bring the item to its place, or to leave it there, also when little stands around it.
    const before = Math.max(edge, center - above, still.current ? now - above : 0);
    const after = Math.max(edge, room - center - (all.bottom - box.top));
    top.current.style.height = `${before}px`;
    bottom.current.style.height = `${after}px`;
    start.current = before + above;
    const part = held.current instanceof HTMLElement ? held.current : null;
    // The part of the item that must stay in view: a field in use, or any control of a tall item.
    const focus = document.activeElement;
    const inside = focus instanceof HTMLElement && focus !== item && item.contains(focus);
    const typing = inside && focus.matches('input, textarea, [contenteditable="true"]');
    const at = part?.isConnected ? part.getBoundingClientRect() : null;
    let y = center;
    if (at && !item.contains(part)) y = Math.max(center, box.top - at.top + edge);
    // A line of a tall item goes to the middle.
    else if (at && !fits)
      y = Math.min(center, Math.round((room - at.height) / 2 - (at.top - box.top)));
    return {
      y,
      focus: inside && (typing || !fits) ? focus : null,
      now,
      /** Where the text ends, and the `y` that shows its end over what sticks. */
      end,
      endY: Math.min(y, room - box.height),
      scrollFor: (to: number) => before + above - to,
    };
  }, [target, edge]);

  const stop = useCallback(() => {
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
  }, []);

  /** Moves to what is held. Measures again in each frame: rows open or close during the move. */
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

  const focus = useCallback(
    (part: HTMLElement | null) => {
      held.current = part ?? "item";
      glide();
    },
    [glide],
  );

  useLayoutEffect(() => {
    const view = scroller.current;
    if (!view) return;
    const place = () => {
      if (frame.current !== null) return;
      const [from, scrolled] = [start.current, view.scrollTop];
      const at = measure();
      if (!at) return;
      const [before, room] = [height.current, view.clientHeight];
      height.current = room;
      // The keyboard of a phone comes or goes: the item goes to its new place. On a wide screen it is
      // only a line over the card, and the item does not move under a person who writes.
      const phone = edge === EDGE.phone;
      const moves = room !== before && (phone || !at.focus);
      const holds = held.current !== null && (still.current ? moves : !at.focus);
      // The person saw the end of the text: often, that is what they answer to.
      const keepsEnd = phone && still.current && at.end <= before && (room < before || holds);
      // The history came or changed: the item stays where the person sees it.
      if (!holds && from - scrolled < room) view.scrollTop = scrolled + start.current - from;
      if (keepsEnd) view.scrollTop = at.scrollFor(at.endY);
      else if (holds) view.scrollTop = at.scrollFor(at.y);
      // What sticks stands at the edge, and a scroll does not lift it.
      else if (at.focus && !at.focus.closest("[data-sticks]")) {
        // Do not move the page under someone who answers. Only keep the whole control in view.
        const box = at.focus.getBoundingClientRect();
        const under = box.bottom - (view.getBoundingClientRect().bottom - edge);
        if (under > 0) view.scrollTop += under;
      }
    };
    place();
    const observer = new ResizeObserver(place);
    for (const element of [view, body.current, target.current])
      if (element) observer.observe(element);
    // A field can grow while someone types in it: take the center back after.
    const left = () =>
      requestAnimationFrame(() => {
        if (!held.current || still.current || measure()?.focus) return;
        const next = document.activeElement;
        if (!next || !view.contains(next) || !next.matches(":focus-visible")) return glide();
        // The keyboard went to another control: that one must stay in view.
        stop();
        held.current = null;
        next.scrollIntoView({ block: "nearest" });
      });
    view.addEventListener("focusout", left);
    return () => {
      stop();
      observer.disconnect();
      view.removeEventListener("focusout", left);
    };
  }, [measure, target, glide, stop, edge]);

  useEffect(() => {
    const [view, item] = [scroller.current, target.current];
    if (!view || !item) return;
    const release = () => {
      stop();
      held.current = null;
    };
    const onKey = (event: KeyboardEvent) => {
      const { key, target } = event;
      if (!SCROLL_KEYS.includes(key) || isTypingTarget(target)) return;
      // Space presses a button.
      if (key === " " && target instanceof Element && target.closest("button")) return;
      // The shortcuts hear the key after this. An arrow that they take does not scroll.
      setTimeout(() => event.defaultPrevented || release());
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
    view.addEventListener("keydown", onKey);
    return () => {
      observer.disconnect();
      view.removeEventListener("wheel", release);
      view.removeEventListener("touchmove", release);
      view.removeEventListener("keydown", onKey);
    };
  }, [target, stop]);

  return (
    <div
      data-inbox-stage=""
      className="relative flex min-h-0 min-w-0 flex-1 flex-col [container-type:size]"
    >
      <div
        ref={scroller}
        className="min-h-0 flex-1 scroll-py-11 overflow-y-auto overscroll-contain [--fade:2.5rem] [mask-image:linear-gradient(to_bottom,transparent,black_var(--fade),black_calc(100%-var(--fade-end,var(--fade))),transparent)] has-[[data-sticks]:not(:empty)]:[--fade-end:0rem] max-md:scroll-py-4 max-md:has-[[data-sticks]:not(:empty)]:scroll-pb-0 max-md:[--fade:0.75rem] [overflow-anchor:none] [scrollbar-gutter:auto] [scrollbar-width:none]"
      >
        <div ref={top} aria-hidden />
        <div ref={body}>
          <StageFocus.Provider value={focus}>{children}</StageFocus.Provider>
        </div>
        <div ref={bottom} aria-hidden />
      </div>
      {away ? (
        <Button
          size="sm"
          variant="outline"
          onClick={() => focus(null)}
          className="hit-area absolute bottom-5 left-1/2 z-10 max-w-[80%] -translate-x-1/2 bg-popover shadow-lg dark:bg-popover"
        >
          {away === "up" ? <ArrowUp /> : <ArrowDown />}
          <span className="truncate">{label}</span>
        </Button>
      ) : null}
    </div>
  );
}
