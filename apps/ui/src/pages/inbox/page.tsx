/** The inbox: what waits for you, one thing at a time. */

import { useQueryClient } from "@tanstack/react-query";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { type ContextType, useEffect, useRef, useState } from "react";
import { inboxKey, refreshInbox, useInbox, useInboxStory } from "@/api/hooks/use-inbox";
import type { InboxItem, InboxResponse } from "@/api/types";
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
import { composerDraftStorageKey, composerDrafts } from "@/lib/composer-drafts";
import { type LinkPreviewTarget, linkPreviewOpenHref } from "@/lib/link-preview";
import { useCan } from "@/lib/use-can";
import { cn } from "@/lib/utils";
import { FirstLoad, Gone, LoadFailed, NobodyPicked, Zero } from "./inbox-empty";
import { ALL, type Filter, InboxFilter, matches, NoMatch } from "./inbox-filter";
import { Counter, DetailsButton, InboxHeader, LANES, NewTaskButton, Step } from "./inbox-header";
import { Item, ItemAnswer, type ItemProps, sessionOf } from "./inbox-item";
import { InboxList, type ListProps, type ListStart } from "./inbox-list";
import { hasNewTaskDraft, NewTaskDialog } from "./inbox-new-task";
import { SidePanel, useTabRules } from "./inbox-panel";
import { Receipts } from "./inbox-receipts";
import { OpenThing, RelatedThings } from "./inbox-source";
import { CenterStage } from "./inbox-stage";
import { Timeline } from "./inbox-timeline";
import { markItems, useInboxActions, useWhyLeft } from "./use-inbox-actions";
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
  const { data, dataUpdatedAt, isError, isFetching, isFetchedAfterMount, refetch } = useInbox(
    userId,
    "queue",
    useInboxRealtime(userId),
  );
  const { act, say, undo, close, setBack, receipts, hidden, returns } = useInboxActions(
    userId,
    data?.items,
  );
  const address = useInboxLink();
  const [link] = useState(followsLink ? address : null);
  const [picked, setPicked] = useState<Pick>(link?.item ? { ...FIRST, seeds: [link.item] } : FIRST);
  const [list, setList] = useState<ListStart | null>(link?.list ? { tab: "queue" } : null);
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
  /** Answers typed so far: the form unmounts while another item is open. */
  const drafts = useRef(new Map<string, QuestionFlowValues>());

  /** All that waits. The list has only what the filter shows. */
  const queue = (data?.items ?? []).filter((item) => !hidden.has(item.id));
  const items = queue.filter((item) => matches(item, filter));
  // A new question of an open session is the same item with a new id: its seeds overlap.
  const isPicked = (item: InboxItem) => item.seeds.some((seed) => picked.seeds.includes(seed));
  let found = items.findIndex(isPicked);
  const { item: last } = picked;
  // A link opens its item, also when its filter does not have it any more.
  if (found < 0 && !last && queue.some(isPicked)) setFilter(ALL);
  // It left, and it stays until the person goes on: while they read or write in its panel, and as
  // the last one behind the open list.
  const stays = last && (panel.isUsedFor(last) || (list && queue.length === 0));
  const left = found < 0 && stays && !hidden.has(last.id) ? last : null;
  if (left) {
    found = Math.min(picked.index, items.length);
    items.splice(found, 0, left);
  }
  // Only a link names it. A list from an earlier visit cannot say that it does not wait.
  const isUnknown = found < 0 && !last && picked.seeds.length > 0;
  const isLoading = !data || (isUnknown && isFetching && !isFetchedAfterMount);
  // The open item left: the next one takes its place.
  const index = found >= 0 ? found : isUnknown ? -1 : Math.min(picked.index, items.length - 1);
  const empty = list?.overEmpty || (queue.length === 0 && !left);
  const selected = empty ? undefined : items[index];
  useEffect(() => {
    if (selected) setPicked({ seeds: selected.seeds, index, item: selected });
    // Nothing shows now: the item that left must not come back with its panel.
    else setPicked((before) => (before.item ? FIRST : before));
  }, [selected, index]);
  useAnnounceLeft(data?.items, selected, say);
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

  const show = (item: InboxItem, at = 0) => {
    if (!matches(item, filter)) setFilter(ALL);
    setPicked({ seeds: item.seeds, index: at, item });
  };
  /** When the filter has nothing left, the list and J go on with all that waits. */
  const listed = items.length > 0 ? items : queue;
  const select = (next: number) => {
    const item = listed[next];
    if (!item) return false;
    show(item, next);
  };
  useInboxAddress(
    isLoading || (isUnknown && !empty)
      ? null
      : {
          item: selected?.id ?? null,
          tab: panel.open && selected ? panel.of(selected.seeds).active : null,
          filter: filter === ALL ? null : filter,
          list: !panel.inline && list !== null,
        },
    ({ item, tab, filter, list }, isBack) => {
      setFilter(filter || ALL);
      // The open item keeps its place in the list, also when it does not wait any more.
      if (item && !isBack && item !== selected?.id) setPicked({ ...FIRST, seeds: [item] });
      setList(list ? { tab: "queue" } : null);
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
  /** A follow-up went out. Its item waits for the agent now, and the next one takes its place. */
  const onFollowedUp = useStableHandler(async (rootId: string) => {
    await refreshInbox(queryClient);
    const waiting = queryClient.getQueryData<InboxResponse>(inboxKey(userId, "queue"))?.items;
    if (!selected || waiting?.some(({ id }) => id === selected.id)) return;
    say("Sent. It is in Working now", "done");
    // The person writes the next message already.
    if (composerDrafts.get(composerDraftStorageKey(`session:${rootId}`)).trim()) return;
    setPicked((now) => (now.item?.id === selected.id ? { ...FIRST, index } : now));
    if (!panel.inline) panel.close();
  });
  /** From Later or Closed, the thing goes to the queue again. */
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
  const openList = () => {
    // The empty page has a button for each shelf with things, and the list opens there.
    const tab = empty
      ? (["working", "later", "closed"] as const).find((id) => data?.counts[id])
      : "queue";
    if (!tab) return false;
    setList({ tab, overEmpty: empty });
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
    q: openList,
    "?": () => setHelp(true),
    // A Done button hears E itself.
    e: selected?.approval
      ? () =>
          say(`A question has no Done. Answer it, or use Later${mayDiscard ? " or Discard" : ""}.`)
      : undefined,
  });

  if (isLoading) return isError ? <LoadFailed onRetry={() => void refetch()} /> : <FirstLoad />;
  // An older server only knows whether any shelf was cut.
  const truncated = data.queueTruncated ?? data.truncated;
  const back = selected && returns.get(selected.id);
  const theList: ListProps = {
    userId,
    start: list,
    onStart: (start) => setList(start && { ...start, overEmpty: empty }),
    items: listed,
    truncated,
    counts: data.counts,
    current: selected,
    onPick: (item) => {
      setList(null);
      show(item);
    },
    onBringBack: bringBack,
  };
  return (
    <>
      {empty ? null : (
        <InboxHeader
          left={
            <InboxFilter
              items={left ? [...queue, left] : queue}
              truncated={truncated}
              filter={filter}
              onFilter={onFilter}
            />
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
          <InboxList {...theList} tab="queue" open={list !== null}>
            <Counter
              index={index}
              count={`${listed.length}${truncated ? "+" : ""}`}
              icon={LANES.find(({ id }) => id === selected?.lane)?.icon}
            />
          </InboxList>
        </InboxHeader>
      )}
      {isError ? (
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
                        ? `${selected.id}:${selected.lane}:${back?.key}`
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
                        listAt={left ? null : dataUpdatedAt}
                        userId={userId}
                        draft={{
                          values: drafts.current.get(selected.id) ?? {},
                          onChange: (values) => drafts.current.set(selected.id, values),
                        }}
                        error={back?.error}
                        act={act}
                      />
                    ) : empty ? (
                      <Zero {...theList} onStarted={onStarted} />
                    ) : isUnknown ? (
                      <Gone onShow={() => setPicked(FIRST)} />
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
  return (
    <>
      <CenterStage target={question} label={item.title}>
        <div className="@container/item mx-auto w-full max-w-[47.5rem] px-3 md:px-6">
          <Timeline item={item} story={story}>
            <article
              ref={card}
              data-inbox-card=""
              tabIndex={-1}
              aria-label={item.title}
              className="relative rounded-xl border border-primary/40 bg-card shadow-md outline-none"
            >
              {/* The same light as on a question that waits for you. */}
              <BorderBeam />
              {/* Ties the card to its mark on the line. */}
              <span
                aria-hidden
                className="absolute top-[31px] -left-4 h-0.5 w-4 bg-primary/40 max-md:hidden"
              />
              <div
                ref={question}
                className="group/item flex flex-col gap-5 p-5 max-md:gap-4 max-md:p-4"
              >
                <Item item={item} act={props.act} />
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
