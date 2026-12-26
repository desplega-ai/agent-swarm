/** The open item: what is asked, why, and the answer. */

import { ArrowRight, MessageSquare } from "lucide-react";
import { type ComponentProps, type ReactNode, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { Streamdown } from "streamdown";
import { api } from "@/api/client";
import { useSessionApprovalRequest } from "@/api/hooks/use-approval-requests";
import { useWhoami } from "@/api/hooks/use-whoami";
import type { ApprovalQuestion, InboxItem } from "@/api/types";
import { shortAgo } from "@/components/sessions-v2/sidebar/session-row";
import { wakePhrase } from "@/components/sessions-v2/sidebar/snooze-times";
import {
  QuestionFlow,
  type QuestionFlowBar,
  type QuestionFlowValues,
} from "@/components/shared/question-flow";
import { KeyHint, MOD } from "@/components/shared/questions/keyboard";
import { RelativeTime } from "@/components/shared/relative-time";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useApprovalAnswer } from "@/hooks/use-approval-answer";
import { formatApprovalAnswer, selectionRange } from "@/lib/approval-format";
import { hasInlineForm } from "@/lib/approval-inline";
import {
  askerOf,
  endsSoon,
  hasTime,
  needOf,
  runOf,
  shelfOf,
  sourceOf,
  thingOf,
  timeLabel,
} from "@/lib/inbox-names";
import { isShortQuestion, saysTheSame } from "@/lib/inbox-text";
import { buildRetryInput } from "@/lib/task-retry";
import { useCan } from "@/lib/use-can";
import { cn } from "@/lib/utils";
import { DiscardButton } from "./inbox-discard";
import { LaterButton } from "./inbox-later";
import {
  ItemTile,
  MainLink,
  StateLabel,
  sourceLabel,
  ThingLink,
  useOpenThing,
} from "./inbox-source";
import type { Act } from "./use-inbox-actions";
import { useInboxKeys } from "./use-inbox-keys";
import { useWhyMarkdown } from "./use-inbox-text";

/** The newest session of an item, when this person may read it. */
export function sessionOf({ seeds }: InboxItem) {
  const seed = seeds.find((entry) => entry.startsWith("task:"));
  return seed ? { kind: "task", ref: seed.slice("task:".length) } : undefined;
}

/** What the page keeps for an item while another one is open. */
export interface AnswerDraft {
  values: QuestionFlowValues;
  onChange: (values: QuestionFlowValues) => void;
}

export interface ItemProps {
  item: InboxItem;
  userId: string;
  draft: AnswerDraft;
  /** Why the last answer did not work. */
  error?: string;
  act: Act;
  /** From Later or Closed to the queue. */
  onBringBack: () => Promise<void>;
}

