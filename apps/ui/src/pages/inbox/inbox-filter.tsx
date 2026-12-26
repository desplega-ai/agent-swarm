/**
 * A pill with the current filter that grows into the whole list under the pointer. Next to it, when
 * there is room, stands the filter you had before, so a switch between two is one click.
 */

import { ArrowLeft, Inbox as InboxIcon } from "lucide-react";
import { motion, useReducedMotion } from "motion/react";
import {
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useIsPhone } from "@/hooks/use-mobile";
import { useStableHandler } from "@/hooks/use-stable-handler";
import { isTypingTarget } from "@/lib/approval-shortcuts";
import { sourceOf } from "@/lib/inbox-names";
import { type Card, isStack, isStackId, type Stack, stackIdOf } from "@/lib/inbox-stacks";
import { cn } from "@/lib/utils";
import { LANES } from "./inbox-header";
import { SourceMark, sourceLabel } from "./inbox-source";
import { useTakesFocus } from "./use-inbox-focus";
import { useInboxKeys } from "./use-inbox-keys";

/** A lane, a source, `all`, or a stack: then its things show one by one. */
export type Filter = string;
export const ALL: Filter = "all";

const laneOf = (filter: Filter) => LANES.find(({ id }) => id === filter);

export const matches = (item: Card, filter: Filter) =>
  filter === ALL ||
  item.lane === filter ||
  sourceOf(item) === filter ||
  (!isStack(item) && stackIdOf(item) === filter);

export const labelOf = (filter: Filter) =>
  filter === ALL ? "All" : (laneOf(filter)?.label ?? sourceLabel(filter));

interface Option {
  id: Filter;
  label: string;
  icon: ReactNode;
  count: number;
}

function optionsOf(items: Card[], stack: Stack | undefined, inUse: Filter[]): Option[] {
  const option = (id: Filter, icon: ReactNode): Option => ({
    id,
    label: labelOf(id),
    icon,
    count: items.filter((item) => matches(item, id)).length,
  });
  // A source without items stays while it is in use: you just answered its last item.
  const kept = inUse.filter((id) => id !== ALL && !laneOf(id) && !isStackId(id));
  const sources = new Set([...items.map(sourceOf), ...kept]);
  const back = <ArrowLeft className="size-4" aria-hidden />;
  return [
    ...(stack ? [{ id: stack.id, label: stack.title, icon: back, count: stack.lines.length }] : []),
    option(ALL, <InboxIcon className="size-4" aria-hidden />),
    ...LANES.map(({ id, icon: Icon }) => option(id, <Icon className="size-4" aria-hidden />)),
    ...[...sources]
      .map((id) => option(id, <SourceMark source={id} className="size-4" />))
      .sort((a, b) => b.count - a.count),
  ];
}

const PAD = 4;
const WIDTH = 216;
/** The space of the line between what an item asks for and where it comes from. */
const GAP = 9;

