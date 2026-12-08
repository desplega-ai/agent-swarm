import {
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useRef,
  useState,
} from "react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { isClipped } from "./link-cell-model";
import { useJsonRenderThemeAttr } from "./theme-scope";

/** Tooltip body: long text wraps and keeps its line breaks. */
const TIP_CONTENT_CLASS = "max-w-xs break-words whitespace-pre-wrap";

/**
 * The one tooltip apps use: the dashboard's styled `Tooltip`, never a native
 * `title` attribute. Wraps `children` in a span (`className` styles it) that
 * opens the tip on hover or focus. Empty `content` renders `children` alone.
 */
/**
 * Tap support for a tooltip trigger. Radix tooltips open on hover and focus
 * only, and close on pointerdown/click, so a tap on a phone never shows one.
 * For a touch pointer this skips Radix's close and toggles on the tap instead;
 * a tap elsewhere closes it (the content's outside-pointerdown dismiss).
 */
function useTapToggle(open: boolean, setOpen: (next: boolean) => void, canOpen: () => boolean) {
  const tap = useRef<{ touch: boolean; wasOpen: boolean }>({ touch: false, wasOpen: false });
  return {
    onPointerDown: (event: ReactPointerEvent) => {
      tap.current = { touch: event.pointerType === "touch", wasOpen: open };
      if (tap.current.touch) event.preventDefault();
    },
    onClick: (event: ReactMouseEvent) => {
      if (!tap.current.touch) return;
      event.preventDefault();
      // Decided from the state at pointerdown: a focus in between may have opened it.
      setOpen(!tap.current.wasOpen && canOpen());
    },
  };
}

function isEmpty(content: ReactNode): boolean {
  return content === null || content === undefined || content === "" || content === false;
}

export function Tip({
  content,
  children,
  className,
  side,
  interactive = false,
}: {
  content: ReactNode;
  children: ReactNode;
  className?: string;
  side?: "top" | "right" | "bottom" | "left";
  /**
   * The tip holds text shown nowhere else: the trigger becomes a tab stop and
   * a tap toggles it, so keyboard and touch users reach the text too.
   */
  interactive?: boolean;
}) {
  const themeAttr = useJsonRenderThemeAttr();
  const [open, setOpen] = useState(false);
  // The tree keeps its shape when the content comes and goes (a tip that waits for a
  // measurement), so a child inside is never remounted: closed instead of unwrapped.
  const empty = isEmpty(content);
  const tap = useTapToggle(open, setOpen, () => !empty);
  return (
    <Tooltip open={empty ? false : open} onOpenChange={setOpen}>
      <TooltipTrigger asChild>
        <span className={className} {...(interactive && !empty ? { tabIndex: 0, ...tap } : {})}>
          {children}
        </span>
      </TooltipTrigger>
      <TooltipContent side={side} className={TIP_CONTENT_CLASS} {...themeAttr}>
        {content}
      </TooltipContent>
    </Tooltip>
  );
}

/** True when the element, or a descendant that clips its own text, is cut off. */
function clippedWithin(el: HTMLElement): boolean {
  if (isClipped(el)) return true;
  for (const child of el.querySelectorAll<HTMLElement>("*")) {
    if (isClipped(child)) return true;
  }
  return false;
}

/** Tracks `clippedWithin` across resizes while `enabled`. */
function useClipped(ref: { current: HTMLElement | null }, enabled: boolean): boolean {
  const [clipped, setClipped] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!enabled || !el) return;
    const measure = () => setClipped(clippedWithin(el));
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref, enabled]);
  return clipped;
}

/**
 * A tip for text that may be cut: truncated by an ellipsis or a line clamp. It
 * opens only when the content is clipped at the moment the pointer arrives, so
 * a short label never shows a tip that repeats it. `always` skips the check,
 * for a tip that adds information (a header's `hint`).
 */
export function OverflowTip({
  content,
  children,
  className,
  always = false,
  side,
  interactive = false,
}: {
  content: ReactNode;
  children: ReactNode;
  className?: string;
  always?: boolean;
  side?: "top" | "right" | "bottom" | "left";
  /**
   * While the text is cut, the trigger is a tab stop and a tap toggles the
   * tip, so keyboard and touch users can read the full text. Text that fits
   * stays out of the tab order.
   */
  interactive?: boolean;
}) {
  const themeAttr = useJsonRenderThemeAttr();
  const ref = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  const empty = isEmpty(content);
  const canOpen = () => always || (!!ref.current && clippedWithin(ref.current));
  const tap = useTapToggle(open, setOpen, canOpen);
  const clipped = useClipped(ref, interactive && !empty && !always);
  const reachable = interactive && !empty && (always || clipped);
  return (
    <Tooltip open={open && !empty} onOpenChange={(next) => setOpen(next && canOpen())}>
      <TooltipTrigger asChild>
        <span ref={ref} className={className} {...(reachable ? { tabIndex: 0, ...tap } : {})}>
          {children}
        </span>
      </TooltipTrigger>
      <TooltipContent side={side} className={TIP_CONTENT_CLASS} {...themeAttr}>
        {content}
      </TooltipContent>
    </Tooltip>
  );
}
