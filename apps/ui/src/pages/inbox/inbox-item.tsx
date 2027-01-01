/** The open item: what is asked, why, and the answer. */

import { ArrowRight, MessageSquare } from "lucide-react";
import { type ComponentProps, type ReactNode, type Ref, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { Streamdown } from "streamdown";
import { api } from "@/api/client";
import { useSessionApprovalRequest } from "@/api/hooks/use-approval-requests";
import { useWhoami } from "@/api/hooks/use-whoami";
import type { ApprovalQuestion, InboxItem } from "@/api/types";
import { shortAgo } from "@/components/sessions-v2/sidebar/session-row";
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
  askOf,
  endsSoon,
  hasTime,
  needOf,
  runOf,
  shelfOf,
  sourceOf,
  thingOf,
  timeLabel,
} from "@/lib/inbox-names";
import { type Card, isStack } from "@/lib/inbox-stacks";
import { isShortQuestion, saysTheSame } from "@/lib/inbox-text";
import { plainText } from "@/lib/plain-text";
import { hasMessage, takesMessage, writesTo } from "@/lib/session-draft";
import { buildRetryInput } from "@/lib/task-retry";
import { useCan } from "@/lib/use-can";
import { cn } from "@/lib/utils";
import { DiscardButton } from "./inbox-discard";
import { LaterButton } from "./inbox-later";
import { MessageAnswer, type MessageProps } from "./inbox-message";
import { MuteButton } from "./inbox-mute";
import { InBar } from "./inbox-phone-bar";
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
import { useInboxPlainText, useWhyMarkdown } from "./use-inbox-text";

/** The session with something not sent, else the newest one to read. A stack has none. */
export function sessionOf(item: Card) {
  const ref = writesTo(item);
  return ref ? { kind: "task", ref } : undefined;
}

/** What the page keeps for an item while another one is open. */
export interface AnswerDraft {
  values: QuestionFlowValues;
  onChange: (values: QuestionFlowValues) => void;
}

export interface ItemProps extends MessageProps {
  draft: AnswerDraft;
  /** Why the last answer did not work. */
  error?: string;
  /** From Later or Done to the queue. */
  onBringBack: () => Promise<void>;
  /** Mutes the workflow that asks. Not there when no workflow asks, or for a muted one. */
  onMute?: () => void;
}

export function Item({
  item,
  act,
  onBringBack,
  onMute,
  things = [item],
}: Pick<ItemProps, "act" | "onMute"> &
  Partial<Pick<ItemProps, "onBringBack">> & {
    item: Card;
    /** What Later takes: of a stack, the checked lines. */
    things?: InboxItem[];
  }) {
  const shelf = shelfOf(item);
  const session = sessionOf(item);
  const { open } = useOpenThing(session);
  useInboxKeys({ o: session && open });
  const asker = askerOf(item);
  const thing = thingOf(item);
  // The agent shows when the line names nothing else.
  const agent = asker || thing ? null : item.agent;
  const ends = endsSoon(item, Date.now());
  /** A question that ended has no form any more that shows it. */
  const asked = item.ended && item.question;
  // The server sends the reason of the first question. Of several, each one shows its own.
  const form = useSessionApprovalRequest((!item.ended && item.approval?.id) || "");
  const isOne = form.data ? form.data.questions.length === 1 : item.choice || !form.isLoading;
  const why = isOne ? item.why : null;
  const readable = useInboxPlainText();
  // An answer can ask at its end. One that starts with a question says it itself.
  const ask = why?.split(/\n\s*\n/)[0]?.includes("?") ? null : askOf(item);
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
              {isStack(item) ? "newest " : null}
              {ends ?? shortAgo(item.at, Date.now())}
            </RelativeTime>
          </SessionLink>
        ) : null}
        <span className="ml-auto flex shrink-0 items-center md:pl-2">
          {onMute ? <MuteButton name={item.asker?.name ?? null} onMute={onMute} /> : null}
          {shelf === "queue" ? (
            <LaterButton title={item.title} items={things} act={act} />
          ) : shelf === "later" && onBringBack ? (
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
      {ask ? <p className="text-[15px] leading-6 font-medium">{plainText(readable(ask))}</p> : null}
      {/* The line above names the main thing already. */}
      {why && why !== item.main?.title ? <Prose text={why} citations={item.citations} /> : null}
      {asked && !saysTheSame(`${item.title}\n${item.why ?? ""}`, asked) ? (
        <Prose text={asked} />
      ) : null}
    </div>
  );
}

