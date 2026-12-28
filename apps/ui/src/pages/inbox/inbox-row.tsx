/** One card as a row of the list: what it is about, its title and reason, its state and its time. */

import { ChevronRight, Undo2 } from "lucide-react";
import type { InboxItem } from "@/api/types";
import { MatchedTitle, shortAgo } from "@/components/sessions-v2/sidebar/session-row";
import { keepTreeFocus, NO_KEYBOARD_MOTION } from "@/components/sessions-v2/sidebar/tree-row";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { type ActName, comesBack } from "@/lib/inbox-acts";
import {
  askOf,
  endsSoon,
  hasTime,
  reasonOf,
  shelfOf,
  shortRef,
  sourceOf,
  stepOf,
  timeLabel,
} from "@/lib/inbox-names";
import { type Card, contentsOf, isMuted, isStack, lineText, type Stack } from "@/lib/inbox-stacks";
import type { CheckState } from "@/lib/json-render/table-selection";
import { cn, formatRelativeTime } from "@/lib/utils";
import { wordPattern } from "../../../../../src/utils/search-words";
import { MutedRow } from "./inbox-mute";
import { SelectBox, SwipeRow, type swipesOf } from "./inbox-select";
import { ItemTile, StateMark, sourceLabel, stateOf } from "./inbox-source";
import { useInboxPlainText } from "./use-inbox-text";

/** "PR stalled: acme/shop#212. GitHub, open. Asked 14 hours ago.": the row in one name. */
function nameOf(item: InboxItem, title: string, ends: string | null, reason: string): string {
  const shelf = shelfOf(item);
  const ask = askOf(item) && reason;
  const place = [sourceLabel(sourceOf(item)), stateOf(item)?.label.toLowerCase()]
    .filter(Boolean)
    .join(", ");
  const ago = hasTime(item) && `${timeLabel(item)} ${formatRelativeTime(item.at)}`;
  const last = shelf === "queue" ? ago : shelf === "done" ? stepOf(item) : reason;
  return `${[title, ask, place, ends ?? last].filter(Boolean).join(". ")}.`;
}

/**
 * "PR stalled (7)" and its first things. A line of a stack starts with its number: the title is over
 * it. The questions of a muted workflow can have different titles.
 */
function textOf(item: Card, stack: Stack | undefined, readable: (text: string | null) => string) {
  if (stack && !isMuted(stack)) {
    const { number, name, text } = lineText(item, stack, readable);
    return { title: [number, name].filter(Boolean).join(" "), reason: text };
  }
  if (!isStack(item)) return { title: item.title, reason: reasonOf(item, readable) };
  return { title: `${item.title} (${item.lines.length})`, reason: contentsOf(item, readable) };
}

