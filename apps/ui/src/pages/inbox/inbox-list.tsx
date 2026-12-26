/** The list behind the counter: the one place to look over everything, shelf by shelf. */

import { Activity, AlarmClock, Archive, Inbox, type LucideIcon } from "lucide-react";
import { type ReactNode, type RefObject, useId, useLayoutEffect, useRef, useState } from "react";
import { useInbox } from "@/api/hooks/use-inbox";
import type { InboxItem, InboxResponse, InboxShelf } from "@/api/types";
import { useListKeys } from "@/components/sessions-v2/use-list-keys";
import { EmptyState } from "@/components/shared/empty-state";
import {
  ResponsiveOverlay,
  ResponsiveOverlayAnchor,
  ResponsiveOverlayContent,
  ResponsiveOverlayTrigger,
} from "@/components/shared/responsive-overlay";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useStableHandler } from "@/hooks/use-stable-handler";
import { cn } from "@/lib/utils";
import { LANES } from "./inbox-header";
import { InboxRow } from "./inbox-row";
import { focusItem } from "./use-inbox-focus";
import { useInboxKeys } from "./use-inbox-keys";

export const SHELVES: Record<InboxShelf, { label: string; icon: LucideIcon; empty: string }> = {
  queue: { label: "Inbox", icon: Inbox, empty: "Nothing waits for you." },
  working: { label: "Working", icon: Activity, empty: "Nothing is running." },
  later: { label: "Later", icon: AlarmClock, empty: "Nothing is in Later." },
  closed: { label: "Closed", icon: Archive, empty: "Merged and closed work comes here." },
};
const TABS = ["queue", "working", "later", "closed"] as const;

/** The tab at which the list opens. */
export interface ListStart {
  tab: InboxShelf;
  /** It opened over the empty page, and that page stays behind it: another one closes the list. */
  overEmpty?: boolean;
}

export interface ListProps {
  userId: string;
  /** Null while it is closed. */
  start: ListStart | null;
  onStart: (start: ListStart | null) => void;
  /** What waits, as the page shows it. */
  items: InboxItem[];
  /** More things wait than the list has. */
  truncated: boolean;
  counts: InboxResponse["counts"];
  /** Things with an answer that is on its way. */
  hidden: ReadonlySet<string>;
  /** The open item. */
  current: InboxItem | undefined;
  onPick: (item: InboxItem) => void;
  /** Rejects when the server does not answer. */
  onBringBack: (item: InboxItem) => Promise<void>;
}

/** The button that opens the list, and the list: a popover, or a sheet on a phone. */
export function InboxList({
  tab,
  open,
  isOver,
  children,
  ...list
}: ListProps & {
  /** Where the button opens it. */
  tab: InboxShelf;
  open: boolean;
  /** It opens over the row of its button, in the middle. */
  isOver?: boolean;
  children: ReactNode;
}) {
  const tree = useRef<HTMLDivElement | null>(null);
  /** What had the focus before. */
  const opener = useRef<Element | null>(null);
  /** An item opened: the focus goes there. */
  const picked = useRef(false);
  const onPick = (item: InboxItem) => {
    picked.current = true;
    list.onPick(item);
  };
  /** It is back in the queue, and opens there. Not when the person closed the list before. */
  const onBack = useStableHandler((item: InboxItem) => {
    if (open) onPick(item);
  });
  return (
    <ResponsiveOverlay open={open} onOpenChange={(next) => list.onStart(next ? { tab } : null)}>
      {children ? <ResponsiveOverlayTrigger asChild>{children}</ResponsiveOverlayTrigger> : null}
      {isOver ? (
        <ResponsiveOverlayAnchor className="pointer-events-none absolute inset-x-0 top-0" />
      ) : null}
      <ResponsiveOverlayContent
        title={<span className="sr-only">What waits for you</span>}
        aria-label="What waits for you"
        side={isOver ? "top" : undefined}
        className={cn(
          "flex max-h-[min(50rem,calc(100dvh-8rem))] w-[52rem] max-w-[calc(100vw-1rem)] flex-col rounded-xl p-0",
          // Over its button, it does not grow and shrink under the pointer.
          isOver && "h-96",
        )}
        drawerClassName="flex flex-col overflow-hidden p-0"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          opener.current = document.activeElement;
          picked.current = false;
          tree.current?.focus({ preventScroll: true });
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          // A press elsewhere took the focus already.
          if (document.activeElement !== document.body) return;
          const { current: from } = opener;
          if (!picked.current && from instanceof HTMLElement && from.isConnected)
            from.focus({ preventScroll: true });
          else focusItem();
        }}
      >
        <ListBody
          {...list}
          tab={list.start?.tab ?? tab}
          tree={tree}
          onPick={onPick}
          onBringBack={async (item) => {
            await list.onBringBack(item);
            onBack(item);
          }}
        />
      </ResponsiveOverlayContent>
    </ResponsiveOverlay>
  );
}

