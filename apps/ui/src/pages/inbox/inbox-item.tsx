/** The open item: what is asked, why, and the answer. */

import { ArrowRight } from "lucide-react";
import { Link, useNavigate } from "react-router-dom";
import { Streamdown } from "streamdown";
import { api } from "@/api/client";
import { useSessionApprovalRequest } from "@/api/hooks/use-approval-requests";
import { useWhoami } from "@/api/hooks/use-whoami";
import type { ApprovalQuestion, InboxItem } from "@/api/types";
import { wakePhrase } from "@/components/sessions-v2/sidebar/snooze-times";
import {
  MARKDOWN_IMAGE_COMPONENTS,
  MARKDOWN_IMAGE_REHYPE_PLUGINS,
} from "@/components/shared/markdown-image";
import { QuestionFlow, type QuestionFlowValues } from "@/components/shared/question-flow";
import { KeyHint } from "@/components/shared/questions/keyboard";
import { RelativeTime } from "@/components/shared/relative-time";
import { TaskSourceMark, taskSourceLabel } from "@/components/shared/task-source-mark";
import { TASK_STATUS_TEXT, TaskStatusIcon } from "@/components/shared/task-status-icon";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useApprovalAnswer } from "@/hooks/use-approval-answer";
import { hasInlineForm } from "@/lib/approval-inline";
import { buildRetryInput } from "@/lib/task-retry";
import { useCan } from "@/lib/use-can";
import { cn, normalizeNewlines } from "@/lib/utils";
import { LaterButton } from "./inbox-later";
import { type Act, markItem } from "./use-inbox-actions";
import { useInboxKeys } from "./use-inbox-keys";

/** Where the item comes from: the provider's logo on a tile. */
export function SourceTile({ source }: { source: string }) {
  return (
    <span
      role="img"
      aria-label={taskSourceLabel(source)}
      className="flex size-6 shrink-0 items-center justify-center rounded-md border bg-card text-foreground"
    >
      <TaskSourceMark source={source} />
    </span>
  );
}

const TIME_LABEL = { blocking: "Asked", problem: "Failed", review: "Finished", outside: "Asked" };

/** An agent without credentials has no start: its time is only its last report. */
export function hasTime({ id }: InboxItem) {
  return !id.startsWith("agent:");
}

/** The session behind an item, when this person may read it. */
function sessionPath({ seeds }: InboxItem) {
  const seed = seeds.find((entry) => entry.startsWith("task:"));
  return seed && `/sessions/${seed.slice("task:".length)}`;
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

export function Item({ item, userId, draft, error, act }: ItemProps) {
  const session = sessionPath(item);
  const navigate = useNavigate();
  useInboxKeys({ o: session ? () => navigate(session) : undefined });
  return (
    <>
      <div className="flex flex-col gap-3">
        <div className="-my-1 flex w-full items-center gap-2.5 text-sm max-md:gap-2">
          <SourceTile source={item.source} />
          {session ? (
            <Link
              to={session}
              aria-keyshortcuts="O"
              className="shrink-0 rounded-sm outline-none hover:underline hover:underline-offset-4 focus-visible:ring-2 focus-visible:ring-ring/60 max-md:flex max-md:h-11 max-md:items-center"
            >
              {taskSourceLabel(item.source)}
            </Link>
          ) : (
            <span className="shrink-0">{taskSourceLabel(item.source)}</span>
          )}
          {item.lane === "problem" ? (
            <span
              className={cn("flex shrink-0 items-center gap-1.5 text-xs", TASK_STATUS_TEXT.failed)}
            >
              <TaskStatusIcon variant="failed" className="size-3.5" /> Failed
            </span>
          ) : null}
          {hasTime(item) ? (
            <span className="min-w-0 truncate text-muted-foreground">
              {/* On a phone the line has room for the time only. */}
              {item.agent ? <span className="max-md:hidden">{item.agent.name}, </span> : null}
              <RelativeTime at={item.at} label={TIME_LABEL[item.lane ?? "blocking"]} />
            </span>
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
        <h1 className="text-2xl font-semibold text-balance wrap-anywhere">{item.title}</h1>
        {item.why ? (
          <div className="prose-chat text-[15px]! leading-6! text-pretty wrap-anywhere">
            <Streamdown
              components={MARKDOWN_IMAGE_COMPONENTS}
              rehypePlugins={MARKDOWN_IMAGE_REHYPE_PLUGINS}
            >
              {normalizeNewlines(item.why)}
            </Streamdown>
          </div>
        ) : null}
      </div>
      {/* The frame is the card: inside it, the answer is the band at the bottom. */}
      <section
        aria-label="Your answer"
        className="-mx-5 -mb-5 overflow-hidden rounded-b-[11px] border-t border-border bg-background/50 text-card-foreground"
      >
        {error ? (
          <p role="alert" className="px-5 pt-3 text-sm text-status-error-strong">
            {error}
          </p>
        ) : null}
        {item.approval ? (
          <ApprovalAnswer item={item} approvalId={item.approval.id} draft={draft} act={act} />
        ) : session ? (
          <SessionAnswer item={item} userId={userId} session={session} act={act} />
        ) : item.agent ? (
          <LinkAnswer to={`/agents/${item.agent.id}`}>Open agent</LinkAnswer>
        ) : null}
      </section>
    </>
  );
}

/** The one button of an item whose answer is on another page. */
function LinkAnswer({ to, children }: { to: string; children: string }) {
  const navigate = useNavigate();
  useInboxKeys({ a: () => navigate(to) });
  return (
    <div className="px-5 py-3">
      <Button asChild size="sm" className="max-md:h-11">
        <Link to={to} aria-keyshortcuts="A">
          {children}
          <ArrowRight />
          <KeyHint tone="inverted">A</KeyHint>
        </Link>
      </Button>
    </div>
  );
}

/** A result: it is good, or it needs a change. A problem: try again, or close it. */
function SessionAnswer({
  item,
  userId,
  session,
  act,
}: Pick<ItemProps, "item" | "userId" | "act"> & { session: string }) {
  const navigate = useNavigate();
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
    r: problem ? done : () => navigate(session),
    e: done,
  });
  return (
    <div className="flex flex-wrap items-center gap-2 px-5 py-3 max-md:*:h-11">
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
            <Link to={session} aria-keyshortcuts="R">
              Ask for a change <KeyHint>R</KeyHint>
            </Link>
          </Button>
        </>
      )}
      <Button asChild size="sm" variant="ghost" className="-mr-2.5 ml-auto">
        <Link to={session} aria-keyshortcuts="O">
          Open session <KeyHint>O</KeyHint>
        </Link>
      </Button>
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
        "[&_div.px-4]:px-5 [&_[role=progressbar]+div]:px-5",
        // On a phone, the question tabs and Approve/Reject are 44 px high.
        "max-md:[&_[role=tablist]]:h-auto! max-md:[&_[role=tab]]:h-11 max-md:[&_[role=radiogroup].h-11]:h-[50px]",
      )}
    >
      <QuestionFlow
        embedded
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