export function InboxRow({
  item,
  stack,
  unfolded,
  aligns,
  id,
  current,
  cursor,
  words,
  byRequest,
  checked,
  selecting,
  swipes,
  error,
  onPick,
  onSelect,
  onHold,
  onAct,
  onFold,
  onUnmute,
}: {
  item: Card;
  /** The row is a line of this stack, under its row. */
  stack: Stack | undefined;
  /** The lines of this stack show. */
  unfolded: boolean;
  /** Other rows have a button at the end: the states and the times stay in one column. */
  aligns: boolean;
  /** The id of its element: the list keeps the focus, and points at it. */
  id: string;
  /** It is the open item. */
  current: boolean;
  /** The keys are here. */
  cursor: boolean;
  /** Words of the search, to mark. */
  words: readonly string[];
  /** The words are only in its request, which the row does not show. */
  byRequest: boolean;
  /** It is selected, or some of the things of a stack are. Null: it cannot be selected. */
  checked: CheckState | null;
  /** The person selects: a press does not open it. */
  selecting: boolean;
  /** Null: no finger, or nothing to do with it. */
  swipes: ReturnType<typeof swipesOf> | null;
  /** Why the last act did not work. */
  error: string | undefined;
  onPick: () => void;
  onSelect: (isRange?: boolean) => void;
  /** A finger stays on the row. */
  onHold: () => void;
  onAct: (name: ActName) => void;
  /** Shows the lines of this stack, or hides them. */
  onFold: () => void;
  onUnmute: () => void;
}) {
  const readable = useInboxPlainText();
  if (isMuted(item)) return <MutedRow {...{ item, id, cursor, unfolded, onFold, onUnmute }} />;
  const shelf = shelfOf(item);
  const { title, reason: told } = textOf(item, stack, readable);
  // The search finds a thing in Done by its number too.
  const number = words.length > 0 && item.ended && item.main && shortRef(item.main);
  const reason =
    error ?? [told, number, byRequest && "found in the request"].filter(Boolean).join(", ");
  const ends = endsSoon(item, Date.now());
  const asks = !stack && !error && askOf(item) !== null;
  // In Later, its time is when it comes back, and in Done when it left.
  const at = item.ended?.at ?? item.at;
  const time = hasTime(item) && shelf !== "later" ? shortAgo(at, Date.now()) : null;
  // While the person types a search, Enter opens the row of the keys.
  const isGray = checked === true || (words.length > 0 ? cursor : current);
  // Small gray text is too pale on a gray row.
  const quiet = isGray
    ? "text-foreground"
    : "text-muted-foreground group-hover/row:text-foreground group-data-[kb=true]/tree:group-data-[cursor=true]/row:text-foreground";
  return (
    <SwipeRow
      swipes={swipes}
      selecting={selecting}
      onAct={onAct}
      onHold={onHold}
      id={id}
      level={stack ? 1 : 0}
      guide={false}
      cursor={cursor}
      aria-selected={checked === null ? undefined : checked === true}
      aria-current={current || undefined}
      aria-expanded={isStack(item) ? unfolded : undefined}
      aria-label={nameOf(item, stack ? item.title : title, ends, reason)}
      onClick={({ shiftKey }) => (selecting || shiftKey ? onSelect(shiftKey) : onPick())}
      className={cn(
        "mx-0 h-10 cursor-pointer rounded-lg p-0 text-sm max-md:h-15",
        stack && "h-9 max-md:h-12",
        checked === true
          ? "bg-primary/10 hover:bg-primary/15 group-data-[kb=true]/tree:data-[cursor=true]:bg-primary/15"
          : isGray && "bg-accent",
      )}
    >
      <span
        className={cn(
          "flex min-w-0 flex-1 items-center gap-3 max-md:items-start max-md:gap-2.5",
          // Also with checkboxes, a line stands under its stack.
          stack && "pl-6",
        )}
      >
        <SelectBox state={checked} selecting={selecting} onToggle={onSelect}>
          {/* A line has the tile of its stack over it. */}
          {stack ? null : <ItemTile item={item} />}
        </SelectBox>
        {/* A phone has two lines. A long title of the queue takes both, and only what it asks for shows. */}
        <span className="min-w-0 flex-1 max-md:max-h-10 max-md:overflow-hidden md:flex md:gap-3">
          {/* On a phone the title goes around it, and the reason has the full width. */}
          <span className="flex h-5 items-center gap-2 text-xs tabular-nums max-md:float-right max-md:pl-2 md:order-last md:shrink-0">
            <StateMark item={item} />
            <span
              className={cn("min-w-7 text-right md:min-w-18", ends ? "text-foreground" : quiet)}
            >
              {ends ?? time}
            </span>
          </span>
          <span
            className={cn(
              shelf === "queue" && !error && !asks
                ? "max-md:line-clamp-2 md:truncate"
                : "block truncate",
              current && "font-medium",
              reason && "md:max-w-3/5 md:shrink-0",
            )}
          >
            <MatchedTitle title={title} words={words} patternOf={wordPattern} />
          </span>
          <span
            role={error ? "alert" : undefined}
            className={cn(
              "block min-w-0 flex-1 truncate [&_mark]:text-foreground",
              error ? "text-status-error-strong" : asks ? "font-medium text-foreground" : quiet,
            )}
          >
            <MatchedTitle title={reason} words={words} patternOf={wordPattern} />
          </span>
        </span>
      </span>
      {comesBack(item) ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              size="icon-xs"
              variant="ghost"
              // The list is one stop for Tab. The open card has the same button.
              tabIndex={-1}
              aria-label={`Bring back: ${item.title}`}
              className={cn(
                "text-muted-foreground max-md:size-11 max-md:[&_svg]:size-4!",
                // On a phone, the titles in Done need the room, and the open thing has the button.
                shelf === "done" && "max-md:hidden",
                selecting && "invisible",
              )}
              onMouseDown={keepTreeFocus}
              onClick={(event) => {
                // The row under it opens its thing.
                event.stopPropagation();
                onAct("back");
              }}
            >
              <Undo2 />
            </Button>
          </TooltipTrigger>
          <TooltipContent>Bring back</TooltipContent>
        </Tooltip>
      ) : isStack(item) ? (
        <Button
          size="icon-xs"
          variant="ghost"
          // The keys have Right and Left for it.
          tabIndex={-1}
          aria-label={`${unfolded ? "Hide" : "Show"} the things of ${item.title}`}
          className="text-muted-foreground max-md:size-11 max-md:[&_svg]:size-4!"
          onMouseDown={keepTreeFocus}
          onClick={(event) => {
            event.stopPropagation();
            onFold();
          }}
        >
          <ChevronRight
            className={cn(
              "transition-transform motion-reduce:transition-none",
              NO_KEYBOARD_MOTION,
              unfolded && "rotate-90",
            )}
          />
        </Button>
      ) : aligns ? (
        <span aria-hidden className="w-6 shrink-0 max-md:hidden" />
      ) : null}
    </SwipeRow>
  );
}