export function InboxFilter({
  items,
  stack,
  truncated,
  filter,
  previous,
  onFilter,
}: {
  /** The whole queue. */
  items: Card[];
  /** The filter shows its things, one by one. */
  stack: Stack | undefined;
  /** More things wait than the queue has. */
  truncated: boolean;
  filter: Filter;
  previous: Filter;
  onFilter: (filter: Filter) => void;
}) {
  const [open, setOpen] = useState(false);
  const calm = useReducedMotion();
  const rowHeight = useIsPhone() ? 44 : 32;
  const root = useRef<HTMLFieldSetElement | null>(null);
  /** Not there while a link names a stack that did not load yet. */
  const [pill, setPill] = useState<HTMLSpanElement | null>(null);
  const button = useRef<HTMLButtonElement | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const [pillWidth, setPillWidth] = useState(0);

  const options = optionsOf(items, stack, [filter, previous]);
  const current = options.find(({ id }) => id === filter);
  const before = options.find(({ id, count }) => id === previous && id !== filter && count > 0);
  // The current one stays under the pointer, and the rest opens below it.
  const rows = options.filter((option) => option !== current);
  const split = rows.findIndex(({ id }) => id !== ALL && !laneOf(id));

  useLayoutEffect(() => {
    if (!pill) return;
    const measure = () => setPillWidth(pill.offsetWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(pill);
    return () => observer.disconnect();
  }, [pill]);
  useEffect(() => {
    if (!open) return;
    // A finger does not move the focus: a touch elsewhere closes the list too.
    const onDown = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [open]);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  useEffect(() => {
    // The rows of a closed list can not hold the focus.
    if (!open && root.current?.querySelector("[data-filter-row]:focus"))
      button.current?.focus({ preventScroll: true });
  }, [open]);

  /** Moves the focus to the next row, or to the next one that starts with `letter`. */
  const move = useStableHandler((by: 1 | -1, letter: string) => {
    const all = [...(root.current?.querySelectorAll<HTMLElement>("[data-filter-row]") ?? [])];
    const at = all.indexOf(document.activeElement as HTMLElement);
    const rows = all.map((_, step) => all.at((at + by * (step + 1)) % all.length));
    rows.find((row) => row?.dataset.filterRow?.toLowerCase().startsWith(letter))?.focus();
  });
  useEffect(() => {
    if (!open) return;
    // The open list takes letters, numbers, Backspace and Cmd+Enter. The item behind it does not
    // hear them.
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (isTypingTarget(event.target)) return;
      const hasModifier = event.metaKey || event.ctrlKey || event.altKey;
      const takes = hasModifier
        ? event.key === "Enter"
        : /^([\p{L}\d]|Backspace)$/u.test(event.key);
      if (!takes) return;
      event.preventDefault();
      if (event.key.length === 1) move(1, event.key.toLowerCase());
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, move]);

  const later = (next: boolean, delay: number) => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setOpen(next), delay);
  };
  const close = () => {
    window.clearTimeout(timer.current);
    setOpen(false);
  };
  const pick = (id: Filter) => {
    close();
    onFilter(id);
  };
  useInboxKeys({
    f: () => {
      button.current?.focus();
      setOpen(true);
    },
  });
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape" && open) {
      event.preventDefault();
      close();
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    setOpen(true);
    move(event.key === "ArrowDown" ? 1 : -1, "");
  };
  const plus = truncated ? "+" : "";
  const content = ({ label, icon, count }: Option) => (
    <>
      {icon}
      <span className={cn("max-w-32 shrink-0 truncate", !open && "@max-2xl/bar:sr-only")}>
        {label}
      </span>
      <span className="tabular-nums">
        {count}
        {plus}
      </span>
    </>
  );
  if (!current) return null;

  return (
    <fieldset
      ref={root}
      aria-label="Filter"
      onKeyDown={onKeyDown}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
      className="flex shrink-0 items-center gap-1 text-sm"
    >
      {/* On a phone, a tap beside the open filter only closes it, and opens no row of the list. */}
      {open ? <span aria-hidden className="fixed inset-0 z-20 md:hidden" onClick={close} /> : null}
      <span className="relative h-8 shrink-0 max-md:h-11">
        {/* Keeps the place of the pill, and gives its width. */}
        <span
          ref={setPill}
          aria-hidden
          className="invisible flex h-full items-center gap-2 px-2.5 whitespace-nowrap"
        >
          {current.icon}
          <span className="max-w-32 shrink-0 truncate @max-2xl/bar:hidden">{current.label}</span>
          <span className="tabular-nums">
            {current.count}
            {plus}
          </span>
        </span>
        <motion.div
          // A new element after the first measure: it starts with its width, and does not grow to it.
          key={pillWidth > 0 ? "measured" : "new"}
          onPointerEnter={(event) => event.pointerType === "mouse" && later(true, 70)}
          onPointerLeave={(event) => event.pointerType === "mouse" && later(false, 160)}
          initial={false}
          animate={
            open
              ? {
                  width: WIDTH,
                  height: (rows.length + 1) * rowHeight + (split > 0 ? GAP : 0) + PAD * 2,
                  x: -PAD,
                  y: -PAD,
                }
              : { width: pillWidth, height: rowHeight, x: 0, y: 0 }
          }
          transition={
            calm ? { duration: 0 } : { type: "spring", stiffness: 560, damping: 42, mass: 0.8 }
          }
          className={cn(
            "absolute top-0 left-0 z-30 isolate overflow-hidden rounded-lg transition-[background-color,box-shadow] duration-200",
            open ? "bg-popover shadow-lg ring-1 ring-border" : "md:bg-accent",
            // It must end inside the sheet of the list.
            open && "max-md:max-h-[calc(92dvh-8rem)] max-md:overflow-y-auto",
          )}
        >
          {/* On a phone the pill looks smaller than what a finger can hit. */}
          <span
            aria-hidden
            className={cn(
              "absolute inset-x-0 inset-y-1.5 -z-10 rounded-lg bg-accent transition-opacity md:hidden",
              open && "opacity-0",
            )}
          />
          <motion.div
            initial={false}
            animate={{ padding: open ? PAD : 0 }}
            transition={{ duration: calm ? 0 : 0.18, ease: [0.2, 0, 0, 1] }}
          >
            <button
              ref={button}
              type="button"
              data-filter-row={current.label}
              data-inbox-filter
              aria-expanded={open}
              aria-keyshortcuts="F"
              aria-label={stack && `Back to ${stack.title} ${stack.lines.length}`}
              onClick={() => {
                if (stack) return pick(previous);
                window.clearTimeout(timer.current);
                setOpen(!open);
              }}
              className={cn(
                "flex w-full cursor-pointer items-center gap-2 rounded-md px-2.5 text-left whitespace-nowrap outline-none focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-inset",
                open && "bg-accent font-medium [&>span:last-child]:ml-auto",
              )}
              style={{ height: rowHeight }}
            >
              {content(current)}
            </button>
            {rows.map((option, index) => (
              <motion.button
                key={option.id}
                type="button"
                data-filter-row={option.label}
                tabIndex={open ? 0 : -1}
                aria-hidden={!open}
                onClick={() => pick(option.id)}
                initial={false}
                animate={open ? { opacity: 1, y: 0 } : { opacity: 0, y: calm ? 0 : -6 }}
                transition={{
                  duration: calm ? 0 : open ? 0.16 : 0.08,
                  delay: open && !calm ? 0.03 + index * 0.012 : 0,
                }}
                className={cn(
                  "flex w-full items-center gap-2 rounded-md px-2.5 text-left whitespace-nowrap outline-none hover:bg-accent/70 focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-inset [&>span:last-child]:ml-auto",
                  // Small gray text is too pale on gray.
                  "[&>span:last-child]:text-muted-foreground hover:[&>span:last-child]:text-foreground",
                  open ? "cursor-pointer" : "pointer-events-none",
                  index === split &&
                    split > 0 &&
                    "relative mt-[9px] before:absolute before:inset-x-0 before:-top-[5px] before:h-px before:bg-border",
                )}
                style={{ height: rowHeight }}
              >
                {content(option)}
              </motion.button>
            ))}
          </motion.div>
        </motion.div>
      </span>
      {before ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <motion.button
              key={before.id}
              type="button"
              initial={calm ? false : { opacity: 0, x: -8 }}
              animate={{ opacity: 1, x: 0 }}
              transition={{ duration: 0.18, ease: [0.2, 0, 0, 1] }}
              aria-label={`Previous filter: ${before.label}, ${before.count}${plus}`}
              onClick={() => pick(before.id)}
              className="flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2 text-muted-foreground outline-none hover:bg-accent/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60 max-md:hidden @max-3xl/bar:hidden"
            >
              {before.icon}
              <span className="tabular-nums">
                {before.count}
                {plus}
              </span>
            </motion.button>
          </TooltipTrigger>
          <TooltipContent>Previous filter: {before.label}</TooltipContent>
        </Tooltip>
      ) : null}
    </fieldset>
  );
}

/** The filter hides everything that is left. */
export function NoMatch({
  filter,
  count,
  onClear,
}: {
  filter: Filter;
  /** How many things wait behind the filter. */
  count: number;
  onClear: () => void;
}) {
  return (
    <div
      ref={useTakesFocus<HTMLDivElement>()}
      data-no-match
      tabIndex={-1}
      className="m-auto flex flex-col items-center gap-3 p-6 text-center outline-none"
    >
      <h1 className="text-xl font-semibold">{labelOf(filter)}: all clear</h1>
      <p className="text-[15px]">
        {count} other {count === 1 ? "thing needs" : "things need"} you.
      </p>
      {/* Not in the bar of a phone: the next press on Done must not land on it. */}
      <Button size="sm" variant="outline" className="max-md:h-11" onClick={onClear}>
        Show all
      </Button>
    </div>
  );
}
