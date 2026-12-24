/** The inbox: what waits for you, one thing at a time. */

import { useQueryClient } from "@tanstack/react-query";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useEffect, useRef, useState } from "react";
import { refreshInbox, useInbox, useInboxStory } from "@/api/hooks/use-inbox";
import type { InboxItem } from "@/api/types";
import { FeatureFlagRoute } from "@/components/layout/feature-flag-route";
import { AnimatedReveal } from "@/components/shared/animated-reveal";
import { BorderBeam } from "@/components/shared/border-beam";
import type { QuestionFlowValues } from "@/components/shared/question-flow";
import { useCurrentUser } from "@/contexts/current-user-context";
import { useCan } from "@/lib/use-can";
import { FirstLoad, LoadFailed, NobodyPicked, Zero } from "./inbox-empty";
import { ALL, type Filter, InboxFilter, matches, NoMatch } from "./inbox-filter";
import { InboxHeader, NewTaskButton, Stepper } from "./inbox-header";
import { Item, type ItemProps } from "./inbox-item";
import { hasNewTaskDraft, NewTaskDialog } from "./inbox-new-task";
import { Receipts } from "./inbox-receipts";
import { RelatedThings } from "./inbox-source";
import { CenterStage } from "./inbox-stage";
import { Timeline } from "./inbox-timeline";
import { useInboxActions, useWhyLeft } from "./use-inbox-actions";
import { useInboxKeys } from "./use-inbox-keys";

const SNAPPY = [0.2, 0, 0, 1] as const;

/** The route: the page, and its requests, exist only while the `AS_FF_NEW_INBOX` flag is on. */
export default function InboxPage() {
  return (
    <FeatureFlagRoute flag="NEW_INBOX">
      {/* Full bleed: the header reaches the edges of the page. */}
      <div className="-mx-4 -mb-4 flex min-h-0 flex-1 flex-col border-t md:-mx-6 md:-mb-6">
        <div className="@container/bar relative flex min-h-0 flex-1 flex-col">
          <InboxOfPerson />
        </div>
      </div>
    </FeatureFlagRoute>
  );
}

function InboxOfPerson() {
  const { state, userId } = useCurrentUser();
  if (state === "pending") return <FirstLoad />;
  if (!userId) return <NobodyPicked />;
  return <InboxView key={userId} userId={userId} />;
}

