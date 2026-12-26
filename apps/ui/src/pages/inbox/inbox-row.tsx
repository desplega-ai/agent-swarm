/** One card as a row of the list: what it is about, its title and reason, its state and its time. */

import { ChevronRight, Undo2 } from "lucide-react";
import { useState } from "react";
import type { InboxItem } from "@/api/types";
import { MatchedTitle, shortAgo } from "@/components/sessions-v2/sidebar/session-row";
import {
  keepTreeFocus,
  NO_KEYBOARD_MOTION,
  TreeRow,
} from "@/components/sessions-v2/sidebar/tree-row";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import {
  endsSoon,
  hasTime,
  reasonOf,
  shelfOf,
  shortRef,
  sourceOf,
  stepOf,
  timeLabel,
} from "@/lib/inbox-names";
import { type Card, contentsOf, isStack, lineText, type Stack } from "@/lib/inbox-stacks";
import { cn, formatRelativeTime } from "@/lib/utils";
import { wordPattern } from "../../../../../src/utils/search-words";
import { ItemTile, StateMark, sourceLabel, stateOf } from "./inbox-source";
import { useInboxPlainText } from "./use-inbox-text";

/** "PR stalled: acme/shop#212. GitHub, open. Asked 14 hours ago.": the row in one name. */
function nameOf(item: InboxItem, title: string, ends: string | null, reason: string): string {
  const shelf = shelfOf(item);
  const place = [sourceLabel(sourceOf(item)), stateOf(item)?.label.toLowerCase()]
    .filter(Boolean)
    .join(", ");
  const ago = hasTime(item) && `${timeLabel(item)} ${formatRelativeTime(item.at)}`;
  const last = shelf === "queue" ? ago : shelf === "done" ? stepOf(item) : reason;
  return `${[title, place, ends ?? last].filter(Boolean).join(". ")}.`;
}

/** "PR stalled (7)" and its first things. A line of a stack starts with its number. */
function textOf(item: Card, stack: Stack | undefined, readable: (text: string | null) => string) {
  if (stack) {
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
  onPick,
  onFold,
  onBringBack,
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
  onPick: () => void;
  /** Shows the lines of this stack, or hides them. */
  onFold: () => void;
  /** Rejects when the server does not answer. */
  onBringBack: () => Promise<void>;
}) {
  const shelf = shelfOf(item);
  const [state, setState] = useState<"idle" | "sending" | "failed">("idle");
  const readable = useInboxPlainText();
  const hasFailed = state === "failed";
  const { title, reason: told } = textOf(item, stack, readable);
  // The search finds a thing in Done by its number too.
  const number = words.length > 0 && item.ended && item.main && shortRef(item.main);
  const reason = hasFailed
    ? "Not brought back. Try again."
    : [told, number, byRequest && "found in the request"].filter(Boolean).join(", ");
  const ends = endsSoon(item, Date.now());
  // In Later, its time is when it comes back, and in Done when it left.
  const at = item.ended?.at ?? item.at;
  const time = hasTime(item) && shelf !== "later" ? shortAgo(at, Date.now()) : null;
  // While the person types a search, Enter opens the row of the keys.
  const isGray = words.length > 0 ? cursor : current;
  // Small gray text is too pale on a gray row.
  const quiet = isGray
    ? "text-foreground"
    : "text-muted-foreground group-hover/row:text-foreground group-data-[kb=true]/tree:group-data-[cursor=true]/row:text-foreground";
  return (
    <TreeRow
      id={id}
      level={stack ? 1 : 0}
      guide={false}
      cursor={cursor}
      aria-selected={current}
      aria-expanded={isStack(item) ? unfolded : undefined}
      aria-label={nameOf(item, stack ? item.title : title, ends, reason)}
      onClick={onPick}
      className={cn(
        "mx-0 h-10 cursor-pointer gap-3 rounded-lg px-2.5 text-sm max-md:h-15",
        // Its text starts where the title of its stack starts.
        stack && "h-9 pl-11.5 max-md:h-12 max-md:pl-11",
        isGray && "bg-accent",
      )}
    >
      <span className="flex min-w-0 flex-1 items-center gap-3 max-md:items-start max-md:gap-2.5">
        {/* The name of the row says it. */}
        {stack ? null : (
          <span aria-hidden className="contents">
            <ItemTile item={item} />
          </span>
        )}
        {/* A phone has two lines. A long title of the queue takes both, and its reason does not show. */}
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
              shelf === "queue" ? "max-md:line-clamp-2 md:truncate" : "block truncate",
              current && "font-medium",
              reason && "md:max-w-3/5 md:shrink-0",
            )}
          >
            <MatchedTitle title={title} words={words} patternOf={wordPattern} />
          </span>
          <span
            role={hasFailed ? "alert" : undefined}
            className={cn(
              "block min-w-0 flex-1 truncate [&_mark]:text-foreground",
              hasFailed ? "text-status-error-strong" : quiet,
            )}
          >
            <MatchedTitle title={reason} words={words} patternOf={wordPattern} />
          </span>
        </span>
      </span>
      {shelf === "later" || (shelf === "done" && item.marks.length > 0) ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              size="icon-xs"
              variant="ghost"
              // The list is one stop for Tab. The open card has the same button.
              tabIndex={-1}
              aria-disabled={state === "sending"}
              aria-label={`Bring back: ${item.title}`}
              className={cn(
                "text-muted-foreground aria-disabled:opacity-50 max-md:size-11 max-md:[&_svg]:size-4!",
                // On a phone, the titles in Done need the room, and the open thing has the button.
                shelf === "done" && "max-md:hidden",
              )}
              onMouseDown={keepTreeFocus}
              onClick={(event) => {
                // The row under it opens its thing.
                event.stopPropagation();
                if (state === "sending") return;
                setState("sending");
                onBringBack().then(
                  () => setState("idle"),
                  () => setState("failed"),
                );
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
    </TreeRow>
  );
}