/**
 * The answer is the band at the bottom of the card. On a phone, its buttons stand in the bar, and a
 * form stays here, with its question.
 */
export function ItemAnswer({ draft, error, onBringBack, ...props }: ItemProps) {
  const { item, act } = props;
  const shelf = shelfOf(item);
  const [band, setBand] = useState<HTMLElement | null>(null);
  const isDone = shelf === "done";
  // A question that ended does not come back, and a workflow only without a newer failure.
  const comesBack = isDone && item.marks.length > 0;
  if (isDone && !comesBack && !item.approval) return null;
  return (
    // Not a form: it can be taller than the stage.
    <AnswerBand ref={setBand} sticks={!item.approval}>
      {error && !isDone ? (
        <p
          role="alert"
          className="px-5 pt-3 text-sm text-status-error-strong last:pb-3 max-md:px-4"
        >
          {error}
        </p>
      ) : null}
      {shelf === "working" || isDone ? (
        <OldAnswer item={item} onBringBack={comesBack ? onBringBack : undefined} />
      ) : item.approval ? (
        <ApprovalAnswer item={item} approval={item.approval} draft={draft} act={act} />
      ) : item.agent && !hasTime(item) ? (
        <LinkAnswer to={`/agents/${item.agent.id}`}>Open agent</LinkAnswer>
      ) : (
        <SessionAnswer
          {...props}
          stage={band?.closest<HTMLElement>("[data-inbox-stage]") ?? null}
        />
      )}
    </AnswerBand>
  );
}

