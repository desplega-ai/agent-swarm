/**
 * Short lines at the bottom right: the newest act that waits, with Undo, and over it what else
 * happened last. On a phone they stand over the answer buttons.
 */

import { Undo2, X } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useLayoutEffect, useRef } from "react";
import type { InboxItem } from "@/api/types";
import { KeyHint } from "@/components/shared/questions/keyboard";
import { TaskStatusIcon } from "@/components/shared/task-status-icon";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { type Receipt, WAIT_MS } from "./use-inbox-actions";

/** Answers at the lower edge: under a long stack, and on a phone. */
const BAND = "[data-sticks], [data-inbox-stage] + *";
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
      const band = answers?.matches(BAND) ? answers.getBoundingClientRect() : null;
      const { bottom } = frame.getBoundingClientRect();
      const covers = band && bottom - GAP - element.offsetHeight < band.bottom;
      element.style.bottom = covers ? `${Math.round(bottom - band.top) + GAP / 2}px` : "";
    };
    place();
    return () => cancelAnimationFrame(next);
  }, [isOn]);
  return lines;
}

export function Receipts({
  receipts,
  onClose,
  onUndo,
  onShow,
}: {
  receipts: Receipt[];
  onClose: (receipt: Receipt) => void;
  onUndo: () => void;
  onShow: (item: InboxItem) => void;
}) {
  const acts = receipts.filter(({ waits }) => waits);
  // What else happened has a line of its own: it must not take Undo away.
  const shown = [receipts.filter(({ waits }) => !waits).at(-1), acts.at(-1)];
  return (
    <output
      ref={useFreeAnswers(receipts.length > 0)}
      className="pointer-events-none absolute right-4 bottom-4 z-20 flex flex-col gap-2 transition-[bottom] duration-200 max-md:inset-x-3 max-md:bottom-[calc(4.75rem+env(safe-area-inset-bottom))] md:w-96 motion-reduce:transition-none"
    >
      <AnimatePresence initial={false}>
        {shown.map((receipt) =>
          receipt ? (
            <Line
              key={receipt.waits ? "act" : "news"}
              receipt={receipt}
              more={receipt.waits ? acts.length - 1 : 0}
              onClose={() => onClose(receipt)}
              onUndo={onUndo}
              onShow={onShow}
            />
          ) : null,
        )}
      </AnimatePresence>
    </output>
  );
}

function Line({
  receipt: { key, text, title, tone, waits, back, ended },
  more,
  onClose,
  onUndo,
  onShow,
}: {
  receipt: Receipt;
  /** Acts that wait too. */
  more: number;
  onClose: () => void;
  onUndo: () => void;
  onShow: (item: InboxItem) => void;
}) {
  const reduced = useReducedMotion();
  const left = waits ? Math.max(0, waits.until - Date.now()) : 0;
  const shows = back?.[0] ?? ended;
  return (
    <motion.div
      initial={{ opacity: 0, y: reduced ? 0 : 8 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.18, ease: [0.2, 0, 0, 1] }}
      className="pointer-events-auto relative overflow-hidden rounded-lg border border-foreground/15 bg-popover text-sm shadow-lg"
    >
      <div className="flex min-h-10 items-center gap-2 py-1 pr-2 pl-3">
        {tone ? (
          <TaskStatusIcon
            variant={tone === "done" ? "done" : "failed"}
            className="size-4 shrink-0"
          />
        ) : null}
        {/* What you did, and to which thing. One line each: a long answer covers no question. */}
        <span className="min-w-0 flex-1 text-pretty wrap-anywhere">
          <span className={cn("block font-medium", waits && "truncate")}>{text}</span>{" "}
          <span className="block truncate text-xs text-muted-foreground empty:hidden">{title}</span>
        </span>{" "}
        {more > 0 ? (
          <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{more} more</span>
        ) : null}
        {waits ? (
          <Button
            size="xs"
            variant="ghost"
            aria-keyshortcuts="Z"
            className="max-md:h-11 max-md:px-3 max-md:text-sm"
            onClick={onUndo}
          >
            <Undo2 /> Undo <KeyHint>Z</KeyHint>
          </Button>
        ) : null}
        {shows ? (
          <Button
            size="xs"
            variant="ghost"
            className="max-md:h-11 max-md:px-3 max-md:text-sm"
            onClick={() => {
              if (ended) onClose();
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
            onClick={onClose}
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
