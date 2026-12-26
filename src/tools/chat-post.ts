import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import { extensionActorId } from "@/extensions/principal";
import { cardIssuesMessage, cardSpecInputSchema, renderCardFor } from "@/integrations/cards";
import { CHAT_SDK_ADAPTER_NAMES } from "@/integrations/chat-sdk/config";
import { errorMessage } from "@/integrations/chat-sdk/logger";
import {
  adapterOfChatId,
  postChatMessage,
  unsentFilesSummary,
} from "@/integrations/chat-sdk/outbound";
import { resolveChatAttachmentRefs } from "@/integrations/chat-sdk/outbound-files";
import { canUseChatVerb, chatAttachmentsSchema } from "@/tools/chat-access";
import { extensionChatSenderPrefix, verifyExtensionChatTarget } from "@/tools/extension-scope";
import {
  createToolRegistrar,
  requestExtension,
  swarmToolOutputSchema,
  toolErr,
  toolOk,
} from "@/tools/utils";

export const registerChatPostTool = (server: McpServer) => {
  createToolRegistrar(server)(
    "chat-post",
    {
      title: "Post to a chat thread or channel",
      description:
        "Lead only. Post a message to any Chat SDK thread or channel (Telegram, Slack, Discord, Teams, Feishu / Lark, Rocket.Chat), outside the thread of your current task. Give threadId to reply in a thread or Telegram topic, or channelId to use its registered default topic (otherwise the channel). Ids carry the adapter prefix, such as telegram:12345, telegram:-100123:42 for topic 42, or lark:oc_group for a Feishu / Lark chat. To answer the user of your current chat task, use chat-reply instead. For a structured result (key figures, a table, charts, links), send a `card`; it posts after the text as a native card.",
      annotations: { openWorldHint: true },
      inputSchema: z.object({
        adapter: z.enum(CHAT_SDK_ADAPTER_NAMES).describe("Chat SDK adapter name."),
        threadId: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Full SDK thread id, such as telegram:12345, telegram:-100123:42 (positive integer topic id), or slack:C123:1700000000.000100. Overrides the channel default.",
          ),
        channelId: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Full SDK channel id, such as telegram:-100123 or slack:C123. Uses its registered default Telegram topic when set. Ignored when threadId is set.",
          ),
        text: z
          .string()
          .min(1)
          .max(20_000)
          .optional()
          .describe("Markdown text to post. Required unless card is given."),
        card: cardSpecInputSchema.optional(),
        attachments: chatAttachmentsSchema,
      }),
      outputSchema: swarmToolOutputSchema({
        yourAgentId: z.string().optional(),
        messageId: z.string().optional(),
        adapter: z.string().optional(),
        threadId: z.string().optional(),
        channelId: z.string().optional(),
        unsentFiles: z
          .array(z.looseObject({ name: z.string().optional(), reason: z.string().optional() }))
          .optional(),
      }),
    },
    async ({ adapter, threadId, channelId, text, card, attachments }, requestInfo) => {
      const extension = requestExtension(requestInfo);
      const data = { yourAgentId: requestInfo.agentId };
      const target = threadId ?? channelId;
      if (!target) return toolErr("Give a threadId or a channelId.", { data });
      if (!text && !card) return toolErr("Provide text or a card.", { data });
      if (adapterOfChatId(target) !== adapter) {
        return toolErr(`The id ${target} does not belong to the ${adapter} adapter.`, { data });
      }
      if (!(await canUseChatVerb(requestInfo, "integration.chat.post"))) {
        return extension
          ? toolErr('Forbidden: posting with chat-post requires the "chat-post" runtime grant.', {
              data: { ...data, code: "forbidden" },
            })
          : toolErr(
              "Permission denied. Only the lead can post outside the thread of its task. Use chat-reply for the thread of your current task.",
              { data },
            );
      }
      if (extension) {
        if (attachments && attachments.length > 0) {
          return toolErr(
            "Forbidden: an extension cannot send file attachments through chat-post.",
            {
              data: { ...data, code: "forbidden" },
            },
          );
        }
        const targetRefusal = await verifyExtensionChatTarget(adapter, target);
        if (targetRefusal) return targetRefusal;
      }
      const rendered = card ? await renderCardFor(adapter, card) : undefined;
      if (rendered && "issues" in rendered) {
        return toolErr(cardIssuesMessage(rendered.issues), {
          data: { ...data, issues: rendered.issues },
        });
      }
      const resolved = extension
        ? { files: [] }
        : await resolveChatAttachmentRefs(
            attachments ?? [],
            requestInfo.sourceTaskId,
            requestInfo.agentId,
          );
      if ("error" in resolved) return toolErr(resolved.error, { data });
      // Chat SDK adapters have no native per-message username field; prefix extension messages so
      // readers see which extension posted them.
      const prefix = extension ? extensionChatSenderPrefix(extension) : undefined;
      const effectiveText = prefix ? (text ? `${prefix}\n${text}` : prefix) : (text ?? []);
      try {
        const sent = await postChatMessage({
          adapter,
          ...(threadId ? { threadId } : { channelId }),
          text: effectiveText,
          card: rendered?.card,
          taskId: extension ? undefined : requestInfo.sourceTaskId,
          files: resolved.files,
          actorId: extension ? extensionActorId(extension) : undefined,
        });
        return toolOk(
          `Posted to ${adapter} ${threadId ? "thread" : "channel"} ${target}.${unsentFilesSummary(sent.unsentFiles)}`,
          {
            data: {
              ...data,
              messageId: sent.messageIds.at(-1),
              adapter: sent.adapter,
              threadId: sent.threadId,
              channelId: sent.channelId,
              unsentFiles: sent.unsentFiles,
            },
          },
        );
      } catch (error) {
        const message = errorMessage(error);
        return toolErr(`Could not post: ${message}`, { data });
      }
    },
  );
};
