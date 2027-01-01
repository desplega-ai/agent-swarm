/** The inbox: what waits for you, one thing at a time. */

import { useQueryClient } from "@tanstack/react-query";
import { AnimatePresence, useReducedMotion } from "motion/react";
import {
  type ComponentProps,
  type ContextType,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useSessionApprovalRequest } from "@/api/hooks/use-approval-requests";
import {
  findInboxItem,
  inboxKey,
  refreshInbox,
  useHasHistory,
  useInbox,
  useInboxHistory,
  useInboxStory,
  useLinkedItem,
} from "@/api/hooks/use-inbox";
import type { InboxItem, InboxResponse, InboxTab } from "@/api/types";
import { FeatureFlagRoute } from "@/components/layout/feature-flag-route";
import { LinkPreviewOpener, LinkPreviewScope } from "@/components/link-preview/link-preview-state";
import { loadComposerEditor } from "@/components/sessions/composer-dock";
import type { QuestionFlowValues } from "@/components/shared/question-flow";
import { ShortcutSheet } from "@/components/shared/questions/keyboard";
import { useCurrentUser } from "@/contexts/current-user-context";
import { useElementWidth } from "@/hooks/use-element-width";
import { useInboxRealtime } from "@/hooks/use-inbox-realtime";
import { useIsPhone } from "@/hooks/use-mobile";
import { usePhoneApp } from "@/hooks/use-phone-app";
import { useStableHandler } from "@/hooks/use-stable-handler";
import { OPEN_OVERLAY } from "@/lib/approval-shortcuts";
import { takenBy, unsentText } from "@/lib/inbox-acts";
import { NOT_SENT, resumeMessages } from "@/lib/inbox-messages";
import { shelfOf } from "@/lib/inbox-names";
import {
  type Card,
  cardsOf,
  isStack,
  isStackId,
  linesOf,
  mutedOf,
  muteOf,
  type Stack,
  stackIdOf,
  workflowOf,
} from "@/lib/inbox-stacks";
import { type LinkPreviewTarget, linkPreviewOpenHref } from "@/lib/link-preview";
import { draftOf } from "@/lib/session-draft";
import { useCan } from "@/lib/use-can";
import { OpenCard } from "./inbox-card";
import { FirstLoad, Gone, LoadFailed, NobodyPicked, Zero } from "./inbox-empty";
import { ALL, type Filter, InboxFilter, labelOf, matches, NoMatch } from "./inbox-filter";
import {
  BackToQueue,
  BackToStack,
  Counter,
  DetailsButton,
  InboxHeader,
  LANES,
  NewTaskButton,
  Step,
} from "./inbox-header";
import { Item, ItemAnswer, type ItemProps, sessionOf } from "./inbox-item";
import { InboxList, type ListProps, type ListStart, SHELVES } from "./inbox-list";
import { hasNewTaskDraft, NewTaskDialog } from "./inbox-new-task";
import { SidePanel, useTabRules } from "./inbox-panel";
import { InboxFrame, PhoneBar, StagePart } from "./inbox-phone-bar";
import { ListReceipts, Receipts } from "./inbox-receipts";
import { OpenThing } from "./inbox-source";
import { OpenStack, SHOWN } from "./inbox-stack";
import {
  type Act,
  markItems,
  refreshQueue,
  useInboxActions,
  useWhyLeft,
} from "./use-inbox-actions";
import { useInboxAddress, useInboxLink } from "./use-inbox-address";
import { focusItem, focusItemAfter } from "./use-inbox-focus";
import { keySheetGroups, useInboxKeys } from "./use-inbox-keys";
import { DETAILS, isInPanel, useInboxPanel } from "./use-inbox-panel";
import { canSelect } from "./use-inbox-selection";

const SNAPPY = [0.2, 0, 0, 1] as const;

/** A held J waits until the item before is gone, which takes 200 ms. */
const HOLD_MS = 250;

/** The route: the page, and its requests, exist only while the `AS_FF_NEW_INBOX` flag is on. */
export default function InboxPage() {
  return (
    <FeatureFlagRoute flag="NEW_INBOX">
      <InboxFrame>
        <div className="@container/bar relative flex min-h-0 flex-1 flex-col">
          <InboxOfPerson />
        </div>
      </InboxFrame>
    </FeatureFlagRoute>
  );
}

function InboxOfPerson() {
  usePhoneApp();
  const { state, userId } = useCurrentUser();
  /** The address is for the person who opened it, and not for the next one who is picked here. */
  const opened = useRef(false);
  useEffect(() => {
    if (userId) opened.current = true;
  }, [userId]);
  if (state === "pending") return <FirstLoad />;
  if (!userId) return <NobodyPicked />;
  return <InboxView key={userId} userId={userId} followsLink={!opened.current} />;
}

