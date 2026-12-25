import { formatConfigResult } from "../be/approval-config-question";
import { findContinuationTask } from "../be/ask-pause";
import {
  type ApprovalRequest,
  type ApprovalVote,
  backfillSupersedeTaskResumeTaskId,
  claimApprovalCancellationNotification,
  completeApprovalCancellationNotificationClaim,
  createTaskExtended,
  enqueueChatRelay,
  getAllUsers,
  getApprovalRequestById,
  getTaskById,
  getUserById,
  releaseApprovalCancellationNotificationClaim,
  updateApprovalRequestNotifications,
} from "../be/db";
import { approvalCancellationNotificationKey } from "../be/db/approvals";
import { getStorage } from "../be/storage";
import { extensionCreatorOf } from "../extensions/dispatcher";
import { resolveTemplate } from "../prompts/resolver";
import { getSlackApp } from "../slack/app";
import { buildApprovalAnswerButtons } from "../slack/approval-buttons";
import { isSlackUserId, resolveSlackConversationId } from "../slack/dm";
import {
  externalChannelToolError,
  getChannelBlockReason,
  isBlockExternalEnabled,
} from "../slack/external-channel";
import { chatThreadOfContextKey } from "../tasks/context-key";
import { createResumeFollowUp } from "../tasks/worker-follow-up";
import { type AgentTask, askPauseTag, isPausedOnQuestion, TERMINAL_TASK_STATUSES } from "../types";
import { getAppUrl } from "../utils/constants";
import { scrubSecrets } from "../utils/secret-scrubber";
import type { ApprovalQuestionLike } from "./approval-inline";

/** Slack Block Kit caps a section block's text at 3000 characters. */
const SLACK_SECTION_TEXT_LIMIT = 3000;