export function Item({ item, act, onBringBack }: Pick<ItemProps, "item" | "act" | "onBringBack">) {
  const shelf = shelfOf(item);
  const session = sessionOf(item);
  const { open } = useOpenThing(session);
  useInboxKeys({ o: session && open });
  const asker = askerOf(item);
  const thing = thingOf(item);
  // The agent shows when the line names nothing else.
  const agent = asker || thing ? null : item.agent;
  const ends = endsSoon(item, Date.now());
  return (
    <div className="flex flex-col gap-3 max-md:gap-2">
      <div className="-my-1 flex w-full items-center gap-2.5 text-sm max-md:gap-2">
        <ItemTile item={item} />
        {asker ? (
          <MainLink
            thing={asker}
            className={cn(thing && "@2xl/item:max-w-1/3 @2xl/item:shrink-0")}
          />
        ) : null}
        {asker || thing ? null : (
          // A phone has room for the agent or for the place.
          <span className={cn("shrink-0", agent && "max-md:hidden")}>
            {sourceLabel(sourceOf(item))}
          </span>
        )}
        {/* A narrow card has room for who asks, or for the thing and its state. */}
        <span className={cn("contents", asker && thing && "@max-2xl/item:hidden")}>
          {thing ? <MainLink thing={thing} /> : null}
          <StateLabel item={item} />
        </span>
        {hasTime(item) ? (
          <SessionLink
            session={session}
            className={cn(
              "flex gap-1 text-muted-foreground",
              agent ? "min-w-0" : "shrink-0",
              // On a phone the name of the main thing needs the room. Only a question has no
              // other button that opens the session.
              item.main && !item.approval && "max-md:hidden",
            )}
          >
            {agent ? <span className="truncate">{agent.name},</span> : null}
            {item.sessionCount > 1 ? (
              <span className="@max-2xl/item:hidden">{item.sessionCount} sessions,</span>
            ) : null}
            <RelativeTime
              at={(ends && item.endsAt) || item.at}
              label={ends ? "Ends" : timeLabel(item)}
              focusable={!session}
              className={cn("shrink-0", ends && "text-foreground")}
            >
              {ends ?? shortAgo(item.at, Date.now())}
            </RelativeTime>
          </SessionLink>
        ) : null}
        <span className="ml-auto md:pl-2">
          {shelf === "queue" ? (
            <LaterButton
              title={item.title}
              onLater={(snoozeUntil) =>
                act([item], `Later, back ${wakePhrase(snoozeUntil, new Date())}`, {
                  status: "snoozed",
                  snoozeUntil,
                })
              }
            />
          ) : shelf === "later" ? (
            <BringBackButton
              shortcut="L"
              variant="ghost"
              className="-mr-2.5 max-md:h-11"
              onBringBack={onBringBack}
            />
          ) : null}
        </span>
      </div>
      <h1 className="text-2xl font-semibold text-balance wrap-anywhere max-md:text-xl max-md:leading-snug">
        {item.title}
      </h1>
      {/* The line above names the main thing already. */}
      {item.why && item.why !== item.main?.title ? (
        <Prose text={item.why} citations={item.citations} />
      ) : null}
    </div>
  );
}

/**
 * The answer is the band at the bottom of the card. On a phone, buttons stand at the bottom of the
 * screen, always in the same place. A form stays in the card, with its question.
 */
export function ItemAnswer({
  item,
  userId,
  draft,
  error,
  act,
  onBringBack,
  bar,
}: ItemProps & { bar: boolean }) {
  const shelf = shelfOf(item);
  return (
    <section
      aria-label="Your answer"
      data-inbox-answer=""
      className={cn(
        "overflow-hidden border-border border-t",
        bar
          ? "shrink-0 bg-background pb-[env(safe-area-inset-bottom)]"
          : // The things around the item come under it: then the bottom of the card is theirs.
            "-mx-5 -mb-5 bg-background/50 text-card-foreground group-last/item:rounded-b-[11px] group-not-last/item:border-b max-md:-mx-4 max-md:-mb-4",
      )}
    >
      {error ? (
        <p role="alert" className="px-5 pt-3 text-sm text-status-error-strong max-md:px-4">
          {error}
        </p>
      ) : null}
      {shelf === "working" || shelf === "closed" ? (
        <OldAnswer item={item} onBringBack={shelf === "closed" ? onBringBack : undefined} />
      ) : item.approval ? (
        <ApprovalAnswer item={item} approval={item.approval} draft={draft} act={act} />
      ) : item.agent && !hasTime(item) ? (
        <LinkAnswer to={`/agents/${item.agent.id}`}>Open agent</LinkAnswer>
      ) : (
        <ThingAnswer item={item} userId={userId} act={act} />
      )}
    </section>
  );
}

/** Media shows in place. A file or a page of the swarm opens in the side panel. */
function Prose({
  text,
  citations,
  strong,
}: {
  text: string;
  citations?: InboxItem["citations"];
  strong?: boolean;
}) {
  const markdown = useWhyMarkdown(text, citations);
  if (!markdown.children) return null;
  return (
    <div
      className={cn(
        "prose-chat text-[15px]! leading-6! text-pretty wrap-anywhere",
        strong && "font-semibold",
      )}
    >
      <Streamdown {...markdown} />
    </div>
  );
}

