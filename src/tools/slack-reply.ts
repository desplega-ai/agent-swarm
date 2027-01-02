import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import {
  getAgentById,
  getInboxMessageById,
  getSlackTreeMessageByThread,
  getTaskById,
  markInboxMessageResponded,
  markTaskSlackReplySent,
  recordSlackMessage,
} from "@/be/db";
import { getTaskCitations } from "@/be/task-citations";
import {
  cardIssuesMessage,
  cardSpecInputSchema,
  cardToSlack,
  renderCard,
  slackFallbackText,
} from "@/integrations/cards";
import { getSlackApp } from "@/slack/app";
import {
  buildCaptionBlock,
  buildMrkdwnSectionBlocks,
  findReservedActionId,
  getTaskLink,
  getTaskUrl,
} from "@/slack/blocks";
import { withAutoJoin } from "@/slack/channel-join";
import { isSlackReplyFooterEnabled } from "@/slack/config";
import { externalChannelToolError, getChannelBlockReason } from "@/slack/external-channel";
import { getAgentDisplayName, getAgentSlackIcon, markdownToSlack } from "@/slack/responses";
import { blockClickableLinks, linkKey } from "@/slack/reviewed-deliverables";
import { createToolRegistrar, swarmToolOutputSchema, toolErr, toolOk } from "@/tools/utils";
import {
  renderTaskCitations,
  stripInvalidTaskCitations,
  taskCitationCaptionItems,
} from "@/utils/task-citations";
import { LINK_WRITING_RULE, vcsLinkMismatchWarnings } from "@/vcs/link-mismatch";

