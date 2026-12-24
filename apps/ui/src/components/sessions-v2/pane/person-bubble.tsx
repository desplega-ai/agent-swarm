import { memo, type ReactNode, useState } from "react";
import { useUsers } from "@/api/hooks/use-users";
import type { AgentTask, AgentTaskSource } from "@/api/types";
import { stripContextFooter } from "@/components/session-panel/model";
import { MessageCopyButton, MessageRawToggle } from "@/components/shared/message-copy-button";
import { PromptContext } from "@/components/shared/prompt-context";
import { TaskPromptAttachments } from "@/components/shared/task-attachments-section";
import { MessageText } from "@/components/shared/transcript/message-text";
import { UserAvatar } from "@/components/shared/user-avatar";
import { useCurrentUser } from "@/contexts/current-user-context";
import { useSlackPerson, useSlackReplyFormat } from "@/hooks/use-slack-reply-format";
import { parsePromptDisplay } from "@/lib/prompt-display";
import { userName } from "@/lib/sessions-v2";
import { cn } from "@/lib/utils";
import { MessageTime } from "./swarm-reply";

/** Where a message came from, when not the dashboard (SPEC R10.1). */
function viaNote(task: AgentTask, rootSource: AgentTaskSource): string | null {
  if (task.source === "slack") return "From Slack";
  if (task.source === "chat") return "From a chat channel";
  // Only the lead's answer goes to the Slack thread. The person's text stays here.
  if (task.source === "ui" && rootSource === "slack") return "Sent from the dashboard";
  return null;
}

/**
 * A person's message (SPEC R10.1). Mine sit on the right with no name;
 * other people's sit on the left with their name. The avatar is beside the
 * bubble, on its first line. The text shows as markdown. The meta row under
 * the bubble holds the time, the via note, and "Show raw" and Copy, which
 * fade in on hover.
 */
export const PersonBubble = memo(function PersonBubble({
  task,
  rootSource,
  text: givenText,
  files,
}: {
  task: AgentTask;
  /** The root's source: a dashboard message in a Slack session says where it was sent. */
  rootSource: AgentTaskSource;
  /**
   * The person's words, when the caller pulls them out of a longer task
   * prompt (`TurnTimeline`'s `requestText`). Such a message was typed on the
   * dashboard, so it is not greyed as external. Omitted: `task.task`.
   */
  text?: string;
  /** Files the caller pulls out of the task prompt with `text`, above the bubble. */
  files?: ReactNode;
}) {
  const { userId } = useCurrentUser();
  const { data: users } = useUsers();
  const personId = task.requestedByUserId;
  const mine = !!personId && personId === userId;
  const [raw, setRaw] = useState(false);
  const text = givenText ?? stripContextFooter(task.task);
  const personOf = useSlackPerson();
  const format = useSlackReplyFormat();
  // Slack and chat prompts carry their thread as a wrapper block before the ask.
  const prompt = parsePromptDisplay(text, raw ? undefined : personOf);
  const name = personId ? userName(users, personId) : (prompt.speaker ?? "Someone");
  const via = viaNote(task, rootSource);
  const external = givenText === undefined && task.source !== "ui";
  const actions = (
    <>
      {prompt.ask.trim() ? <MessageRawToggle raw={raw} onRawChange={setRaw} hover /> : null}
      <MessageCopyButton text={raw ? text : format(text)} hover />
    </>
  );
  return (
    <section
      aria-label={mine ? "Your message" : `Message from ${name}`}
      className={cn("group/message flex min-w-0 items-start gap-2.5", mine && "flex-row-reverse")}
    >
      <UserAvatar
        id={personId ?? task.id}
        name={name}
        // Centered on the first line: 8 px padding plus half a line, minus half the avatar.
        className={cn("mt-2", mine && "@max-[30rem]/turns:hidden")}
      />
      {/* The bubble spans the column at most and is at least 8rem wide; a narrow pane gets the full width. */}
      <div className={cn("flex w-full min-w-0 flex-col gap-1.5", mine && "items-end")}>
        {/* Only what the person sent: the agent's files show with its reply (`SwarmReply`). */}
        <TaskPromptAttachments
          taskId={task.id}
          status={task.status}
          attachments={task.attachments}
          from="person"
        />
        {files}
        <div
          className={cn(
            // Phones read message text at 16 px (UX review R9). Desktop keeps 14 px.
            "w-full max-w-full min-w-0 rounded-2xl px-3.5 py-2 text-base leading-relaxed whitespace-pre-wrap wrap-anywhere @min-[30rem]/turns:w-fit @min-[30rem]/turns:min-w-32 md:text-sm",
            // Monaco measures its parent. Give fenced code the available column width.
            "has-[[data-monaco-snippet]]:w-full",
            mine ? "rounded-tr-sm bg-muted" : "rounded-tl-sm border border-border bg-card",
            // A message from Slack or a chat channel stays greyed (SPEC R2).
            external && "border border-dashed bg-surface text-muted-foreground",
          )}
        >
          <PromptContext display={prompt} className={prompt.ask ? "mb-2" : undefined} />
          <MessageText text={prompt.ask} raw={raw} />
        </div>
        <div
          className={cn(
            "flex max-w-full min-w-0 items-center gap-1.5 text-muted-foreground",
            mine && "justify-end",
          )}
        >
          {mine ? null : (
            <span className="min-w-0 truncate font-mono text-meta tracking-wider uppercase">
              {name} ·
            </span>
          )}
          {/* Mine: the hover actions sit left of the time, so the hidden buttons leave no gap at the bubble edge. */}
          {mine ? actions : null}
          <MessageTime at={task.createdAt} />
          {/* A draft waits for its files (`TaskComposer`); it starts once they are in. */}
          {task.status === "draft" ? <span className="text-meta">· Uploading files…</span> : null}
          {via ? (
            <span className="min-w-0 truncate text-meta" title={via}>
              · {via}
            </span>
          ) : null}
          {mine ? null : actions}
        </div>
      </div>
    </section>
  );
});