/** Opens the newest session of the item. Plain text when there is none to open. */
function SessionLink({
  session,
  className,
  children,
}: {
  session: ReturnType<typeof sessionOf>;
  className: string;
  children: ReactNode;
}) {
  const { to, onClick } = useOpenThing(session);
  if (!to) return <span className={className}>{children}</span>;
  return (
    <Link
      to={to}
      onClick={onClick}
      aria-keyshortcuts="O"
      className={cn(
        "rounded-sm outline-none hover:underline hover:underline-offset-4 focus-visible:ring-2 focus-visible:ring-ring/60 max-md:h-11 max-md:leading-11",
        className,
      )}
    >
      {children}
    </Link>
  );
}

/** The one button of an item whose answer is on another page. */
function LinkAnswer({ to, children, aside }: { to: string; children: string; aside?: ReactNode }) {
  const navigate = useNavigate();
  useInboxKeys({ a: () => navigate(to) });
  return (
    <div className={ANSWERS}>
      <Button asChild size="sm">
        <Link to={to} aria-keyshortcuts="A">
          {children}
          <ArrowRight />
          <KeyHint tone="inverted">A</KeyHint>
        </Link>
      </Button>
      {aside}
    </div>
  );
}

/** Where to look first: at a run that failed, at what a person said, or at an open pull request. */
function placeOf(item: InboxItem) {
  const { main, source } = item;
  const run = runOf(item);
  if (run) {
    const thing = { kind: "workflow-run", ref: run, title: null, url: null, state: null };
    return { thing, label: "Open run" };
  }
  if (item.lane === "outside" && main) {
    const label = main.kind === "file" ? "Open file" : `Open on ${sourceLabel(source)}`;
    return { thing: main, label };
  }
  const isOpenPr =
    main?.kind === "pull-request" && main.state !== "merged" && main.state !== "closed";
  return needOf(item) === "review" && isOpenPr ? { thing: main, label: "Open PR" } : null;
}

/** On a phone, the buttons share the width. */
const ANSWERS =
  "flex items-center gap-2 px-5 py-3 max-md:px-3 max-md:py-2 max-md:*:h-12 max-md:*:flex-1 max-md:*:text-[15px] md:flex-wrap";

/** E is Done in Sessions too. */
function DoneButton({
  item,
  act,
  main,
}: Pick<ItemProps, "item" | "act"> & {
  /** The first button of the card, so A presses it too. */
  main: boolean;
}) {
  const done = () => act([item], "Done", { status: "done" });
  useInboxKeys({ a: main ? done : undefined, e: done });
  return (
    <Button
      size="sm"
      variant={main ? "default" : "outline"}
      aria-keyshortcuts={main ? "A E" : "E"}
      onClick={done}
    >
      Done <KeyHint tone={main ? "inverted" : "default"}>E</KeyHint>
    </Button>
  );
}

type Session = NonNullable<ReturnType<typeof sessionOf>>;

/** At the end of the answers. */
function OpenSession({ session }: { session: Session }) {
  const { to, onClick } = useOpenThing(session);
  return (
    <Button
      asChild
      size="sm"
      variant="ghost"
      className="-mr-2.5 ml-auto max-md:mr-0 max-md:w-12 max-md:flex-none!"
    >
      <Link to={to} onClick={onClick} aria-keyshortcuts="O">
        <MessageSquare aria-hidden className="size-5 md:hidden" />
        <span className="max-md:sr-only">Open session</span> <KeyHint>O</KeyHint>
      </Link>
    </Button>
  );
}

function Reply({ session }: { session: Session }) {
  const { to, open, onClick } = useOpenThing(session, { write: true });
  useInboxKeys({ r: open });
  return (
    <Button asChild size="sm" variant="outline">
      <Link to={to} onClick={onClick} aria-keyshortcuts="R">
        Reply <KeyHint>R</KeyHint>
      </Link>
    </Button>
  );
}

