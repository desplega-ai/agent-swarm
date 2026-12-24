import { ExternalLink } from "lucide-react";
import { memo, type ReactNode } from "react";
import { Link } from "react-router-dom";
import type { AgentTask } from "@/api/types";
import { ChainOfThought } from "@/components/sessions/chain-of-thought";
import { outcomeCopyText, TaskOutcome } from "@/components/sessions/task-outcome";
import { MessageCopyButton, messageActionClass } from "@/components/shared/message-copy-button";
import { RelativeTime } from "@/components/shared/relative-time";
import { StatusBadge } from "@/components/shared/status-badge";
import { TaskPromptAttachments } from "@/components/shared/task-attachments-section";
import { TaskVerifiedChecks } from "@/components/shared/task-citation-sources";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useSlackReplyFormat } from "@/hooks/use-slack-reply-format";
import { formatRelative } from "@/lib/relative-time";
import { TERMINAL_STATUSES } from "@/lib/task-activity";

/** Opens the task that wrote a reply, in the same tab. Muted like `MessageCopyButton`. */
function MessageTaskLink({ taskId }: { taskId: string }) {
  return (
    <span className={messageActionClass(false)}>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            asChild
            size="icon-xs"
            variant="ghost"
            className="text-muted-foreground hit-area [--hit-size:44px] hover:text-foreground"
          >
            <Link to={`/tasks/${taskId}`} aria-label="Open task">
              <ExternalLink />
            </Link>
          </Button>
        </TooltipTrigger>
        <TooltipContent>Open task</TooltipContent>
      </Tooltip>
    </span>
  );
}

/** "29m ago" in the timeline's meta type, with the full time on hover. */
export function MessageTime({ at, focusable = true }: { at: string; focusable?: boolean }) {
  return (
    <RelativeTime
      at={at}
      focusable={focusable}
      className="shrink-0 font-mono text-meta tracking-wider whitespace-nowrap uppercase"
    >
      {formatRelative(at)}
    </RelativeTime>
  );
}

/**
 * The swarm's reply (SPEC R10.2): no name and no mark. A reply still at work
 * shows its live activity and any files the agent attached so far (the
 * person's bubble never shows them). A finished one keeps that work folded behind
 * "Worked for", as a worker step does, then the text (`TaskOutcome`, without
 * its hover Copy), the files the agent attached (a link the text already
 * names is left out; other links read as chips), then a footer with the time, an always-visible Copy of the
 * same text, a green check per verification, and a link to the task. A failed or cancelled one keeps the
 * tinted frame. `earlier` holds the tries a deploy or a crash cut before
 * `task` took the work over: they fold under the same "Worked for".
 */
export const SwarmReply = memo(function SwarmReply({
  task,
  earlier,
  waits,
}: {
  task: AgentTask;
  earlier?: AgentTask[];
  waits?: ReactNode;
}) {
  const format = useSlackReplyFormat();
  const files = (
    <TaskPromptAttachments
      taskId={task.id}
      status={task.status}
      attachments={task.attachments}
      from="agent"
      linkedText={task.output}
    />
  );
  if (!TERMINAL_STATUSES.has(task.status)) {
    return (
      <div className="flex min-w-0 flex-col gap-1.5">
        {/* The row lets the session poll, not a per-task poll, notice a queued task start. */}
        <ChainOfThought taskId={task.id} status={task.status} task={task} before={waits} />
        {files}
      </div>
    );
  }
  const copyText = outcomeCopyText(task, format);
  return (
    <div data-slot="swarm-reply" className="flex min-w-0 flex-col gap-1.5">
      <ChainOfThought
        taskId={task.id}
        status={task.status}
        task={task}
        earlier={earlier}
        before={waits}
      />
      <TaskOutcome task={task} hideCopy />
      {files}
      <div className="flex min-h-4 items-center gap-1.5 text-muted-foreground">
        <MessageTime at={task.finishedAt ?? task.lastUpdatedAt} />
        {task.status === "failed" || task.status === "cancelled" ? (
          <StatusBadge status={task.status} />
        ) : null}
        {copyText ? <MessageCopyButton text={copyText} /> : null}
        {task.status === "completed" && task.output ? (
          <TaskVerifiedChecks citations={task.citations ?? []} />
        ) : null}
        <MessageTaskLink taskId={task.id} />
      </div>
    </div>
  );
});
