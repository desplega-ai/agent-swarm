/**
 * Short lines at the bottom right: the newest act that waits, with Undo, and over it what else
 * happened last. A phone has them in its bar, and here only over the empty page.
 */

import { Undo2, X } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { Portal } from "radix-ui";
import { type ComponentProps, useLayoutEffect, useRef } from "react";
import type { InboxItem } from "@/api/types";
import { keepTreeFocus } from "@/components/sessions-v2/sidebar/tree-row";
import { KeyHint } from "@/components/shared/questions/keyboard";
import { TaskStatusIcon } from "@/components/shared/task-status-icon";
import { Button } from "@/components/ui/button";
import { useIsPhone } from "@/hooks/use-mobile";
import { cn } from "@/lib/utils";
import { type Receipt, WAIT_MS } from "./use-inbox-actions";

/** Answers at the lower edge, under a long stack. Of a list of questions, only its bar. */
const BAND = "[data-sticks]";
const GAP = 16;

/**
 * The lines go up when they would cover these answers. A scroll, a new card or one more line can
 * change that, so each frame looks, as long as there is a line.
 */
function useFreeAnswers(isOn: boolean) {
  const lines = useRef<HTMLOutputElement | null>(null);
  useLayoutEffect(() => {
    const element = lines.current;
    if (!isOn || !element?.offsetParent) return;
    const frame = element.offsetParent;
    let next = 0;
    const place = () => {
      next = requestAnimationFrame(place);
      // The one before can still be on its way out.
      const answers = [...document.querySelectorAll("[data-inbox-answer]")].at(-1);
      const sticks = answers?.matches(BAND) ? answers : answers?.querySelector(BAND);
      const band = sticks?.getBoundingClientRect();
      const { bottom } = frame.getBoundingClientRect();
      const covers = band && bottom - GAP - element.offsetHeight < band.bottom;
      element.style.bottom = covers ? `${Math.round(bottom - band.top) + GAP / 2}px` : "";
    };
    place();
    return () => cancelAnimationFrame(next);
  }, [isOn]);
  return lines;
}

interface LineActions {
  onClose: (receipt: Receipt) => void;
  onUndo: () => void;
  onShow: (item: InboxItem) => void;
}

/** What else happened has a line of its own: it must not take Undo away. */
export function shownOf(receipts: Receipt[]) {
  const acts = receipts.filter(({ waits }) => waits);
  const news = receipts.filter(({ waits }) => !waits).at(-1);
  return { news, act: acts.at(-1), more: acts.length - 1 };
}

export function Receipts({
  receipts,
  className,
  ...actions
}: LineActions & { receipts: Receipt[]; className?: string }) {
  const { news, act, more } = shownOf(receipts);
  return (
    <output
      ref={useFreeAnswers(receipts.length > 0)}
      className={cn(
        "pointer-events-none absolute right-4 bottom-4 z-20 flex flex-col gap-2 transition-[bottom] duration-200 max-md:inset-x-3 max-md:bottom-[calc(4.75rem+env(safe-area-inset-bottom))] md:w-96 motion-reduce:transition-none",
        className,
      )}
    >
      <AnimatePresence initial={false}>
        {[news, act].map((receipt) =>
          receipt ? (
            <Line key={receipt.waits ? "act" : "news"} receipt={receipt} more={more} {...actions} />
          ) : null,
        )}
      </AnimatePresence>
    </output>
  );
}

/**
 * The same lines over the open list: in the sheet on a phone, else where the page has them. They are
 * a part of the list, so a press on Undo does not close it, and the keys stay in it.
 */
export function ListReceipts({
  page,
  ...lines
}: ComponentProps<typeof Receipts> & {
  /** The part of the page that has them while the list is closed. */
  page: Element | null;
}) {
  const phone = useIsPhone();
  const all = (
    <span
      className="contents"
      onMouseDown={keepTreeFocus}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <Receipts {...lines} className="max-md:bottom-3" />
    </span>
  );
  if (phone || !page) return all;
  const { top, left, width, height } = page.getBoundingClientRect();
  return (
    <Portal.Root className="pointer-events-none fixed z-50" style={{ top, left, width, height }}>
      {all}
    </Portal.Root>
  );
}

export function Line({
  receipt,
  more = 0,
  inBar,
  onClose,
  onUndo,
  onShow,
}: LineActions & {
  receipt: Receipt;
  /** Acts that wait too. */
  more?: number;
  /** On a phone: next to the counter, or over the bar in its full width. */
  inBar?: "row" | "over";
}) {
  const { key, text, title, tone, waits, back, ended } = receipt;
  const small = inBar === "row";
  const reduced = useReducedMotion();
  const left = waits ? Math.max(0, waits.until - Date.now()) : 0;
  const shows = back?.[0] ?? ended;
  return (
    <motion.div
      initial={inBar ? false : { opacity: 0, y: reduced ? 0 : 8 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.18, ease: [0.2, 0, 0, 1] }}
      className={cn(
        "relative text-sm",
        inBar === "over" && "border-b",
        !inBar &&
          "pointer-events-auto overflow-hidden rounded-lg border border-foreground/15 bg-popover shadow-lg",
      )}
    >
      <div
        className={cn(
          "flex min-h-10 items-center gap-2 py-1 pr-2 pl-3",
          small && "h-11 gap-1 p-0 pl-1 text-xs",
        )}
      >
        {tone && !small ? (
          <TaskStatusIcon
            variant={tone === "done" ? "done" : "failed"}
            className="size-4 shrink-0"
          />
        ) : null}
        {/* What you did, and to which thing. One line each: a long answer covers no question. */}
        <span className="min-w-0 flex-1 text-pretty wrap-anywhere">
          <span className={cn("block font-medium", waits ? "truncate" : small && "line-clamp-2")}>
            {text}
          </span>{" "}
          <span className="flex gap-1.5 text-xs text-muted-foreground">
            {title ? <span className="truncate">{title}</span> : null}{" "}
            {/* Here, and not next to the text: that can end with a time. */}
            {waits && more > 0 ? <span className="shrink-0 tabular-nums">{more} more</span> : null}
          </span>
        </span>{" "}
        {waits ? (
          <Button
            size="xs"
            variant="ghost"
            aria-keyshortcuts="Z"
            className={cn("max-md:h-11 max-md:px-3 max-md:text-sm", small && "px-1.5!")}
            onClick={onUndo}
          >
            {small ? null : <Undo2 />} Undo {small ? null : <KeyHint>Z</KeyHint>}
          </Button>
        ) : null}
        {shows ? (
          <Button
            size="xs"
            variant="ghost"
            className="max-md:h-11 max-md:px-3 max-md:text-sm"
            onClick={() => {
              if (ended) onClose(receipt);
              onShow(shows);
            }}
          >
            Show
          </Button>
        ) : null}
        {back ? (
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label="Close"
            className="max-md:size-11"
            onClick={() => onClose(receipt)}
          >
            <X />
          </Button>
        ) : null}
      </div>
      {waits && !reduced ? (
        <motion.span
          key={key}
          aria-hidden
          className="absolute inset-x-0 bottom-0 h-0.5 origin-left bg-foreground/40"
          // The time that is left: it starts in the middle after Undo of a newer act.
          initial={{ scaleX: left / WAIT_MS }}
          animate={{ scaleX: 0 }}
          transition={{ duration: left / 1000, ease: "linear" }}
        />
      ) : null}
    </motion.div>
  );
}