export function AnswerBand({
  ref,
  sticks = false,
  children,
}: {
  ref?: Ref<HTMLElement>;
  /** Under a long stack or result, it stays at the lower edge of the stage. */
  sticks?: boolean;
  children: ReactNode;
}) {
  return (
    <section
      ref={ref}
      aria-label="Your answer"
      data-inbox-answer=""
      data-sticks={sticks ? "" : undefined}
      className={cn(
        // On a phone, nothing is left of it when it has only buttons. The things around the item come
        // under it: then the bottom of the card is theirs.
        "-mx-5 -mb-5 overflow-clip border-border border-t bg-background/50 text-card-foreground empty:hidden group-last/item:rounded-b-[11px] max-md:-mx-4 max-md:-mb-4",
        // What scrolls goes under it: it has the same color, and nothing shines through. It stands one
        // pixel lower: with half a pixel in its height, the browser does not paint its lower edge.
        sticks && "sticky -bottom-px bg-card bg-linear-to-t from-background/50 to-background/50",
      )}
    >
      {children}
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
      data-outcome-text=""
      className={cn(
        "prose-chat text-[15px]! leading-6! text-pretty wrap-anywhere",
        // The buttons of a long result cover the lower edge.
        "[&_:is(a,button)]:scroll-mb-5",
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
    <InBar className={ANSWERS}>
      <Button asChild size="sm">
        <Link to={to} aria-keyshortcuts="A">
          {children}
          <ArrowRight />
          <KeyHint tone="inverted">A</KeyHint>
        </Link>
      </Button>
      {aside}
    </InBar>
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

/** The row of buttons at the bottom of the card. */
export const ANSWERS = "flex flex-wrap items-center gap-2 px-5 py-3";

/** E is Done in Sessions too. */
export function DoneButton({
  items,
  act,
  main,
  waits = false,
  label = "Done",
}: {
  items: InboxItem[];
  act: Act;
  /** The first button of the card, so A presses it too. */
  main: boolean;
  /** It does not work yet, and looks so. */
  waits?: boolean;
  label?: string;
}) {
  const none = items.length === 0;
  const done = none ? undefined : () => act(items, "Done", { status: "done" });
  useInboxKeys({ a: main ? done : undefined, e: done });
  return (
    <Button
      size="sm"
      variant={waits ? "secondary" : main ? "default" : "outline"}
      disabled={none}
      aria-disabled={waits || undefined}
      aria-keyshortcuts={main ? "A E" : "E"}
      // In the bar of a phone, it is at the same place on each card.
      className="max-md:order-first"
      onClick={done}
    >
      {label} <KeyHint tone={main && !waits ? "inverted" : "default"}>E</KeyHint>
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

/** What works now, or what left: nothing waits for an answer. */
function OldAnswer({
  item,
  onBringBack,
}: Pick<ItemProps, "item"> & Partial<Pick<ItemProps, "onBringBack">>) {
  const session = sessionOf(item);
  const { approval } = item;
  const request = approval && { kind: "approval", ref: approval.id };
  const { to, open, onClick } = useOpenThing(request ?? session);
  useInboxKeys({ a: onBringBack ? undefined : open });
  return (
    <InBar className={ANSWERS}>
      {onBringBack ? (
        <BringBackButton shortcut="A" onBringBack={onBringBack} />
      ) : (
        <Button asChild size="sm" variant={request ? "outline" : "default"}>
          <Link to={to} onClick={onClick} aria-keyshortcuts={request ? "A" : "A O"}>
            {request ? "Open the request" : "Open session"}{" "}
            <KeyHint tone={request ? "default" : "inverted"}>A</KeyHint>
          </Link>
        </Button>
      )}
      {session ? <Reply session={session} /> : null}
      {session && onBringBack ? <OpenSession session={session} /> : null}
    </InBar>
  );
}

/** The person can write to the session of a result or of a failure. */
function SessionAnswer(props: MessageProps & { stage: HTMLElement | null }) {
  const session = sessionOf(props.item);
  const mayWrite = useCan("task.create.own") && takesMessage(props.item);
  if (!session || !mayWrite) return <ThingAnswer {...props} session={session} />;
  return (
    <MessageAnswer {...props} root={session.ref}>
      {(buttons) => <ThingAnswer {...props} session={session} {...buttons} />}
    </MessageAnswer>
  );
}

/** With `send`, the person writes a message: it comes first, and there is no Done. */
type ThingProps = MessageProps & { session?: Session; send?: ReactNode; reply?: ReactNode };

/** An item is done, or its session gets a reply. What to look at comes first, else Retry. */
function ThingAnswer({ item, userId, act, onNoDone, session, send, reply }: ThingProps) {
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
  useInboxKeys({ a: send ? undefined : first });
  return (
    <InBar className={ANSWERS}>
      {send}
      {hasPlace && send ? (
        <Button asChild size="sm" variant="outline" className="max-md:hidden">
          <ThingLink thing={place.thing}>{place.label}</ThingLink>
        </Button>
      ) : hasPlace ? (
        <Button asChild size="sm">
          <ThingLink thing={place.thing} aria-keyshortcuts="A">
            {place.label} <KeyHint tone="inverted">A</KeyHint>
          </ThingLink>
        </Button>
      ) : retry && !send ? (
        <Button size="sm" aria-keyshortcuts="A" onClick={retry}>
          Retry <KeyHint tone="inverted">A</KeyHint>
        </Button>
      ) : null}
      {send ? null : (
        <DoneButton
          items={[item]}
          // In Later and for a comment, the card has no box that shows the message.
          act={(items, ...how) => (hasMessage(item) ? onNoDone([item]) : act(items, ...how))}
          main={!first}
        />
      )}
      {send ? null : reply}
      {session && !reply && item.lane !== "outside" ? <Reply session={session} /> : null}
      {session ? <OpenSession session={session} /> : null}
    </InBar>
  );
}

/** What the person answered, in the words of the form. Several questions have no one answer. */
export function answerText(questions: ApprovalQuestion[], values: QuestionFlowValues) {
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

/** "Pick one", and then the answer that goes out: "Send: Close", or "Send to 7: Close". */
function sendLabel(questions: ApprovalQuestion[], bar: QuestionFlowBar, to: number | undefined) {
  const { values, progress } = bar;
  const send = to === undefined ? "Send" : `Send to ${to}`;
  const [question] = questions;
  if (to === 0) return "Check a line";
  if (questions.length > 1) {
    const { answered, total, blockedReason } = progress;
    if (blockedReason || answered === total) return send;
    if (answered === 0) return "Skip all";
    return answered === 1 ? "Send 1 answer" : `Send ${answered} answers`;
  }
  if (!question || question.type === "text") return send;
  if (progress.blockedReason) return selectionRange(question) ?? "Pick one";
  if (progress.answered === 0) return send;
  if (question.type === "approval") return `${send}: ${progress.rejects ? "Reject" : "Approve"}`;
  return `${send}: ${answerText(questions, values)}`;
}

/** Under a question: Discard at the left, and the button that sends at the right. */
export function AnswerBar({
  questions,
  bar,
  to,
  aside,
}: {
  questions: ApprovalQuestion[];
  bar: QuestionFlowBar;
  /** How many things of a stack get the answer. */
  to?: number;
  aside: ReactNode;
}) {
  const { answered, total, blockedReason, rejects } = bar.progress;
  const isBlocked = blockedReason || to === 0;
  const isEmpty = total > 1 && answered === 0;
  return (
    <InBar
      sticks={total > 1}
      className={cn(
        ANSWERS,
        "flex-nowrap border-t",
        // A list of questions can be longer than the stage, and goes under it.
        total > 1 && "sticky -bottom-px z-1 rounded-b-[11px] bg-card",
      )}
    >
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
        variant={isBlocked || isEmpty ? "secondary" : rejects ? "destructive" : "default"}
        aria-keyshortcuts="Control+Enter Meta+Enter"
        className="ml-auto min-w-0 shrink"
        onClick={bar.submit}
      >
        <span className="truncate">{sendLabel(questions, bar, to)}</span>
        {isBlocked ? null : (
          <span className="flex gap-0.5">
            <KeyHint tone={isEmpty ? "default" : "inverted"}>{MOD}</KeyHint>
            <KeyHint tone={isEmpty ? "default" : "inverted"}>↵</KeyHint>
          </span>
        )}
      </Button>
    </InBar>
  );
}

/**
 * The shared form dims the options you did not pick. Here they are the content. Its text starts
 * where the title starts. On a phone, Approve/Reject is 44 px high.
 */
export const FORM = cn(
  "[&_[role=checkbox]_*]:text-foreground [&_[role=radio]_*]:text-foreground",
  "md:[&_:is(div,button).px-4]:px-5",
  "max-md:[&_[role=radiogroup].h-11]:h-[50px]",
  // Its bar is not under it there: "Pick one" moves nothing when the answers are in view.
  "max-md:[&_[data-question-index]]:scroll-mb-0",
);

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
  const readable = useInboxPlainText();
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
  const discard = mayDiscard ? <DiscardButton items={[item]} act={act} /> : null;
  if (!request || uncounted || !hasInlineForm(request)) {
    return (
      <LinkAnswer to={`/approval-requests/${approval.id}`} aside={discard}>
        Open the request
      </LinkAnswer>
    );
  }
  const { questions } = request;
  const isList = questions.length > 1;
  return (
    <div className={FORM}>
      <QuestionFlow
        embedded
        // The only form of the page.
        alwaysListens
        // The item shows the description of a single question as the reason.
        questions={isList ? questions : [{ ...questions[0]!, description: undefined }]}
        initialValues={draft.values}
        onChange={draft.onChange}
        lineName={(label) => plainText(readable(label))}
        renderQuestion={({ label, description }) =>
          !isList && item.why && saysTheSame(item.why, label) ? null : (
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
