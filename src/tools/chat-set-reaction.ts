import { AuthenticationError, PermissionError, ValidationError } from "@chat-adapter/shared";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import { messageAccess } from "@/integrations/chat-sdk/message-access";
import { resolveChatMessageTarget } from "@/tools/chat-access";
import { createToolRegistrar, swarmToolOutputSchema, toolErr, toolOk } from "@/tools/utils";

export const registerChatSetReactionTool = (server: McpServer) => {
  createToolRegistrar(server)(
    "chat-set-reaction",
    {
      title: "Set the bot's eyes reaction on a verified chat message",
      description:
        "Explicitly set eyes present or absent, never toggle. Own Chat SDK task destination is available to workers; other destinations require integration.chat.post. Only adapters with validated setter support are accepted (currently Rocket.Chat). confirmed requires configured-bot read-back; unverified is not acknowledgement. After unknown, read the exact message's reaction before considering another write. Never blindly retry uncertain writes. Independent of automatic lifecycle reactions.",
      annotations: { openWorldHint: true },
      inputSchema: z.object({
        messageId: z.string().min(1).max(2048),
        emoji: z.string().min(1).max(64).describe("Supported value: eyes."),
        state: z.enum(["present", "absent"]),
        threadId: z.string().min(1).max(4096).optional(),
      }),
      outputSchema: swarmToolOutputSchema({
        status: z.string().optional(),
        threadId: z.string().optional(),
        messageId: z.string().optional(),
        desiredState: z.string().optional(),
        observedState: z.string().optional(),
        botUserId: z.string().optional(),
      }),
    },
    async ({ messageId, emoji, state, threadId }, requestInfo) => {
      const data = { messageId, desiredState: state };
      try {
        const resolved = await resolveChatMessageTarget(
          requestInfo,
          threadId,
          "integration.chat.post",
        );
        if (resolved.error)
          return toolErr(resolved.error, { data: { ...data, status: "refused" } });
        const access = messageAccess(resolved.target);
        if (!access || !resolved.target.fetchMessage || emoji !== "eyes")
          return toolErr("Unsupported adapter or emoji operation.", {
            data: { ...data, status: "unsupported" },
          });
        const item = await resolved.target.fetchMessage(resolved.threadId, messageId);
        if (!item)
          return toolErr("Message not found; no reaction attempted.", {
            data: { ...data, status: "refused" },
          });
        access.validate(resolved.threadId, item, messageId);
        const destination = { ...data, threadId: resolved.threadId };
        try {
          // Exactly one setter attempt. Do not use best-effort lifecycle helpers.
          await access.setEyes(resolved.threadId, messageId, state === "present");
        } catch (error) {
          const refused =
            error instanceof AuthenticationError ||
            error instanceof PermissionError ||
            error instanceof ValidationError;
          return toolErr(
            refused
              ? "Platform refused the reaction setter."
              : "Reaction outcome unknown. Read the message's bot reaction state before considering another write.",
            { data: { ...destination, status: refused ? "refused" : "unknown" } },
          );
        }
        const observed = await access
          .readEyes(resolved.threadId, messageId)
          .catch(() => ({ state: "unknown" as const, botUserId: undefined }));
        const status =
          observed.state === "unknown"
            ? "unverified"
            : observed.state === state
              ? "confirmed"
              : "not_applied";
        const result = {
          ...destination,
          status,
          observedState: observed.state,
          botUserId: observed.botUserId,
        };
        return status === "confirmed"
          ? toolOk("Confirmed the bot's desired eyes reaction state.", { data: result })
          : toolErr(
              status === "unverified"
                ? "Setter accepted, but bot verification is unavailable."
                : "Read-back does not show the desired bot reaction state.",
              { data: result },
            );
      } catch {
        return toolErr("Target membership could not be verified; no reaction attempted.", {
          data: { ...data, status: "refused" },
        });
      }
    },
  );
};
