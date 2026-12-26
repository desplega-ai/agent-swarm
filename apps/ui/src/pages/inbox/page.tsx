/** The inbox: what waits for you, one thing at a time. */

import { useQueryClient } from "@tanstack/react-query";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { type ContextType, useEffect, useRef, useState } from "react";
import { api } from "@/api/client";
import { inboxKey, refreshInbox, useInbox, useInboxStory } from "@/api/hooks/use-inbox";
import type { InboxItem, InboxResponse, InboxShelf } from "@/api/types";
import { FeatureFlagRoute } from "@/components/layout/feature-flag-route";
import { LinkPreviewOpener, LinkPreviewScope } from "@/components/link-preview/link-preview-state";
import { AnimatedReveal } from "@/components/shared/animated-reveal";
import { BorderBeam } from "@/components/shared/border-beam";
import type { QuestionFlowValues } from "@/components/shared/question-flow";
import { ShortcutSheet } from "@/components/shared/questions/keyboard";
import { useCurrentUser } from "@/contexts/current-user-context";
import { useElementWidth } from "@/hooks/use-element-width";
import { useInboxRealtime } from "@/hooks/use-inbox-realtime";
import { useIsPhone } from "@/hooks/use-mobile";
import { usePhoneApp } from "@/hooks/use-phone-app";
import { useStableHandler } from "@/hooks/use-stable-handler";
import { OPEN_OVERLAY } from "@/lib/approval-shortcuts";
import { composerDraftStorageKey, composerDrafts } from "@/lib/composer-drafts";
import { shelfOf, stepOf } from "@/lib/inbox-names";
import { type LinkPreviewTarget, linkPreviewOpenHref } from "@/lib/link-preview";
import { useCan } from "@/lib/use-can";
import { cn } from "@/lib/utils";
import { FirstLoad, Gone, LoadFailed, NobodyPicked, Zero } from "./inbox-empty";
import { ALL, type Filter, InboxFilter, matches, NoMatch } from "./inbox-filter";
import {
  BackToQueue,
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
import { Receipts } from "./inbox-receipts";
import { OpenThing, RelatedThings } from "./inbox-source";
import { CenterStage } from "./inbox-stage";
import { Timeline } from "./inbox-timeline";
import { type Act, markItems, useInboxActions, useWhyLeft } from "./use-inbox-actions";
import { useInboxAddress, useInboxLink } from "./use-inbox-address";
import { focusItem, focusItemAfter, useTakesFocus } from "./use-inbox-focus";
import { keySheetGroups, useInboxKeys } from "./use-inbox-keys";
import { DETAILS, isInPanel, useInboxPanel } from "./use-inbox-panel";

const SNAPPY = [0.2, 0, 0, 1] as const;

/** A held J waits until the item before is gone, which takes 200 ms. */
const HOLD_MS = 250;

/** The route: the page, and its requests, exist only while the `AS_FF_NEW_INBOX` flag is on. */
export default function InboxPage() {
  return (
    <FeatureFlagRoute flag="NEW_INBOX">
      {/* Full bleed: the header reaches the edges of the page. */}
      <div className="-mx-4 -mb-4 flex min-h-0 flex-1 flex-col md:-mx-6 md:-mb-6 md:border-t">
        <div className="@container/bar relative flex min-h-0 flex-1 flex-col">
          <InboxOfPerson />
        </div>
      </div>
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

/** The open item. */
interface Pick {
  /** Its needs, or only the id that a link names. */
  seeds: string[];
  /** Its place in the list: the next item takes it when this one leaves. */
  index: number;
  /** The item as the list had it last. Not there while only a link names it. */
  item?: InboxItem;
}
const FIRST: Pick = { seeds: [], index: 0 };

function InboxView({ userId, followsLink }: { userId: string; followsLink: boolean }) {
  const queryClient = useQueryClient();
  const address = useInboxLink();
  const [link] = useState(followsLink ? address : null);
  /** The shelf that J and K walk. Another one than the queue has only old things. */
  const [view, setView] = useState<InboxShelf>(link?.view ?? "queue");
  const isOld = view !== "queue";
  const live = useInboxRealtime(userId);
  const inbox = useInbox(userId, "queue", live);
  const { act, say, undo, close, setBack, receipts, hidden, returns } = useInboxActions(
    userId,
    inbox.data?.items,
  );
  const shelf = useInbox(isOld ? userId : null, view, live);
  const source = isOld ? shelf : inbox;
  const [picked, setPicked] = useState<Pick>(link?.item ? { ...FIRST, seeds: [link.item] } : FIRST);
  /** The item of the queue to go back to from an old thing. */
  const [home, setHome] = useState<Pick>(FIRST);
  /** An old thing that is on no shelf any more. */
  const [gone, setGone] = useState("");
  const [list, setList] = useState<ListStart | null>(link?.list ? { tab: view } : null);
  const panel = useInboxPanel(link);
  const { tabOf, tabOfLink } = useTabRules();
  const [frame, frameWidth] = useElementWidth<HTMLDivElement>();
  /** The last press was in the panel: the arrow keys scroll there. */
  const pressed = useRef(false);
  /** When a key opened the item. */
  const moved = useRef(0);
  const [filter, setFilter] = useState<Filter>(link?.filter || ALL);
  const [newTask, setNewTask] = useState(false);
  const [help, setHelp] = useState(false);
  const mayStart = useCan("task.create.own");
  const mayDiscard = useCan("approval.cancel.any");
  const shift = useReducedMotion() ? 0 : 10;
  const phone = useIsPhone();
  /** Answers typed so far: the form unmounts while another item is open. */
  const drafts = useRef(new Map<string, QuestionFlowValues>());

  const isHere = ({ id }: InboxItem) => !hidden.has(id);
  /** All that waits. The list has only what the filter shows. */
  const queue = (inbox.data?.items ?? []).filter(isHere);
  const inFilter = queue.filter((item) => matches(item, filter));
  const listing = isOld ? (shelf.data?.items ?? []).filter(isHere) : inFilter;
  // A new question of an open session is the same item with a new id: its seeds overlap.
  const isPicked = (item: InboxItem) => item.seeds.some((seed) => picked.seeds.includes(seed));
  let found = listing.findIndex(isPicked);
  const { item: last } = picked;
  // A link opens its item, also when its filter does not have it any more.
  if (!isOld && found < 0 && !last && queue.some(isPicked)) setFilter(ALL);
  // An old thing that waits again stays open, in the queue.
  const again = isOld && found < 0 && queue.find(isPicked);
  if (again) show(again);
  // It left, and it stays: while the person reads or writes in its panel, as the last one behind the
  // open list, and an old thing until its story says where it went.
  const stays =
    last && ((isOld && gone !== last.id) || panel.isUsedFor(last) || (list && queue.length === 0));
  const left = found < 0 && stays && isHere(last) ? last : null;
  if (left) found = Math.min(picked.index, listing.length);
  const items = left ? [...listing.slice(0, found), left, ...listing.slice(found)] : listing;
  // Only a link names it. A list from an earlier visit cannot say that it does not wait.
  const isUnknown = found < 0 && !last && picked.seeds.length > 0;
  const isLoading =
    !inbox.data ||
    (!source.data && !last) ||
    (isUnknown && source.isFetching && !source.isFetchedAfterMount);
  // The last thing of a shelf got its answer.
  if (isOld && !isLoading && !isUnknown && items.length === 0) toQueue();
  // The open item left: the next one takes its place.
  const index = found >= 0 ? found : isUnknown ? -1 : Math.min(picked.index, items.length - 1);
  const empty = list?.overEmpty || (!isOld && queue.length === 0 && !left);
  const selected = empty ? undefined : items[index];
  useEffect(() => {
    if (selected) setPicked({ seeds: selected.seeds, index, item: selected });
    // Nothing shows now: the item that left must not come back with its panel.
    else setPicked((before) => (before.item ? FIRST : before));
  }, [selected, index]);
  useAnnounceLeft(inbox.data?.items, isOld ? undefined : selected, say);
  useWhereNow(isOld && source.data ? left : null, {
    // What waits again goes to the queue by itself.
    onFound: (now) => !now.lane && show(now),
    onGone: (id, why) => {
      say(why);
      setGone(id);
    },
  });
  useEffect(() => {
    if (isLoading || !empty) return;
    // The empty page has no filter: the next thing that comes must show.
    setFilter(ALL);
    setPicked(FIRST);
    setList(null);
  }, [isLoading, empty]);
  useEffect(() => {
    // New task opens ready to type: its editor is a chunk of its own.
    void import("@/components/sessions/composer-editor").catch(() => {});
  }, []);

  // An item came while the person writes a task on the empty page: the text moves to the dialog.
  const waits = selected !== undefined;
  useEffect(() => {
    if (waits && document.activeElement?.closest("[data-inbox-zero]") && hasNewTaskDraft())
      setNewTask(true);
  }, [waits]);

  /** Opens a thing where it is now: what the person has from Later can wait again. */
  function show(item: InboxItem, at = 0, on = waitsNow(item) ? "queue" : shelfOf(item)) {
    if (on === "queue" && !matches(item, filter)) setFilter(ALL);
    if (!isOld && on !== "queue") setHome(picked);
    setView(on);
    setPicked({ seeds: item.seeds, index: at, item });
  }
  function waitsNow({ id }: InboxItem) {
    const now = queryClient.getQueryData<InboxResponse>(inboxKey(userId, "queue"));
    return now?.items.some((item) => item.id === id);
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
  const waiting = inView.length > 0 ? inView : queue;
  const listed = isOld ? items : waiting;
  const select = (next: number) => {
    const item = listed[next];
    if (!item) return false;
    show(item, next, view);
  };
  useInboxAddress(
    isLoading || (isUnknown && !empty)
      ? null
      : {
          item: selected?.id ?? null,
          view: isOld ? view : null,
          tab: panel.open && selected ? panel.of(selected.seeds).active : null,
          filter: filter === ALL ? null : filter,
          list: !panel.inline && list !== null,
        },
    ({ item, view: on, tab, filter, list }, isBack) => {
      const goesHome = isOld && !on;
      // On the way back, the open item stays, or the one before the old thing comes again.
      const opens = isBack
        ? goesHome && queue.some(({ seeds }) => seeds.includes(item ?? ""))
        : item !== selected?.id;
      setFilter(filter || ALL);
      // The open item keeps its place in the list, also when it does not wait any more.
      if (item && opens) setPicked({ ...FIRST, seeds: [item] });
      else if (goesHome) setPicked(home);
      setView(on ?? "queue");
      setList(list ? { tab: on ?? "queue" } : null);
      if (!tab) panel.close();
      else if (item && !isBack) panel.show([item], tab, null);
    },
    !panel.inline,
  );
  const onFilter = (next: Filter) => {
    setFilter(next);
    // The open item stays when the filter has it. If not, the first one opens.
    if (selected && !matches(selected, next)) setPicked(FIRST);
    focusItem();
  };
  const takeBack = () => undo(show);
  const startTask = () => {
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
    const there = queryClient.getQueryData<InboxResponse>(inboxKey(userId, view))?.items;
    if (!selected || there?.some(({ id }) => id === selected.id)) return;
    say("Sent. It is in Working now", "done");
    // The person writes the next message already.
    if (isOld || composerDrafts.get(composerDraftStorageKey(`session:${rootId}`)).trim()) return;
    setPicked((now) => (now.item?.id === selected.id ? { ...FIRST, index } : now));
    if (!panel.inline) panel.close();
  });
  /** From Later or Closed, the thing goes to the queue again. If it is open, it stays open there. */
  const bringBack = async (item: InboxItem) => {
    await markItems(userId, [item], { status: "open" });
    await refreshInbox(queryClient);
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
    if (!selected) return false;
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
  const openList = (search = false) => {
    const counts = inbox.data?.counts;
    // The empty page has a button for each shelf with things, and the list opens there.
    const tab = empty ? (["working", "later", "closed"] as const).find((id) => counts?.[id]) : view;
    if (!tab) return false;
    setList({ tab, search, overEmpty: empty });
  };
  const scrolls = () => {
    const focused = document.activeElement;
    // A press on text gives the focus to the page around the panel.
    const isAround = focused?.contains(document.querySelector("[data-inbox-panel]"));
    return isAround ? pressed.current : isInPanel(focused);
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
    "/": () => openList(true),
    // The feedback card, and a panel with the focus, close with their own Escape.
    Escape: isOld
      ? () =>
          !document.querySelector(OPEN_OVERLAY) && !isInPanel(document.activeElement) && goBack()
      : undefined,
    "?": () => setHelp(true),
    // A Done button hears E itself.
    e: selected?.approval
      ? () =>
          say(
            `A question has no Done. Answer it, or use ${isOld ? "Bring back" : "Later"}${mayDiscard ? " or Discard" : ""}.`,
          )
      : undefined,
  });

  if (isLoading) {
    const failed = [inbox, source].find(({ data, isError }) => isError && !data);
    return failed ? <LoadFailed onRetry={() => void failed.refetch()} /> : <FirstLoad />;
  }
  const { data } = inbox;
  // An older server only knows whether any shelf was cut.
  const truncated = data.queueTruncated ?? data.truncated;
  const plus = truncated ? "+" : "";
  const back = selected && returns.get(selected.id);
  const theList: ListProps = {
    userId,
    start: list,
    onStart: (start) => setList(start && { ...start, overEmpty: empty }),
    items: waiting,
    queue,
    truncated,
    counts: data.counts,
    hidden,
    current: selected,
    onPick: (item) => {
      setList(null);
      show(item);
    },
    onBringBack: bringBack,
  };
  const toTheQueue = isOld ? (
    <BackToQueue count={`${waiting.length}${plus}`} onClick={goBack} />
  ) : null;
  return (
    <>
      {empty ? null : (
        <InboxHeader
          left={
            isOld ? (
              !phone && toTheQueue
            ) : (
              <InboxFilter
                items={left ? [...queue, left] : queue}
                truncated={truncated}
                filter={filter}
                onFilter={onFilter}
              />
            )
          }
          prev={<Step item={listed[index - 1]} side="prev" onClick={() => select(index - 1)} />}
          next={<Step item={listed[index + 1]} side="next" onClick={() => select(index + 1)} />}
          right={
            <>
              {mayStart ? <NewTaskButton onClick={startTask} /> : null}
              {selected ? <DetailsButton open={panel.open} onClick={toggleDetails} /> : null}
            </>
          }
        >
          {phone && toTheQueue}
          <InboxList {...theList} tab={view} open={list !== null}>
            {phone && isOld ? null : (
              <Counter
                index={index}
                count={`${listed.length}${isOld ? "" : plus}`}
                icon={
                  isOld ? SHELVES[view].icon : LANES.find(({ id }) => id === selected?.lane)?.icon
                }
              />
            )}
          </InboxList>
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
              <div className="relative flex min-w-0 flex-1 overflow-hidden">
                <AnimatePresence mode="popLayout" initial={false}>
                  <motion.div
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
                    {selected ? (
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
                        onBringBack={() =>
                          bringBack(selected).catch(() =>
                            say("Not brought back. Try again.", "error"),
                          )
                        }
                      />
                    ) : empty ? (
                      <Zero {...theList} onStarted={onStarted} />
                    ) : isUnknown ? (
                      <Gone onShow={() => toQueue(FIRST)} />
                    ) : (
                      <NoMatch filter={filter} count={queue.length} onClear={() => onFilter(ALL)} />
                    )}
                  </motion.div>
                </AnimatePresence>
                {/* Next to the panel, and not over its composer. */}
                <Receipts
                  receipts={receipts}
                  onUndo={takeBack}
                  // Their button goes away: the focus goes on from the item.
                  onClose={(receipt) => {
                    close(receipt);
                    focusItem();
                  }}
                  onShow={(item) => {
                    setBack((back) => back.filter(({ id }) => id !== item.id));
                    show(item);
                    focusItem();
                  }}
                />
              </div>
              {selected ? (
                <SidePanel
                  open={panel.open}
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
      <NewTaskDialog open={newTask} onOpenChange={setNewTask} onStarted={onStarted} />
      <ShortcutSheet
        open={help}
        onOpenChange={setHelp}
        groups={keySheetGroups({ start: mayStart, discard: mayDiscard })}
        onCloseAutoFocus={focusItemAfter}
      />
    </>
  );
}

/** The item on its line, in the middle of the stage. Its story comes after it. */
function OpenItem({ listAt, ...props }: ItemProps & { listAt: number | null }) {
  const { item, userId } = props;
  const { data: story } = useInboxStory(userId, item.id, listAt);
  const card = useTakesFocus<HTMLElement>();
  /** The question and its answer. What comes under them does not move them. */
  const question = useRef<HTMLDivElement | null>(null);
  const bar = useIsPhone() && !item.approval;
  // The line shows a thing with events already.
  const told = new Set(story?.events.map(({ thing }) => `${thing.kind}:${thing.ref}`));
  const things = (story?.things ?? []).filter(({ kind, ref }) => !told.has(`${kind}:${ref}`));
  /** It does not wait: the card has a plain border, and the light is only for what needs you. */
  const step = stepOf(item);
  return (
    <>
      <CenterStage target={question} label={item.title}>
        <div className="@container/item mx-auto w-full max-w-[47.5rem] px-3 md:px-6">
          <Timeline item={item} story={story} step={step}>
            <article
              ref={card}
              data-inbox-card=""
              tabIndex={-1}
              aria-label={item.title}
              className={cn(
                "relative rounded-xl border bg-card shadow-md outline-none",
                !step && "border-primary/40",
              )}
            >
              {/* The same light as on a question that waits for you. */}
              {step ? null : <BorderBeam />}
              {/* Ties the card to its mark on the line. */}
              <span
                aria-hidden
                className={cn(
                  "absolute top-[31px] -left-4 h-0.5 w-4 max-md:hidden",
                  step ? "bg-foreground/25" : "bg-primary/40",
                )}
              />
              <div
                ref={question}
                className="group/item flex flex-col gap-5 p-5 max-md:gap-4 max-md:p-4"
              >
                <Item item={item} act={props.act} onBringBack={props.onBringBack} />
                {bar ? null : <ItemAnswer {...props} bar={false} />}
              </div>
              <AnimatedReveal
                open={things.length > 0}
                // The band of the answer is not between them.
                className={cn(bar && "border-t")}
              >
                <RelatedThings things={things} />
              </AnimatedReveal>
            </article>
          </Timeline>
        </div>
      </CenterStage>
      {bar ? <ItemAnswer {...props} bar /> : null}
    </>
  );
}

/**
 * Says why the open approval left when this page did not answer it: a teammate was first, or its
 * time ended.
 */
function useAnnounceLeft(
  /** All that waits on the server, also what this page took out already. */
  items: InboxItem[] | undefined,
  selected: InboxItem | undefined,
  say: (text: string) => void,
) {
  const whyLeft = useWhyLeft();
  const open = useRef(selected);
  /** It can stay open after it left: say it once. */
  const said = useRef("");
  useEffect(() => {
    const left = open.current;
    open.current = selected;
    if (!left?.approval || !items || items.some(({ id }) => id === left.id)) return;
    if (said.current === left.id) return;
    said.current = left.id;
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
      const now = await api.fetchInboxStory(lost.id).catch(() => null);
      const why = now ? null : lost.approval && (await whyLeft(lost.approval.id));
      // The person went on, or it is there again.
      if (!isLost) return;
      if (now) onFound({ ...now, title: lost.title });
      else onGone(lost.id, why ?? "It left the inbox");
    })();
    return () => {
      isLost = false;
    };
  }, [lost?.id]);
}
