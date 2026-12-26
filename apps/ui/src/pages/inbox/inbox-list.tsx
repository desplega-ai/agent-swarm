/** The list behind the counter: the one place to look over everything, by shelf or with the search. */

import { Activity, AlarmClock, Archive, Inbox, type LucideIcon, Search } from "lucide-react";
import {
  type ComponentProps,
  type ReactNode,
  type RefObject,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useHistorySearch, useInbox, useInboxHistory } from "@/api/hooks/use-inbox";
import type { InboxItem, InboxTab } from "@/api/types";
import { useListKeys } from "@/components/sessions-v2/use-list-keys";
import { EmptyState } from "@/components/shared/empty-state";
import { KeyHint } from "@/components/shared/questions/keyboard";
import {
  ResponsiveOverlay,
  ResponsiveOverlayAnchor,
  ResponsiveOverlayContent,
  ResponsiveOverlayTrigger,
} from "@/components/shared/responsive-overlay";
import { SearchBox } from "@/components/shared/search-box";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useStableHandler } from "@/hooks/use-stable-handler";
import { dayName, sourceOf } from "@/lib/inbox-names";
import { inOrder, searchTexts } from "@/lib/inbox-search";
import { type Card, isStack, linesOf, type Stack } from "@/lib/inbox-stacks";
import { cn } from "@/lib/utils";
import { hasWords, searchWords } from "../../../../../src/utils/search-words";
import { InboxFilter } from "./inbox-filter";
import { LANES, NewTaskButton } from "./inbox-header";
import { InboxRow } from "./inbox-row";
import { sourceLabel } from "./inbox-source";
import { focusItem } from "./use-inbox-focus";
import { useInboxKeys } from "./use-inbox-keys";
import { useInboxPlainText } from "./use-inbox-text";

export const SHELVES: Record<InboxTab, { label: string; icon: LucideIcon; empty: string }> = {
  queue: { label: "Inbox", icon: Inbox, empty: "Nothing waits for you." },
  working: { label: "Working", icon: Activity, empty: "Nothing is running." },
  later: { label: "Later", icon: AlarmClock, empty: "Nothing is in Later." },
  done: { label: "Done", icon: Archive, empty: "What you close comes here." },
};
/** An older server has only the shelf Closed in place of Done. */
const CLOSED = { label: "Closed", icon: Archive, empty: "Merged and closed work comes here." };
export const shelvesOf = (hasHistory: boolean) =>
  hasHistory ? SHELVES : { ...SHELVES, done: CLOSED };
const TABS = ["queue", "working", "later", "done"] as const;
/** The search starts with what waits, and what waits later. */
const FOUND = ["queue", "later", "working", "done"] as const;

/** The tab at which the list opens, or its search. */
export interface ListStart {
  tab: InboxTab;
  /** The row to start at, when it is not the open item. */
  row?: string;
  search?: boolean;
  /** What the search has, when the person comes back to it. */
  text?: string;
  /** It opened over the empty page, and that page stays behind it: another one closes the list. */
  overEmpty?: boolean;
}