/** The open card. */
interface Pick {
  /** Its needs, or only the id that a link names. */
  seeds: string[];
  /** Its place in the list: the next card takes it when this one leaves. */
  index: number;
  /** The card as the list had it last. Not there while only a link names it. */
  item?: Card;
  /** The id of the line that was open before its stack. */
  from?: string;
}
const FIRST: Pick = { seeds: [], index: 0 };
/** What came in the place of the item while the person writes in it. */
function newsOf(other: Card | null) {
  if (!other) return "This does not wait for you any more. You can still send.";
  if (other.approval) return "The session asks you a question now. You can still send.";
  return "The session has something new. You can still send.";
}
/** After a reload, only the address knows the filter before this one. */
const NO_FILTER_YET = { filter: ALL, index: 0 };

function InboxView({ userId, followsLink }: { userId: string; followsLink: boolean }) {
  const queryClient = useQueryClient();
  const address = useInboxLink();
  const [link] = useState(followsLink ? address : null);
  /** The tab that J and K walk. Another one than the queue has old things, or the muted ones. */
  const [view, setView] = useState<InboxTab>(link?.view ?? "queue");
  const isOld = view !== "queue";
  const live = useInboxRealtime(userId);
  const inbox = useInbox(userId, "queue", live);
  const hasHistory = useHasHistory(inbox.data);
  const numbers = inbox.data?.counts;
  /** The lines of stacks that the person saw, and which of them are checked. */
  const [checks, setChecks] = useState<ReadonlyMap<string, boolean>>(new Map());
  const check = (lines: InboxItem[], isOn: (line: InboxItem) => boolean) =>
    setChecks((all) => new Map([...all, ...lines.map((line) => [line.id, isOn(line)] as const)]));
  /** The checks of a stack when the person acted on it: Undo brings them back. */
  const checksAt = useRef(new WeakMap<Card, typeof checks>());
  /** The stacks that show all their lines. */
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(new Set());
  const unfold = ({ id }: Stack) => setUnfolded((all) => new Set([...all, id]));
  const {
    act,
    say,
    undo,
    close,
    setBack,
    forget,
    bringBack: bringAllBack,
    receipts,
    hidden,
    returning,
    returns,
    undone,
  } = useInboxActions(
    userId,
    inbox.data?.items,
    // Of a stack, the lines that the person left out are not checked now either.
    (card) => {
      const before = card && checksAt.current.get(card);
      if (before) check(linesOf(card), ({ id }) => before.get(id) ?? false);
    },
  );
  useEffect(() => {
    for (const sent of resumeMessages(userId))
      void sent.catch(() => say(NOT_SENT, "error")).then(() => refreshInbox(queryClient));
  }, [userId, queryClient, say]);
  // The queue says first whether there is a history.
  const history = useInboxHistory(view === "done" && numbers ? userId : null, hasHistory);
  const onShelf = view === "working" || view === "later" ? view : null;
  const shelf = useInbox(onShelf && userId, onShelf ?? "later", live);
  const source = view === "done" ? history : onShelf ? shelf : inbox;
  const [picked, setPicked] = useState<Pick>(link?.item ? { ...FIRST, seeds: [link.item] } : FIRST);
  /** The card of the queue to go back to from an old thing. */
  const [home, setHome] = useState<Pick>(FIRST);
  /** An old thing that is on no shelf any more. */
  const [gone, setGone] = useState("");
  const [list, setList] = useState<ListStart | null>(link?.list ? { tab: view } : null);
  /** The thing that opened last from the list, and the search that found it. */
  const searched = useRef({ id: "", text: "" });
  const panel = useInboxPanel(link);
  const { tabOf, tabOfLink } = useTabRules();
  const [frame, frameWidth] = useElementWidth<HTMLDivElement>();
  const [column, setColumn] = useState<HTMLDivElement | null>(null);
  /** The last press was in the panel: the arrow keys scroll there. */
  const pressed = useRef(false);
  /** When a key opened the item. */
  const moved = useRef(0);
  const [filter, setFilter] = useState<Filter>(link?.filter || ALL);
  /** The filter to go back to, and the place in its list. */
  const [previous, setPrevious] = useState(NO_FILTER_YET);
  const [newTask, setNewTask] = useState(false);
  const [help, setHelp] = useState(false);
  const mayStart = useCan("task.create.own");
  const mayDiscard = useCan("approval.cancel.any");
  const shift = useReducedMotion() ? 0 : 10;
  const phone = useIsPhone();
  /** The item whose message the person writes. */
  const [writing, setWriting] = useState("");
  /** Answers typed so far: the form unmounts while another item is open. */
  const drafts = useRef(new Map<string, QuestionFlowValues>());

  const isHere = ({ id }: InboxItem) => !hidden.has(id);
  const open = isStackId(filter) ? filter : (isOld ? home : picked).seeds.join("\n");
  /** All that waits, without the muted questions. The list has only what the filter shows. */
  const { queue, muted, mutedLines } = useMemo(() => {
    const items = (inbox.data?.items ?? []).filter(({ id }) => !hidden.has(id));
    const muted = mutedOf(items, inbox.data?.muted ?? [], hidden);
    const mutedLines = muted.flatMap(linesOf);
    const waiting = items.filter((item) => !mutedLines.includes(item));
    return { queue: cardsOf(waiting, open.split("\n")), muted, mutedLines };
  }, [inbox.data, hidden, open]);
  const counts = numbers && {
    ...numbers,
    muted: mutedLines.length,
    done: hasHistory ? null : numbers.closed,
  };
  /** The filter shows the things of this stack, one by one. */
  const oneByOne = queue.filter(isStack).find(({ id }) => id === filter);
  const inFilter = oneByOne?.lines ?? queue.filter((card) => matches(card, filter));
  const shown = view === "muted" ? mutedLines : (source.data?.items ?? []).filter(isHere);
  const listing: Card[] = isOld ? shown : inFilter;
  // A new question of an open session is the same item with a new id: its seeds overlap.
  const isPicked = (item: Card) => item.seeds.some((seed) => picked.seeds.includes(seed));
  const { item: last } = picked;
  // A reply takes one session of a pull request out of Done. The others stay, and are another thing.
  let found = listing.findIndex((item) =>
    view === "done" && last ? item.seeds.includes(last.id) : isPicked(item),
  );
  // A link opens its item, also when its filter does not have it any more.
  if (!isOld && found < 0 && !last && queue.some(isPicked)) setFilter(ALL);
  // An old thing that waits again stays open, in the queue. Its shelf can have it a little longer.
  const again = isOld && queue.flatMap(linesOf).find(isPicked);
  if (again) show(again);
  // The same for one that is muted. A link finds it too.
  const quiet = (isOld || !last) && found < 0 && mutedLines.find(isPicked);
  if (quiet) show(quiet);
  const isWriting = last !== undefined && writing === last.id && isHere(last);
  // It left, and it stays: while the person reads or writes in its panel, and an old thing until its
  // story says where it went. The last one stays behind the open list, also after an act there.
  const stays =
    last &&
    ((list && queue.length === 0) ||
      isWriting ||
      (((isOld && gone !== last.id) || (!isStack(last) && panel.isUsedFor(last))) &&
        linesOf(last).every(isHere)));
  // A question of its session has the same seeds. In its place, the next letters would be keys.
  const now = listing[found] ?? queue.find(isPicked);
  const other = isWriting && now && (now.id !== last.id || now.lane !== last.lane) ? now : null;
  const left = (found < 0 || other) && stays ? last : null;
  // The last thing of a stack left: the card that is now in its place opens.
  if (
    isStackId(filter) &&
    !oneByOne &&
    inbox.data &&
    (inbox.isFetchedAfterMount || !inbox.isFetching)
  ) {
    setFilter(previous.filter);
    // A link still opens its thing, wherever that is now.
    if (!left && (isOld || last))
      (isOld ? setHome : setPicked)({ ...FIRST, index: previous.index });
  }
  const others = listing.filter((item) => item !== other);
  // Done can have it on a page that is not here yet: its time says its place.
  const leftAt = left?.ended?.at;
  if (leftAt) found = others.filter(({ ended }) => ended && ended.at >= leftAt).length;
  else if (left) found = Math.min(picked.index, others.length);
  const items = left ? [...others.slice(0, found), left, ...others.slice(found)] : listing;
  // Only a link names it: the server says where it is. A list from an earlier visit cannot say that
  // it is not there.
  const [linked = ""] = last ? [] : picked.seeds;
  const isUnknown = found < 0 && linked !== "";
  const isStale = !source.data || (source.isFetching && !source.isFetchedAfterMount);
  const named = useLinkedItem(userId, isUnknown && !isStale ? linked : null);
  if (named.data && !named.data.lane) show(named.data);
  const isLoading =
    !inbox.data || !counts || (!source.data && !last) || (isUnknown && named.data === undefined);
  // The last thing of a shelf got its answer.
  if (isOld && !isLoading && !isUnknown && items.length === 0) toQueue();
  // The open item left: the next one takes its place.
  const index = found >= 0 ? found : isUnknown ? -1 : Math.min(picked.index, items.length - 1);
  const empty = list?.overEmpty || (!isOld && queue.length === 0 && !left);
  const selected = empty ? undefined : items[index];
  const stack = selected && isStack(selected) ? selected : undefined;
  // All lines are checked at the start. What comes later is not.
  if (stack && !stack.lines.some(({ id }) => checks.has(id))) check(stack.lines, () => true);
  // Before the next key: a late effect would take back what J or K just picked.
  useLayoutEffect(() => {
    if (selected) setPicked({ seeds: selected.seeds, index, item: selected });
    // Nothing shows now: the item that left must not come back with its panel.
    else setPicked((before) => (before.item ? FIRST : before));
  }, [selected, index]);
  useAnnounceLeft(inbox.data?.items, isOld || left ? undefined : selected, say);
  useWhereNow(isOld && source.data ? left : null, {
    // What waits again goes to the queue by itself.
    onFound: (now) => !now.lane && show(now),
    onGone: (id, why) => {
      say(why);
      setGone(id);
    },
  });
  // J and Next go on at the end of what is loaded.
  const isLast = history.hasNextPage && index === items.length - 1;
  const showMore = useStableHandler(history.showMore);
  useEffect(() => {
    if (isLast) showMore();
  }, [isLast, showMore]);
  useEffect(() => {
    if (isLoading || !empty) return;
    // The empty page has no filter: the next thing that comes must show.
    setFilter(ALL);
    setPicked(FIRST);
    setList((list) => (list?.overEmpty ? list : null));
  }, [isLoading, empty]);
  useEffect(() => {
    // New task opens ready to type: its editor is a chunk of its own.
    void loadComposerEditor().catch(() => {});
  }, []);

  // An item came while the person writes a task on the empty page: the text moves to the dialog.
  const waits = selected !== undefined;
  useEffect(() => {
    if (waits && document.activeElement?.closest("[data-inbox-zero]") && hasNewTaskDraft())
      setNewTask(true);
  }, [waits]);

  /** Opens a thing where it is now: what the person has from Later can wait again. */
  function show(item: Card, at = 0, on = tabNow(item)) {
    if (on === "queue" && !matches(item, filter)) setFilter(ALL);
    if (!isOld && on !== "queue") setHome(last ? picked : FIRST);
    setView(on);
    setPicked({ seeds: item.seeds, index: at, item });
  }
  function tabNow(item: Card): InboxTab {
    // While its answer is on its way, a question is on no line. So ask for its workflow.
    const workflow = isStack(item) ? null : workflowOf(item);
    if (workflow && muted.some(({ marks }) => marks[0]?.itemId === workflow.id)) return "muted";
    const now = queryClient.getQueryData<InboxResponse>(inboxKey(userId, "queue"));
    return now?.items.some(({ id }) => id === item.id) ? "queue" : shelfOf(item);
  }
  function toQueue(to = home) {
    setView("queue");
    setPicked(to);
  }
  const goBack = () => {
    toQueue();
    focusItem();
  };
  /** When the filter has nothing left, the list and J go on with all that waits. */
  const inView = isOld ? inFilter : items;
  const waiting: Card[] = inView.length > 0 ? inView : queue;
  const listed = isOld ? items : waiting;
  // The next question is loaded before it opens: it hears a fast key.
  useSessionApprovalRequest(listed[index + 1]?.approval?.id ?? "");
  const select = (next: number) => {
    const item = listed[next];
    // A thing from a link can be further down than the first pages.
    if (!item) return isLast ? showMore() : false;
    show(item, next, view);
  };
  useInboxAddress(
    isLoading || (isUnknown && !empty)
      ? null
      : {
          item: selected?.id ?? null,
          view: isOld ? view : null,
          tab: panel.open && selected && !stack ? panel.of(selected.seeds).active : null,
          filter: filter === ALL ? null : filter,
          list: !panel.inline && list !== null,
        },
    ({ item, view: on, tab, filter: to, list }, isBack) => {
      const goesHome = isOld && !on;
      // On the way back, the open item stays, or the one before the old thing comes again.
      const opens = isBack
        ? goesHome &&
          [...queue, ...queue.flatMap(linesOf)].some(({ seeds }) => seeds.includes(item ?? ""))
        : item !== selected?.id;
      // The step below can name an older filter: Back keeps the one that is on.
      if (!isBack) setFilter(to || ALL);
      // The open item keeps its place in the list, also when it does not wait any more.
      if (item && opens) setPicked({ ...FIRST, seeds: [item] });
      else if (goesHome) setPicked(home);
      // From one by one, Back and the main menu go to the stack.
      if (oneByOne && to !== filter && (isBack || !item))
        onFilter(isBack && previous !== NO_FILTER_YET ? previous.filter : to || ALL);
      setView(on ?? "queue");
      // From an old thing, Back opens the list again, at its row and with its search.
      const { id, text } = searched.current;
      const start: ListStart = isBack
        ? { tab: view, row: selected?.id, text: id === selected?.id ? text : "" }
        : { tab: on ?? "queue" };
      setList(list ? { ...start, overEmpty: !on && queue.length === 0 } : null);
      if (!tab) panel.close();
      else if (item && !isBack) panel.show([item], tab, null);
    },
    !panel.inline,
  );
  const onFilter = (next: Filter) => {
    // The way back from one by one is the stack, at the line that was open: it must show.
    const item = oneByOne ?? selected;
    if (!oneByOne) setPrevious({ filter, index });
    else if (index >= SHOWN) unfold(oneByOne);
    setFilter(next);
    // The open item stays when the filter has it. If not, the first one opens.
    setPicked(
      item && matches(item, next) ? { seeds: item.seeds, index, item, from: selected?.id } : FIRST,
    );
    // The open list shows what the filter has. A stack, and that nothing is left, is on the page.
    if (list && !oneByOne && queue.some((card) => matches(card, next))) return;
    setList(null);
    focusItem();
  };
  /** Shows the things of a stack one by one. */
  const openLines = (stack: Stack, item = stack.lines[0]!) => {
    const before = oneByOne ? previous.filter : filter;
    // The search finds what the filter hides.
    const back = matches(stack, before) ? before : ALL;
    const cards = queue.filter((card) => matches(card, back));
    setPrevious({ filter: back, index: cards.indexOf(stack) });
    setFilter(stack.id);
    setView("queue");
    setPicked({ seeds: item.seeds, index: 0, item });
    focusItem();
  };
  const takeBack = () =>
    undo((card) => {
      // A thing of the open stack is a line of it again. An open list keeps the focus.
      if (card && (!stack || stackIdOf(card) !== stack.id)) show(card);
      else if (!list) focusItem();
    });
  const startTask = () => {
    setList(null);
    const field = document.querySelector<HTMLElement>(
      "[data-inbox-zero] :is([role=textbox], textarea)",
    );
    if (field) field.focus();
    else setNewTask(true);
  };
  const onStarted = () => {
    setNewTask(false);
    say("The lead starts on it", "done");
    void refreshInbox(queryClient);
  };
  /** What starts again must not wait in Later: its result would come too late. */
  const wake = async (item: InboxItem) => {
    if (shelfOf(item) === "later") await markItems(userId, [item], { status: "open" });
  };
  const actNow: Act = (items, text, answer) => {
    // A mark needs no wake: Undo can take it back.
    if (typeof answer !== "function") return act(items, text, answer);
    act(items, text, async (item) => {
      await wake(item);
      return answer(item);
    });
  };
  /**
   * A follow-up went out. Its item waits for the agent now, and the next one takes its place. An old
   * thing stays open.
   */
  const onFollowedUp = useStableHandler(async (rootId: string) => {
    if (selected) await wake(selected).catch(() => {});
    await refreshInbox(queryClient);
    // A reply always takes it out of Done.
    const shelf = onShelf ?? "queue";
    const there = queryClient.getQueryData<InboxResponse>(inboxKey(userId, shelf))?.items;
    if (!selected || there?.some(({ id }) => id === selected.id)) return;
    say("Sent. It is in Working now", "done");
    setWriting("");
    // The person writes the next message already.
    if (isOld || draftOf(rootId)) return;
    setPicked((now) => (now.item?.id === selected.id ? { ...FIRST, index } : now));
    if (!panel.inline) panel.close();
  });
  /** From Later or Done, the thing goes to the queue again. If it is open, it stays open there. */
  const bringBack = async (item: InboxItem) => {
    await markItems(userId, [item], { status: "open" });
    forget([item]);
    await refreshQueue(queryClient, userId);
  };
  const openThing: ContextType<typeof OpenThing> = (thing, options) => {
    if (!selected) return undefined;
    const tab = tabOf(thing, sessionOf(selected)?.ref);
    return tab ? () => panel.openTab(selected.seeds, tab, options?.write) : undefined;
  };
  const onLink = (target: LinkPreviewTarget, from = selected && sessionOf(selected)?.ref) => {
    const tab = tabOfLink(target, from);
    if (tab && selected) panel.openTab(selected.seeds, tab);
    else window.open(linkPreviewOpenHref(target), "_blank", "noopener");
  };
  const toggleDetails = () => {
    if (!selected || stack) return false;
    if (panel.open) panel.close();
    else panel.show(selected.seeds, DETAILS, null);
  };
  const move = (by: 1 | -1) => (event: KeyboardEvent) => {
    if (event.repeat && event.timeStamp - moved.current < HOLD_MS) return;
    moved.current = event.timeStamp;
    if (select(index + by) === false) return false;
    // Also from the header or the main menu, the focus goes to the item.
    if (!isInPanel(document.activeElement)) focusItem();
  };
  const [next, before] = [move(1), move(-1)];
  const openList = (start?: Partial<ListStart>) => {
    if (!counts) return false;
    // The empty page has a button for each shelf with things, and for Done. The list opens there.
    const tab = empty
      ? (["working", "later", "muted", "done"] as const).find((id) => counts[id] !== 0)
      : view;
    if (!tab) return false;
    setList({ tab, overEmpty: empty, ...start });
  };
  const scrolls = () => {
    const focused = document.activeElement;
    // A press on text gives the focus to the page around the panel.
    const isAround = focused?.contains(document.querySelector("[data-inbox-panel]"));
    return isAround ? pressed.current : isInPanel(focused);
  };
  const waitsForAnswer = selected && !selected.ended && linesOf(selected)[0]?.approval;
  /** Why Done leaves things where they are. A question says it only when Done takes nothing. */
  const sayNoDone = (items: InboxItem[], isLater = false) => {
    const unsent = unsentText(items);
    if (unsent) say(unsent);
    else if (items.some(({ approval }) => approval) && takenBy(items, false).done.length === 0)
      say(
        `A question has no Done. Answer it, or use ${isLater ? "Bring back" : "Later"}${mayDiscard ? " or Discard" : ""}.`,
      );
  };
  useInboxKeys({
    j: next,
    ArrowDown: (event) => !scrolls() && next(event),
    k: before,
    ArrowUp: (event) => !scrolls() && before(event),
    z: takeBack,
    n: mayStart ? startTask : undefined,
    c: mayStart ? startTask : undefined,
    d: toggleDetails,
    q: () => openList(),
    "/": () => openList({ search: true }),
    x: () => (selected && linesOf(selected).some(canSelect) ? openList({ selects: true }) : false),
    Escape: () => {
      // The feedback card, and a panel with the focus, close with their own Escape.
      if (document.querySelector(OPEN_OVERLAY) || isInPanel(document.activeElement)) return false;
      if (isOld) goBack();
      else if (oneByOne) onFilter(previous.filter);
      else return false;
    },
    "?": () => setHelp(true),
    // A Done button hears E itself.
    e: waitsForAnswer ? () => sayNoDone(linesOf(selected), view === "later") : undefined,
  });

  if (isLoading) {
    const failed = [inbox, source, named].find(({ data, isError }) => isError && !data);
    return failed ? <LoadFailed onRetry={() => void failed.refetch()} /> : <FirstLoad />;
  }
  const { data } = inbox;
  // An older server only knows whether any shelf was cut.
  const truncated = data.queueTruncated ?? data.truncated;
  const plus = truncated ? "+" : "";
  const back = selected && returns.get(selected.id);
  /** An older server has no Mute. */
  const workflow = data.muted && !isOld && selected && workflowOf(selected);
  const onMute = workflow
    ? () => {
        // From one by one, Undo opens the stack.
        act([muteOf(workflow)], "Muted", { status: "dismissed" }, oneByOne ?? selected);
        // The next card opens, also while the panel is in use. Cards before it can leave too.
        const cards = oneByOne ? queue.filter((card) => matches(card, previous.filter)) : items;
        const before = cards.slice(0, oneByOne ? cards.indexOf(oneByOne) : index);
        const stay = before.filter((card) => workflowOf(card)?.id !== workflow.id);
        setPicked({ ...FIRST, index: stay.length });
      }
    : undefined;
  const keySheet = keySheetGroups({
    start: mayStart,
    discard: mayDiscard,
    mute: data.muted !== undefined,
  });
  const theFilter: ComponentProps<typeof InboxFilter> = {
    items: left && !other ? [...queue, left] : queue,
    stack: oneByOne,
    truncated,
    filter,
    previous: previous.filter,
    onFilter,
  };
  const hasBar = phone && !empty;
  const lines: ComponentProps<typeof Receipts> = {
    receipts,
    onUndo: takeBack,
    // Their button goes away: the focus goes on from the item.
    onClose: (receipt) => {
      close(receipt);
      if (!list) focusItem();
    },
    onShow: (item) => {
      const has = (card: Card) => linesOf(card).some(({ id }) => id === item.id);
      const card = (oneByOne ? undefined : queue.find(has)) ?? item;
      setBack((back) => back.filter(({ id }) => !linesOf(card).some((line) => line.id === id)));
      setList(null);
      show(card);
      focusItem();
    },
  };
  const theList: ListProps = {
    userId,
    start: list,
    onStart: (start) => setList(start && { ...start, overEmpty: empty }),
    items: waiting,
    queue,
    muted: muted.filter(({ id }) => !returning.has(id)),
    truncated,
    counts,
    hasHistory,
    hidden: new Set([...hidden, ...returning]),
    current: selected,
    onPick: (item, text = "") => {
      setList(null);
      searched.current = { id: item.id, text };
      const stack = queue.find((card): card is Stack => isStack(card) && card.lines.includes(item));
      if (stack) openLines(stack, item);
      else show(item);
    },
    onBringBack: bringAllBack,
    act,
    onUndo: takeBack,
    onNoDone: sayNoDone,
    returns,
    undone,
    receipts: list && <ListReceipts {...lines} page={column} />,
    keySheet,
    filter: hasBar && !isOld ? theFilter : undefined,
    onNewTask: hasBar && mayStart ? startTask : undefined,
  };
  const toTheQueue = isOld ? (
    <BackToQueue count={`${waiting.length}${plus}`} onClick={goBack} />
  ) : null;
  const icon = isOld ? SHELVES[view].icon : LANES.find(({ id }) => id === selected?.lane)?.icon;
  const counter = (
    <>
      {phone && toTheQueue}
      {phone && !isOld && oneByOne ? (
        <BackToStack stack={oneByOne} onClick={() => onFilter(previous.filter)} />
      ) : null}
      <InboxList {...theList} tab={view} open={list !== null}>
        {phone && isOld ? null : (
          <Counter
            index={index}
            cards={listed}
            plus={isOld ? (history.hasNextPage ? "+" : "") : plus}
            // The pill of the header says it on a wide screen.
            filter={phone && !oneByOne && filter !== ALL ? labelOf(filter) : undefined}
            icon={phone && oneByOne ? undefined : icon}
          />
        )}
      </InboxList>
    </>
  );
  const steps = {
    prev: <Step item={listed[index - 1]} side="prev" onClick={() => select(index - 1)} />,
    next: <Step item={listed[index + 1]} side="next" onClick={() => select(index + 1)} />,
  };
  return (
    <>
      {empty || hasBar ? null : (
        <InboxHeader
          left={toTheQueue ?? <InboxFilter {...theFilter} />}
          {...steps}
          right={
            <>
              {mayStart ? <NewTaskButton onClick={startTask} /> : null}
              {selected && !stack ? (
                <DetailsButton open={panel.open} onClick={toggleDetails} />
              ) : null}
            </>
          }
        >
          {counter}
        </InboxHeader>
      )}
      {inbox.isError || source.isError ? (
        <output className="border-b px-4 py-1.5 text-center text-xs text-muted-foreground">
          Not live: the swarm does not answer. You see the last list it sent.
        </output>
      ) : null}
      <OpenThing.Provider value={openThing}>
        <LinkPreviewScope>
          <LinkPreviewOpener open={onLink}>
            <div
              ref={frame}
              onPointerDownCapture={(event) => {
                pressed.current = isInPanel(event.target as Element);
              }}
              className="flex min-h-0 flex-1 overflow-hidden"
            >
              <div ref={setColumn} className="relative flex min-w-0 flex-1 overflow-hidden">
                <AnimatePresence mode="popLayout" initial={false}>
                  <StagePart
                    key={
                      selected
                        ? // A question from Later can wait again while the person writes its answer.
                          `${selected.id}:${selected.approval ? "" : selected.lane}:${back?.key}`
                        : empty
                          ? "zero"
                          : isUnknown
                            ? "gone"
                            : "no-match"
                    }
                    initial={{ opacity: 0, y: shift }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: -shift }}
                    transition={{ duration: 0.2, ease: SNAPPY }}
                    className="flex min-h-0 min-w-0 flex-1 flex-col"
                  >
                    {stack ? (
                      <OpenStack
                        stack={stack}
                        checks={checks}
                        onCheck={(lines, on) => check(lines, () => on)}
                        unfolded={unfolded.has(stack.id)}
                        onUnfold={() => unfold(stack)}
                        from={picked.from}
                        returns={returns}
                        // Or it is what is left after an act.
                        isEarly={
                          picked.item?.id !== stack.id ||
                          linesOf(picked.item).length > stack.lines.length
                        }
                        act={(items, text, answer) => {
                          checksAt.current.set(stack, checks);
                          act(items, text, answer, stack);
                          // What is left is checked again.
                          check(stack.lines, () => true);
                        }}
                        onNoDone={sayNoDone}
                        onMute={onMute}
                        onOpen={(line) => openLines(stack, line)}
                      />
                    ) : selected ? (
                      <OpenItem
                        item={selected}
                        // The story of an item that left does not change here any more.
                        listAt={left ? null : source.dataUpdatedAt}
                        userId={userId}
                        draft={{
                          values: drafts.current.get(selected.id) ?? {},
                          onChange: (values) => drafts.current.set(selected.id, values),
                        }}
                        error={back?.error}
                        act={actNow}
                        onNoDone={sayNoDone}
                        onWrite={(writes) => setWriting(writes ? selected.id : "")}
                        news={isWriting && left ? newsOf(other) : undefined}
                        openTab={panel.open ? panel.of(selected.seeds).active : null}
                        onBringBack={() =>
                          bringBack(selected).catch(() =>
                            say("Not brought back. Try again.", "error"),
                          )
                        }
                        onMute={onMute}
                      />
                    ) : empty ? (
                      <Zero {...theList} onStarted={onStarted} />
                    ) : isUnknown ? (
                      <Gone onShow={() => toQueue(FIRST)} />
                    ) : (
                      <NoMatch filter={filter} count={queue.length} onClear={() => onFilter(ALL)} />
                    )}
                  </StagePart>
                </AnimatePresence>
                {/* Next to the panel, and not over its composer. */}
                {hasBar || list ? null : <Receipts {...lines} />}
              </div>
              {selected ? (
                <SidePanel
                  // It comes back with the next single card.
                  open={panel.open && !stack}
                  frame={frameWidth}
                  panel={panel}
                  item={selected}
                  userId={userId}
                  onLink={onLink}
                  onFollowedUp={onFollowedUp}
                />
              ) : null}
            </div>
          </LinkPreviewOpener>
        </LinkPreviewScope>
      </OpenThing.Provider>
      {hasBar ? (
        // The open list lies over the bar, and has the lines itself.
        <PhoneBar counter={counter} {...steps} lines={list ? undefined : lines} />
      ) : null}
      <NewTaskDialog open={newTask} onOpenChange={setNewTask} onStarted={onStarted} />
      <ShortcutSheet
        open={help}
        onOpenChange={setHelp}
        groups={keySheet}
        onCloseAutoFocus={focusItemAfter}
      />
    </>
  );
}

