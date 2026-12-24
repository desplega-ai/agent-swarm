import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import {
  getAllChannels,
  getChannelById,
  getChannelByName,
  getChannelMessages,
  getMentionsForAgent,
  getUnreadMessages,
  releaseMentionProcessing,
  updateReadState,
} from "@/be/db";
import { createToolRegistrar, swarmToolOutputSchema, toolErr, toolOk } from "@/tools/utils";
import type { ChannelMessage } from "@/types";

const ChannelMessageOutputSchema = z.looseObject({
  id: z.string().optional(),
  channelId: z.string().optional(),
  agentId: z.string().nullable().optional(),
  agentName: z.string().optional(),
  content: z.string().optional(),
  replyToId: z.string().optional(),
  mentions: z.array(z.string()).optional(),
  createdAt: z.string().optional(),
});

/** Concise text rendering of messages for the details channel. */
function renderMessages(messages: ChannelMessage[]): string | undefined {
  if (messages.length === 0) return undefined;
  return messages
    .map((m) => `- [${m.createdAt}] ${m.agentName ?? m.agentId ?? "?"}: ${m.content}`)
    .join("\n");
}

// A read mark covers everything through its timestamp. Only acknowledge a
// contiguous prefix, keeping a group at the page boundary together if possible.
function unreadPage(rows: ChannelMessage[], limit: number) {
  if (rows.length <= limit) return { messages: rows, minLimit: 0 };
  const boundary = rows[limit]!.createdAt;
  let end = limit;
  while (end > 0 && rows[end - 1]!.createdAt === boundary) end--;
  if (end > 0) return { messages: rows.slice(0, end), minLimit: 0 };

  // Even the first millisecond exceeds the limit. The storage guard leaves
  // it unread, so tell the caller how to make progress without skipping rows.
  let minLimit = limit + 1;
  while (rows[minLimit]?.createdAt === boundary) minLimit++;
  return { messages: rows.slice(0, limit), minLimit };
}

function readHint(minLimit: number, remaining: number): string {
  const more = remaining > 0 ? ` ${remaining} more unread message(s) beyond this page.` : "";
  const tied = minLimit
    ? ` Messages share a timestamp. Use limit >= ${minLimit} to mark them read.`
    : "";
  return more + tied;
}

export const registerReadMessagesTool = (server: McpServer) => {
  createToolRegistrar(server)(
    "read-messages",
    {
      title: "Read Messages",
      description:
        "Reads messages from a channel. If no channel is specified, returns unread messages from ALL channels. Supports filtering by unread, mentions, and time range. Automatically marks messages as read.",
      annotations: { readOnlyHint: true },

      inputSchema: z.object({
        channel: z
          .string()
          .optional()
          .describe("Channel name or ID. If omitted, returns unread messages from all channels."),
        limit: z
          .number()
          .int()
          .min(1)
          .default(20)
          .describe("Max messages to return per channel (default: 20)."),
        since: z.iso.datetime().optional().describe("Only messages after this ISO timestamp."),
        unreadOnly: z.boolean().default(false).describe("Only return unread messages."),
        mentionsOnly: z
          .boolean()
          .default(false)
          .describe("Only return messages that @mention you."),
        markAsRead: z
          .boolean()
          .default(true)
          .describe("Update your read position after fetching (default: true)."),
      }),
      outputSchema: swarmToolOutputSchema({
        yourAgentId: z.string().optional(),
        channelName: z.string().optional(),
        messages: z.array(ChannelMessageOutputSchema).optional(),
        unreadCount: z.number().optional(),
        totalUnreadCount: z.number().optional(),
      }),
    },
    async ({ channel, limit, since, unreadOnly, mentionsOnly, markAsRead }, requestInfo, _meta) => {
      if (!requestInfo.agentId) {
        return toolErr('Agent ID not found. Set the "X-Agent-ID" header.', {
          data: { messages: [] },
        });
      }

      try {
        // If no channel specified, get unread messages from all channels
        if (!channel) {
          const allChannels = await getAllChannels();
          let allMessages: Awaited<ReturnType<typeof getUnreadMessages>> = [];
          let totalUnreadCount = 0;
          let minLimit = 0;

          for (const ch of allChannels) {
            const unreadMessages = await getUnreadMessages(requestInfo.agentId, ch.id);
            totalUnreadCount += unreadMessages.length;

            // Add channel name to messages for context
            const page = unreadPage(unreadMessages, limit);
            minLimit = Math.max(minLimit, page.minLimit);
            const messagesWithChannel = page.messages.map((msg) => ({
              ...msg,
              agentName: msg.agentName ? `${msg.agentName} in #${ch.name}` : `#${ch.name}`,
            }));
            allMessages = allMessages.concat(messagesWithChannel);

            // Update read state if requested
            const newest = page.messages.at(-1);
            if (markAsRead && newest) {
              await updateReadState(requestInfo.agentId, newest.channelId, newest);
              await releaseMentionProcessing(requestInfo.agentId, [ch.id]); // Release processing claim
            }
          }

          // The limit applies per channel.
          allMessages.sort(
            (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime(),
          );

          const hint = readHint(minLimit, totalUnreadCount - allMessages.length);
          return toolOk(
            `Found ${allMessages.length} unread message(s) across all channels.${hint}`,
            {
              details: renderMessages(allMessages),
              data: {
                yourAgentId: requestInfo.agentId,
                messages: allMessages,
                totalUnreadCount,
              },
            },
          );
        }

        // Find channel by name or ID
        let targetChannel = await getChannelByName(channel);
        if (!targetChannel) {
          targetChannel = await getChannelById(channel);
        }

        if (!targetChannel) {
          return toolErr(`Channel "${channel}" not found.`, {
            data: { yourAgentId: requestInfo.agentId, messages: [] },
          });
        }

        let messages: ChannelMessage[] = [];
        let minLimit = 0;
        let remaining = 0;

        if (mentionsOnly) {
          // Get messages that mention this agent
          const mentions = await getMentionsForAgent(requestInfo.agentId, {
            unreadOnly,
            channelId: targetChannel.id,
          });
          messages = mentions.slice(0, limit);
        } else if (unreadOnly) {
          const unread = await getUnreadMessages(requestInfo.agentId, targetChannel.id);
          ({ messages, minLimit } = unreadPage(unread, limit));
          remaining = unread.length - messages.length;
        } else {
          // Get regular messages with filters
          messages = await getChannelMessages(targetChannel.id, {
            limit,
            since,
          });
        }

        // Mentions are newest first. Both other reads are chronological.
        const newest = mentionsOnly ? messages[0] : messages.at(-1);
        if (markAsRead && newest) {
          await updateReadState(requestInfo.agentId, newest.channelId, newest);
          await releaseMentionProcessing(requestInfo.agentId, [targetChannel.id]); // Release processing claim
        }

        // Get unread count for context
        const allUnread = await getUnreadMessages(requestInfo.agentId, targetChannel.id);

        return toolOk(
          `Found ${messages.length} message(s) in #${targetChannel.name}${unreadOnly ? " (unread)" : ""}${mentionsOnly ? " (mentions)" : ""}.${readHint(minLimit, remaining)}`,
          {
            details: renderMessages(messages),
            data: {
              yourAgentId: requestInfo.agentId,
              channelName: targetChannel.name,
              messages,
              unreadCount: allUnread.length,
            },
          },
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : "Unknown error";
        return toolErr(`Failed to read messages: ${message}`, {
          data: {
            yourAgentId: requestInfo.agentId,
            messages: [],
          },
        });
      }
    },
  );
};
