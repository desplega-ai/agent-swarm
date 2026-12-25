/**
 * Short lines at the bottom right that say what happened. The last answer has Undo for 5 seconds.
 * On a phone they stand over the answer buttons.
 */

import { Undo2 } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useEffect } from "react";
import type { InboxItem } from "@/api/types";
import { KeyHint } from "@/components/shared/questions/keyboard";
import { TaskStatusIcon } from "@/components/shared/task-status-icon";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { Receipt } from "./use-inbox-actions";

const RECEIPT_MS = 5_000;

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
  return (
    <output className="pointer-events-none absolute right-4 bottom-4 z-20 flex flex-col gap-2 max-md:inset-x-3 max-md:bottom-[calc(4.75rem+env(safe-area-inset-bottom))] md:w-96">
      <AnimatePresence initial={false}>
        {receipts.map((receipt) => (
          <Line
            key={receipt.key}
            receipt={receipt}
            onClose={() => onClose(receipt)}
            onUndo={onUndo}
            onShow={onShow}
          />
        ))}
      </AnimatePresence>
    </output>
  );
}

function Line({
  receipt: { text, tone, waits, back },
  onClose,
  onUndo,
  onShow,
}: {
  receipt: Receipt;
  onClose: () => void;
  onUndo: () => void;
  onShow: (item: InboxItem) => void;
}) {
  const reduced = useReducedMotion();
  const title = (waits?.item ?? back)?.title;
  // biome-ignore lint/correctness/useExhaustiveDependencies: a line closes 5 seconds after it came, whatever renders in between
  useEffect(() => {
    const timer = setTimeout(onClose, RECEIPT_MS);
    return () => clearTimeout(timer);
  }, []);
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
          <span className={cn("block font-medium", title && "truncate")}>{text}</span>{" "}
          <span className="block truncate text-xs text-muted-foreground empty:hidden">{title}</span>
        </span>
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
        {back ? (
          <Button
            size="xs"
            variant="ghost"
            className="max-md:h-11 max-md:px-3 max-md:text-sm"
            onClick={() => onShow(back)}
          >
            Show
          </Button>
        ) : null}
      </div>
      {waits && !reduced ? (
        <motion.span
          aria-hidden
          className="absolute inset-x-0 bottom-0 h-0.5 origin-left bg-foreground/40"
          initial={{ scaleX: 1 }}
          animate={{ scaleX: 0 }}
          transition={{ duration: RECEIPT_MS / 1000, ease: "linear" }}
        />
      ) : null}
    </motion.div>
  );
}
