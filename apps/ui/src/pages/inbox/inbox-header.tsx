/** The header of the inbox: the filter, then Prev, the queue, and Next around the exact center. */

import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Eye,
  type LucideIcon,
  MessageCircleQuestion,
  PanelRight,
  Plus,
  TriangleAlert,
  Users,
} from "lucide-react";
import { type ReactNode, useRef, useState } from "react";
import type { InboxItem } from "@/api/types";
import { KeyHint } from "@/components/shared/questions/keyboard";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useMediaQuery } from "@/hooks/use-media-query";
import { shortName } from "@/lib/inbox-names";
import { cn } from "@/lib/utils";
import { InboxRow } from "./inbox-row";
import { Shelves, type ShelvesProps } from "./inbox-shelves";
import { ItemMark } from "./inbox-source";
import { focusItemAfter } from "./use-inbox-focus";

/** What an item asks for: the same names and icons in the filter, the list and the details. */
export const LANES: { id: NonNullable<InboxItem["lane"]>; label: string; icon: LucideIcon }[] = [
  { id: "blocking", label: "Waiting on you", icon: MessageCircleQuestion },
  { id: "problem", label: "Problems", icon: TriangleAlert },
  { id: "review", label: "To review", icon: Eye },
  { id: "outside", label: "From people", icon: Users },
];

/**
 * The bar at the top. It keeps its height while the items load. The counter has the exact center,
 * and Prev and Next have all the room next to it.
 */
export function InboxHeader({
  left,
  prev,
  children,
  next,
  right,
}: Partial<Record<"left" | "prev" | "children" | "next" | "right", ReactNode>>) {
  return (
    <header className="grid h-12 shrink-0 grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-1 border-b px-2 md:px-4">
      <div className="flex min-w-0 items-center gap-2">
        {left}
        {prev}
      </div>
      {children}
      <div className="flex min-w-0 items-center gap-2">
        {next}
        <div className="ml-auto flex shrink-0 items-center gap-1">{right}</div>
      </div>
    </header>
  );
}

export function NewTaskButton({ onClick }: { onClick: () => void }) {
  return (
    <Button
      size="sm"
      variant="ghost"
      aria-label="New task"
      aria-keyshortcuts="N C"
      className="max-md:h-11 max-md:min-w-11"
      onClick={onClick}
    >
      <Plus /> <span className="max-md:hidden">New task</span> <KeyHint>N</KeyHint>
    </Button>
  );
}

export function DetailsButton({ open, onClick }: { open: boolean; onClick: () => void }) {
  const label = open ? "Hide details" : "Show details";
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          size="icon-sm"
          variant={open ? "secondary" : "ghost"}
          aria-label="Details"
          aria-pressed={open}
          aria-keyshortcuts="D"
          className="max-lg:hidden"
          onClick={onClick}
        >
          <PanelRight />
        </Button>
      </TooltipTrigger>
      <TooltipContent className="flex items-center gap-1.5">
        {label} <KeyHint tone="inverted">D</KeyHint>
      </TooltipContent>
    </Tooltip>
  );
}

export function Step({
  item,
  side,
  onClick,
}: {
  item: InboxItem | undefined;
  side: "prev" | "next";
  onClick: () => void;
}) {
  if (!item) return null;
  const prev = side === "prev";
  const name = shortName(item);
  return (
    <Button
      size="sm"
      variant="ghost"
      aria-label={`${prev ? "Previous" : "Next"}: ${name}`}
      aria-keyshortcuts={prev ? "K" : "J"}
      onClick={onClick}
      className={cn("min-w-0 shrink max-md:h-11 max-md:min-w-11", prev && "ml-auto")}
    >
      {prev ? (
        <>
          <ChevronLeft className="@4xl/bar:hidden" />
          <KeyHint className="@max-6xl/bar:hidden!">K</KeyHint>
          <span className="text-muted-foreground @max-6xl/bar:hidden">Prev</span>
        </>
      ) : (
        <span className="text-muted-foreground @max-6xl/bar:hidden">Next</span>
      )}
      <span className="contents @max-4xl/bar:hidden">
        <ItemMark item={item} />
        <span className="min-w-0 truncate">{name}</span>
      </span>
      {prev ? null : (
        <>
          <KeyHint className="@max-6xl/bar:hidden!">J</KeyHint>
          <ChevronRight className="@4xl/bar:hidden" />
        </>
      )}
    </Button>
  );
}

/** The counter. It opens the list of all that waits, and starts with what the open item asks for. */
export function Queue({
  items,
  truncated,
  index,
  onSelect,
  shelves,
}: {
  items: InboxItem[];
  /** More things wait than the list has. */
  truncated: boolean;
  index: number;
  onSelect: (index: number) => void;
  shelves: ShelvesProps;
}) {
  const [open, setOpen] = useState(false);
  const wide = useMediaQuery("(min-width: 768px)");
  /** The person picked an item: the focus goes there, and not back to the counter. */
  const picked = useRef(false);
  const onOpenChange = (next: boolean) => {
    picked.current = false;
    setOpen(next);
  };
  const pick = () => {
    onOpenChange(false);
    picked.current = true;
  };
  const onCloseAutoFocus = (event: Event) => picked.current && focusItemAfter(event);
  const count = `${index + 1} of ${items.length}${truncated ? "+" : ""}`;
  const Lane = LANES.find(({ id }) => id === items[index]?.lane)?.icon;
  const trigger = (
    <Button
      size="sm"
      variant="ghost"
      aria-label={`${count}, open the list`}
      className="max-md:h-11"
    >
      {Lane ? <Lane aria-hidden className="text-muted-foreground" /> : null}
      <span className="tabular-nums">{count}</span>
      <ChevronDown />
    </Button>
  );
  const lanes = LANES.map(({ id, label, icon: Icon }) => {
    const rows = items.filter((item) => item.lane === id);
    if (rows.length === 0) return null;
    return (
      <section key={id} aria-label={label} className="pb-2">
        <h3 className="flex items-center gap-1.5 px-2.5 py-1.5 text-xs text-muted-foreground">
          <Icon aria-hidden className="size-3.5" />
          {label} <span className="tabular-nums">{rows.length}</span>
        </h3>
        {rows.map((item) => (
          <InboxRow
            key={item.id}
            item={item}
            current={item === items[index]}
            onPick={() => {
              onSelect(items.indexOf(item));
              pick();
            }}
          />
        ))}
      </section>
    );
  });
  const under = (
    <Shelves
      {...shelves}
      onBack={(item) => {
        pick();
        shelves.onBack(item);
      }}
    />
  );
  if (!wide) {
    return (
      <Sheet open={open} onOpenChange={onOpenChange}>
        <SheetTrigger asChild>{trigger}</SheetTrigger>
        <SheetContent
          side="bottom"
          showCloseButton={false}
          aria-describedby={undefined}
          onCloseAutoFocus={onCloseAutoFocus}
          className="max-h-[75dvh] gap-0 overflow-y-auto rounded-t-xl p-2"
        >
          <SheetTitle className="sr-only">What waits for you</SheetTitle>
          {lanes}
          {under}
        </SheetContent>
      </Sheet>
    );
  }
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent
        align="center"
        aria-label="What waits for you"
        onCloseAutoFocus={onCloseAutoFocus}
        className="max-h-[min(50rem,calc(100dvh-8rem))] w-[52rem] max-w-[calc(100vw-1rem)] overflow-y-auto rounded-xl p-2 [scrollbar-gutter:auto]"
      >
        {lanes}
        {under}
      </PopoverContent>
    </Popover>
  );
}
