import { ValidationError } from "@chat-adapter/shared";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import {
  chatMessageSchema,
  type MessagePage,
  messageAccess,
  serializeChatMessage,
} from "@/integrations/chat-sdk/message-access";
import { adapterOfChatId } from "@/integrations/chat-sdk/outbound";
import { getChatInstance } from "@/integrations/chat-sdk/runtime";
import { assertTrustedChatTarget } from "@/integrations/chat-sdk/teams-origin";
import { callerChatThread, canUseChatVerb } from "@/tools/chat-access";
import { createToolRegistrar, swarmToolOutputSchema, toolErr, toolOk } from "@/tools/utils";

const DEFAULT_LIMIT = 30;

export const registerChatReadThreadTool = (server: McpServer) => {
  createToolRegistrar(server)(
    "chat-read-thread",
    {
      title: "Read recent messages of a chat thread",
      description:
        "Read one bounded page of a Chat SDK destination, oldest first within the page. Pass nextCursor as cursor for older messages. Pagination exhaustion is not complete-thread history or root inclusion; inspect pagination, completeness and root. isBot is omitted when unknown; botStatus preserves unknown. Native workers can read their current task's thread; other destinations and unbound scripts need integration.chat.read. Telegram has only a bounded SDK cache (100 messages, 7 days), not complete platform history. Teams needs Chat.Read.* Graph permission.",
      annotations: { readOnlyHint: true, openWorldHint: true },
      inputSchema: z.object({
        threadId: z
          .string()
          .min(1)
          .describe("Full SDK thread id with the adapter prefix, such as telegram:12345."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe(`Number of messages to return (default ${DEFAULT_LIMIT}).`),
        cursor: z
          .string()
          .min(1)
          .max(2048)
          .optional()
          .describe(
            "Adapter cursor from nextCursor; reads one bounded page toward older messages.",
          ),
      }),
      outputSchema: swarmToolOutputSchema({
        yourAgentId: z.string().optional(),
        threadId: z.string().optional(),
        messages: z.array(chatMessageSchema).optional(),
        nextCursor: z.string().optional(),
        pagination: z
          .looseObject({
            status: z.string().optional(),
            requestedLimit: z.number().optional(),
            returnedCount: z.number().optional(),
          })
          .optional(),
        scope: z
          .looseObject({ kind: z.string().optional(), rootMessageId: z.string().optional() })
          .optional(),
        root: z
          .looseObject({ messageId: z.string().optional(), included: z.boolean().optional() })
          .optional(),
        completeness: z
          .looseObject({ page: z.string().optional(), thread: z.string().optional() })
          .optional(),
      }),
    },
    async ({ threadId, limit, cursor }, requestInfo) => {
      const data = { yourAgentId: requestInfo.agentId };
      // A worker reads only the thread its task came from; any other thread
      // needs the lead verb, as slack-read does for direct channel reads.
      const own = await callerChatThread(requestInfo);
      if (own?.threadId !== threadId) {
        if (!(await canUseChatVerb(requestInfo, "integration.chat.read"))) {
          return toolErr(
            own
              ? `Permission denied. You can read only the thread of your current task, ${own.threadId}. Other threads need lead privileges.`
              : "Permission denied. Reading a chat thread that is not the thread of your current task needs lead privileges.",
            { data },
          );
        }
      }
      const adapter = adapterOfChatId(threadId);
      const chat = getChatInstance(adapter);
      if (!chat) return toolErr(`Chat SDK adapter '${adapter}' is not running.`, { data });
      try {
        // Teams reads history with the bot token from the service URL in the id.
        assertTrustedChatTarget(threadId);
        const target = chat.getAdapter(adapter);
        const access = messageAccess(target);
        const page: MessagePage = await chat.history.thread.list(threadId, {
          limit: limit ?? DEFAULT_LIMIT,
          direction: "backward",
          cursor,
        });
        if (
          page.messages.length > (limit ?? DEFAULT_LIMIT) ||
          (page.nextCursor !== undefined && (!page.nextCursor || page.nextCursor === cursor))
        ) {
          return toolErr("Unverifiable upstream page bound or pagination cursor.", { data });
        }
        for (const message of page.messages) {
          if (access) access.validate(threadId, message);
          else if (message.threadId !== threadId)
            return toolErr("Unverifiable message membership.", { data });
        }
        const messages = page.messages.map(serializeChatMessage);
        const scope = access?.scope(threadId) ?? { kind: "unknown" };
        const rootIncluded = scope.rootMessageId
          ? messages.some((m) => m.id === scope.rootMessageId)
          : undefined;
        const status =
          page.paginationStatus ??
          (page.nextCursor ? "more" : adapter === "telegram" ? "unsupported" : "unknown");
        return toolOk(`${messages.length} message(s) from ${threadId}.`, {
          data: {
            ...data,
            threadId,
            messages,
            nextCursor: page.nextCursor,
            pagination: {
              status,
              requestedLimit: limit ?? DEFAULT_LIMIT,
              returnedCount: messages.length,
            },
            scope,
            root: { messageId: scope.rootMessageId, included: rootIncluded },
            completeness: {
              page: "complete",
              thread: status === "more" || cursor ? "partial" : "unknown",
            },
          },
        });
      } catch (error) {
        const message =
          adapter === "rocketchat" && error instanceof ValidationError
            ? error.message
            : "Platform read failed.";
        return toolErr(`Could not read the thread: ${message}`, { data });
      }
    },
  );
};
