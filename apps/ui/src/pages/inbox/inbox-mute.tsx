/** Mute: the questions of one workflow go to one line at the end of the list, only for this person. */

import { BellOff, ChevronRight, Ellipsis } from "lucide-react";
import { useRef, useState } from "react";
import {
  keepTreeFocus,
  NO_KEYBOARD_MOTION,
  TreeRow,
} from "@/components/sessions-v2/sidebar/tree-row";
import { KeyHint } from "@/components/shared/questions/keyboard";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { endsSoon } from "@/lib/inbox-names";
import type { Stack } from "@/lib/inbox-stacks";
import { cn } from "@/lib/utils";
import { Check } from "./inbox-discard";
import { useInboxKeys } from "./use-inbox-keys";

/** The menu next to Later. */
export function MuteButton({
  name,
  onMute,
}: {
  /** Null for a person who does not see Workflows. */
  name: string | null;
  onMute: () => void;
}) {
  const button = useRef<HTMLButtonElement | null>(null);
  const [asks, setAsks] = useState(false);
  const mute = `Mute ${name ?? "this workflow"}`;
  useInboxKeys({ m: () => setAsks(true) });
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            ref={button}
            size="icon-sm"
            variant="ghost"
            aria-label="More"
            className="max-md:size-11"
          >
            <Ellipsis />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          className="max-w-[calc(100vw-1rem)]"
          // The dialog has the focus already.
          onCloseAutoFocus={(event) => asks && event.preventDefault()}
        >
          <DropdownMenuItem
            className="max-md:h-11"
            aria-keyshortcuts="M"
            onSelect={() => setAsks(true)}
          >
            <BellOff />
            <span className="truncate">{mute}</span>
            <KeyHint className="ml-auto">M</KeyHint>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <Check
        open={asks}
        onOpenChange={setAsks}
        title={`${mute}?`}
        yes={{ children: "Mute" }}
        onYes={onMute}
        onKeep={() => button.current?.focus({ preventScroll: true })}
      >
        Its questions go to one line at the end of your list. A question that nobody answers in time
        still ends, and its run stops.
      </Check>
    </>
  );
}

/** The line of a muted workflow. It unfolds like a stack, and it stays also without a question. */
export function MutedRow({
  item: { title, lines },
  id,
  cursor,
  unfolded,
  onFold,
  onUnmute,
}: {
  item: Stack;
  id: string;
  /** The keys are here. */
  cursor: boolean;
  unfolded: boolean;
  onFold: () => void;
  onUnmute: () => void;
}) {
  const [first] = lines;
  const ends = first && endsSoon(first, Date.now());
  const name = `Muted (${lines.length})`;
  const which = lines.length > 1 ? "the first one " : "";
  return (
    <TreeRow
      id={id}
      level={0}
      guide={false}
      cursor={cursor}
      aria-expanded={first ? unfolded : undefined}
      aria-label={`${name}. ${title}${ends ? `, ${which}${ends}` : ""}.`}
      onClick={onFold}
      className="mx-0 h-10 cursor-pointer gap-3 rounded-lg px-2.5 text-sm max-md:h-15 max-md:gap-2.5"
    >
      <span className="grid size-6 shrink-0 place-items-center text-muted-foreground">
        <BellOff aria-hidden className="size-3.5" />
      </span>
      <span className="min-w-0 flex-1 md:flex md:gap-3">
        <span className="block shrink-0">{name}</span>
        {/* Small gray text is too pale on a gray row. */}
        <span className="flex min-w-0 text-muted-foreground group-hover/row:text-foreground group-data-[kb=true]/tree:group-data-[cursor=true]/row:text-foreground">
          <span className="truncate">{title}</span>
          {ends ? (
            <span className="shrink-0">
              , <span className="max-md:hidden">{which}</span>
              {ends}
            </span>
          ) : null}
        </span>
      </span>
      {/* No other place has this button, so Tab stops at it. */}
      <Button
        size="xs"
        variant="ghost"
        aria-label={`Unmute ${title}`}
        className="max-md:h-11 max-md:px-3 max-md:text-sm"
        onMouseDown={keepTreeFocus}
        onClick={(event) => {
          event.stopPropagation();
          onUnmute();
        }}
      >
        Unmute
      </Button>
      <span
        aria-hidden
        className="grid w-6 shrink-0 place-items-center text-muted-foreground max-md:w-11"
      >
        {first ? (
          <ChevronRight
            className={cn(
              "size-3.5 transition-transform max-md:size-4 motion-reduce:transition-none",
              NO_KEYBOARD_MOTION,
              unfolded && "rotate-90",
            )}
          />
        ) : null}
      </span>
    </TreeRow>
  );
}
