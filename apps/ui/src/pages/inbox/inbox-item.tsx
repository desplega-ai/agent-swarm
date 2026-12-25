/** The open item: what is asked, why, and the answer. */

import { ArrowRight, MessageSquare } from "lucide-react";
import { useIsPresent } from "motion/react";
import { type ReactNode, useMemo } from "react";
import { Link, useNavigate } from "react-router-dom";
import { Streamdown } from "streamdown";
import { api } from "@/api/client";
import { useSessionApprovalRequest } from "@/api/hooks/use-approval-requests";
import { useWhoami } from "@/api/hooks/use-whoami";
import type { ApprovalQuestion, InboxItem, InboxThing } from "@/api/types";
import { wakePhrase } from "@/components/sessions-v2/sidebar/snooze-times";
import {
  MARKDOWN_IMAGE_COMPONENTS,
  MARKDOWN_IMAGE_REHYPE_PLUGINS,
} from "@/components/shared/markdown-image";
import { SwarmLinkChip, useSwarmLinkPlugins } from "@/components/shared/markdown-link-chip";
import { QuestionFlow, type QuestionFlowValues } from "@/components/shared/question-flow";
import { KeyHint } from "@/components/shared/questions/keyboard";
import { RelativeTime } from "@/components/shared/relative-time";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useApprovalAnswer } from "@/hooks/use-approval-answer";
import { hasInlineForm } from "@/lib/approval-inline";
import { buildRetryInput } from "@/lib/task-retry";
import { useCan } from "@/lib/use-can";
import { cn, normalizeNewlines } from "@/lib/utils";
import { LaterButton } from "./inbox-later";
import {
  MainLink,
  SourceTile,
  StateLabel,
  sourceLabel,
  ThingLink,
  useOpenThing,
} from "./inbox-source";
import { type Act, markItem } from "./use-inbox-actions";
import { useInboxKeys } from "./use-inbox-keys";

export const TIME_LABEL = {
  blocking: "Asked",
  problem: "Failed",
  review: "Finished",
  outside: "Happened",
};

/** An agent without credentials has no start: its time is only its last report. */
export function hasTime({ id }: InboxItem) {
  return !id.startsWith("agent:");
}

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
}

export function Item({ item, userId, act }: Pick<ItemProps, "item" | "userId" | "act">) {
  const session = sessionOf(item);
  const { open } = useOpenThing(session);
  useInboxKeys({ o: session && open });
  return (
    <div className="flex flex-col gap-3 max-md:gap-2">
      <div className="-my-1 flex w-full items-center gap-2.5 text-sm max-md:gap-2">
        <SourceTile source={item.source} />
        {item.main ? (
          <MainLink main={item.main} />
        ) : (
          <SessionLink session={session} className="shrink-0">
            {sourceLabel(item.source)}
          </SessionLink>
        )}
        <StateLabel
          state={item.lane === "problem" ? "failed" : item.main?.state}
          compact={item.main !== null}
        />
        {hasTime(item) ? (
          <SessionLink
            // Next to the main thing, this is the way to the session.
            session={item.main ? session : undefined}
            className={cn(
              "text-muted-foreground",
              item.main ? "shrink-0" : "min-w-0 truncate",
              // On a phone the name of the main thing needs the room. Only a question has no
              // other button that opens the session.
              item.main && !item.approval && "max-md:hidden",
            )}
          >
            {/* On a phone the line has room for the time only. */}
            <span className="max-md:hidden">
              {item.main || !item.agent ? null : `${item.agent.name}, `}
              {item.sessionCount > 1 ? `${item.sessionCount} sessions, ` : null}
            </span>
            <RelativeTime
              at={item.at}
              label={TIME_LABEL[item.lane ?? "blocking"]}
              focusable={!item.main || !session}
            />
          </SessionLink>
        ) : null}
        <span className="ml-auto md:pl-2">
          <LaterButton
            title={item.title}
            onLater={(snoozeUntil) =>
              act(item, `Back ${wakePhrase(snoozeUntil, new Date())}`, () =>
                markItem(userId, item, { status: "snoozed", snoozeUntil }),
              )
            }
          />
        </span>
      </div>
      <h1 className="text-2xl font-semibold text-balance wrap-anywhere max-md:text-xl max-md:leading-snug">
        {item.title}
      </h1>
      {/* The line above names the main thing already. */}
      {item.why && item.why !== item.main?.title ? <Why text={item.why} /> : null}
    </div>
  );
}

