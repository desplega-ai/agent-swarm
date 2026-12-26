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
import { plainText } from "@/lib/inbox-text";
import { formatRelative } from "@/lib/relative-time";
import { cn } from "@/lib/utils";
import { hasTime } from "./inbox-item";
import { Shelves, type ShelvesProps } from "./inbox-shelves";
import { SourceMark, SourceTile, sourceLabel } from "./inbox-source";
import { focusItemAfter } from "./use-inbox-focus";
import { useInboxPlainText } from "./use-inbox-text";

/** What an item asks for: the same names and icons in the filter, the list and the details. */
export const LANES: { id: NonNullable<InboxItem["lane"]>; label: string; icon: LucideIcon }[] = [
  { id: "blocking", label: "Waiting on you", icon: MessageCircleQuestion },
  { id: "problem", label: "Problems", icon: TriangleAlert },
  { id: "review", label: "To review", icon: Eye },
  { id: "outside", label: "From people", icon: Users },
];

/** The bar at the top. It keeps its height while the items load. */
export function InboxHeader({
  left,
  children,
  right,
}: {
  left?: ReactNode;
  children?: ReactNode;
  right?: ReactNode;
}) {
  return (
    <header className="grid h-12 shrink-0 grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-2 border-b px-2 md:px-4">
      <div className="flex min-w-0 items-center">{left}</div>
      <div className="flex min-w-0 items-center justify-center">{children}</div>
      <div className="flex min-w-0 items-center justify-end gap-1">{right}</div>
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

function Step({
  item,
  side,
  onClick,
}: {
  item: InboxItem | undefined;
  side: "prev" | "next";
  onClick: () => void;
}) {
  if (!item) return <span />;
  const prev = side === "prev";
  return (
    <Button
      size="sm"
      variant="ghost"
      aria-label={`${prev ? "Previous" : "Next"}: ${item.title}`}
      aria-keyshortcuts={prev ? "K" : "J"}
      onClick={onClick}
      className={cn(
        "min-w-0 max-w-full max-md:h-11 max-md:min-w-11",
        prev ? "justify-self-end" : "justify-self-start",
      )}
    >
      {prev ? (
        <>
          <ChevronLeft className="@4xl/bar:hidden" />
          <KeyHint className="@max-6xl/bar:hidden">K</KeyHint>
          <span className="text-muted-foreground @max-6xl/bar:hidden">Prev</span>
        </>
      ) : (
        <span className="text-muted-foreground @max-6xl/bar:hidden">Next</span>
      )}
      <span className="contents @max-4xl/bar:hidden">
        <SourceMark source={item.source} />
        <span className="max-w-24 truncate @6xl/bar:max-w-32 @7xl/bar:max-w-60">{item.title}</span>
      </span>
      {prev ? null : (
        <>
          <KeyHint className="@max-6xl/bar:hidden">J</KeyHint>
          <ChevronRight className="@4xl/bar:hidden" />
        </>
      )}
    </Button>
  );
}

/** The counter keeps the center: Prev and Next get equal columns. */
export function Stepper({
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
  return (
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-1">
      <Step item={items[index - 1]} side="prev" onClick={() => onSelect(index - 1)} />
      <Queue
        items={items}
        truncated={truncated}
        index={index}
        onSelect={onSelect}
        shelves={shelves}
      />
      <Step item={items[index + 1]} side="next" onClick={() => onSelect(index + 1)} />
    </div>
  );
}

/**
 * A row that opens a little under the pointer: the context, and who asks. Every row opens by the
 * same height. If not, the rows below the closing one would slide away from the pointer.
 */
function QueueRow({
  item,
  current,
  open,
  onOpen,
  onPick,
}: {
  item: InboxItem;
  current: boolean;
  open: boolean;
  onOpen: () => void;
  onPick: () => void;
}) {
  const source = sourceLabel(item.source);
  const readable = useInboxPlainText();
  // Small gray text is too pale on a gray row. On a phone, no row is gray.
  const small = cn("text-xs text-muted-foreground", (open || current) && "md:text-foreground");
  return (
    <button
      type="button"
      onClick={onPick}
      onMouseEnter={onOpen}
      // The popover focuses its first row when it opens: only the keyboard opens a row by focus.
      onFocus={(event) => event.currentTarget.matches(":focus-visible") && onOpen()}
      aria-current={current ? "true" : undefined}
      className={cn(
        "flex w-full cursor-pointer items-start gap-3 rounded-lg px-2.5 py-2 text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/60",
        open ? "md:bg-accent" : current && "bg-accent/50",
      )}
    >
      <SourceTile source={item.source} />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex h-6 items-center gap-3">
          <span className={cn("min-w-0 flex-1 truncate", current && "font-medium")}>
            {item.title}
          </span>
          {hasTime(item) ? (
            <span className={cn(small, "shrink-0 tabular-nums")}>{formatRelative(item.at)}</span>
          ) : null}
        </span>
        <span
          className={cn(
            "grid transition-[grid-template-rows,opacity] duration-150 ease-snappy motion-reduce:transition-none",
            open ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0",
          )}
        >
          <span className="flex flex-col gap-1 overflow-hidden">
            {/* A row without a reason keeps the same height. */}
            <span className="h-[1.375rem] truncate pt-0.5">{plainText(readable(item.why))}</span>
            <span className={cn(small, "truncate pb-0.5")}>
              {item.agent ? `${item.agent.name} in ${source}` : source}
            </span>
          </span>
        </span>
      </span>
    </button>
  );
}

function Queue({ items, truncated, index, onSelect, shelves }: Parameters<typeof Stepper>[0]) {
  const [open, setOpen] = useState(false);
  const [hovered, setHovered] = useState<string | null>(null);
  const wide = useMediaQuery("(min-width: 768px)");
  /** The person picked an item: the focus goes there, and not back to the counter. */
  const picked = useRef(false);
  const onOpenChange = (next: boolean) => {
    picked.current = false;
    setOpen(next);
    setHovered(null);
  };
  const pick = () => {
    onOpenChange(false);
    picked.current = true;
  };
  const onCloseAutoFocus = (event: Event) => picked.current && focusItemAfter(event);
  const count = `${index + 1} of ${items.length}${truncated ? "+" : ""}`;
  const trigger = (
    <Button
      size="sm"
      variant="ghost"
      aria-label={`${count}, open the list`}
      className="max-md:h-11"
    >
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
          <QueueRow
            key={item.id}
            item={item}
            current={item === items[index]}
            // A touch screen has no pointer to open a row: there each row is open.
            open={!wide || item.id === hovered}
            onOpen={() => setHovered(item.id)}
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
        className="max-h-[min(44rem,75dvh)] w-[44rem] max-w-[calc(100vw-1rem)] overflow-y-auto rounded-xl p-2 [scrollbar-gutter:auto]"
      >
        {lanes}
        {under}
      </PopoverContent>
    </Popover>
  );
}