function InboxView({ userId }: { userId: string }) {
  const queryClient = useQueryClient();
  const { data, dataUpdatedAt, isError, refetch } = useInbox(userId);
  const { act, say, undo, close, receipts, hidden, returns } = useInboxActions(userId);
  const [picked, setPicked] = useState<{ seeds: string[]; index: number } | null>(null);
  const [filter, setFilter] = useState<Filter>(ALL);
  const [newTask, setNewTask] = useState(false);
  const mayStart = useCan("task.create.own");
  /** How far an item moves when it comes and goes. */
  const shift = useReducedMotion() ? 0 : 10;
  /** Answers typed so far: the form unmounts while another item is open. */
  const drafts = useRef(new Map<string, QuestionFlowValues>());

  /** All that waits. The list has only what the filter shows. */
  const queue = (data?.items ?? []).filter((item) => !hidden.has(item.id));
  const items = queue.filter((item) => matches(item, filter));
  // A new question of an open session is the same item with a new id: its seeds overlap.
  const found = items.findIndex((item) => item.seeds.some((seed) => picked?.seeds.includes(seed)));
  // The open item left: the next one takes its place.
  const index = found >= 0 ? found : Math.min(picked?.index ?? 0, items.length - 1);
  const selected = items[index];
  useEffect(() => {
    if (selected) setPicked({ seeds: selected.seeds, index });
  }, [selected, index]);
  useAnnounceLeft(data?.items, selected, say);
  const empty = queue.length === 0;
  useEffect(() => {
    // The empty page has no filter: the next thing that comes must show.
    if (empty) setFilter(ALL);
  }, [empty]);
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

  const select = (next: number) => {
    const item = items[next];
    if (!item) return false;
    setPicked({ seeds: item.seeds, index: next });
  };
  const show = (item: InboxItem) => {
    if (!matches(item, filter)) setFilter(ALL);
    setPicked({ seeds: item.seeds, index: 0 });
  };
  const onFilter = (next: Filter) => {
    setFilter(next);
    // The open item stays when the filter has it. If not, the first one opens.
    if (selected && !matches(selected, next)) setPicked(null);
  };
  const takeBack = () => {
    const item = undo();
    if (!item) return false;
    show(item);
  };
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
  const [next, before] = [() => select(index + 1), () => select(index - 1)];
  useInboxKeys({
    j: next,
    ArrowDown: next,
    k: before,
    ArrowUp: before,
    z: takeBack,
    n: mayStart ? startTask : undefined,
  });

  if (!data) return isError ? <LoadFailed onRetry={() => void refetch()} /> : <FirstLoad />;
  const shelves = { userId, counts: data.counts, onBack: show };
  const back = selected && returns.get(selected.id);
  return (
    <>
      {empty ? null : (
        <InboxHeader
          left={
            <InboxFilter
              items={queue}
              truncated={data.truncated}
              filter={filter}
              onFilter={onFilter}
            />
          }
          right={mayStart ? <NewTaskButton onClick={startTask} /> : null}
        >
          {selected ? (
            <Stepper
              items={items}
              truncated={data.truncated}
              index={index}
              onSelect={select}
              shelves={shelves}
            />
          ) : null}
        </InboxHeader>
      )}
      {isError ? (
        <output className="border-b px-4 py-1.5 text-center text-xs text-muted-foreground">
          Not live: the swarm does not answer. You see the last list it sent.
        </output>
      ) : null}
      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        <AnimatePresence mode="popLayout" initial={false}>
          <motion.div
            key={
              selected
                ? `${selected.id}:${selected.lane}:${back?.key}`
                : empty
                  ? "zero"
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
                listAt={dataUpdatedAt}
                userId={userId}
                draft={{
                  values: drafts.current.get(selected.id) ?? {},
                  onChange: (values) => drafts.current.set(selected.id, values),
                }}
                error={back?.error}
                act={act}
              />
            ) : empty ? (
              <Zero {...shelves} onStarted={onStarted} />
            ) : (
              <NoMatch filter={filter} count={queue.length} onClear={() => onFilter(ALL)} />
            )}
          </motion.div>
        </AnimatePresence>
      </div>
      <Receipts receipts={receipts} onClose={close} onUndo={takeBack} onShow={show} />
      <NewTaskDialog open={newTask} onOpenChange={setNewTask} onStarted={onStarted} />
    </>
  );
}

/** The item on its line, in the middle of the stage. Its story comes after it. */
function OpenItem({ listAt, ...props }: ItemProps & { listAt: number }) {
  const { item, userId } = props;
  const { data: story } = useInboxStory(userId, item.id, listAt);
  const card = useRef<HTMLElement | null>(null);
  /** The question and its answer. What comes under them does not move them. */
  const question = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    // The focus is on the item that leaves, on its Undo, or was: a keyboard and a screen reader
    // go on from here.
    const focused = document.activeElement;
    if (focused === document.body || focused?.closest("article, output, [data-no-match]"))
      card.current?.focus({ preventScroll: true });
  }, []);
  // The line shows a thing with events already.
  const told = new Set(story?.events.map(({ thing }) => `${thing.kind}:${thing.ref}`));
  const things = (story?.things ?? []).filter(({ kind, ref }) => !told.has(`${kind}:${ref}`));
  return (
    <CenterStage target={question} label={item.title}>
      <div className="mx-auto w-full max-w-[47.5rem] px-4 md:px-6">
        <Timeline item={item} story={story}>
          <article
            ref={card}
            tabIndex={-1}
            aria-label={item.title}
            className="relative rounded-xl border border-primary/40 bg-card shadow-md outline-none"
          >
            {/* The same light as on a question that waits for you. */}
            <BorderBeam />
            {/* Ties the card to its mark on the line. */}
            <span aria-hidden className="absolute top-[31px] -left-4 h-0.5 w-4 bg-primary/40" />
            <div ref={question} className="group/item flex flex-col gap-5 p-5">
              <Item {...props} />
            </div>
            <AnimatedReveal open={things.length > 0}>
              <RelatedThings things={things} />
            </AnimatedReveal>
          </article>
        </Timeline>
      </div>
    </CenterStage>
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
  useEffect(() => {
    const left = open.current;
    open.current = selected;
    if (!left?.approval || !items || items.some(({ id }) => id === left.id)) return;
    void whyLeft(left.approval.id).then((text) => text && say(text));
  }, [items, selected, say, whyLeft]);
}
