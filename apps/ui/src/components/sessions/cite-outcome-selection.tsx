import { Quote } from "lucide-react";
import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";
import { isCoarsePointerInput } from "@/lib/enter-submit";

/** iOS puts its menu over or under the selection, up to 60 px away. The handles are nearer. */
const TOUCH_GAP = 68;
const BUTTON_HEIGHT = 54;

export function CiteOutcomeSelection({
  timeline,
  composerRef,
  onCite,
}: {
  timeline: HTMLElement;
  /**
   * Without it (a card of the inbox), `onCite` opens the composer. The button then shows as long as
   * the text is selected, C is not a key of the page, and the other keys still are.
   */
  composerRef?: RefObject<HTMLElement | null>;
  onCite: (text: string) => void;
}) {
  const onCard = !composerRef;
  const gap = onCard && isCoarsePointerInput() ? TOUCH_GAP : 6;
  const [selected, setSelected] = useState<{ range: Range; text: string } | null>(null);
  const rangeRef = useRef<Range | null>(null);
  rangeRef.current = selected?.range ?? null;
  const anchor = useRef({
    getBoundingClientRect: () => {
      const all = rangeRef.current?.getBoundingClientRect() ?? new DOMRect();
      if (!onCard) return all;
      // Of a long selection, only the part in view counts.
      const view = timeline.getBoundingClientRect();
      const top = Math.max(all.top, view.top);
      let bottom = Math.min(all.bottom, view.bottom);
      const room = gap + BUTTON_HEIGHT;
      // No room over it and under it: the button stands on the text, clear of both ends.
      if (Math.max(top - view.top, view.bottom - bottom) < room && bottom - top > room + gap)
        bottom -= room + gap;
      return new DOMRect(all.x, top, all.width, bottom - top);
    },
    get contextElement() {
      return rangeRef.current?.startContainer.parentElement ?? undefined;
    },
  });
  // The dock has a textarea fallback while its rich editor loads.
  const enabledInput = useCallback(
    () =>
      composerRef?.current?.querySelector<HTMLElement>(
        '[role="textbox"][contenteditable="true"], textarea:not(:disabled)',
      ),
    [composerRef],
  );
  const cite = useCallback(() => {
    const input = enabledInput();
    if (!selected || !(input || onCard)) return;
    const selection = window.getSelection();
    const { startContainer, startOffset, endContainer, endOffset } = selected.range;
    // What is selected can go on around the text. A selection has the lines of the page, a range not.
    if (onCard) selection?.setBaseAndExtent(startContainer, startOffset, endContainer, endOffset);
    const text = (onCard && selection?.toString().trim()) || selected.text;
    selection?.removeAllRanges();
    setSelected(null);
    onCite(text);
    input?.focus();
  }, [enabledInput, onCard, onCite, selected]);

  useEffect(() => {
    let selecting = false;
    const readSelection = () => {
      if (selecting) return;
      const selection = window.getSelection();
      const range = selection?.rangeCount ? selection.getRangeAt(0).cloneRange() : null;
      const outcomeOf = (node?: Node) =>
        (node instanceof Element ? node : node?.parentElement)?.closest("[data-outcome-text]");
      const outcome = onCard
        ? (outcomeOf(range?.startContainer) ?? outcomeOf(range?.endContainer))
        : outcomeOf(range?.commonAncestorContainer);
      const isHere =
        range &&
        outcome &&
        timeline.contains(outcome) &&
        // One that starts in the side panel can go over the card.
        (onCard ? timeline.contains(selection?.anchorNode ?? null) : enabledInput());
      // A triple click on the last line, or a long drag, goes on to what stands around the text. The
      // person can still copy all of it.
      if (onCard && isHere) {
        if (!outcome.contains(range.startContainer)) range.setStart(outcome, 0);
        if (!outcome.contains(range.endContainer)) range.setEnd(outcome, outcome.childNodes.length);
      }
      const text = (onCard ? range : selection)?.toString().trim();
      setSelected(isHere && text ? { range, text } : null);
    };
    const onPointerDown = ({ pointerType, button, ctrlKey }: PointerEvent) => {
      // No release comes from a handle of the selection in Safari, and from a click for a menu.
      if (onCard && (pointerType !== "mouse" || button !== 0 || ctrlKey)) return;
      selecting = true;
      if (onCard) setSelected(null);
    };
    const onPointerEnd = () => {
      if (!selecting) return;
      selecting = false;
      readSelection();
    };
    timeline.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("pointerup", onPointerEnd);
    document.addEventListener("pointercancel", onPointerEnd);
    document.addEventListener("selectionchange", readSelection);
    return () => {
      timeline.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("pointerup", onPointerEnd);
      document.removeEventListener("pointercancel", onPointerEnd);
      document.removeEventListener("selectionchange", readSelection);
    };
  }, [timeline, enabledInput, onCard]);

  useEffect(() => {
    if (!selected) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key.toLowerCase() !== "c" ||
        event.defaultPrevented ||
        event.isComposing ||
        event.repeat
      )
        return;
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const target = event.target instanceof Element ? event.target : null;
      if (
        target?.closest(
          'input, textarea, select, [contenteditable], [role="combobox"], [role="listbox"], [role="menu"], [role="option"]',
        )
      )
        return;
      if (
        document.querySelector(
          '[role="dialog"][data-state="open"]:not([data-cite-selection]), [role="menu"], [role="listbox"], [data-inbox-filter][aria-expanded="true"]',
        )
      )
        return;
      event.preventDefault();
      cite();
    };
    window.addEventListener("keydown", onKeyDown, onCard);
    return () => window.removeEventListener("keydown", onKeyDown, onCard);
  }, [cite, onCard, selected]);

  return (
    <Popover open={selected !== null} onOpenChange={(open) => !open && setSelected(null)}>
      <PopoverAnchor virtualRef={anchor} />
      <PopoverContent
        aria-label="Outcome selection"
        data-cite-selection=""
        side="bottom"
        sideOffset={gap}
        hideWhenDetached
        className="w-auto p-1"
        onOpenAutoFocus={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => event.preventDefault()}
        {...(onCard && {
          "aria-modal": "false",
          collisionBoundary: timeline,
          // The selection grows under a finger.
          updatePositionStrategy: "always",
          onInteractOutside: (event) => event.preventDefault(),
          onEscapeKeyDown: () => window.getSelection()?.removeAllRanges(),
        })}
      >
        <Button
          variant="ghost"
          size="sm"
          className="pointer-coarse:min-h-11"
          aria-keyshortcuts="C"
          onMouseDown={(event) => event.preventDefault()}
          onClick={cite}
        >
          <Quote size={14} aria-hidden="true" />
          Cite
          <Kbd aria-hidden="true" className="hidden sm:inline-flex">
            C
          </Kbd>
        </Button>
      </PopoverContent>
    </Popover>
  );
}