export const registerSlackReplyTool = (server: McpServer) => {
  createToolRegistrar(server)(
    "slack-reply",
    {
      title: "Reply to Slack thread",
      description: `Send a reply to a Slack thread. Use inboxMessageId for inbox messages, or taskId for task-related threads. The engine already publishes the task tree and outcome card, so send only a distinct agent-authored message. Prefer one reply per task over several, do not post progress, receipt, or acknowledgment messages, and match its length to what the user asked for. For a structured result (key figures, a table, charts, links), send a \`card\` instead of hand-built \`blocks\`. ${LINK_WRITING_RULE}`,
      annotations: { openWorldHint: true },

      inputSchema: z.object({
        inboxMessageId: z
          .uuid()
          .optional()
          .describe("The inbox message ID to reply to (for leads responding to inbox)."),
        taskId: z
          .uuid()
          .optional()
          .describe("The task ID with Slack context (for task-related threads)."),
        message: z
          .string()
          .min(1)
          .max(4000)
          .optional()
          .describe(
            "The message to send to the Slack thread. Required unless card is given; with a card it renders above it.",
          ),
        blocks: z
          .array(z.record(z.string(), z.unknown()))
          .max(50)
          .optional()
          .describe(
            "Optional raw Block Kit blocks. When omitted, a mrkdwn section is generated. Prefer card.",
          ),
        card: cardSpecInputSchema.optional(),
      }),
      outputSchema: swarmToolOutputSchema({
        messageTs: z.string().optional(),
      }),
    },
    async ({ inboxMessageId, taskId, message, blocks, card }, requestInfo, _meta) => {
      if (!requestInfo.agentId) {
        return toolErr("Agent ID not found.");
      }

      const agent = await getAgentById(requestInfo.agentId);
      if (!agent) {
        return toolErr("Agent not found.");
      }

      let slackChannelId: string | undefined;
      let slackThreadTs: string | undefined;
      let contextKey: string | undefined;

      // A reply must have one authorized context, never an inbox destination
      // paired with an unrelated task's citations or reply state.
      if (inboxMessageId && taskId) {
        return toolErr("Provide either inboxMessageId or taskId, not both.");
      }
      if (blocks && card) return toolErr("Provide either blocks or card, not both.");
      const reservedActionId = findReservedActionId(blocks);
      if (reservedActionId) {
        return toolErr(
          `blocks use the action_id "${reservedActionId}", which the swarm reserves for its own buttons. Use another action_id.`,
        );
      }
      if (!message && !card) return toolErr("Provide a message or a card.");

      // Validate the card before any side effect, so a bad spec changes nothing.
      let cardSlack: { blocks: Record<string, unknown>[]; text: string } | undefined;
      if (card) {
        const rendered = renderCard(card);
        const slack = "card" in rendered ? await cardToSlack(rendered.card) : rendered;
        if ("issues" in slack) {
          return toolErr(cardIssuesMessage(slack.issues), { data: { issues: slack.issues } });
        }
        cardSlack = slack;
      }

      // Determine Slack context from inbox message or task
      if (inboxMessageId) {
        const inboxMsg = await getInboxMessageById(inboxMessageId);
        if (!inboxMsg) {
          return toolErr("Inbox message not found.");
        }
        if (inboxMsg.agentId !== requestInfo.agentId) {
          return toolErr("This inbox message is not yours.");
        }
        slackChannelId = inboxMsg.slackChannelId;
        slackThreadTs = inboxMsg.slackThreadTs;

        // Mark as responded
        await markInboxMessageResponded(
          inboxMessageId,
          slackFallbackText(message ?? "", cardSlack?.text),
        );
      } else if (taskId) {
        const task = await getTaskById(taskId);
        if (!task) {
          return toolErr("Task not found.");
        }
        // Verify agent has context for this task
        if (task.agentId !== requestInfo.agentId && task.creatorAgentId !== requestInfo.agentId) {
          return toolErr("You don't have context for this task.");
        }
        slackChannelId = task.slackChannelId;
        slackThreadTs = task.slackThreadTs;
        contextKey = task.contextKey;
      } else {
        return toolErr("Must provide inboxMessageId or taskId.");
      }

      if (!slackChannelId || !slackThreadTs) {
        return toolErr("No Slack context available.");
      }

      // Send the reply
      const app = getSlackApp();
      if (!app) {
        return toolErr("Slack not configured.");
      }

      const blockReason = await getChannelBlockReason(app.client, slackChannelId);
      if (blockReason) {
        return toolErr(externalChannelToolError(slackChannelId, blockReason));
      }

      // Checked alongside the send; a warning never blocks it.
      const linkWarnings = vcsLinkMismatchWarnings(message ?? "", `agent:${agent.id}`);
      try {
        const citations = taskId ? await getTaskCitations(taskId) : [];
        // The verified check rides with the footer: footer off, no check on Slack.
        const inlineVerified = isSlackReplyFooterEnabled();
        const renderSlack = (text: string, drawn?: Map<string, string>) =>
          renderTaskCitations(text, citations, "slack", false, inlineVerified, drawn);
        // Sources go in a caption under the reply, never in the body or the
        // notification text. The notification text is read without the blocks,
        // so it draws its own checks.
        const slackText = message ? markdownToSlack(message) : "";
        const fallbackMessage = slackText ? renderSlack(slackText) : "";
        // The visible reply (the message above a card, or the message alone, then
        // the blocks) draws each claim's check once, at its first marker.
        const drawn = new Map<string, string>();
        const slackMessage =
          slackText && (cardSlack || !blocks) ? renderSlack(slackText, drawn) : "";
        const customBlocks = cardSlack?.blocks ?? blocks;
        const renderedBlocks = customBlocks?.map((block) =>
          JSON.parse(
            JSON.stringify(block, (key, value) =>
              key === "text" && typeof value === "string"
                ? stripInvalidTaskCitations(value, citations)
                : value?.type === "mrkdwn" && typeof value.text === "string"
                  ? { ...value, text: renderSlack(value.text, drawn) }
                  : value,
            ),
          ),
        );

        const messageBlocks: Record<string, unknown>[] = [
          ...(cardSlack && slackMessage ? buildMrkdwnSectionBlocks(slackMessage) : []),
          ...(renderedBlocks ?? buildMrkdwnSectionBlocks(slackMessage)),
        ];
        const referenceText = cardSlack
          ? `${message ?? ""}\n${JSON.stringify(cardSlack.blocks)}`
          : blocks
            ? JSON.stringify(blocks)
            : (message ?? "");
        // Only links a reader can click count as shown: a URL in code keeps its caption link.
        const inlineKeys = new Set(blockClickableLinks(messageBlocks).map(linkKey));
        const caption = buildCaptionBlock(
          taskCitationCaptionItems(
            referenceText,
            citations,
            inlineVerified,
            (url) => inlineKeys.has(linkKey(url)),
            new Set(drawn.keys()),
          ),
          taskId ? { moreUrl: getTaskUrl(taskId) } : {},
        );
        if (caption) messageBlocks.push(caption);
        if (messageBlocks.length > 50)
          return toolErr("At most 50 blocks are allowed including citation sources.");
        if (
          taskId &&
          isSlackReplyFooterEnabled() &&
          (await getSlackTreeMessageByThread(slackChannelId, slackThreadTs))
        ) {
          if (messageBlocks.length >= 50) {
            return toolErr("At most 49 blocks are allowed when a provenance footer is added.");
          }
          messageBlocks.push({
            type: "context",
            elements: [
              {
                type: "mrkdwn",
                text: `${agent.name} · ${getTaskLink(taskId)}`,
              },
            ],
          });
        }

        const result = await withAutoJoin(app.client, slackChannelId, () =>
          app.client.chat.postMessage({
            channel: slackChannelId,
            thread_ts: slackThreadTs,
            text: slackFallbackText(fallbackMessage, cardSlack?.text), // Fallback for notifications
            unfurl_links: false,
            unfurl_media: false,
            username: getAgentDisplayName(agent),
            ...getAgentSlackIcon(agent),
            // biome-ignore lint/suspicious/noExplicitAny: MCP accepts arbitrary valid Block Kit JSON
            blocks: messageBlocks as any,
          }),
        );

        const messageTs = result.ts;
        if (messageTs) {
          await recordSlackMessage({
            contextKey: contextKey ?? `task:slack:${slackChannelId}:${slackThreadTs}`,
            channelId: slackChannelId,
            threadTs: slackThreadTs,
            ts: messageTs,
            kind: "agent",
            taskId,
            finalized: true,
            actorId: agent.id,
          });
        }

        // After successful postMessage, mark task as having a Slack reply
        if (taskId) {
          await markTaskSlackReplySent(taskId);
          console.log(`[Slack] Marked slackReplySent=1 for task ${taskId}`);
        }
        // The caller's own task also replied when the reply names another
        // task of the same thread (a Lead follow-up that answers under the task
        // it reviews). Without this mark, the caller's outcome card repeats
        // the reply. A task of another thread or another agent keeps its card.
        const sourceTaskId = requestInfo.sourceTaskId;
        if (sourceTaskId && sourceTaskId !== taskId) {
          const sourceTask = await getTaskById(sourceTaskId);
          if (
            sourceTask?.agentId === agent.id &&
            sourceTask.slackChannelId === slackChannelId &&
            sourceTask.slackThreadTs === slackThreadTs
          ) {
            await markTaskSlackReplySent(sourceTaskId);
            console.log(`[Slack] Marked slackReplySent=1 for source task ${sourceTaskId}`);
          }
        }

        const warnings = await linkWarnings;
        const details = [messageTs ? `Message timestamp: ${messageTs}` : "", ...warnings];
        return toolOk("Reply sent successfully.", {
          details: details.filter(Boolean).join("\n") || undefined,
          data: { messageTs },
        });
      } catch (error) {
        return toolErr(`Failed to send reply: ${error}`);
      }
    },
  );
};