function BringBackButton({
  shortcut,
  onBringBack,
  className,
  ...props
}: { shortcut: "A" | "L"; onBringBack: () => Promise<void> } & ComponentProps<typeof Button>) {
  const [sends, setSends] = useState(false);
  const send = () => {
    if (sends) return;
    setSends(true);
    void onBringBack().finally(() => setSends(false));
  };
  useInboxKeys({ [shortcut.toLowerCase()]: send });
  return (
    <Button
      size="sm"
      aria-keyshortcuts={shortcut}
      // Not `disabled`: it keeps the focus for a second try.
      aria-disabled={sends}
      className={cn("aria-disabled:opacity-50", className)}
      onClick={send}
      {...props}
    >
      Bring back <KeyHint tone={shortcut === "A" ? "inverted" : "default"}>{shortcut}</KeyHint>
    </Button>
  );
}

/** What works now, or what closed: nothing waits for an answer. */
function OldAnswer({
  item,
  onBringBack,
}: Pick<ItemProps, "item"> & Partial<Pick<ItemProps, "onBringBack">>) {
  const session = sessionOf(item);
  const { to, open, onClick } = useOpenThing(session);
  useInboxKeys({ a: onBringBack ? undefined : open });
  return (
    <div className={ANSWERS}>
      {onBringBack ? (
        <BringBackButton shortcut="A" onBringBack={onBringBack} />
      ) : (
        <Button asChild size="sm">
          <Link to={to} onClick={onClick} aria-keyshortcuts="A O">
            Open session <KeyHint tone="inverted">A</KeyHint>
          </Link>
        </Button>
      )}
      {session ? <Reply session={session} /> : null}
      {session && onBringBack ? <OpenSession session={session} /> : null}
    </div>
  );
}

/** An item is done, or its session gets a reply. What to look at comes first, else Retry. */
function ThingAnswer({ item, userId, act }: Pick<ItemProps, "item" | "userId" | "act">) {
  const session = sessionOf(item);
  const place = placeOf(item);
  const { to, open } = useOpenThing(place?.thing);
  const hasPlace = place && (to || place.thing.url);
  const mayStart = useCan("task.create.own");
  const { failedTaskId } = item;
  const retry =
    needOf(item) === "problem" && failedTaskId && mayStart
      ? () =>
          act([item], "Started again", async () =>
            api.createTask(buildRetryInput(await api.fetchTask(failedTaskId), userId)),
          )
      : undefined;
  const first = hasPlace ? open : retry;
  useInboxKeys({ a: first });
  return (
    <div className={ANSWERS}>
      {hasPlace ? (
        <Button asChild size="sm">
          <ThingLink thing={place.thing} aria-keyshortcuts="A">
            {place.label} <KeyHint tone="inverted">A</KeyHint>
          </ThingLink>
        </Button>
      ) : retry ? (
        <Button size="sm" aria-keyshortcuts="A" onClick={retry}>
          Retry <KeyHint tone="inverted">A</KeyHint>
        </Button>
      ) : null}
      <DoneButton item={item} act={act} main={!first} />
      {session && item.lane !== "outside" ? <Reply session={session} /> : null}
      {session ? <OpenSession session={session} /> : null}
    </div>
  );
}

/** What the person answered, in the words of the form. Several questions have no one answer. */
function answerText(questions: ApprovalQuestion[], values: QuestionFlowValues) {
  const approvals = questions.filter(({ type }) => type === "approval");
  if (approvals.length > 0) {
    const rejects = ({ id }: ApprovalQuestion) =>
      (values[id] as { approved?: boolean } | undefined)?.approved === false;
    return approvals.some(rejects) ? "Rejected" : "Approved";
  }
  const [question] = questions;
  return !question || questions.length > 1 || question.type === "text"
    ? "Answered"
    : formatApprovalAnswer(question, values[question.id]).text;
}

/** "Pick one", and then the answer that goes out: "Send: Close". */
function sendLabel(questions: ApprovalQuestion[], { values, progress }: QuestionFlowBar) {
  const [question] = questions;
  if (!question || questions.length > 1 || question.type === "text") return "Send";
  if (progress.blockedReason) return selectionRange(question) ?? "Pick one";
  if (progress.answered === 0) return "Send";
  if (question.type === "approval") return progress.rejects ? "Send: Reject" : "Send: Approve";
  return `Send: ${answerText(questions, values)}`;
}

