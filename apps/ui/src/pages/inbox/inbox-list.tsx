/** The list behind the counter: the one place to look over everything, by shelf or with the search. */

import {
  Activity,
  AlarmClock,
  Archive,
  BellOff,
  Inbox,
  type LucideIcon,
  Search,
} from "lucide-react";
import {
  type ComponentProps,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import { useHistorySearch, useInbox, useInboxHistory } from "@/api/hooks/use-inbox";
import type { InboxItem, InboxTab } from "@/api/types";
import { useListKeys } from "@/components/sessions-v2/use-list-keys";
import { EmptyState } from "@/components/shared/empty-state";
import { KeyHint, ShortcutSheet } from "@/components/shared/questions/keyboard";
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
import { useIsPhone } from "@/hooks/use-mobile";
import { type ActName, takenBy } from "@/lib/inbox-acts";
import { dayName, shelfOf, sourceOf } from "@/lib/inbox-names";
import { inOrder, searchTexts } from "@/lib/inbox-search";
import { type Card, isMuted, isStack, linesOf, type Stack } from "@/lib/inbox-stacks";
import { useCan } from "@/lib/use-can";
import { cn } from "@/lib/utils";
import { hasWords, searchWords } from "../../../../../src/utils/search-words";
import { DiscardCheck } from "./inbox-discard";
import { InboxFilter } from "./inbox-filter";
import { LANES, NewTaskButton } from "./inbox-header";
import { LaterMenu } from "./inbox-later";
import { InboxRow } from "./inbox-row";
import { SelectActs, SelectBar, SelectBox, swipesOf } from "./inbox-select";
import { sourceLabel } from "./inbox-source";
import { DEAF_MS, FAST_MS } from "./inbox-stack";
import type { Act, Return } from "./use-inbox-actions";
import { focusBack, focusItem } from "./use-inbox-focus";
import { useInboxKeys } from "./use-inbox-keys";
import { canSelect, useInboxSelection } from "./use-inbox-selection";
import { useInboxPlainText } from "./use-inbox-text";

export const SHELVES: Record<InboxTab, { label: string; icon: LucideIcon; empty: string }> = {
  queue: { label: "Inbox", icon: Inbox, empty: "Nothing waits for you." },
  working: { label: "Working", icon: Activity, empty: "Nothing is running." },
  later: { label: "Later", icon: AlarmClock, empty: "Nothing is in Later." },
  muted: { label: "Muted", icon: BellOff, empty: "Nothing is muted." },
  done: { label: "Done", icon: Archive, empty: "What you close comes here." },
};
/** An older server has only the shelf Closed in place of Done. */
const CLOSED = { label: "Closed", icon: Archive, empty: "Merged and closed work comes here." };
export const shelvesOf = (hasHistory: boolean) =>
  hasHistory ? SHELVES : { ...SHELVES, done: CLOSED };
const TABS = ["queue", "working", "later", "done"] as const;
/** The search starts with what waits, and what waits later. */
const FOUND = ["queue", "later", "working", "muted", "done"] as const;

/** The tab at which the list opens, or its search. */
export interface ListStart {
  /** For "muted", the first tab, where the muted questions show. */
  tab: InboxTab;
  /** The row to start at, when it is not the open item. */
  row?: string;
  search?: boolean;
  /** What the search has, when the person comes back to it. */
  text?: string;
  /** The open card is selected in it. */
  selects?: boolean;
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
  /** A line for each muted workflow, after all that waits. */
  muted: Stack[];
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
  /** What fails is in the list again. */
  onBringBack: (items: InboxItem[]) => Promise<void>;
  act: Act;
  /** Takes the newest act back. False: there is none. */
  onUndo: () => unknown;
  /** E does nothing on a question: a line says why. */
  onNoDone: () => void;
  /** Why things came back. */
  returns: ReadonlyMap<string, Return>;
  /** What Undo brought back last: the keys go there. */
  undone: InboxItem[];
  /** The lines with Undo stand over the list. */
  receipts: ReactNode;
  /** The rows of the key sheet. */
  keySheet: ComponentProps<typeof ShortcutSheet>["groups"];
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
  /** Ends the selection. Null when there is none. */
  const unselect = useRef<(() => void) | null>(null);
  const onPick = (item: Card) => {
    picked.current = true;
    list.onPick(item, text);
  };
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
          if (picked.current) focusItem();
          else focusBack(opener.current);
        }}
        onEscapeKeyDown={(event) => {
          if (!unselect.current && !text) return;
          event.preventDefault();
          if (unselect.current) unselect.current();
          else setText("");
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
          unselect={unselect}
          onPick={onPick}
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

/** The name of a lane, a shelf or a day stays over its rows. Its checkbox takes all of them. */
function GroupName({
  label,
  icon: Icon,
  count,
  ...box
}: {
  label: string;
  icon?: LucideIcon;
  /** A day has none. */
  count?: string;
} & Omit<ComponentProps<typeof SelectBox>, "children">) {
  return (
    <div
      // The group has the name, and Cmd+A selects.
      aria-hidden
      onClick={box.selecting ? () => box.onToggle(false) : undefined}
      className="group/row sticky top-0 z-10 flex h-8 items-center gap-3 bg-popover px-2.5 text-xs text-muted-foreground max-md:gap-2.5 max-md:bg-background"
    >
      <SelectBox {...box}>{Icon ? <Icon className="size-3.5" /> : null}</SelectBox>
      <span>
        {label} <span className="tabular-nums">{count}</span>
      </span>
    </div>
  );
}

function ListBody({
  userId,
  start,
  tab: opened,
  text,
  onText,
  tree,
  field,
  unselect,
  items,
  queue,
  muted,
  truncated,
  counts,
  hasHistory,
  hidden,
  current,
  onStart,
  onPick,
  onBringBack,
  act,
  onUndo,
  onNoDone,
  returns,
  undone,
  receipts,
  keySheet,
  filter,
  onNewTask,
}: ListProps & {
  tab: InboxTab;
  text: string;
  onText: (text: string) => void;
  tree: RefObject<HTMLDivElement | null>;
  field: RefObject<HTMLInputElement | null>;
  unselect: RefObject<(() => void) | null>;
}) {
  const id = useId();
  const phone = useIsPhone();
  const mayDiscard = useCan("approval.cancel.any");
  const readable = useInboxPlainText();
  const scroller = useRef<HTMLDivElement | null>(null);
  const first = opened === "muted" ? "queue" : opened;
  const [tab, setTab] = useState<InboxTab>(first);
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
  /** What came back can be on its old shelf a little longer. */
  const waiting = new Set(queue.flatMap(linesOf).map(({ id }) => id));
  const isHere = ({ id }: InboxItem) => !hidden.has(id) && !waiting.has(id);
  const thingsOn = (shelf: InboxTab) => {
    if (shelf === "queue") return queue.flatMap(linesOf);
    if (shelf === "muted") return muted.flatMap(linesOf);
    return (shelves[shelf].data?.items ?? []).filter(isHere);
  };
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
        ...names[shelf],
        cards: foundOn(shelf),
      }))
    : tab === "queue"
      ? [
          ...LANES.map((lane) => ({
            ...lane,
            cards: items.filter((item) => item.lane === lane.id),
          })),
          { id: "muted", cards: muted },
        ]
      : isHistory
        ? byDay(thingsOn(tab))
        : [{ id: tab, cards: thingsOn(tab) }];
  /** The stacks that show their lines under them. */
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(
    () => new Set(opened === "muted" ? muted.map(({ id }) => id) : []),
  );
  const rowsOf = (card: Card): Row[] => [
    { item: card },
    ...(isStack(card) && unfolded.has(card.id)
      ? card.lines.map((item) => ({ item, stack: card }))
      : []),
  ];
  const rows = groups.flatMap((group) => group.cards.flatMap(rowsOf));
  // Not the muted questions that do not show: nobody selects them by mistake.
  const things = groups.flatMap(({ cards }) =>
    cards.flatMap((card) => (isMuted(card) && !unfolded.has(card.id) ? [] : linesOf(card))),
  );
  const selection = useInboxSelection(things, start?.selects && current ? linesOf(current) : []);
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
    shelf === "queue" || shelf === "muted" ? [] : [{ ...names[shelf], ...shelves[shelf] }],
  );
  const isLoading =
    loads.some(({ data, isError }) => !data && !isError) || (searching && history.isLoading);
  const failed = loads.filter(({ data, isError }) => !data && isError);

  /** Each tab and each search starts at the open item, or at the first row. */
  const list = `${tab}:${text}`;
  /** The row of the keys, and all after it: when it leaves, they go on with the next one. */
  const [moved, setMoved] = useState<{ list: string; places: string[]; index: number }>();
  /** A search has all shelves: what an act moves to another one is not the same row any more. */
  const places = rows.map(({ item }) => `${shelfOf(item)} ${item.id}`);
  const after = moved?.list === list ? moved : undefined;
  /** The keys stay on the first row of a search when the server finds things before it. */
  const [top, setTop] = useState<{ list: string; id?: string }>();
  /** On a phone, the person comes back to the row of an old thing: that one has the mark. */
  const currentId = (tab === first && start?.row) || current?.id;
  const startId = !searching ? currentId : top?.list === list ? top.id : start?.row;
  const found = after
    ? places.indexOf(after.places.find((place) => places.includes(place)) ?? "")
    : rows.findIndex(({ item }) => item.id === startId);
  /** The keys drive the list, and not the pointer. */
  const [keys, setKeys] = useState(false);
  const at = found < 0 ? Math.max(0, Math.min(after?.index ?? 0, rows.length - 1)) : found;
  const row = rows[at];
  if (searching && row && top?.list !== list) setTop({ list, id: row.item.id });
  const idOf = (item: Card) => `${id}${item.id}`;
  const rowId = row && idOf(row.item);
  const focusTree = () => tree.current?.focus({ preventScroll: true });
  const startAt = (index: number) => setMoved({ list, index, places: places.slice(index) });
  const [seen, setSeen] = useState(undone);
  if (undone !== seen) {
    setSeen(undone);
    const ids = new Set(undone.map((item) => item.id));
    const back = rows.findIndex(
      ({ item }) => !isMuted(item) && linesOf(item).every((line) => ids.has(line.id)),
    );
    if (back >= 0) {
      startAt(back);
      setKeys(!phone);
    }
  }
  /** Until then, Done does not hear a stack that took the place of the row before. */
  const deafUntil = useRef(0);
  const moveTo = (index: number) => {
    focusTree();
    setKeys(true);
    startAt(Math.max(0, Math.min(index, rows.length - 1)));
    deafUntil.current = 0;
  };
  const rowOf = (card: Card) => rows.findIndex(({ item }) => item === card);
  /** Shows the lines of a stack, or hides them. The keys go on from its row. */
  const fold = (card: Card) => {
    const next = new Set(unfolded);
    if (!next.delete(card.id)) next.add(card.id);
    flushSync(() => {
      setUnfolded(next);
      startAt(rowOf(card));
    });
    if (!next.has(card.id)) return;
    // The lines can open under the edge. When there are too many, the row over them shows.
    for (const item of [...linesOf(card).slice(-1), card])
      document.getElementById(idOf(item))?.scrollIntoView({ block: "nearest" });
  };
  const select = (card: Card, isRange = false) => {
    if (isRange) selection.addRange(linesOf(card), row ? linesOf(row.item) : []);
    else selection.toggle(linesOf(card));
    startAt(rowOf(card));
    focusTree();
  };
  useLayoutEffect(() => {
    unselect.current = selection.isOn ? selection.clear : null;
  });

  /** Later asks when, and Discard asks first. */
  const [ask, setAsk] = useState<{
    name: ActName;
    items: InboxItem[];
    at: { x: number; y: number };
  }>();
  const endAsk = () => {
    setAsk(undefined);
    focusTree();
  };
  const ended = () => {
    selection.stop();
    endAsk();
    // The next key acts on the next row: it must show, also after a click.
    setKeys(!phone);
    deafUntil.current = Date.now() + DEAF_MS;
  };
  const actNow: Act = (taken, text, answer) => {
    const ids = new Set(taken.map((item) => item.id));
    // Undo opens the card again only when all of it left.
    const leaves = current && linesOf(current).every((line) => ids.has(line.id));
    act(taken, text, answer, leaves ? current : null);
    ended();
    // The page says that nothing waits. A search and the other tabs still have their things.
    if (
      tab === "queue" &&
      !searching &&
      waiting.size > 0 &&
      [...waiting].every((id) => ids.has(id))
    )
      onStart(null);
  };
  const run = (name: ActName, items: InboxItem[], from?: Element) => {
    const { [name]: taken, later } = takenBy(items, mayDiscard);
    if (taken.length === 0) {
      if (name === "done" && later.some(({ approval }) => approval)) onNoDone();
    } else if (name === "done") actNow(taken, "Done", { status: "done" });
    else if (name === "back") {
      void onBringBack(taken);
      ended();
    } else {
      // The menu opens under its button, or under the row of the keys.
      const place = from ?? (rowId ? document.getElementById(rowId) : null);
      place?.scrollIntoView({ block: "nearest" });
      const { left = 0, bottom = 0 } = place?.getBoundingClientRect() ?? {};
      setAsk({ name, items: taken, at: { x: left, y: bottom } });
    }
  };
  /** What a key acts on: all that is selected, else its row. The line of a mute has no act. */
  const targets = selection.isOn
    ? selection.items
    : row && !isMuted(row.item)
      ? linesOf(row.item)
      : [];
  const runKey = (name: ActName) => {
    // After a click, no row can have a mark: the first press only shows it.
    if (!selection.isOn && !keys && !searching && row?.item.id !== currentId) return moveTo(at);
    startAt(at);
    run(name, targets);
  };

  const openRow = ({ item }: Row) => (isMuted(item) ? fold(item) : onPick(item));
  const onListKey = useListKeys({
    // From a tab, the first press only goes into the list.
    next: () => moveTo(document.activeElement === tree.current ? at + 1 : at),
    prev: () => moveTo(at - 1),
    first: () => moveTo(0),
    last: () => moveTo(rows.length - 1),
    open: () => row && openRow(row),
    select: () => {
      setKeys(true);
      if (row && !isMuted(row.item)) select(row.item);
    },
    done: () => {
      const now = Date.now();
      if (now < deafUntil.current && !selection.isOn && row && isStack(row.item))
        deafUntil.current = Math.max(deafUntil.current, now + FAST_MS);
      else runKey("done");
    },
    later: () => runKey(takenBy(targets, mayDiscard).later.length > 0 ? "later" : "back"),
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
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const isAll = (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "a";
    if (!isAll || event.shiftKey || event.altKey || event.target === field.current)
      return onListKey(event);
    event.preventDefault();
    selection.addAll();
    // The bar hides the tab that has the focus after a click on it.
    focusTree();
  };
  const [help, setHelp] = useState(false);
  // On its way out, it hears only Q, which opens it again. Another key would act on a row that the
  // person left.
  const isOpen = start !== null;
  useInboxKeys(
    isOpen
      ? {
          q: () => onStart(null),
          z: onUndo,
          Backspace: () => runKey("discard"),
          "?": () => setHelp(true),
          "/": () => {
            // The bar is over the search.
            flushSync(selection.clear);
            field.current?.focus();
            field.current?.select();
          },
        }
      : { q: () => onStart({ tab }) },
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

  const bar = {
    offered: takenBy(things, mayDiscard),
    taken: takenBy(selection.items, mayDiscard),
    count: selection.items.length,
    onAct: (name: ActName, from?: Element) => run(name, selection.items, from),
    onClear: () => {
      selection.clear();
      focusTree();
    },
  };
  const selectButton = (
    <Button
      size="sm"
      variant="ghost"
      className={cn("max-md:ml-auto max-md:h-11", selection.isOn && "invisible")}
      disabled={!things.some(canSelect)}
      onClick={() => {
        selection.start();
        focusTree();
      }}
    >
      Select
    </Button>
  );
  /** The bar takes the place of the tabs. On a phone it stands over them. */
  const underBar = selection.isOn && "md:invisible";
  return (
    <Tabs
      value={tab}
      onValueChange={(next) => {
        setTab(next as InboxTab);
        selection.clear();
      }}
      // A press next to a control keeps the keys here.
      tabIndex={-1}
      onKeyDown={isOpen ? onKeyDown : undefined}
      data-sheet-tall=""
      className="group/list relative min-h-0 flex-1 gap-0 outline-none"
    >
      <div className="relative flex h-12 shrink-0 items-center gap-3 border-b px-2 max-md:h-auto max-md:flex-col-reverse max-md:items-stretch max-md:gap-1 max-md:px-3 max-md:pt-1 max-md:pb-1">
        {/* On a phone, Select stands here: the search needs its row. */}
        <div className="flex min-w-0 items-center md:contents">
          {searching ? (
            <output
              className={cn(
                "flex items-center gap-2 px-2 text-sm tabular-nums max-md:leading-11",
                underBar,
              )}
            >
              {isLoading && rows.length === 0
                ? "Searching"
                : `${rows.length}${more} ${rows.length === 1 && !more ? "match" : "matches"}`}
              {isLoading ? (
                <Spinner aria-hidden className="size-3.5 text-muted-foreground" />
              ) : null}
            </output>
          ) : (
            <TabsList
              variant="line"
              className={cn(
                "p-0 max-md:h-11! max-md:w-full max-md:justify-start max-md:gap-0 max-md:overflow-x-auto [scrollbar-width:none]",
                underBar,
              )}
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
          {phone ? selectButton : null}
        </div>
        <div className={cn("flex items-center gap-2 md:ml-auto", selection.isOn && "invisible")}>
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
              else if (event.key === "Enter" && row) openRow(row);
              else return;
              event.preventDefault();
            }}
          />
          {onNewTask ? <NewTaskButton onClick={onNewTask} /> : null}
          {phone ? null : selectButton}
        </div>
        {selection.isOn ? (
          <SelectBar
            {...bar}
            hasLanes={groups.some(({ label }) => label)}
            onAll={bar.count < things.filter(canSelect).length ? selection.addAll : undefined}
          />
        ) : null}
      </div>
      <TabsContent
        ref={scroller}
        value={tab}
        tabIndex={-1}
        className={cn(
          "relative min-h-0 scroll-pt-8 scroll-pb-2 overflow-y-auto overscroll-contain px-2 pb-2 [scrollbar-gutter:auto]",
          // A held row and the last one stand over the line with Undo, and not under it.
          selection.isOn && "max-md:pb-20 max-md:group-has-[output>div]/list:scroll-pb-20",
        )}
        // A search keeps the height of the list until the answer is there.
        style={{ minHeight: searching && isLoading ? scroller.current?.clientHeight : undefined }}
      >
        <div
          ref={tree}
          role="tree"
          aria-multiselectable
          aria-label={searching ? "Search results" : names[tab].label}
          aria-describedby={`${id}notes`}
          aria-activedescendant={rowId}
          aria-busy={isLoading || undefined}
          tabIndex={0}
          // A menu or a dialog has the focus, and its row keeps the ring.
          data-kb={keys || (ask && !selection.isOn) ? "true" : undefined}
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
                  <GroupName
                    label={label}
                    icon={Icon}
                    count={isHistory ? undefined : countOf(group, cards)}
                    state={selection.stateOf(cards.flatMap(linesOf))}
                    selecting={selection.isOn}
                    onToggle={() => {
                      selection.toggle(cards.flatMap(linesOf));
                      focusTree();
                    }}
                  />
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
                    checked={selection.stateOf(linesOf(item))}
                    selecting={selection.isOn}
                    swipes={
                      phone && linesOf(item).some(canSelect)
                        ? swipesOf(takenBy(linesOf(item), mayDiscard))
                        : null
                    }
                    error={linesOf(item)
                      .map(({ id }) => returns.get(id)?.error)
                      .find(Boolean)}
                    onPick={() => onPick(item)}
                    onSelect={(isRange) => select(item, isRange)}
                    onHold={() => {
                      // The bar comes up from below, and can cover the row.
                      flushSync(() => select(item));
                      document.getElementById(idOf(item))?.scrollIntoView({ block: "nearest" });
                    }}
                    onAct={(name) => {
                      startAt(rowOf(item));
                      run(name, linesOf(item), document.getElementById(idOf(item)) ?? undefined);
                    }}
                    onFold={() => fold(item)}
                    onUnmute={() => {
                      startAt(rowOf(item));
                      void onBringBack([item]);
                      ended();
                    }}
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
                focusTree();
                startAt(rows.length);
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
      {/* Over the lower edge of the rows. */}
      <div className="relative">{receipts}</div>
      {selection.isOn ? <SelectActs {...bar} /> : null}
      {/* Their keys are not for the list. */}
      <span className="contents" onKeyDown={(event) => event.stopPropagation()}>
        {ask?.name === "later" ? (
          <LaterMenu items={ask.items} at={ask.at} act={actNow} onCancel={endAsk} />
        ) : ask ? (
          <DiscardCheck items={ask.items} act={actNow} onKeep={endAsk} />
        ) : null}
        <ShortcutSheet
          open={help}
          onOpenChange={setHelp}
          groups={keySheet}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            focusTree();
          }}
        />
      </span>
    </Tabs>
  );
}