/**
 * The answer is the band at the bottom of the card. On a phone, buttons stand at the bottom of the
 * screen, always in the same place. A form stays in the card, with its question.
 */
export function ItemAnswer({ item, userId, draft, error, act, bar }: ItemProps & { bar: boolean }) {
  const session = sessionOf(item);
  const place = placeOf(item);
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
      {item.approval ? (
        <ApprovalAnswer item={item} approvalId={item.approval.id} draft={draft} act={act} />
      ) : place ? (
        <PlaceAnswer item={item} userId={userId} place={place} session={session} act={act} />
      ) : session ? (
        <SessionAnswer item={item} userId={userId} session={session} act={act} />
      ) : item.agent ? (
        <LinkAnswer to={`/agents/${item.agent.id}`}>Open agent</LinkAnswer>
      ) : null}
    </section>
  );
}

const WHY_COMPONENTS = { ...MARKDOWN_IMAGE_COMPONENTS, "swarm-link": SwarmLinkChip };

/** Media shows in place. A file or a page of the swarm opens in the side panel. */
function Why({ text }: { text: string }) {
  const links = useSwarmLinkPlugins();
  const plugins = useMemo(() => [...MARKDOWN_IMAGE_REHYPE_PLUGINS, ...links.slice(-1)], [links]);
  return (
    <div className="prose-chat text-[15px]! leading-6! text-pretty wrap-anywhere">
      <Streamdown components={WHY_COMPONENTS} rehypePlugins={plugins}>
        {normalizeNewlines(text)}
      </Streamdown>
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
        "rounded-sm outline-none hover:underline hover:underline-offset-4 focus-visible:ring-2 focus-visible:ring-ring/60 max-md:flex max-md:h-11 max-md:items-center",
        className,
      )}
    >
      {children}
    </Link>
  );
}

/** The one button of an item whose answer is on another page. */
function LinkAnswer({ to, children }: { to: string; children: string }) {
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
    </div>
  );
}

/** Where to look at what a person said, and at a run that failed. Its answer is only Done. */
function placeOf({ lane, main, marks, source }: InboxItem) {
  const run = marks.find(({ itemType }) => itemType === "workflow_run");
  if (run) {
    const thing = { kind: "workflow-run", ref: run.itemId, title: null, url: null, state: null };
    return { thing, label: "Open run" };
  }
  if (lane !== "outside" || !main) return null;
  return {
    thing: main,
    label: main.kind === "file" ? "Open file" : `Open on ${sourceLabel(source)}`,
  };
}

/** On a phone, the buttons share the width. */
const ANSWERS =
  "flex items-center gap-2 px-5 py-3 max-md:px-3 max-md:py-2 max-md:*:h-12 max-md:*:flex-1 max-md:*:text-[15px] md:flex-wrap";

function PlaceAnswer({
  item,
  userId,
  place: { thing, label },
  session,
  act,
}: Pick<ItemProps, "item" | "userId" | "act"> & {
  place: { thing: InboxThing; label: string };
  session: ReturnType<typeof sessionOf>;
}) {
  const { to, open } = useOpenThing(thing);
  const done = () => act(item, "Marked done", () => markItem(userId, item, { status: "done" }));
  const hasAddress = to !== "" || thing.url !== null;
  useInboxKeys({ a: hasAddress ? open : undefined, r: done, e: done });
  return (
    <div className={ANSWERS}>
      {hasAddress ? (
        <Button asChild size="sm">
          <ThingLink thing={thing} aria-keyshortcuts="A">
            {label} <KeyHint tone="inverted">A</KeyHint>
          </ThingLink>
        </Button>
      ) : null}
      <Button
        size="sm"
        variant={hasAddress ? "outline" : "default"}
        aria-keyshortcuts="R E"
        onClick={done}
      >
        Done <KeyHint tone={hasAddress ? "default" : "inverted"}>R</KeyHint>
      </Button>
      {session ? <OpenSession session={session} /> : null}
    </div>
  );
}

