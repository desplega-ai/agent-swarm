import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import {
  getAgentById,
  getSlackTreeMessageByThread,
  getTaskById,
  recordSlackMessage,
} from "@/be/db";
import { extensionActorId } from "@/extensions/principal";
import {
  cardIssuesMessage,
  cardSpecInputSchema,
  cardToSlack,
  renderCard,
  slackFallbackText,
} from "@/integrations/cards";
import { can, type RbacPrincipal } from "@/rbac";
import { getSlackApp } from "@/slack/app";
import { buildMrkdwnSectionBlocks, findReservedActionId, getTaskLink } from "@/slack/blocks";
import { withAutoJoin } from "@/slack/channel-join";
import { isSlackReplyFooterEnabled } from "@/slack/config";
import { resolveSlackConversationId } from "@/slack/dm";
import { externalChannelToolError, getChannelBlockReason } from "@/slack/external-channel";
import { getAgentDisplayName, getAgentSlackIcon, markdownToSlack } from "@/slack/responses";
import { extensionSlackChannelRefusal } from "@/tools/extension-scope";
import {
  createToolRegistrar,
  requestExtension,
  swarmToolOutputSchema,
  toolErr,
  toolOk,
} from "@/tools/utils";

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
      // A principal-mode extension posts as itself with the `slack-post` grant, never as an agent.
      const extension = requestExtension(requestInfo);
      let caller: {
        principal: RbacPrincipal;
        name: string;
        username: string;
        icon: ReturnType<typeof getAgentSlackIcon>;
        actorId: string;
      };
      if (extension) {
        caller = {
          principal: extension,
          name: extension.name,
          username: extension.name,
          icon: {},
          actorId: extensionActorId(extension),
        };
      } else {
        if (!requestInfo.agentId) {
          return toolErr("Agent ID not found.");
        }
        const agent = await getAgentById(requestInfo.agentId);
        if (!agent) {
          return toolErr("Agent not found.");
        }
        caller = {
          principal: { kind: "agent", agentId: agent.id, isLead: agent.isLead },
          name: agent.name,
          username: getAgentDisplayName(agent),
          icon: getAgentSlackIcon(agent),
          actorId: agent.id,
        };
      }

      // Require lead privileges (or, for an extension, the `slack-post` grant) to post to channels
      const decision = can({
        principal: caller.principal,
        verb: "integration.slack.post",
        resource: { kind: "none" },
        source: "mcp",
      });
      if (!decision.allow) {
        return extension
          ? toolErr(`Forbidden: ${decision.reason}`, { data: { code: "forbidden" } })
          : toolErr("Posting to Slack channels requires lead privileges.");
      }
      if (extension) {
        const channelRefusal = extensionSlackChannelRefusal(requestedChannelId);
        if (channelRefusal) return channelRefusal;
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
                text: `${caller.name} · ${getTaskLink(sourceTask.id)}`,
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
            username: caller.username,
            ...caller.icon,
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
            actorId: caller.actorId,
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
