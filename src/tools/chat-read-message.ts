import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import {
  chatMessageSchema,
  messageAccess,
  serializeChatMessage,
} from "@/integrations/chat-sdk/message-access";
import { resolveChatMessageTarget } from "@/tools/chat-access";
import { createToolRegistrar, swarmToolOutputSchema, toolErr, toolOk } from "@/tools/utils";

export const registerChatReadMessageTool = (server: McpServer) => {
  createToolRegistrar(server)(
    "chat-read-message",
    {
      title: "Read a verified chat message",
      description:
        "Read the exact trigger of your current Chat SDK task, its thread root, or a message within its authorized destination. Root lookup is unsupported for room-level context. Other destinations require integration.chat.read. Unsupported or unverifiable membership never returns message content. eyes state, when available, belongs to the configured bot, not another user.",
      annotations: { readOnlyHint: true, openWorldHint: true },
      inputSchema: z.object({
        target: z.enum(["trigger", "root", "message"]),
        messageId: z.string().min(1).max(2048).optional(),
        threadId: z.string().min(1).max(4096).optional(),
      }),
      outputSchema: swarmToolOutputSchema({
        status: z.string().optional(),
        threadId: z.string().optional(),
        item: chatMessageSchema.optional(),
        reaction: z
          .looseObject({ state: z.string().optional(), botUserId: z.string().optional() })
          .optional(),
      }),
    },
    async ({ target: selection, messageId, threadId }, requestInfo) => {
      try {
        const resolved = await resolveChatMessageTarget(
          requestInfo,
          threadId,
          "integration.chat.read",
        );
        if (resolved.error) return toolErr(resolved.error, { data: { status: "refused" } });
        const { target, own } = resolved;
        const data = { threadId: resolved.threadId };
        const access = messageAccess(target);
        if (!access || !target.fetchMessage)
          return toolErr("Verified single-message reading is unsupported by this adapter.", {
            data: { ...data, status: "unsupported" },
          });
        const id =
          selection === "trigger"
            ? own?.task.mentionMessageId
            : selection === "root"
              ? access.scope(resolved.threadId).rootMessageId
              : messageId;
        if (!id)
          return toolErr(
            selection === "trigger"
              ? "No verified current-task trigger is available."
              : selection === "root"
                ? "Root lookup is unsupported for this context."
                : "Provide messageId for target message.",
            { data: { ...data, status: "unsupported" } },
          );
        const item = await target.fetchMessage(resolved.threadId, id);
        if (!item) return toolErr("Message not found.", { data: { ...data, status: "not_found" } });
        access.validate(resolved.threadId, item, id);
        const reaction = await access
          .readEyes(resolved.threadId, id)
          .catch(() => ({ state: "unknown" as const }));
        return toolOk("Read the verified chat message.", {
          data: { ...data, status: "found", item: serializeChatMessage(item), reaction },
        });
      } catch {
        return toolErr("Message membership or platform response could not be verified.", {
          data: { status: "unverifiable" },
        });
      }
    },
  );
};