function escapeSlackMrkdwn(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/**
 * Render the Slack "Questions" section text within Block Kit's 3000-character
 * section limit. Labels are escaped so upstream text cannot inject mentions or
 * links. When the list does not fit, the tail is replaced by a count; every
 * question stays answerable on the dashboard page the card's button opens.
 */
export function buildSlackQuestionsSummary(
  questions: ReadonlyArray<{ label?: string; type?: string }>,
  timeoutText = "",
): string {
  const header = "*Questions:*\n";
  // A config question is only ever answered on the dashboard, never in Slack.
  const lines = questions.map(
    (q) =>
      `• ${escapeSlackMrkdwn((q.label ?? "").replace(/\s+/g, " ").trim())}${q.type === "config" ? " (set on dashboard)" : ""}`,
  );
  const fits = (shown: string[], omitted: number) => {
    const tail =
      omitted > 0 ? `\n_…and ${omitted} more. Answer all of them on the dashboard._` : "";
    const text = `${header}${shown.join("\n")}${tail}${timeoutText}`;
    return text.length <= SLACK_SECTION_TEXT_LIMIT ? text : null;
  };

  const full = fits(lines, 0);
  if (full) return full;
  for (let count = lines.length - 1; count >= 0; count--) {
    const text = fits(lines.slice(0, count), lines.length - count);
    if (text) return text;
  }
  return `${header}_${questions.length} questions. Answer them on the dashboard._`;
}

function formatTimeout(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
  const hours = Math.floor(seconds / 3600);
  const mins = Math.round((seconds % 3600) / 60);
  return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
}

export interface ApprovalNotificationChannel {
  channel: "slack" | "email" | "telegram";
  target: string;
  /**
   * Only the source task's requester may answer from this card's chat. Set on
   * the card an agent's `request-human-input` posts into its task's chat; see
   * `answerApprovalFromChat`.
   */
  answerer?: "requester";
  /** One line that says why this person got the card. Slack only. */
  about?: string;
}

export interface ApprovalNotificationsInput {
  requestId: string;
  title: string;
  questions: ReadonlyArray<ApprovalQuestionLike>;
  timeoutSeconds?: number;
  notifications: ReadonlyArray<ApprovalNotificationChannel>;
}

/** The DB calls the dispatch makes; the HITL executor injects its own. */
export interface ApprovalNotificationsDb {
  updateApprovalRequestNotifications: typeof updateApprovalRequestNotifications;
  getApprovalRequestById: typeof getApprovalRequestById;
}

/**
 * Post the "Approval Required" card for each notification channel and store
 * the Slack `messageTs` on the request. Used by the workflow HITL executor and
 * by `POST /api/approval-requests`, which checks the caller may post to Slack.
 * Callers fire and forget: a Slack failure is logged and never fails the
 * request. Email is not supported yet and is skipped.
 */
export async function dispatchApprovalNotifications(
  input: ApprovalNotificationsInput,
  db: ApprovalNotificationsDb = { updateApprovalRequestNotifications, getApprovalRequestById },
): Promise<void> {
  const { requestId, title, questions, timeoutSeconds, notifications } = input;
  if (!notifications.length) return;

  const approvalUrl = `${getAppUrl()}/approval-requests/${requestId}`;
  const updatedChannels: Array<
    ApprovalNotificationChannel & {
      messageTs?: string;
      channelId?: string;
      threadId?: string;
      messageId?: string;
    }
  > = [...notifications];
  let updated = false;

  for (let i = 0; i < notifications.length; i++) {
    const notification = notifications[i]!;

    if (notification.channel === "email") {
      console.warn(`[HITL] Email notifications not yet supported (target: ${notification.target})`);
      continue;
    }

    if (notification.channel === "telegram") {
      try {
        const { postChatMessage } = await import("../integrations/chat-sdk/outbound");
        const { buildChatApprovalCard } = await import("../integrations/chat-sdk/approvals");
        // A bare chat id is the chat's main thread; `telegram:<chat>:<topic>` names a forum topic.
        const threadId = notification.target.startsWith("telegram:")
          ? notification.target
          : `telegram:${notification.target}`;
        const posted = await postChatMessage({
          adapter: "telegram",
          threadId,
          text: [],
          card: buildChatApprovalCard({
            requestId,
            title,
            questions,
            approvalUrl,
            timeoutText:
              timeoutSeconds !== undefined
                ? `Times out in ${formatTimeout(timeoutSeconds)} if not answered.`
                : undefined,
          }),
        });
        const messageId = posted.messageIds.at(-1);
        if (messageId) {
          updatedChannels[i] = { ...notification, threadId: posted.threadId, messageId };
          updated = true;
        }
      } catch (err) {
        console.error(
          `[HITL] Failed to send Telegram notification to ${notification.target}:`,
          scrubSecrets(err instanceof Error ? err.message : String(err)),
        );
      }
      continue;
    }

    if (notification.channel === "slack") {
      try {
        const slackApp = getSlackApp();
        if (!slackApp) {
          console.warn("[HITL] Slack not initialized — cannot send notification");
          continue;
        }

        // A user-id channel posts into the user's Slackbot DM, where the bot cannot edit the card later.
        const conversationId = await resolveSlackConversationId(
          slackApp.client,
          notification.target,
        );
        // Same guard as the Slack tools: never post into a channel shared with another org.
        if (isBlockExternalEnabled()) {
          const blockReason = await getChannelBlockReason(slackApp.client, conversationId);
          if (blockReason) {
            console.warn(`[HITL] ${externalChannelToolError(conversationId, blockReason)}`);
            continue;
          }
        }

        const questionsText = buildSlackQuestionsSummary(questions);
        const answerButtons = buildApprovalAnswerButtons(requestId, questions);

        // The deadline is a caption under the button, not part of the ask.
        const timeoutCaption =
          timeoutSeconds !== undefined
            ? [
                {
                  type: "context",
                  elements: [
                    {
                      type: "mrkdwn",
                      text: `⏱ Timeout: ${formatTimeout(timeoutSeconds)} — times out if not responded`,
                    },
                  ],
                },
              ]
            : [];

        const blocks = [
          {
            type: "section",
            text: {
              type: "mrkdwn",
              text: `🔔 *Approval Required: ${escapeSlackMrkdwn(title)}*`,
            },
          },
          {
            type: "section",
            text: {
              type: "mrkdwn",
              text: questionsText,
            },
          },
          ...(notification.about
            ? [
                {
                  type: "context",
                  elements: [{ type: "mrkdwn", text: escapeSlackMrkdwn(notification.about) }],
                },
              ]
            : []),
          {
            type: "actions",
            elements: [
              ...answerButtons,
              {
                type: "button",
                text: { type: "plain_text", text: "Review & Respond" },
                url: approvalUrl,
                // With inline buttons, Approve is the primary action.
                ...(answerButtons.length === 0 ? { style: "primary" } : {}),
              },
            ],
          },
          ...timeoutCaption,
        ];

        const result = await slackApp.client.chat.postMessage({
          channel: conversationId,
          text: `Approval Required: ${escapeSlackMrkdwn(title)} — ${approvalUrl}`,
          unfurl_links: false,
          unfurl_media: false,
          // biome-ignore lint/suspicious/noExplicitAny: Block Kit objects
          blocks: blocks as any,
        });

        if (result.ts) {
          // chat.update and thread replies need the conversation the card is in.
          updatedChannels[i] = {
            ...notification,
            messageTs: result.ts,
            channelId: result.channel ?? conversationId,
          };
          updated = true;
        }

        console.log(
          `[HITL] Slack notification sent to ${notification.target} for request ${requestId}`,
        );
      } catch (err) {
        console.error(
          `[HITL] Failed to send Slack notification to ${notification.target}:`,
          scrubSecrets(err instanceof Error ? err.message : String(err)),
        );
      }
    }
  }

  // Persist messageTs values back to DB
  if (updated) {
    try {
      await db.updateApprovalRequestNotifications(requestId, updatedChannels);
      // A resolution that landed while the card was posting found no messageTs to act on.
      const latest = await db.getApprovalRequestById(requestId);
      if (latest?.status === "cancelled") {
        await postApprovalCancellationUpdates(
          [latest],
          latest.resolutionReason ?? "Workflow run cancelled",
        );
      }
      if (latest && latest.status !== "pending") await updateResolvedApprovalCards([latest]);
    } catch (err) {
      console.error(
        "[HITL] Failed to update notification channels in DB:",
        scrubSecrets(err instanceof Error ? err.message : String(err)),
      );
    }
  }
}

export interface ApprovalSlackClient {
  chat: {
    postMessage(input: {
      channel: string;
      thread_ts: string;
      text: string;
      unfurl_links: false;
      unfurl_media: false;
    }): Promise<unknown>;
  };
}

export async function postApprovalCancellationUpdates(
  approvals: ApprovalRequest[],
  reason: string,
  client: ApprovalSlackClient | undefined = getSlackApp()?.client,
): Promise<void> {
  if (!client) return;

  const text = `This approval is no longer actionable: ${reason}`;
  for (const approval of approvals) {
    const channels = approval.notificationChannels as Array<{
      channel: string;
      target: string;
      messageTs?: string;
      channelId?: string;
    }> | null;
    const slackThreads = (channels ?? []).filter(
      (notification) => notification.channel === "slack" && notification.messageTs,
    );
    if (slackThreads.length === 0) continue;

    for (const notification of slackThreads) {
      if (notification.channel !== "slack" || !notification.messageTs) continue;
      const notificationKey = approvalCancellationNotificationKey(
        notification.target,
        notification.messageTs,
      );
      const claim = await claimApprovalCancellationNotification(approval.id, notificationKey);
      if (!claim) continue;
      try {
        await client.chat.postMessage({
          // No channelId: a pre-deploy card, posted to the target, so the reply follows it there.
          channel: notification.channelId ?? notification.target,
          thread_ts: notification.messageTs,
          text,
          unfurl_links: false,
          unfurl_media: false,
        });
        await completeApprovalCancellationNotificationClaim(
          approval.id,
          notificationKey,
          claim.leaseToken,
        );
      } catch (error) {
        await releaseApprovalCancellationNotificationClaim(
          approval.id,
          notificationKey,
          claim.leaseToken,
        );
        console.error(
          `[HITL] Failed to post cancellation update for approval ${approval.id}:`,
          scrubSecrets(error instanceof Error ? error.message : String(error)),
        );
      }
    }
  }
}

export interface ApprovalCardSlackClient {
  chat: {
    update(input: {
      channel: string;
      ts: string;
      text: string;
      // biome-ignore lint/suspicious/noExplicitAny: Block Kit objects
      blocks: any[];
      unfurl_links: false;
      unfurl_media: false;
    }): Promise<unknown>;
    postMessage(input: {
      channel: string;
      thread_ts: string;
      text: string;
      unfurl_links: false;
      unfurl_media: false;
    }): Promise<unknown>;
  };
}

type ApprovalSlackEntry = {
  channel: string;
  target: string;
  messageTs?: string;
  channelId?: string;
  /** Chat SDK cards (Telegram): the thread and message the card was posted as. */
  threadId?: string;
  messageId?: string;
};

/**
 * A card stored before `channelId` existed, sent with a U/W target. Slack put it
 * in the user's Slackbot DM: chat.update rejects user ids, and the bot cannot
 * learn or edit that DM, so the outcome goes in a thread reply sent the same way.
 * That reply shares the cancellation reply's claim: one reply per card.
 */
function isLegacyUserDmCard(card: ApprovalSlackEntry): boolean {
  return !card.channelId && isSlackUserId(card.target);
}

/** The claim key of one Slack card's in-place edit, beside the cancellation reply's key. */
export function approvalCardUpdateKey(target: string, messageTs: string): string {
  return `card:${approvalCancellationNotificationKey(target, messageTs)}`;
}

async function describeResolver(resolvedBy: string | null): Promise<string | null> {
  if (!resolvedBy) return null;
  if (resolvedBy === "operator") return "operator";
  const user = await getUserById(resolvedBy).catch(() => null);
  return user?.name ?? null;
}

/**
 * Build the resolved card: the outcome replaces "Approval Required", the
 * questions stay, the primary button becomes a neutral "View" link and the
 * timeout caption goes. Returns null for a pending request.
 */
export async function buildResolvedApprovalCard(
  approval: ApprovalRequest,
): Promise<{ text: string; blocks: unknown[] } | null> {
  if (approval.status === "pending") return null;
  let by = await describeResolver(approval.resolvedBy);
  if (approval.resolvedBy === "operator") {
    const claim = [...(approval.approvals ?? [])]
      .reverse()
      .find((vote: ApprovalVote) => vote.responder === "operator")?.claimedRespondedBy;
    if (claim) {
      const users = await getAllUsers();
      const user =
        users.find((user) => user.email === claim) ?? users.find((user) => user.name === claim);
      by = `operator key (as ${user?.name ?? claim})`;
    }
  }
  const byText = by ? ` by ${escapeSlackMrkdwn(by)}` : "";
  const reason = (approval.resolutionReason ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
  const outcome = {
    approved: `✅ *Approved${byText}*`,
    rejected: `❌ *Rejected${byText}*`,
    timeout: "⏱️ *Timed out, no response*",
    cancelled: `🚫 *Cancelled${reason ? `: ${escapeSlackMrkdwn(reason)}` : ""}*`,
  }[approval.status];
  const title = escapeSlackMrkdwn(approval.title);
  const resolvedAt = new Date(approval.resolvedAt ?? approval.updatedAt);
  const unix = Math.floor(resolvedAt.getTime() / 1000);
  // Slack renders the token in each viewer's timezone; the fallback is for old clients only.
  const when = `<!date^${unix}^{date_short_pretty} {time}|${resolvedAt.toISOString()}>`;
  const approvalUrl = `${getAppUrl()}/approval-requests/${approval.id}`;
  const questions = approval.questions as ReadonlyArray<{ label?: string; type?: string }>;
  return {
    text: `${outcome.replaceAll("*", "")}: ${title}`,
    blocks: [
      { type: "section", text: { type: "mrkdwn", text: `${outcome}\n${title}` } },
      { type: "section", text: { type: "mrkdwn", text: buildSlackQuestionsSummary(questions) } },
      {
        type: "actions",
        elements: [
          { type: "button", text: { type: "plain_text", text: "View" }, url: approvalUrl },
        ],
      },
      { type: "context", elements: [{ type: "mrkdwn", text: `Resolved ${when}` }] },
    ],
  };
}

/**
 * Edit each resolved request's Slack card in place with chat.update; a card in
 * a user's Slackbot DM gets a thread reply instead. One claim per
 * (channel, messageTs) makes a repeat call a no-op. A Slack error
 * releases the claim and is logged; it never throws.
 */
export async function updateResolvedApprovalCards(
  approvals: ReadonlyArray<Pick<ApprovalRequest, "id" | "notificationChannels">>,
  client: ApprovalCardSlackClient | undefined = getSlackApp()?.client as
    | ApprovalCardSlackClient
    | undefined,
): Promise<void> {
  await updateResolvedChatApprovalCards(approvals);
  if (!client) return;
  for (const approval of approvals) {
    const cards = ((approval.notificationChannels ?? []) as ApprovalSlackEntry[]).filter(
      (n) => n.channel === "slack" && n.messageTs,
    );
    for (const card of cards) {
      const key = isLegacyUserDmCard(card)
        ? approvalCancellationNotificationKey(card.target, card.messageTs!)
        : approvalCardUpdateKey(card.target, card.messageTs!);
      try {
        const claim = await claimApprovalCancellationNotification(approval.id, key, {
          anyTerminal: true,
        });
        if (!claim) continue;
        try {
          const rendered = await buildResolvedApprovalCard(claim.approval);
          if (!rendered) throw new Error("approval is still pending");
          if (!isLegacyUserDmCard(card)) {
            await client.chat.update({
              channel: card.channelId ?? card.target,
              ts: card.messageTs!,
              text: rendered.text,
              blocks: rendered.blocks,
              unfurl_links: false,
              unfurl_media: false,
            });
          } else {
            await client.chat.postMessage({
              channel: card.target,
              thread_ts: card.messageTs!,
              text: rendered.text,
              unfurl_links: false,
              unfurl_media: false,
            });
          }
          await completeApprovalCancellationNotificationClaim(approval.id, key, claim.leaseToken);
        } catch (error) {
          await releaseApprovalCancellationNotificationClaim(approval.id, key, claim.leaseToken);
          throw error;
        }
      } catch (error) {
        console.error(
          `[HITL] Failed to update the Slack card for approval ${approval.id}:`,
          scrubSecrets(error instanceof Error ? error.message : String(error)),
        );
      }
    }
  }
}

/**
 * Edit each resolved request's Chat SDK card (Telegram) in place, under the
 * same one-claim-per-card rule as the Slack cards. Never throws.
 */
async function updateResolvedChatApprovalCards(
  approvals: ReadonlyArray<Pick<ApprovalRequest, "id" | "notificationChannels">>,
): Promise<void> {
  for (const approval of approvals) {
    const cards = ((approval.notificationChannels ?? []) as ApprovalSlackEntry[]).filter(
      (n) => n.channel === "telegram" && n.threadId && n.messageId,
    );
    for (const card of cards) {
      const key = `card:${card.threadId}:${card.messageId}`;
      try {
        const claim = await claimApprovalCancellationNotification(approval.id, key, {
          anyTerminal: true,
        });
        if (!claim) continue;
        try {
          const rendered = await buildResolvedApprovalCard(claim.approval);
          if (!rendered) throw new Error("approval is still pending");
          const [{ editChatMessage }, { buildResolvedChatApprovalCard }] = await Promise.all([
            import("../integrations/chat-sdk/outbound"),
            import("../integrations/chat-sdk/approvals"),
          ]);
          await editChatMessage({
            adapter: card.channel,
            threadId: card.threadId!,
            messageId: card.messageId!,
            card: buildResolvedChatApprovalCard(
              unescapeSlackMrkdwn(rendered.text),
              `${getAppUrl()}/approval-requests/${approval.id}`,
            ),
          });
          await completeApprovalCancellationNotificationClaim(approval.id, key, claim.leaseToken);
        } catch (error) {
          await releaseApprovalCancellationNotificationClaim(approval.id, key, claim.leaseToken);
          throw error;
        }
      } catch (error) {
        console.error(
          `[HITL] Failed to update the ${card.channel} card for approval ${approval.id}:`,
          scrubSecrets(error instanceof Error ? error.message : String(error)),
        );
      }
    }
  }
}

function unescapeSlackMrkdwn(text: string): string {
  return text.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
}

/**
 * Create the `hitl-follow-up` task that tells the requesting agent how a
 * standalone approval request ended. Returns false when no task is created.
 */
export async function createApprovalFollowUpTask(
  request: ApprovalRequest,
  templateEventType: "hitl.follow_up" | "hitl.timeout",
  { pausedOnly = false } = {},
): Promise<boolean> {
  if (request.workflowRunId || !request.sourceTaskId) return false;
  const sourceTask = await getTaskById(request.sourceTaskId);
  if (!sourceTask) return false;
  // A task that paused on this request resumes on any outcome, exactly once.
  const paused = isPausedOnQuestion(sourceTask, request.id);
  // Paused on it and no longer: a person cancelled the task, so nothing follows.
  if (!paused && (pausedOnly || sourceTask.tags.includes(askPauseTag(request.id)))) return false;
  // Timeouts only: the first sweep after deploy would otherwise create one task per finished backlog row.
  // A human answer still gets a follow-up after the source task finishes, as before.
  if (
    !paused &&
    templateEventType === "hitl.timeout" &&
    (TERMINAL_TASK_STATUSES as readonly string[]).includes(sourceTask.status)
  ) {
    return false;
  }

  const { text: taskText } =
    templateEventType === "hitl.follow_up"
      ? await resolveTemplate("hitl.follow_up", {
          request_id: request.id,
          title: request.title,
          status: request.status,
          responses: formatResponses(
            request.questions as Array<{ id: string; type: string; label: string }>,
            (request.responses ?? {}) as Record<string, unknown>,
          ),
        })
      : await resolveTemplate("hitl.timeout", {
          request_id: request.id,
          title: request.title,
          expires_at: request.expiresAt ?? "",
          reason: request.resolutionReason ?? "",
        });

  const followUp = paused
    ? await createContinuation(sourceTask.id, taskText)
    : await createTaskExtended(taskText, {
        agentId: sourceTask.agentId,
        routingReason: sourceTask.agentId ? "continuity" : undefined,
        routingSource: sourceTask.agentId ? "engine_default" : undefined,
        parentTaskId: request.sourceTaskId,
        // The follow-up continues an extension's task, so it stays the extension's task.
        creatorAgentId: extensionCreatorOf(sourceTask.creatorAgentId),
        source: "system",
        taskType: "hitl-follow-up",
        tags: ["hitl", "follow-up"],
        // The follow-up continues the source task, which is often still live (it asked and is
        // waiting). On a Linear tracker key that live parent would otherwise refuse its own
        // continuation. One follow-up per request: only the call that moved the request out of
        // `pending` (a compare-and-set in resolveApprovalRequest / respond) gets here.
        bypassTrackerContextDedup: true,
        // Explicit Slack metadata — parentTaskId auto-inherits too,
        // but being explicit ensures the follow-up task always gets
        // the right thread context even if inheritance logic changes.
        slackChannelId: sourceTask.slackChannelId ?? undefined,
        slackThreadTs: sourceTask.slackThreadTs ?? undefined,
        slackUserId: sourceTask.slackUserId ?? undefined,
      });
  // On a Chat SDK thread the relay posts this task's answer once it ends, as Slack posts it in
  // its thread: the card edit only says who clicked, not what the agent did next. The relay
  // triggers only cover `follow-up`, and new rules go in code (decision D9), so enqueue here.
  // shortcut: the relay gives up 24h after this row is created, so a follow-up that stays
  // queued over a day is not posted; enqueue on the terminal transition if that bites.
  if (followUp && chatThreadOfContextKey(followUp.contextKey)) {
    try {
      await enqueueChatRelay(followUp.id);
    } catch (error) {
      console.error(
        `[approvals] Chat relay not enqueued for ${followUp.id}: ${scrubSecrets(String(error))}`,
      );
    }
  }
  return true;
}

/**
 * The one resume task of a task paused on a question, with the dependents moved
 * onto it. Null when it already exists: the row lock makes a racing answer,
 * timeout or cancellation wait, then find it.
 */
async function createContinuation(pausedTaskId: string, answer: string): Promise<AgentTask | null> {
  return await getStorage().transaction(async () => {
    await getStorage().repos.tasks.lockTask(pausedTaskId);
    const paused = await getTaskById(pausedTaskId);
    if (!paused || !isPausedOnQuestion(paused)) return null;
    if (await findContinuationTask(pausedTaskId)) return null;
    const result = await createResumeFollowUp({
      parentId: pausedTaskId,
      reason: "awaiting_human",
      answer,
    });
    if (result.kind !== "created") return null;
    await backfillSupersedeTaskResumeTaskId(pausedTaskId, result.task.id);
    return result.task;
  });
}

function formatResponses(
  questions: Array<{ id: string; type: string; label: string }>,
  responses: Record<string, unknown>,
): string {
  return questions
    .map((q) => {
      const answer = responses[q.id];
      let answerText: string;
      if (answer == null) {
        answerText = "(no answer)";
      } else if (q.type === "config") {
        answerText = formatConfigResult(answer) ?? "(unreadable config result)";
      } else if (q.type === "approval") {
        const a = answer as { approved?: boolean; comment?: string };
        answerText = a.approved ? "Approved" : "Rejected";
        if (a.comment) answerText += ` — ${a.comment}`;
      } else if (typeof answer === "object") {
        answerText = JSON.stringify(answer);
      } else {
        answerText = String(answer);
      }
      return `- ${q.label}: ${answerText}`;
    })
    .join("\n");
}
