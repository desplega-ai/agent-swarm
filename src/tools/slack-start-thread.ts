import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import { getAgentById, getTaskById, recordSlackMessage } from "@/be/db";
import { extensionActorId } from "@/extensions/principal";
import { can, type RbacPrincipal } from "@/rbac";
import { getSlackApp } from "@/slack/app";
import { buildMrkdwnSectionBlocks, findReservedActionId } from "@/slack/blocks";
import { withAutoJoin } from "@/slack/channel-join";
import { resolveSlackConversationId } from "@/slack/dm";
import { externalChannelToolError, getChannelBlockReason } from "@/slack/external-channel";
import { getAgentDisplayName, getAgentSlackIcon, markdownToSlack } from "@/slack/responses";
import {
  extensionSlackChannelLookupRefusal,
  extensionSlackChannelRefusal,
} from "@/tools/extension-scope";
import {
  createToolRegistrar,
  requestExtension,
  swarmToolOutputSchema,
  toolErr,
  toolOk,
} from "@/tools/utils";

export const registerSlackStartThreadTool = (server: McpServer) => {
  createToolRegistrar(server)(
    "slack-start-thread",
    {
      title: "Start a new Slack thread",
      description:
        "Post a new top-level message to a Slack channel and return its ts so the caller can thread replies under it. Pass the returned `ts` as `threadTs` on subsequent `slack-post` calls to keep replies in the same thread. Requires lead privileges.",
      annotations: { openWorldHint: true },

      inputSchema: z.object({
        channelId: z
          .string()
          .min(1)
          .describe(
            "The Slack channel ID to post to. A user ID (U…/W…) opens the bot's DM with that user; use the returned channelId afterwards.",
          ),
        message: z.string().min(1).max(4000).describe("The message content to post."),
        blocks: z
          .array(z.record(z.string(), z.unknown()))
          .max(50)
          .optional()
          .describe("Optional Block Kit blocks. When omitted, a mrkdwn section is generated."),
      }),
      outputSchema: swarmToolOutputSchema({
        channelId: z.string().optional(),
        ts: z.string().optional(),
        messageTs: z.string().optional(),
      }),
    },
    async ({ channelId: requestedChannelId, message, blocks }, requestInfo, _meta) => {
      const extension = requestExtension(requestInfo);
      let caller: {
        principal: RbacPrincipal;
        username: string;
        icon: ReturnType<typeof getAgentSlackIcon>;
        actorId: string;
      };
      if (extension) {
        caller = {
          principal: extension,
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
          username: getAgentDisplayName(agent),
          icon: getAgentSlackIcon(agent),
          actorId: agent.id,
        };
      }

      const decision = can({
        principal: caller.principal,
        verb: "integration.slack.thread.start",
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

      const reservedActionId = findReservedActionId(blocks);
      if (reservedActionId) {
        return toolErr(
          `blocks use the action_id "${reservedActionId}", which the swarm reserves for its own buttons. Use another action_id.`,
        );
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

      if (extension) {
        const lookupRefusal = await extensionSlackChannelLookupRefusal(app.client, channelId);
        if (lookupRefusal) return lookupRefusal;
      }

      const blockReason = await getChannelBlockReason(app.client, channelId);
      if (blockReason) {
        return toolErr(externalChannelToolError(channelId, blockReason));
      }

      try {
        const slackMessage = markdownToSlack(message);
        const messageBlocks = blocks ?? buildMrkdwnSectionBlocks(slackMessage);

        const result = await withAutoJoin(app.client, channelId, () =>
          app.client.chat.postMessage({
            channel: channelId,
            text: slackMessage, // Fallback for notifications
            unfurl_links: false,
            unfurl_media: false,
            username: caller.username,
            ...caller.icon,
            // biome-ignore lint/suspicious/noExplicitAny: MCP accepts arbitrary valid Block Kit JSON
            blocks: messageBlocks as any,
          }),
        );

        const ts = result.ts;
        const resolvedChannelId = result.channel ?? channelId;

        if (!ts) {
          return toolErr("Message posted but Slack did not return a ts — cannot thread replies.", {
            data: { channelId: resolvedChannelId },
          });
        }

        const sourceTask = requestInfo.sourceTaskId
          ? await getTaskById(requestInfo.sourceTaskId)
          : undefined;
        await recordSlackMessage({
          contextKey: sourceTask?.contextKey ?? `task:slack:${resolvedChannelId}:${ts}`,
          channelId: resolvedChannelId,
          threadTs: ts,
          ts,
          kind: "agent",
          taskId: sourceTask?.id,
          finalized: true,
          actorId: caller.actorId,
        });

        return toolOk("Thread started successfully.", {
          details: `Thread started. channelId=${resolvedChannelId}, ts=${ts}. Pass ts as threadTs on slack-post to reply in-thread.`,
          data: { channelId: resolvedChannelId, ts, messageTs: ts },
        });
      } catch (error) {
        const errorMsg = error instanceof Error ? error.message : String(error);
        return toolErr(`Failed to start thread: ${errorMsg}`);
      }
    },
  );
};