/** Under a question: Discard at the left, and the button that sends at the right. */
function AnswerBar({
  questions,
  bar,
  aside,
}: {
  questions: ApprovalQuestion[];
  bar: QuestionFlowBar;
  aside: ReactNode;
}) {
  const { answered, total, blockedReason, rejects } = bar.progress;
  return (
    <div className={cn(ANSWERS, "border-t md:flex-nowrap")}>
      {aside}
      {total > 1 ? (
        <span
          aria-live="polite"
          className="text-sm text-muted-foreground tabular-nums max-md:h-auto! max-md:flex-none!"
        >
          {answered} of {total} answered
        </span>
      ) : null}
      <Button
        size="sm"
        // It has color when there is an answer to send.
        variant={blockedReason ? "secondary" : rejects ? "destructive" : "default"}
        aria-keyshortcuts="Control+Enter Meta+Enter"
        className="ml-auto min-w-0 shrink"
        onClick={bar.submit}
      >
        <span className="truncate">{sendLabel(questions, bar)}</span>
        {blockedReason ? null : (
          <span className="flex gap-0.5">
            <KeyHint tone="inverted">{MOD}</KeyHint>
            <KeyHint tone="inverted">↵</KeyHint>
          </span>
        )}
      </Button>
    </div>
  );
}

function ApprovalAnswer({
  item,
  approval,
  draft,
  act,
}: Pick<ItemProps, "item" | "draft" | "act"> & {
  approval: NonNullable<InboxItem["approval"]>;
}) {
  const { data: request, isError } = useSessionApprovalRequest(approval.id);
  const whoami = useWhoami(true);
  const answer = useApprovalAnswer();
  const mayDiscard = useCan("approval.cancel.any");
  const { users, policy } = request?.approvers ?? {};
  const eachMustAnswer = policy === "all" && !!users?.length;
  if (request ? eachMustAnswer && whoami.isPending : !isError) {
    return (
      <div aria-hidden className="flex flex-col gap-3 p-5">
        <Skeleton className="h-5 w-48" />
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-10 w-full" />
      </div>
    );
  }
  // The shared key answers as "operator". That never counts when each listed person must answer.
  const uncounted = eachMustAnswer && whoami.data?.kind === "operator";
  const discard = mayDiscard ? <DiscardButton item={item} approval={approval} act={act} /> : null;
  if (!request || uncounted || !hasInlineForm(request)) {
    return (
      <LinkAnswer to={`/approval-requests/${approval.id}`} aside={discard}>
        Open the request
      </LinkAnswer>
    );
  }
  const { questions } = request;
  const [first, ...others] = questions;
  return (
    // The shared form dims the options you did not pick. Here they are the content.
    <div
      className={cn(
        "[&_[role=checkbox]_*]:text-foreground [&_[role=radio]_*]:text-foreground",
        // Its text starts where the title starts.
        "md:[&_div.px-4]:px-5",
        // On a phone, the question tabs and Approve/Reject are 44 px high.
        "max-md:[&_[role=tablist]]:h-auto! max-md:[&_[role=tab]]:h-11 max-md:[&_[role=radiogroup].h-11]:h-[50px]",
      )}
    >
      <QuestionFlow
        embedded
        // The only form of the page.
        alwaysListens
        // The item shows the description of the first question as its reason.
        questions={first ? [{ ...first, description: undefined }, ...others] : []}
        initialValues={draft.values}
        onChange={draft.onChange}
        renderQuestion={({ label, description }) =>
          others.length === 0 && item.why && saysTheSame(item.why, label) ? null : (
            <>
              <Prose text={label} strong={isShortQuestion(label)} />
              {description ? <Prose text={description} /> : null}
            </>
          )
        }
        renderBar={(bar) => <AnswerBar questions={questions} bar={bar} aside={discard} />}
        onSubmit={(values) => {
          act([item], answerText(questions, values), async () => {
            const { status } = await answer(approval.id, values);
            return status === "pending" ? "Answered. Other people must answer too." : undefined;
          });
          // The item leaves now: the form keeps its look until it is gone.
          return new Promise(() => {});
        }}
      />
    </div>
  );
}
