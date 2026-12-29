/**
 * The bar at the bottom of a phone: the header of the inbox over the buttons of the open card. Both
 * rows keep their height and their place from card to card.
 */

import { motion, useIsPresent } from "motion/react";
import { type ComponentProps, createContext, type ReactNode, useContext, useState } from "react";
import { createPortal } from "react-dom";
import { useKeyboardViewport } from "@/hooks/use-keyboard-viewport";
import { useIsPhone } from "@/hooks/use-mobile";
import { cn } from "@/lib/utils";
import { Line, type Receipts, shownOf } from "./inbox-receipts";

/** The lower row of the bar, while there is one. */
const BarRow = createContext<{
  row: HTMLElement | null;
  setRow: (row: HTMLElement | null) => void;
}>({ row: null, setRow: () => {} });

/**
 * Full bleed: the inbox reaches the edges of the page. While a person writes an answer on a phone,
 * it fills what the keyboard leaves free: the bar stands on the keys, and the field over it.
 */
export function InboxFrame({ children }: { children: ReactNode }) {
  const phone = useIsPhone();
  const keyboard = useKeyboardViewport();
  const writes = phone && keyboard && document.activeElement?.closest("[data-inbox-card]");
  const [row, setRow] = useState<HTMLElement | null>(null);
  return (
    <BarRow.Provider value={{ row, setRow }}>
      <div
        style={writes ? keyboard : undefined}
        className={cn(
          "flex min-h-0 flex-1 flex-col",
          writes
            ? // `after:`: its fill goes on under the bar that iOS puts over the keys.
              "fixed inset-x-0 z-40 bg-background after:pointer-events-none after:absolute after:inset-x-0 after:top-full after:h-screen after:bg-background"
            : "-mx-4 -mb-4 md:-mx-6 md:-mb-6 md:border-t",
        )}
      >
        {children}
      </div>
    </BarRow.Provider>
  );
}

/** A card, or the words in its place. On its way out, it has no buttons in the bar any more. */
export function StagePart(props: ComponentProps<typeof motion.div>) {
  const bar = useContext(BarRow);
  const isPresent = useIsPresent();
  return (
    <BarRow.Provider value={isPresent ? bar : { ...bar, row: null }}>
      <motion.div {...props} />
    </BarRow.Provider>
  );
}

/** Buttons: a row where they are, and on a phone the lower row of the bar. */
export function InBar({
  className,
  sticks,
  children,
}: {
  className?: string;
  /** The row stays at the lower edge of the stage. */
  sticks?: boolean;
  children: ReactNode;
}) {
  const { row } = useContext(BarRow);
  if (!useIsPhone())
    return (
      <div data-sticks={sticks ? "" : undefined} className={className}>
        {children}
      </div>
    );
  return row ? createPortal(children, row) : null;
}

export function PhoneBar({
  counter,
  prev,
  next,
  lines,
}: {
  /** Opens the list, or goes back to the queue. */
  counter: ReactNode;
  prev?: ReactNode;
  next?: ReactNode;
  lines?: ComponentProps<typeof Receipts>;
}) {
  const { setRow } = useContext(BarRow);
  const { act, news } = shownOf(lines?.receipts ?? []);
  // The bar has room for what the person did. All else needs more words, or must not take Undo away.
  const own = act ?? (news?.tone === "done" ? news : undefined);
  const other = news === own ? undefined : news;
  return (
    <section
      aria-label="Actions"
      className="shrink-0 border-t bg-background pb-[env(safe-area-inset-bottom)]"
    >
      <output className="block">
        {lines && other ? <Line {...lines} receipt={other} inBar="over" /> : null}
      </output>
      <div className="flex h-11 items-center gap-1 px-2">
        {counter}
        <output className="min-w-0 flex-1">
          {lines && own ? <Line {...lines} receipt={own} inBar="row" /> : null}
        </output>
        {/* Without a card at one side, the other button stays under the thumb. */}
        <span className="size-11 shrink-0">{prev}</span>
        <span className="size-11 shrink-0">{next}</span>
      </div>
      <div
        ref={setRow}
        className="flex h-16 items-center gap-2 px-3 *:h-12 *:flex-1 *:text-[15px]"
      />
    </section>
  );
}
