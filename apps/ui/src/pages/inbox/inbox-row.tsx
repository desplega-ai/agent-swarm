/** One item as a row of a list: what it is about, its title and reason, its state and its time. */

import type { InboxItem } from "@/api/types";
import { shortAgo } from "@/components/sessions-v2/sidebar/session-row";
import { endsSoon, hasTime, reasonOf, sourceOf, TIME_LABEL } from "@/lib/inbox-names";
import { cn, formatRelativeTime } from "@/lib/utils";
import { ItemTile, StateMark, sourceLabel, stateOf } from "./inbox-source";
import { useInboxPlainText } from "./use-inbox-text";

/** "PR stalled: acme/shop#212. GitHub, open. Asked 14 hours ago.": the row in one name. */
function nameOf(item: InboxItem, ends: string | null): string {
  const { title, lane, at } = item;
  const place = [sourceLabel(sourceOf(item)), stateOf(item)?.label.toLowerCase()]
    .filter(Boolean)
    .join(", ");
  const ago = hasTime(item) && `${TIME_LABEL[lane ?? "blocking"]} ${formatRelativeTime(at)}`;
  return `${[title, place, ends ?? ago].filter(Boolean).join(". ")}.`;
}

export function InboxRow({
  item,
  current,
  onPick,
}: {
  item: InboxItem;
  current: boolean;
  onPick: () => void;
}) {
  const reason = reasonOf(item, useInboxPlainText());
  const ends = endsSoon(item, Date.now());
  // Small gray text is too pale on a gray row.
  const quiet = current
    ? "text-foreground"
    : "text-muted-foreground group-hover/row:text-foreground";
  return (
    <button
      type="button"
      onClick={onPick}
      aria-label={nameOf(item, ends)}
      aria-current={current ? "true" : undefined}
      className={cn(
        "group/row flex h-10 w-full cursor-pointer items-center rounded-lg px-2.5 text-left text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/60 max-md:h-15",
        current && "bg-accent",
      )}
    >
      <span className="flex min-w-0 flex-1 items-center gap-3 max-md:items-start max-md:gap-2.5">
        <ItemTile item={item} />
        {/* A phone has two lines: a long title takes both, and its reason does not show. */}
        <span className="min-w-0 flex-1 max-md:max-h-10 max-md:overflow-hidden md:flex md:gap-3">
          {/* On a phone the title goes around it, and the reason has the full width. */}
          <span className="flex h-5 items-center gap-2 text-xs tabular-nums max-md:float-right max-md:pl-2 md:order-last md:shrink-0">
            <StateMark item={item} />
            <span
              className={cn("min-w-7 text-right md:min-w-18", ends ? "text-foreground" : quiet)}
            >
              {hasTime(item) ? (ends ?? shortAgo(item.at, Date.now())) : null}
            </span>
          </span>
          <span
            className={cn(
              "max-md:line-clamp-2 md:truncate",
              current && "font-medium",
              reason && "md:max-w-3/5 md:shrink-0",
            )}
          >
            {item.title}
          </span>
          <span className={cn("block min-w-0 flex-1 truncate", quiet)}>{reason}</span>
        </span>
      </span>
    </button>
  );
}
