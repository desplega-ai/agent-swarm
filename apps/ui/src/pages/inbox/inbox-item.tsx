/** The open item: what is asked, why, and the answer. */

import { ArrowRight } from "lucide-react";
import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { Streamdown } from "streamdown";
import { useSessionApprovalRequest } from "@/api/hooks/use-approval-requests";
import { useWhoami } from "@/api/hooks/use-whoami";
import type { ApprovalRequest, InboxItem } from "@/api/types";
import {
  MARKDOWN_IMAGE_COMPONENTS,
  MARKDOWN_IMAGE_REHYPE_PLUGINS,
} from "@/components/shared/markdown-image";
import { QuestionFlow, type QuestionFlowValues } from "@/components/shared/question-flow";
import { RelativeTime } from "@/components/shared/relative-time";
import { TaskSourceMark, taskSourceLabel } from "@/components/shared/task-source-mark";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useApprovalAnswer } from "@/hooks/use-approval-answer";
import { hasInlineForm } from "@/lib/approval-inline";
import { cn, normalizeNewlines } from "@/lib/utils";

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

/** What the page keeps for an item while another one is open. */
export interface AnswerDraft {
  values: QuestionFlowValues;
  onChange: (values: QuestionFlowValues) => void;
}

export function Item({
  item,
  draft,
  onAnswered,
}: {
  item: InboxItem;
  draft: AnswerDraft;
  onAnswered: (request: ApprovalRequest) => void;
}) {
  return (
    <>
      <div className="flex flex-col gap-3">
        <div className="flex w-full items-center gap-2.5 text-sm">
          <SourceTile source={item.source} />
          <span>{taskSourceLabel(item.source)}</span>
          {item.approval ? (
            <span className="ml-auto min-w-0 truncate pl-2 text-muted-foreground">
              {item.agent ? `${item.agent.name}, ` : null}
              <RelativeTime at={item.at} label="Asked" />
            </span>
          ) : null}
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
        {item.approval ? (
          <ApprovalAnswer id={item.approval.id} draft={draft} onAnswered={onAnswered} />
        ) : item.agent ? (
          <Footer to={`/agents/${item.agent.id}`}>Open agent</Footer>
        ) : null}
      </section>
    </>
  );
}

/** The one button of an item whose answer is on another page. */
function Footer({ to, children }: { to: string; children: ReactNode }) {
  return (
    <div className="px-5 py-3">
      <Button asChild size="sm" className="max-md:h-11">
        <Link to={to}>
          {children}
          <ArrowRight />
        </Link>
      </Button>
    </div>
  );
}

function ApprovalAnswer({
  id,
  draft,
  onAnswered,
}: {
  id: string;
  draft: AnswerDraft;
  onAnswered: (request: ApprovalRequest) => void;
}) {
  const { data: request, isError } = useSessionApprovalRequest(id);
  const whoami = useWhoami(true);
  const answer = useApprovalAnswer(id);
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
    return <Footer to={`/approval-requests/${id}`}>Open the request</Footer>;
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
        onSubmit={async (values) => onAnswered(await answer(values))}
        done={() => <output className="px-5 py-3 text-sm">Your answer is sent.</output>}
      />
    </div>
  );
}
