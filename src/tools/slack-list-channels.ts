import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import { getAgentById } from "@/be/db";
import { getSlackApp } from "@/slack/app";
import { createToolRegistrar, swarmToolOutputSchema, toolErr, toolOk } from "@/tools/utils";

const MAX_PAGES = 20;
const MAX_DM_LOOKUPS = 10;

const SlackChannelSchema = z.looseObject({
  id: z.string().optional(),
  name: z.string().optional(),
  type: z.enum(["public", "private", "dm", "mpim"]).optional(),
  isMember: z.boolean().optional(),
  numMembers: z.number().optional(),
});

export const registerSlackListChannelsTool = (server: McpServer) => {
  createToolRegistrar(server)(
    "slack-list-channels",
    {
      title: "List Slack channels",
      description:
        "List channels visible to the Slack bot, or find a channel ID by exact name. Pass nextCursor as cursor to continue.",
      annotations: { readOnlyHint: true, openWorldHint: true },

      inputSchema: z.object({
        types: z
          .array(z.enum(["public", "private", "dm", "mpim"]))
          .optional()
          .describe(
            "Filter by channel types. Options: public (public channels), private (private channels), dm (direct messages), mpim (group DMs). Default: all types.",
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(1000)
          .default(100)
          .describe("Maximum channels to scan per call (default: 100, max: 1000)."),
        name: z
          .string()
          .trim()
          .regex(/^#?[^#]+$/)
          .optional()
          .describe("Exact Slack channel name, case-insensitive, with an optional leading #."),
        cursor: z.string().optional().describe("Resume from a previous nextCursor."),
      }),
      outputSchema: swarmToolOutputSchema({
        nextCursor: z.string().optional(),
        channels: z.array(SlackChannelSchema).optional(),
      }),
    },
    async ({ types, limit = 100, cursor, name }, requestInfo, _meta) => {
      if (!requestInfo.agentId) {
        return toolErr("Agent ID not found.", { data: { channels: [] } });
      }

      const agent = await getAgentById(requestInfo.agentId);
      if (!agent) {
        return toolErr("Agent not found.", { data: { channels: [] } });
      }

      const app = getSlackApp();
      if (!app) {
        return toolErr("Slack not configured.", { data: { channels: [] } });
      }

      const client = app.client;
      // Map our types to Slack API types
      const typeMapping: Record<string, string> = {
        public: "public_channel",
        private: "private_channel",
        dm: "im",
        mpim: "mpim",
      };

      // Build types string for Slack API
      const slackTypes = types
        ? types.map((t) => typeMapping[t]).join(",")
        : "public_channel,private_channel,im,mpim";

      const target = name?.replace(/^#/, "").toLowerCase();
      const channels: z.infer<typeof SlackChannelSchema>[] = [];
      let nextCursor = cursor ?? "";
      let remaining = limit;
      let dmLookups = 0;
      let failure: string | undefined;
      let pagesRead = 0;
      for (; pagesRead < MAX_PAGES && remaining > 0; pagesRead++) {
        let result: Awaited<ReturnType<typeof client.conversations.list>>;
        try {
          // Bolt's WebClient handles HTTP 429 retries and Retry-After.
          result = await client.conversations.list({
            types: slackTypes,
            limit: Math.min(remaining, 200),
            exclude_archived: true,
            cursor: nextCursor || undefined,
          });
        } catch (error) {
          failure = error instanceof Error ? error.message : String(error);
          break;
        }

        nextCursor = result.response_metadata?.next_cursor ?? "";
        for (const channel of result.channels ?? []) {
          remaining--;
          if (!channel.id || (target !== undefined && channel.name?.toLowerCase() !== target))
            continue;

          // Determine channel type
          let channelType: "public" | "private" | "dm" | "mpim";
          if (channel.is_im) {
            channelType = "dm";
          } else if (channel.is_mpim) {
            channelType = "mpim";
          } else if (channel.is_private) {
            channelType = "private";
          } else {
            channelType = "public";
          }

          // Get channel name (DMs don't have names, use user ID)
          let channelName = channel.name || channel.user || "";
          if (channel.is_im && channel.user && dmLookups < MAX_DM_LOOKUPS) {
            // Try to get user name for DMs
            try {
              dmLookups++;
              const userInfo = await client.users.info({ user: channel.user });
              channelName =
                userInfo.user?.profile?.display_name || userInfo.user?.real_name || channel.user;
            } catch {
              channelName = channel.user;
            }
          }

          channels.push({
            id: channel.id,
            name: channelName,
            type: channelType,
            isMember:
              channel.is_member ??
              (channelType === "dm" || channelType === "mpim"
                ? undefined
                : channelType === "private"),
            numMembers: channel.num_members,
          });
          if (target !== undefined) break;
        }

        if (!nextCursor || (target !== undefined && channels.length > 0)) break;
      }

      // Format text output
      const textOutput = channels
        .map((c) => {
          const memberInfo = c.numMembers ? ` (${c.numMembers} members)` : "";
          return `- ${c.name} [${c.type}] - ID: ${c.id}${memberInfo}`;
        })
        .join("\n");

      const extras = {
        details: [
          textOutput,
          `nextCursor: ${nextCursor || (failure ? "(retry from start)" : "(end)")}`,
        ]
          .filter(Boolean)
          .join("\n"),
        data: { channels, nextCursor },
      };
      if (failure !== undefined) {
        const reason = `Failed to list Slack channels: ${failure}`;
        if (!pagesRead) return toolErr(reason, extras);
        return toolOk(`Partial result (${channels.length} channels). ${reason}`, extras);
      }
      return toolOk(`Found ${channels.length} channel(s).`, extras);
    },
  );
};