export interface ListProps {
  userId: string;
  /** Null while it is closed. */
  start: ListStart | null;
  onStart: (start: ListStart | null) => void;
  /** What waits, as the page shows it. */
  items: Card[];
  /** All that waits, also what the filter hides. */
  queue: Card[];
  /** More things wait than the queue has. */
  truncated: boolean;
  /** Null for Done: it has thousands of things. */
  counts: Record<InboxTab, number | null>;
  /** If not, the last tab is Closed. */
  hasHistory: boolean;
  /** Things with an answer that is on its way. */
  hidden: ReadonlySet<string>;
  /** The open card. */
  current: Card | undefined;
  /** `text`: the search that found it. */
  onPick: (item: Card, text?: string) => void;
  /** Rejects when the server does not answer. */
  onBringBack: (item: InboxItem) => Promise<void>;
  /** On a phone, the filter and New task stand here, and not in a header. */
  filter?: ComponentProps<typeof InboxFilter>;
  onNewTask?: () => void;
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
  tab: InboxTab;
  open: boolean;
  /** It opens over the row of its button, in the middle. */
  isOver?: boolean;
  children: ReactNode;
}) {
  const [text, setText] = useState("");
  // The search starts empty each time, or as it was when the person comes back to it.
  const [opened, setOpened] = useState<ListStart | null>(null);
  if (list.start && list.start !== opened) {
    setOpened(list.start);
    setText(list.start.text ?? "");
  }
  const tree = useRef<HTMLDivElement | null>(null);
  const field = useRef<HTMLInputElement | null>(null);
  /** What had the focus before. */
  const opener = useRef<Element | null>(null);
  /** An item opened: the focus goes there. */
  const picked = useRef(false);
  const onPick = (item: Card) => {
    picked.current = true;
    list.onPick(item, text);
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
          (list.start?.search ? field : tree).current?.focus({ preventScroll: true });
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
        onEscapeKeyDown={(event) => {
          if (!text) return;
          event.preventDefault();
          setText("");
          tree.current?.focus({ preventScroll: true });
        }}
      >
        <ListBody
          {...list}
          tab={list.start?.tab ?? tab}
          text={text}
          onText={setText}
          tree={tree}
          field={field}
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
  cards: Card[];
  label?: string;
  icon?: LucideIcon;
}

interface Row {
  item: Card;
  /** It is a line of this stack. */
  stack?: Stack;
}

/** The server sends the last one that left first. */
function byDay(items: InboxItem[]): Group[] {
  const groups: Group[] = [];
  const now = new Date();
  for (const item of items) {
    const day = dayName(item.ended?.at ?? item.at, now);
    if (groups.at(-1)?.id !== day) groups.push({ id: day, label: day, cards: [] });
    groups.at(-1)!.cards.push(item);
  }
  return groups;
}

function ListBody({
  userId,
  start,
  tab: first,
  text,
  onText,
  tree,
  field,
  items,
  queue,
  truncated,
  counts,
  hasHistory,
  hidden,
  current,
  onStart,
  onPick,
  onBringBack,
  filter,
  onNewTask,
}: ListProps & {
  tab: InboxTab;
  text: string;
  onText: (text: string) => void;
  tree: RefObject<HTMLDivElement | null>;
  field: RefObject<HTMLInputElement | null>;
}) {
  const id = useId();
  const readable = useInboxPlainText();
  const scroller = useRef<HTMLDivElement | null>(null);
  const [tab, setTab] = useState(first);
  const words = searchWords(text);
  const searching = words.length > 0;
  /** Done has its days in place of the lanes. */
  const isHistory = hasHistory && tab === "done" && !searching;
  const names = shelvesOf(hasHistory);

  const whoFor = (shelf: InboxTab) => (searching || shelf === tab ? userId : null);
  const history = useInboxHistory(whoFor("done"), hasHistory);
  const search = useHistorySearch(hasHistory ? whoFor("done") : null, words);
  const shelves = {
    working: useInbox(whoFor("working"), "working"),
    later: useInbox(whoFor("later"), "later"),
    done: searching && hasHistory ? search : history,
  };
  const isHere = ({ id }: InboxItem) => !hidden.has(id);
  const thingsOn = (shelf: InboxTab) =>
    shelf === "queue" ? queue.flatMap(linesOf) : (shelves[shelf].data?.items ?? []).filter(isHere);
  const isFound = (item: InboxItem) =>
    hasWords(words, searchTexts(item, readable, sourceLabel(sourceOf(item))));
  const foundOn = (shelf: InboxTab) => {
    if (shelf !== "done") return thingsOn(shelf).filter(isFound);
    const loaded = [...search.last, ...(history.data?.items ?? [])].filter(isFound);
    // The server also finds words that the item does not have.
    return inOrder([...(search.data?.items ?? []), ...loaded]).filter(isHere);
  };
  const groups: Group[] = searching
    ? FOUND.map((shelf) => ({
        id: shelf,
        label: names[shelf].label,
        cards: foundOn(shelf),
      }))
    : tab === "queue"
      ? LANES.map((lane) => ({ ...lane, cards: items.filter((item) => item.lane === lane.id) }))
      : isHistory
        ? byDay(thingsOn(tab))
        : [{ id: tab, cards: thingsOn(tab) }];
  /** The stacks that show their lines under them. */
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(new Set());
  const rowsOf = (card: Card): Row[] => [
    { item: card },
    ...(isStack(card) && unfolded.has(card.id)
      ? card.lines.map((item) => ({ item, stack: card }))
      : []),
  ];
  const rows = groups.flatMap((group) => group.cards.flatMap(rowsOf));
  const inDone = groups.find(({ id }) => id === "done")?.cards.length ?? 0;
  /** Why older things of Done can be missing in a search. */
  let note = "";
  if (search.data?.truncated)
    note = inDone
      ? "Done: older things can match too. Add a word to find them."
      : "Done: not everything was searched.";
  // Only the page knows all that a row says, such as the name of the agent.
  else if (search.data && history.hasNextPage && (!inDone || inDone > search.data.items.length))
    note = "Done: older things are found only by their title and request.";
  const more = note && inDone ? "+" : "";
  const countOf = (group: string, cards: Card[]) =>
    `${cards.length}${group === "done" ? more : ""}`;
  // Some rows have a button at the end.
  const aligns = searching || tab === "done" || rows.some(({ item }) => isStack(item));
  const loads = (searching ? FOUND : [tab]).flatMap((shelf) =>
    shelf === "queue" ? [] : [{ ...names[shelf], ...shelves[shelf] }],
  );
  const isLoading =
    loads.some(({ data, isError }) => !data && !isError) || (searching && history.isLoading);
  const failed = loads.filter(({ data, isError }) => !data && isError);

  /** Each tab and each search starts at the open item, or at the first row. */
  const list = `${tab}:${text}`;
  const [moved, setMoved] = useState<{ list: string; id?: string; index: number }>();
  /** The keys stay on the first row of a search when the server finds things before it. */
  const [top, setTop] = useState<{ list: string; id?: string }>();
  /** On a phone, the person comes back to the row of an old thing: that one has the mark. */
  const currentId = (tab === first && start?.row) || current?.id;
  const startId = !searching ? currentId : top?.list === list ? top.id : start?.row;
  const cursor = moved?.list === list ? moved : { id: startId, index: 0 };
  /** The keys drive the list, and not the pointer. */
  const [keys, setKeys] = useState(false);
  const found = rows.findIndex(({ item }) => item.id === cursor.id);
  // When the row of the keys leaves, the next one moves up into its place.
  const at = found < 0 ? Math.min(cursor.index, rows.length - 1) : found;
  const row = rows[at];
  if (searching && row && top?.list !== list) setTop({ list, id: row.item.id });
  const idOf = (item: Card) => `${id}${item.id}`;
  const rowId = row && idOf(row.item);
  const moveTo = (index: number) => {
    const next = Math.max(0, Math.min(index, rows.length - 1));
    tree.current?.focus({ preventScroll: true });
    setKeys(true);
    setMoved({ list, id: rows[next]?.item.id, index: next });
  };
  const rowOf = (card: Card | undefined) => rows.findIndex(({ item }) => item === card);
  /** Shows the lines of a stack, or hides them. The keys go on from its row. */
  const fold = (card: Card) => {
    const next = new Set(unfolded);
    if (!next.delete(card.id)) next.add(card.id);
    setUnfolded(next);
    setMoved({ list, id: card.id, index: rowOf(card) });
  };
  const onKeyDown = useListKeys({
    // From a tab, the first press only goes into the list.
    next: () => moveTo(document.activeElement === tree.current ? at + 1 : at),
    prev: () => moveTo(at - 1),
    first: () => moveTo(0),
    last: () => moveTo(rows.length - 1),
    open: () => row && onPick(row.item),
    expand: () => {
      if (!row || !isStack(row.item)) return;
      setKeys(true);
      if (unfolded.has(row.item.id)) moveTo(at + 1);
      else fold(row.item);
    },
    collapse: () => {
      setKeys(true);
      if (row?.stack) moveTo(rowOf(row.stack));
      else if (row && unfolded.has(row.item.id)) fold(row.item);
    },
  });
  useInboxKeys(
    {
      q: () => onStart(null),
      "/": () => {
        field.current?.focus();
        field.current?.select();
      },
    },
    tree,
  );

  // A new list starts with this row in its middle. Then it moves only as far as the keys need.
  const placed = useRef("");
  // biome-ignore lint/correctness/useExhaustiveDependencies: rows that come before it move it too.
  useLayoutEffect(() => {
    const view = scroller.current;
    const element = rowId ? document.getElementById(rowId) : null;
    if (!view || !element) {
      placed.current = "";
      return;
    }
    if (placed.current !== list)
      view.scrollTop = element.offsetTop - (view.clientHeight - element.offsetHeight) / 2;
    else if (keys || searching) element.scrollIntoView({ block: "nearest" });
    placed.current = list;
  }, [list, rowId, at, keys, searching]);

  return (
    <Tabs
      value={tab}
      onValueChange={(next) => setTab(next as InboxTab)}
      // A press next to a control keeps the keys here.
      tabIndex={-1}
      onKeyDown={onKeyDown}
      data-sheet-tall=""
      className="min-h-0 flex-1 gap-0 outline-none"
    >
      <div className="flex h-12 shrink-0 items-center gap-3 border-b px-2 max-md:h-auto max-md:flex-col-reverse max-md:items-stretch max-md:gap-1 max-md:px-3 max-md:pt-1 max-md:pb-1">
        {searching ? (
          <output className="flex items-center gap-2 px-2 text-sm tabular-nums max-md:leading-11">
            {isLoading && rows.length === 0
              ? "Searching"
              : `${rows.length}${more} ${rows.length === 1 && !more ? "match" : "matches"}`}
            {isLoading ? <Spinner aria-hidden className="size-3.5 text-muted-foreground" /> : null}
          </output>
        ) : (
          <TabsList
            variant="line"
            className="p-0 max-md:h-11! max-md:w-full max-md:justify-start max-md:gap-0 max-md:overflow-x-auto [scrollbar-width:none]"
          >
            {TABS.filter(
              (shelf) => shelf === tab || shelf === "queue" || shelf === "done" || counts[shelf],
            ).map((shelf) => (
              <TabsTrigger
                key={shelf}
                value={shelf}
                className="h-8 flex-none px-2.5 after:hidden data-[state=active]:bg-accent! max-md:h-11 max-md:px-2"
              >
                {names[shelf].label}{" "}
                <span className="tabular-nums empty:hidden">
                  {shelf === "queue" ? `${items.length}${truncated ? "+" : ""}` : counts[shelf]}
                </span>
              </TabsTrigger>
            ))}
          </TabsList>
        )}
        <div className="flex items-center gap-2 md:ml-auto">
          {/* It has no effect on another tab or on the search. */}
          {filter && tab === "queue" && !searching ? (
            <InboxFilter
              {...filter}
              onFilter={(next) => {
                // The picked row leaves the filter.
                tree.current?.focus({ preventScroll: true });
                filter.onFilter(next);
              }}
            />
          ) : null}
          <SearchBox
            size="sm"
            className="flex-1 md:w-64 max-md:[&_button]:size-11 max-md:[&_input]:h-11 max-md:[&_input]:text-base"
            placeholder="Search the inbox"
            value={text}
            onChange={onText}
            clearable
            clearLabel="Clear the search"
            hint={<KeyHint>/</KeyHint>}
            keyShortcuts="/"
            inputRef={field}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              // In a search, Enter opens the first row already.
              if (event.key === "ArrowDown") moveTo(searching ? at + 1 : at);
              else if (event.key === "Enter" && row) onPick(row.item);
              else return;
              event.preventDefault();
            }}
          />
          {onNewTask ? <NewTaskButton onClick={onNewTask} /> : null}
        </div>
      </div>
      <TabsContent
        ref={scroller}
        value={tab}
        tabIndex={-1}
        className="relative min-h-0 scroll-pt-8 scroll-pb-2 overflow-y-auto overscroll-contain px-2 pb-2 [scrollbar-gutter:auto]"
        // A search keeps the height of the list until the answer is there.
        style={{ minHeight: searching && isLoading ? scroller.current?.clientHeight : undefined }}
      >
        <div
          ref={tree}
          role="tree"
          aria-label={searching ? "Search results" : names[tab].label}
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
          {groups.map(({ id: group, label, icon: Icon, cards }) =>
            cards.length === 0 ? null : (
              // biome-ignore lint/a11y/useSemanticElements: a tree groups its items with role="group"; a fieldset is a form control group
              <div
                key={group}
                role="group"
                aria-label={isHistory ? label : label && `${label} ${countOf(group, cards)}`}
                className={label ? undefined : "pt-2"}
              >
                {label ? (
                  <div
                    aria-hidden
                    className="sticky top-0 z-10 flex h-8 items-center gap-1.5 bg-popover px-2.5 text-xs text-muted-foreground max-md:bg-background"
                  >
                    {Icon ? <Icon className="size-3.5" /> : null}
                    {label}{" "}
                    {isHistory ? null : (
                      <span className="tabular-nums">{countOf(group, cards)}</span>
                    )}
                  </div>
                ) : null}
                {cards.flatMap(rowsOf).map(({ item, stack }) => (
                  <InboxRow
                    key={item.id}
                    id={idOf(item)}
                    item={item}
                    stack={stack}
                    unfolded={unfolded.has(item.id)}
                    aligns={aligns}
                    current={item.id === currentId}
                    cursor={item === row?.item}
                    words={words}
                    byRequest={searching && !isFound(item)}
                    onPick={() => onPick(item)}
                    onFold={() => fold(item)}
                    onBringBack={() => onBringBack(item)}
                  />
                ))}
              </div>
            ),
          )}
        </div>
        <div id={`${id}notes`} className="text-sm text-muted-foreground">
          {loads.map(({ label, data }) =>
            data?.truncated && data !== search.data && !isHistory ? (
              <p key={label} className="px-2.5 py-2 text-xs">
                {searching
                  ? `${label}: only the first ${data.items.length} are searched.`
                  : `These are the first ${data.items.length}.`}
              </p>
            ) : null,
          )}
          {note && rows.length > 0 ? <p className="px-2.5 py-2 text-xs">{note}</p> : null}
          {failed.map(({ label, refetch }) => (
            <p key={label} className="flex items-center gap-3 px-2.5 py-2 text-foreground">
              {searching ? `${label}: not everything was searched.` : "This list did not load."}
              <Button
                size="xs"
                variant="outline"
                className="max-md:h-11"
                onClick={() => {
                  void refetch();
                  // The button goes away: the keys go on in the list.
                  tree.current?.focus({ preventScroll: true });
                }}
              >
                Try again
              </Button>
            </p>
          ))}
          {isHistory && history.hasNextPage ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={history.isFetchingNextPage}
              className="mx-auto mt-1 flex max-md:h-11"
              onClick={() => {
                history.showMore();
                // The button moves or goes away: the keys go on from the first row that comes.
                tree.current?.focus({ preventScroll: true });
                setMoved({ list, index: rows.length });
              }}
            >
              {history.isError ? "Not loaded. Try again" : "Show 50 more"}
            </Button>
          ) : null}
          {isLoading && !searching ? (
            <div className="pt-2">
              <span className="sr-only">Loading</span>
              {/* As high as the rows that come: the tab knows how many. */}
              {Array.from({ length: Math.min(counts[tab] ?? 20, 20) }, (_, i) => (
                <div key={i} className="flex h-10 items-center px-2.5 max-md:h-15">
                  <Skeleton className="h-4 w-3/4" />
                </div>
              ))}
            </div>
          ) : !isLoading && rows.length === 0 && failed.length === 0 ? (
            <EmptyState
              compact
              className="py-8"
              icon={searching ? Search : names[tab].icon}
              title={searching ? `Nothing matches “${text.trim()}”.` : names[tab].empty}
              description={note}
            />
          ) : null}
        </div>
      </TabsContent>
    </Tabs>
  );
}
