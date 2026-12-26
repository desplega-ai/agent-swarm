/** One item as a row of the list: what it is about, its title and reason, its state and its time. */

import { Undo2 } from "lucide-react";
import { useState } from "react";
import type { InboxItem } from "@/api/types";
import { MatchedTitle, shortAgo } from "@/components/sessions-v2/sidebar/session-row";
import { keepTreeFocus, TreeRow } from "@/components/sessions-v2/sidebar/tree-row";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { endsSoon, hasTime, reasonOf, shelfOf, sourceOf, timeLabel } from "@/lib/inbox-names";
import { cn, formatRelativeTime } from "@/lib/utils";
import { wordPattern } from "../../../../../src/utils/search-words";
import { ItemTile, StateMark, sourceLabel, stateOf } from "./inbox-source";
import { useInboxPlainText } from "./use-inbox-text";

/** "PR stalled: acme/shop#212. GitHub, open. Asked 14 hours ago.": the row in one name. */
function nameOf(item: InboxItem, ends: string | null, reason: string): string {
  const { title, at } = item;
  const shelf = shelfOf(item);
  const place = [sourceLabel(sourceOf(item)), stateOf(item)?.label.toLowerCase()]
    .filter(Boolean)
    .join(", ");
  const ago = hasTime(item) && `${timeLabel(item)} ${formatRelativeTime(at)}`;
  const last = shelf === "queue" || shelf === "closed" ? ago : reason;
  return `${[title, place, ends ?? last].filter(Boolean).join(". ")}.`;
}

export function InboxRow({
  item,
  id,
  current,
  cursor,
  words,
  onPick,
  onBringBack,
}: {
  item: InboxItem;
  /** The id of its element: the list keeps the focus, and points at it. */
  id: string;
  /** It is the open item. */
  current: boolean;
  /** The keys are here. */
  cursor: boolean;
  /** Words of the search, to mark. */
  words: readonly string[];
  onPick: () => void;
  /** Rejects when the server does not answer. */
  onBringBack: () => Promise<void>;
}) {
  const shelf = shelfOf(item);
  const [state, setState] = useState<"idle" | "sending" | "failed">("idle");
  const readable = useInboxPlainText();
  const hasFailed = state === "failed";
  const reason = hasFailed ? "Not brought back. Try again." : reasonOf(item, readable);
  const ends = endsSoon(item, Date.now());
  // In Later, its time is when it comes back.
  const time = hasTime(item) && shelf !== "later" ? shortAgo(item.at, Date.now()) : null;
  // While the person types a search, Enter opens the row of the keys.
  const isGray = words.length > 0 ? cursor : current;
  // Small gray text is too pale on a gray row.
  const quiet = isGray
    ? "text-foreground"
    : "text-muted-foreground group-hover/row:text-foreground group-data-[kb=true]/tree:group-data-[cursor=true]/row:text-foreground";
  return (
    <TreeRow
      id={id}
      level={0}
      guide={false}
      cursor={cursor}
      aria-selected={current}
      aria-label={nameOf(item, ends, reason)}
      onClick={onPick}
      className={cn(
        "mx-0 h-10 cursor-pointer gap-3 rounded-lg px-2.5 text-sm max-md:h-15",
        isGray && "bg-accent",
      )}
    >
      <span className="flex min-w-0 flex-1 items-center gap-3 max-md:items-start max-md:gap-2.5">
        {/* The name of the row says it. */}
        <span aria-hidden className="contents">
          <ItemTile item={item} />
        </span>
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
            <MatchedTitle title={item.title} words={words} patternOf={wordPattern} />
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
      {shelf === "later" || shelf === "closed" ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              size="icon-xs"
              variant="ghost"
              // The list is one stop for Tab. The open card has the same button.
              tabIndex={-1}
              aria-disabled={state === "sending"}
              aria-label={`Bring back: ${item.title}`}
              className="text-muted-foreground aria-disabled:opacity-50 max-md:size-11 max-md:[&_svg]:size-4!"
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
      ) : words.length > 0 ? (
        // The search mixes the shelves: the states and the times stay in one column.
        <span aria-hidden className="w-6 shrink-0 max-md:hidden" />
      ) : null}
    </TreeRow>
  );
}
