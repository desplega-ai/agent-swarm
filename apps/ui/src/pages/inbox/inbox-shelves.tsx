/** The shelves under the queue: what works now, what you put away for later, and what closed. */

import { useQueryClient } from "@tanstack/react-query";
import { ChevronRight, Undo2 } from "lucide-react";
import { useState } from "react";
import { refreshInbox, useInbox } from "@/api/hooks/use-inbox";
import type { InboxItem, InboxResponse } from "@/api/types";
import { wakePhrase } from "@/components/sessions-v2/sidebar/snooze-times";
import { AnimatedReveal } from "@/components/shared/animated-reveal";
import { TaskStatusIcon } from "@/components/shared/task-status-icon";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { shortRef } from "@/lib/inbox-names";
import { formatRelative } from "@/lib/relative-time";
import { cn } from "@/lib/utils";
import { StateMark } from "./inbox-source";
import { markItems } from "./use-inbox-actions";
import { useInboxPlainText } from "./use-inbox-text";

const SHELVES = [
  { id: "working", label: "Working" },
  { id: "later", label: "Later" },
  { id: "closed", label: "Closed" },
] as const;

type ShelfId = (typeof SHELVES)[number]["id"];

export interface ShelvesProps {
  userId: string;
  counts: InboxResponse["counts"];
  /** An item is in the queue again. */
  onBack: (item: InboxItem) => void;
}

/** Under the queue: one line for each shelf that has something. */
export function Shelves({ counts, ...props }: ShelvesProps) {
  const [open, setOpen] = useState<ShelfId | null>(null);
  const shown = SHELVES.filter(({ id }) => counts[id] > 0);
  if (shown.length === 0) return null;
  return (
    <div className="border-t pt-1.5">
      {shown.map(({ id, label }) => (
        <div key={id}>
          <button
            type="button"
            aria-expanded={open === id}
            onClick={() => setOpen(open === id ? null : id)}
            className="hover-linger flex w-full cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60 max-md:min-h-11"
          >
            <ChevronRight
              aria-hidden
              className={cn(
                "size-3.5 transition-transform motion-reduce:transition-none",
                open === id && "rotate-90",
              )}
            />
            {label} <span className="tabular-nums">{counts[id]}</span>
          </button>
          <AnimatedReveal open={open === id}>
            <ShelfList shelf={id} {...props} />
          </AnimatedReveal>
        </div>
      ))}
    </div>
  );
}

/** At the bottom of the empty inbox: "4 working", "2 later". */
export function ShelfButtons({ counts, userId, onBack }: ShelvesProps) {
  const [open, setOpen] = useState<ShelfId | null>(null);
  return (
    <div className="flex justify-center gap-1 pb-4">
      {SHELVES.map(({ id, label }) =>
        counts[id] > 0 ? (
          <Popover key={id} open={open === id} onOpenChange={(next) => setOpen(next ? id : null)}>
            <PopoverTrigger asChild>
              <Button size="sm" variant="ghost" className="max-md:h-11">
                <span className="tabular-nums">{counts[id]}</span> {label.toLowerCase()}
              </Button>
            </PopoverTrigger>
            <PopoverContent
              side="top"
              collisionPadding={8}
              aria-label={label}
              className="max-h-96 w-96 max-w-[calc(100vw-1rem)] overflow-y-auto p-1"
            >
              <ShelfList
                shelf={id}
                userId={userId}
                onBack={(item) => {
                  setOpen(null);
                  onBack(item);
                }}
              />
            </PopoverContent>
          </Popover>
        ) : null,
      )}
    </div>
  );
}

function ShelfList({
  shelf,
  userId,
  onBack,
}: Pick<ShelvesProps, "userId" | "onBack"> & { shelf: ShelfId }) {
  const { data, isError, refetch } = useInbox(userId, shelf);
  if (!data && isError) {
    return (
      <div className="flex items-center gap-2 px-3 py-2 text-sm">
        <span className="flex-1">This list did not load.</span>
        <Button size="xs" variant="outline" className="max-md:h-11" onClick={() => void refetch()}>
          Try again
        </Button>
      </div>
    );
  }
  if (!data) {
    return (
      <div className="flex flex-col gap-2 px-3 py-2">
        <output className="sr-only">Loading</output>
        <Skeleton className="h-4 w-3/4" />
        <Skeleton className="h-3 w-1/2" />
      </div>
    );
  }
  if (data.items.length === 0) {
    return <p className="px-3 py-2 text-sm text-muted-foreground">Nothing here now.</p>;
  }
  return (
    <ul className="flex flex-col">
      {data.items.map((item) =>
        shelf === "working" ? (
          <WorkingRow key={item.id} item={item} />
        ) : (
          <AwayRow key={item.id} item={item} userId={userId} onBack={onBack} />
        ),
      )}
      {data.truncated ? (
        <li className="px-3 py-2 text-xs text-muted-foreground">
          These are the first {data.items.length}.
        </li>
      ) : null}
    </ul>
  );
}

function WorkingRow({ item }: { item: InboxItem }) {
  const readable = useInboxPlainText();
  return (
    <li className="flex items-center gap-2.5 px-3 py-2 text-sm">
      <TaskStatusIcon variant="active" className="size-3.5 shrink-0" />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate">{item.title}</span>
        <span className="truncate text-xs text-muted-foreground">
          {[item.agent?.name, readable(item.why)].filter(Boolean).join(": ") || "Starts soon"}
        </span>
      </span>
      <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
        {formatRelative(item.at)}
      </span>
    </li>
  );
}

/** "Back tomorrow at 09:00", or "Merged 2d ago: shop#482". */
function reasonOf({ snoozeUntil, closedReason, main, at }: InboxItem): string | null {
  if (snoozeUntil) return `Back ${wakePhrase(snoozeUntil, new Date())}`;
  if (!closedReason) return null;
  const when = formatRelative(at);
  const ref = main && shortRef(main);
  return `${closedReason === "merged" ? "Merged" : "Closed"} ${when}${ref ? `: ${ref}` : ""}`;
}

/** A thing in Later or Closed, with the way back to the queue. */
function AwayRow({
  item,
  userId,
  onBack,
}: {
  item: InboxItem;
  userId: string;
  onBack: (item: InboxItem) => void;
}) {
  const queryClient = useQueryClient();
  const [state, setState] = useState<"idle" | "sending" | "failed">("idle");
  const bringBack = async () => {
    setState("sending");
    try {
      await markItems(userId, [item], { status: "open" });
    } catch {
      setState("failed");
      return;
    }
    await refreshInbox(queryClient);
    onBack(item);
  };
  return (
    <li className="flex items-center gap-2.5 px-3 py-2 text-sm">
      {item.closedReason ? (
        <StateMark item={item} />
      ) : (
        <TaskStatusIcon variant="paused" className="size-3.5 shrink-0" />
      )}
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate">{item.title}</span>
        <span className="truncate text-xs text-muted-foreground">
          {state === "failed" ? (
            <span role="alert">Not brought back. Try again.</span>
          ) : (
            reasonOf(item)
          )}
        </span>
      </span>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={`Bring back: ${item.title}`}
            disabled={state === "sending"}
            className="hit-area text-muted-foreground max-md:size-11"
            onClick={() => void bringBack()}
          >
            <Undo2 />
          </Button>
        </TooltipTrigger>
        <TooltipContent>Bring back</TooltipContent>
      </Tooltip>
    </li>
  );
}