/** One thing. Its story comes after it. */
function OpenItem({ listAt, ...props }: Omit<ItemProps, "onWaits"> & { listAt: number | null }) {
  const { item, userId } = props;
  /** A message is not sent. */
  const [waits, setWaits] = useState(false);
  const { data: story } = useInboxStory(userId, item, listAt);
  // The line shows a thing with events already.
  const told = new Set(story?.events.map(({ thing }) => `${thing.kind}:${thing.ref}`));
  const things = (story?.things ?? []).filter(({ kind, ref }) => !told.has(`${kind}:${ref}`));
  return (
    <OpenCard
      card={item}
      story={story && waits ? { ...story, next: ["Moves to Working"] } : story}
      things={things}
      answer={<ItemAnswer {...props} onWaits={setWaits} />}
    >
      <Item item={item} act={props.act} onBringBack={props.onBringBack} onMute={props.onMute} />
    </OpenCard>
  );
}

/**
 * Says why the open approval left when this page did not answer it: a teammate was first, or its
 * time ended.
 */
function useAnnounceLeft(
  /** All that waits on the server, also what this page took out already. */
  items: InboxItem[] | undefined,
  /** Not when it stays open after it left. */
  selected: Card | undefined,
  say: (text: string) => void,
) {
  const whyLeft = useWhyLeft();
  const open = useRef(selected);
  useEffect(() => {
    const left = open.current;
    open.current = selected;
    if (!left?.approval || !items || items.some(({ id }) => id === left.id)) return;
    void whyLeft(left.approval.id).then((text) => text && say(text));
  }, [items, selected, say, whyLeft]);
}

/** Asks the server where an old thing is now that left its shelf, or why it is on none. */
function useWhereNow(
  lost: InboxItem | null,
  on: { onFound: (now: InboxItem) => void; onGone: (id: string, why: string) => void },
) {
  const whyLeft = useWhyLeft();
  const [onFound, onGone] = [useStableHandler(on.onFound), useStableHandler(on.onGone)];
  // biome-ignore lint/correctness/useExhaustiveDependencies: once for each thing.
  useEffect(() => {
    if (!lost) return;
    let isLost = true;
    void (async () => {
      const now = await findInboxItem(lost.id, lost.ended !== undefined);
      const why = now ? null : lost.approval && (await whyLeft(lost.approval.id));
      // The person went on, or it is there again.
      if (!isLost) return;
      if (now) onFound(now);
      else onGone(lost.id, why ?? "It left the inbox");
      // Without an answer, it stays open.
    })().catch(() => {});
    return () => {
      isLost = false;
    };
  }, [lost?.id]);
}
