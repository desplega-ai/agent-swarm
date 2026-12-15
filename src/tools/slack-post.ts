import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import {
  getAgentById,
  getSlackTreeMessageByThread,
  getTaskById,
  recordSlackMessage,
} from "@/be/db";
import {
  cardIssuesMessage,
  cardSpecInputSchema,
  cardToSlack,
  renderCard,
  slackFallbackText,
} from "@/integrations/cards";
import { can } from "@/rbac";
import { getSlackApp } from "@/slack/app";
import { buildMrkdwnSectionBlocks, findReservedActionId, getTaskLink } from "@/slack/blocks";
import { withAutoJoin } from "@/slack/channel-join";
import { isSlackReplyFooterEnabled } from "@/slack/config";
import { resolveSlackConversationId } from "@/slack/dm";
import { externalChannelToolError, getChannelBlockReason } from "@/slack/external-channel";
import { getAgentDisplayName, getAgentSlackIcon, markdownToSlack } from "@/slack/responses";
import { createToolRegistrar, swarmToolOutputSchema, toolErr, toolOk } from "@/tools/utils";

export const registerSlackPostTool = (server: McpServer) => {
  createToolRegistrar(server)(
    "slack-post",
    {
      title: "Post message to Slack channel",
      description:
        "Post a message to a Slack channel. By default creates a new top-level message; pass `threadTs` to post as a threaded reply under an existing message (obtain the ts from `slack-start-thread`). For a structured result (key figures, a table, charts, links), send a `card` instead of hand-built `blocks`. Requires lead privileges.",
      annotations: { openWorldHint: true },

      inputSchema: z.object({
        channelId: z
          .string()
          .min(1)
          .describe(
            "The Slack channel ID to post to. A user ID (U…/W…) posts in the bot's DM with that user.",
          ),
        message: z
          .string()
          .min(1)
          .max(4000)
          .optional()
          .describe(
            "The message content to post. Required unless card is given; with a card it renders above it.",
          ),
        blocks: z
          .array(z.record(z.string(), z.unknown()))
          .max(50)
          .optional()
          .describe(
            "Optional raw Block Kit blocks. When omitted, a mrkdwn section is generated. Prefer card.",
          ),
        card: cardSpecInputSchema.optional(),
        threadTs: z
          .string()
          .optional()
          .describe(
            "Optional parent message ts to thread under. Obtain via `slack-start-thread`. When omitted, posts as a new top-level message.",
          ),
      }),
      outputSchema: swarmToolOutputSchema({
        messageTs: z.string().optional(),
      }),
    },
    async (
      { channelId: requestedChannelId, message, threadTs, blocks, card },
      requestInfo,
      _meta,
    ) => {
      if (!requestInfo.agentId && !requestInfo.extension) {
        return toolErr("Agent ID not found.");
      }

      const agent = requestInfo.agentId ? await getAgentById(requestInfo.agentId) : null;
      const principal =
        requestInfo.extension ??
        (agent && {
          kind: "agent" as const,
          agentId: agent.id,
          isLead: agent.isLead,
        });
      if (!principal) return toolErr("Agent not found.");

      const decision = can({
        principal,
        verb: requestInfo.extension ? "extension.runtime" : "integration.slack.post",
        resource: requestInfo.extension
          ? { kind: "extension-operation", operation: "slack-post" }
          : { kind: "none" },
        source: "mcp",
      });
      if (!decision.allow) {
        return toolErr("Posting to Slack channels requires lead privileges.");
      }
      if (blocks && card) return toolErr("Provide either blocks or card, not both.");
      const reservedActionId = findReservedActionId(blocks);
      if (reservedActionId) {
        return toolErr(
          `blocks use the action_id "${reservedActionId}", which the swarm reserves for its own buttons. Use another action_id.`,
        );
      }
      if (!message && !card) return toolErr("Provide a message or a card.");
      let cardSlack: { blocks: Record<string, unknown>[]; text: string } | undefined;
      if (card) {
        const rendered = renderCard(card);
        const slack = "card" in rendered ? await cardToSlack(rendered.card) : rendered;
        if ("issues" in slack) {
          return toolErr(cardIssuesMessage(slack.issues), { data: { issues: slack.issues } });
        }
        cardSlack = slack;
      }

      const app = getSlackApp();
      if (!app) {
        return toolErr("Slack not configured.");
      }

      let channelId: string;
      try {
        channelId = await resolveSlackConversationId(app.client, requestedChannelId);
      } catch (error) {
        const errorMsg = error instanceof Error ? error.message : String(error);
        return toolErr(`Failed to open a DM with ${requestedChannelId}: ${errorMsg}`);
      }

      const blockReason = await getChannelBlockReason(app.client, channelId);
      if (blockReason) {
        return toolErr(externalChannelToolError(channelId, blockReason));
      }

      try {
        const slackMessage = message ? markdownToSlack(message) : "";

        const sourceTask = requestInfo.sourceTaskId
          ? await getTaskById(requestInfo.sourceTaskId)
          : undefined;
        const contextKey = sourceTask?.contextKey;
        const messageBlocks: Record<string, unknown>[] = [
          ...(cardSlack && slackMessage ? buildMrkdwnSectionBlocks(slackMessage) : []),
          ...(cardSlack?.blocks ?? blocks ?? buildMrkdwnSectionBlocks(slackMessage)),
        ];
        if (
          sourceTask &&
          threadTs &&
          isSlackReplyFooterEnabled() &&
          (await getSlackTreeMessageByThread(channelId, threadTs))
        ) {
          if (messageBlocks.length >= 50) {
            return toolErr("At most 49 blocks are allowed when a provenance footer is added.");
          }
          messageBlocks.push({
            type: "context",
            elements: [
              {
                type: "mrkdwn",
                text: `${agent?.name ?? requestInfo.extension?.name} · ${getTaskLink(sourceTask.id)}`,
              },
            ],
          });
        }

        const result = await withAutoJoin(app.client, channelId, () =>
          app.client.chat.postMessage({
            channel: channelId,
            text: slackFallbackText(slackMessage, cardSlack?.text), // Fallback for notifications
            unfurl_links: false,
            unfurl_media: false,
            username: agent ? getAgentDisplayName(agent) : requestInfo.extension?.name,
            ...(agent ? getAgentSlackIcon(agent) : {}),
            ...(threadTs ? { thread_ts: threadTs } : {}),
            // biome-ignore lint/suspicious/noExplicitAny: MCP accepts arbitrary valid Block Kit JSON
            blocks: messageBlocks as any,
          }),
        );

        const messageTs = result.ts;
        if (messageTs) {
          const effectiveThreadTs = threadTs ?? messageTs;
          await recordSlackMessage({
            contextKey: contextKey ?? `task:slack:${channelId}:${effectiveThreadTs}`,
            channelId,
            threadTs: effectiveThreadTs,
            ts: messageTs,
            kind: "agent",
            taskId: sourceTask?.id,
            finalized: true,
            actorId: agent?.id,
          });
        }

        return toolOk("Message posted successfully.", {
          details: messageTs ? `Message timestamp: ${messageTs}` : undefined,
          data: { messageTs },
        });
      } catch (error) {
        const errorMsg = error instanceof Error ? error.message : String(error);
        return toolErr(`Failed to post message: ${errorMsg}`);
      }
    },
  );
};
