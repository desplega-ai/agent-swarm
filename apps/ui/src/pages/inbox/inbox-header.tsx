/**
 * The header of the inbox: the filter, then Prev, the queue, and Next around the exact center. A
 * phone has its parts in the bar at the bottom, and in the list.
 */

import {
  ArrowLeft,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Eye,
  ListFilter,
  type LucideIcon,
  MessageCircleQuestion,
  PanelRight,
  Plus,
  TriangleAlert,
  Users,
} from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import type { InboxItem } from "@/api/types";
import { KeyHint } from "@/components/shared/questions/keyboard";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { shortName } from "@/lib/inbox-names";
import { type Card, isStack, linesOf, type Stack } from "@/lib/inbox-stacks";
import { cn } from "@/lib/utils";
import { ItemMark } from "./inbox-source";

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
    <header className="grid h-12 shrink-0 grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-1 border-b px-4">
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
  item: Card | undefined;
  side: "prev" | "next";
  onClick: () => void;
}) {
  if (!item) return null;
  const prev = side === "prev";
  const name = isStack(item) ? `${item.title} ${item.lines.length}` : shortName(item);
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

/** "5 of 46", with what the open item asks for. It opens the list. */
export function Counter({
  index,
  cards,
  plus,
  filter,
  icon,
  ...props
}: {
  index: number;
  cards: Card[];
  /** "+" when more things wait than the page has. */
  plus: string;
  /** The name of a filter that is on, when nothing else on the page says it. */
  filter?: string;
  icon: LucideIcon | undefined;
} & ComponentProps<typeof Button>) {
  const text = `${index + 1} of ${cards.length}${plus}`;
  const things = cards.flatMap(linesOf).length;
  const Icon = filter ? ListFilter : icon;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          size="sm"
          variant="ghost"
          aria-label={`${text}${filter ? `, ${filter}` : ""}, open the list`}
          aria-keyshortcuts="Q"
          className="max-md:h-11"
          {...props}
        >
          {Icon ? (
            <Icon aria-hidden className={filter ? "text-primary" : "text-muted-foreground"} />
          ) : null}
          <span className="tabular-nums">{text}</span>
          <ChevronDown />
        </Button>
      </TooltipTrigger>
      {things > cards.length ? (
        <TooltipContent>
          {`${things}${plus} things on ${cards.length}${plus} ${cards.length === 1 ? "card" : "cards"}`}
        </TooltipContent>
      ) : null}
    </Tooltip>
  );
}

/** On a phone, the way from one by one to the stack. The pill of the header is not there. */
export function BackToStack({ stack, onClick }: { stack: Stack; onClick: () => void }) {
  return (
    <Button
      size="icon-sm"
      variant="ghost"
      aria-label={`Back to ${stack.title} ${stack.lines.length}`}
      className="size-11"
      onClick={onClick}
    >
      <ArrowLeft />
    </Button>
  );
}

/** The way from a thing of another shelf to the item of the queue that was open before. */
export function BackToQueue({ count, onClick }: { count: string; onClick: () => void }) {
  return (
    <Button
      size="sm"
      variant="ghost"
      aria-keyshortcuts="Escape"
      className="max-md:h-11"
      onClick={onClick}
    >
      <ArrowLeft /> Back to {count === "0" ? "the inbox" : count} <KeyHint>Esc</KeyHint>
    </Button>
  );
}