interface Group {
  id: string;
  rows: InboxItem[];
  label?: string;
  icon?: LucideIcon;
}

function ListBody({
  userId,
  tab: first,
  tree,
  items,
  truncated,
  counts,
  hidden,
  current,
  onStart,
  onPick,
  onBringBack,
}: ListProps & {
  tab: InboxShelf;
  tree: RefObject<HTMLDivElement | null>;
}) {
  const id = useId();
  const scroller = useRef<HTMLDivElement | null>(null);
  const [tab, setTab] = useState(first);
  const isQueue = tab === "queue";

  const { data, isError, refetch } = useInbox(isQueue ? null : userId, tab);
  const isLoading = !isQueue && !data && !isError;
  const hasFailed = !data && isError;
  const groups: Group[] = isQueue
    ? LANES.map((lane) => ({ ...lane, rows: items.filter((item) => item.lane === lane.id) }))
    : [{ id: tab, rows: (data?.items ?? []).filter((item) => !hidden.has(item.id)) }];
  const rows = groups.flatMap((group) => group.rows);

  /** Each tab starts at the open item, or at the first row. */
  const [moved, setMoved] = useState<{ tab: InboxShelf; id?: string; index: number }>();
  const cursor = moved?.tab === tab ? moved : { id: current?.id, index: 0 };
  /** The keys drive the list, and not the pointer. */
  const [keys, setKeys] = useState(false);
  const found = rows.findIndex((item) => item.id === cursor.id);
  // When the row of the keys leaves, the next one moves up into its place.
  const at = found < 0 ? Math.min(cursor.index, rows.length - 1) : found;
  const row = rows[at];
  const idOf = (item: InboxItem) => `${id}${item.id}`;
  const rowId = row && idOf(row);
  const moveTo = (index: number) => {
    const next = Math.max(0, Math.min(index, rows.length - 1));
    tree.current?.focus({ preventScroll: true });
    setKeys(true);
    setMoved({ tab, id: rows[next]?.id, index: next });
  };
  const onKeyDown = useListKeys({
    // From a tab, the first press only goes into the list.
    next: () => moveTo(document.activeElement === tree.current ? at + 1 : at),
    prev: () => moveTo(at - 1),
    first: () => moveTo(0),
    last: () => moveTo(rows.length - 1),
    open: () => row && onPick(row),
  });
  useInboxKeys({ q: () => onStart(null) }, tree);

  // A tab starts with this row in its middle. Then it moves only as far as the keys need.
  const placed = useRef<InboxShelf | null>(null);
  useLayoutEffect(() => {
    const view = scroller.current;
    const element = rowId ? document.getElementById(rowId) : null;
    if (!view || !element) {
      placed.current = null;
      return;
    }
    if (placed.current !== tab)
      view.scrollTop = element.offsetTop - (view.clientHeight - element.offsetHeight) / 2;
    else if (keys) element.scrollIntoView({ block: "nearest" });
    placed.current = tab;
  }, [tab, rowId, keys]);

  return (
    <Tabs
      value={tab}
      onValueChange={(next) => setTab(next as InboxShelf)}
      // A press next to a control keeps the keys here.
      tabIndex={-1}
      onKeyDown={onKeyDown}
      data-sheet-tall=""
      className="min-h-0 flex-1 gap-0 outline-none"
    >
      <div className="flex h-12 shrink-0 items-center border-b px-2 max-md:h-auto max-md:px-3 max-md:py-1">
        <TabsList
          variant="line"
          className="p-0 max-md:h-11! max-md:w-full max-md:justify-start max-md:gap-0 max-md:overflow-x-auto [scrollbar-width:none]"
        >
          {TABS.filter(
            (shelf) =>
              shelf === tab || shelf === "queue" || shelf === "closed" || counts[shelf] > 0,
          ).map((shelf) => (
            <TabsTrigger
              key={shelf}
              value={shelf}
              className="h-8 flex-none px-2.5 after:hidden data-[state=active]:bg-accent! max-md:h-11 max-md:px-2"
            >
              {SHELVES[shelf].label}{" "}
              <span className="tabular-nums">
                {shelf === "queue" ? `${items.length}${truncated ? "+" : ""}` : counts[shelf]}
              </span>
            </TabsTrigger>
          ))}
        </TabsList>
      </div>
      <TabsContent
        ref={scroller}
        value={tab}
        tabIndex={-1}
        className="relative min-h-0 scroll-pt-8 scroll-pb-2 overflow-y-auto overscroll-contain px-2 pb-2 [scrollbar-gutter:auto]"
      >
        <div
          ref={tree}
          role="tree"
          aria-label={SHELVES[tab].label}
          aria-describedby={`${id}notes`}
          aria-activedescendant={rowId}
          aria-busy={isLoading || undefined}
          tabIndex={0}
          data-kb={keys ? "true" : undefined}
          onFocus={(event) => event.currentTarget.matches(":focus-visible") && setKeys(true)}
          onBlur={() => setKeys(false)}
          onPointerDown={() => setKeys(false)}
          className="group/tree outline-none"
        >
          {groups.map(({ id: group, label, icon: Icon, rows }) =>
            rows.length === 0 ? null : (
              // biome-ignore lint/a11y/useSemanticElements: a tree groups its items with role="group"; a fieldset is a form control group
              <div
                key={group}
                role="group"
                aria-label={label && `${label} ${rows.length}`}
                className={label ? undefined : "pt-2"}
              >
                {label ? (
                  <div
                    aria-hidden
                    className="sticky top-0 z-10 flex h-8 items-center gap-1.5 bg-popover px-2.5 text-xs text-muted-foreground max-md:bg-background"
                  >
                    {Icon ? <Icon className="size-3.5" /> : null}
                    {label} <span className="tabular-nums">{rows.length}</span>
                  </div>
                ) : null}
                {rows.map((item) => (
                  <InboxRow
                    key={item.id}
                    id={idOf(item)}
                    item={item}
                    current={item.id === current?.id}
                    cursor={item === row}
                    onPick={() => onPick(item)}
                    onBringBack={() => onBringBack(item)}
                  />
                ))}
              </div>
            ),
          )}
        </div>
        <div id={`${id}notes`} className="text-sm text-muted-foreground">
          {data?.truncated ? (
            <p className="px-2.5 py-2 text-xs">These are the first {data.items.length}.</p>
          ) : null}
          {hasFailed ? (
            <p className="flex items-center gap-3 px-2.5 py-2 text-foreground">
              This list did not load.
              <Button
                size="xs"
                variant="outline"
                className="max-md:h-11"
                onClick={() => void refetch()}
              >
                Try again
              </Button>
            </p>
          ) : isLoading ? (
            <div className="pt-2">
              <span className="sr-only">Loading</span>
              {/* As high as the rows that come: the tab knows how many. */}
              {Array.from({ length: Math.min(counts[tab] || 1, 20) }, (_, i) => (
                <div key={i} className="flex h-10 items-center px-2.5 max-md:h-15">
                  <Skeleton className="h-4 w-3/4" />
                </div>
              ))}
            </div>
          ) : rows.length === 0 ? (
            <EmptyState
              compact
              className="py-8"
              icon={SHELVES[tab].icon}
              title={SHELVES[tab].empty}
            />
          ) : null}
        </div>
      </TabsContent>
    </Tabs>
  );
}