/** At the end of the answers. */
function OpenSession({ session }: { session: NonNullable<ReturnType<typeof sessionOf>> }) {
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

/** A result: it is good, or it needs a change. A problem: try again, or close it. */
function SessionAnswer({
  item,
  userId,
  session,
  act,
}: Pick<ItemProps, "item" | "userId" | "act"> & {
  session: NonNullable<ReturnType<typeof sessionOf>>;
}) {
  const change = useOpenThing(session, { write: true });
  const mayStart = useCan("task.create.own");
  const done = () => act(item, "Marked done", () => markItem(userId, item, { status: "done" }));
  const { failedTaskId } = item;
  const retry =
    failedTaskId && mayStart
      ? () =>
          act(item, "Started again", async () =>
            api.createTask(buildRetryInput(await api.fetchTask(failedTaskId), userId)),
          )
      : undefined;
  const problem = item.lane === "problem";
  // E is Done in Sessions too.
  useInboxKeys({
    a: problem ? retry : done,
    r: problem ? done : change.open,
    e: done,
  });
  return (
    <div className={ANSWERS}>
      {problem ? (
        <>
          {retry ? (
            <Button size="sm" aria-keyshortcuts="A" onClick={retry}>
              Retry <KeyHint tone="inverted">A</KeyHint>
            </Button>
          ) : null}
          <Button
            size="sm"
            variant={retry ? "outline" : "default"}
            aria-keyshortcuts="R E"
            onClick={done}
          >
            Done <KeyHint tone={retry ? "default" : "inverted"}>R</KeyHint>
          </Button>
        </>
      ) : (
        <>
          <Button size="sm" aria-keyshortcuts="A E" onClick={done}>
            Looks good <KeyHint tone="inverted">A</KeyHint>
          </Button>
          <Button asChild size="sm" variant="outline">
            <Link to={change.to} onClick={change.onClick} aria-keyshortcuts="R">
              Ask for a change <KeyHint>R</KeyHint>
            </Link>
          </Button>
        </>
      )}
      <OpenSession session={session} />
    </div>
  );
}

function answerText(questions: ApprovalQuestion[], values: QuestionFlowValues) {
  const approvals = questions.filter(({ type }) => type === "approval");
  if (approvals.length === 0) return "Answered";
  const rejects = ({ id }: ApprovalQuestion) =>
    (values[id] as { approved?: boolean } | undefined)?.approved === false;
  return approvals.some(rejects) ? "Rejected" : "Approved";
}

function ApprovalAnswer({
  item,
  approvalId,
  draft,
  act,
}: Pick<ItemProps, "item" | "draft" | "act"> & { approvalId: string }) {
  const { data: request, isError } = useSessionApprovalRequest(approvalId);
  const whoami = useWhoami(true);
  const answer = useApprovalAnswer(approvalId);
  const isPresent = useIsPresent();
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
  if (!request || uncounted || !hasInlineForm(request)) {
    return <LinkAnswer to={`/approval-requests/${approvalId}`}>Open the request</LinkAnswer>;
  }
  const [first, ...others] = request.questions;
  return (
    // The shared form dims the options you did not pick. Here they are the content.
    <div
      className={cn(
        "[&_[role=checkbox]_*]:text-foreground [&_[role=radio]_*]:text-foreground",
        // Its text starts where the title starts.
        "[&_[role=progressbar]+div]:px-4 md:[&_div.px-4]:px-5 md:[&_[role=progressbar]+div]:px-5",
        // On a phone, the question tabs and Approve/Reject are 44 px high.
        "max-md:[&_[role=tablist]]:h-auto! max-md:[&_[role=tab]]:h-11 max-md:[&_[role=radiogroup].h-11]:h-[50px]",
      )}
    >
      <QuestionFlow
        embedded
        // The only form of the page. One that leaves does not take the keys of the next one.
        alwaysListens={isPresent}
        // The item shows the description of the first question as its reason.
        questions={first ? [{ ...first, description: undefined }, ...others] : []}
        initialValues={draft.values}
        onChange={draft.onChange}
        onSubmit={(values) => {
          act(item, answerText(request.questions, values), async () => {
            const { status } = await answer(values);
            return status === "pending" ? "Answered. Other people must answer too." : undefined;
          });
          // The item leaves now: the form keeps its look until it is gone.
          return new Promise(() => {});
        }}
      />
    </div>
  );
}
