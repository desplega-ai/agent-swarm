import { basename } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import { getAgentById, getInboxMessageById, getTaskById } from "@/be/db";
import { can } from "@/rbac";
import { getSlackApp } from "@/slack/app";
import { withAutoJoin } from "@/slack/channel-join";
import { resolveSlackConversationId } from "@/slack/dm";
import { externalChannelToolError, getChannelBlockReason } from "@/slack/external-channel";
import { downloadFile, type SlackFile } from "@/slack/files";
import { attachableTask, attachSlackFilesForAgent } from "@/slack/inbound-files";
import { collectSlackMessageFiles, extractSlackMessageText } from "@/slack/message-text";
import { createToolRegistrar, swarmToolOutputSchema, toolErr, toolOk } from "@/tools/utils";
import type { AgentTask } from "@/types";

/**
 * Where files are auto-downloaded when there is no task to attach them to.
 * This is the API server's disk: a worker container only sees it if the
 * deployment mounts the shared volume there.
 */
const AUTO_DOWNLOAD_DIR = "/app/shared/downloads/slack";
/** Parallel users.info calls per slack-read (Slack Tier 4, so a small cap is enough). */
const USERS_INFO_CONCURRENCY = 4;

const SlackFileSchema = z.looseObject({
  id: z.string().optional(),
  name: z.string().optional(),
  mimetype: z.string().optional(),
  filetype: z.string().optional(),
  size: z.number().optional(),
  url_private_download: z.string().optional(),
  attachmentId: z.string().optional(),
  fetchCommand: z.string().optional(),
  notAttached: z.string().optional(),
  localPath: z
    .string()
    .optional()
    .describe("Only without a task: the path on the API server's disk, not in your container."),
});

const SlackMessageSchema = z.looseObject({
  user: z.string().optional(),
  username: z.string().optional(),
  isBot: z.boolean().optional(),
  text: z.string().optional(),
  ts: z.string().optional(),
  files: z.array(SlackFileSchema).optional(),
});

export const registerSlackReadTool = (server: McpServer) => {
  createToolRegistrar(server)(
    "slack-read",
    {
      title: "Read Slack thread/channel history",
      description:
        "Read messages from a Slack thread or channel. Use inboxMessageId or taskId to read from a thread you have context for, or provide channelId directly for channel history (leads only). From a task, files in the messages are stored as attachments of that task, each with a ready-to-run `fetchCommand`.",
      // Not read-only: from a task it uploads the thread's files as attachments.
      annotations: { readOnlyHint: false, openWorldHint: true },

      inputSchema: z.object({
        inboxMessageId: z.uuid().optional().describe("Read thread history for an inbox message."),
        taskId: z.uuid().optional().describe("Read thread history for a task."),
        channelId: z
          .string()
          .optional()
          .describe(
            "Slack channel ID to read from (requires lead privileges). A user ID (U…/W…) reads the bot's DM with that user.",
          ),
        threadTs: z
          .string()
          .optional()
          .describe("Thread timestamp (required with channelId for thread history)."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .default(20)
          .describe("Maximum number of messages to retrieve (default: 20, max: 100)."),
        includeFiles: z
          .boolean()
          .optional()
          .describe(
            "Include and download file attachments. Defaults to false for direct channelId reads, and true for taskId or inboxMessageId reads. From a task, files are also stored as attachments of that task.",
          ),
      }),
      outputSchema: swarmToolOutputSchema({
        channelId: z.string().optional(),
        threadTs: z.string().optional(),
        messages: z.array(SlackMessageSchema).optional(),
      }),
    },
    async (
      {
        inboxMessageId,
        taskId,
        channelId,
        threadTs,
        limit = 20,
        includeFiles = Boolean(inboxMessageId || taskId),
      },
      requestInfo,
      _meta,
    ) => {
      if (!requestInfo.agentId) {
        return toolErr("Agent ID not found.", { data: { messages: [] } });
      }

      const agent = await getAgentById(requestInfo.agentId);
      if (!agent) {
        return toolErr("Agent not found.", { data: { messages: [] } });
      }

      let slackChannelId: string | undefined = channelId;
      let slackThreadTs: string | undefined = threadTs;
      let contextTask: AgentTask | null = null;

      // Determine Slack context from inbox message or task
      if (inboxMessageId) {
        const inboxMsg = await getInboxMessageById(inboxMessageId);
        if (!inboxMsg) {
          return toolErr("Inbox message not found.", { data: { messages: [] } });
        }
        if (inboxMsg.agentId !== requestInfo.agentId) {
          return toolErr("This inbox message is not yours.", { data: { messages: [] } });
        }
        slackChannelId = inboxMsg.slackChannelId;
        slackThreadTs = inboxMsg.slackThreadTs;
      } else if (taskId) {
        const task = await getTaskById(taskId);
        if (!task) {
          return toolErr("Task not found.", { data: { messages: [] } });
        }
        // Verify agent has context for this task
        if (task.agentId !== requestInfo.agentId && task.creatorAgentId !== requestInfo.agentId) {
          return toolErr("You don't have context for this task.", { data: { messages: [] } });
        }
        slackChannelId = task.slackChannelId;
        slackThreadTs = task.slackThreadTs;
        contextTask = task;
      } else if (channelId) {
        // Direct channel access requires lead privileges
        const decision = can({
          principal: { kind: "agent", agentId: agent.id, isLead: agent.isLead },
          verb: "integration.slack.read",
          resource: { kind: "none" },
          source: "mcp",
        });
        if (!decision.allow) {
          return toolErr("Direct channel access requires lead privileges.", {
            data: { messages: [] },
          });
        }
        slackChannelId = channelId;
        slackThreadTs = threadTs;
      } else {
        return toolErr("Must provide inboxMessageId, taskId, or channelId.", {
          data: { messages: [] },
        });
      }

      if (!slackChannelId) {
        return toolErr("No Slack channel context available.", { data: { messages: [] } });
      }

      const app = getSlackApp();
      if (!app) {
        return toolErr("Slack not configured.", { data: { messages: [] } });
      }

      try {
        slackChannelId = await resolveSlackConversationId(app.client, slackChannelId);
      } catch (error) {
        const errorMsg = error instanceof Error ? error.message : String(error);
        return toolErr(`Failed to open a DM with ${slackChannelId}: ${errorMsg}`, {
          data: { messages: [] },
        });
      }

      const blockReason = await getChannelBlockReason(app.client, slackChannelId);
      if (blockReason) {
        return toolErr(externalChannelToolError(slackChannelId, blockReason), {
          data: { messages: [] },
        });
      }

      try {
        const client = app.client;

        type RawFile = {
          id: string;
          name: string;
          mimetype: string;
          filetype: string;
          size: number;
          url_private_download: string;
        };

        type RawMessage = {
          user?: string;
          bot_id?: string;
          username?: string;
          subtype?: string;
          text?: string;
          ts: string;
          files?: RawFile[];
          attachments?: Array<{
            fallback?: string;
            text?: string;
            title?: string;
            pretext?: string;
            files?: RawFile[];
          }>;
          blocks?: unknown[];
        };

        // The bot user id (for identification) does not depend on the messages,
        // so auth.test runs alongside the history read. allSettled, not all:
        // an early auth.test failure must not return while withAutoJoin can
        // still join the channel, and a history error keeps precedence over an
        // auth error, as when the two ran in sequence.
        const [fetchedSettled, authSettled] = await Promise.allSettled([
          slackThreadTs
            ? // Fetch thread replies — auto-join public channels on not_in_channel
              withAutoJoin(client, slackChannelId, () =>
                client.conversations.replies({ channel: slackChannelId, ts: slackThreadTs, limit }),
              )
            : // Fetch channel history — auto-join public channels on not_in_channel
              withAutoJoin(client, slackChannelId, () =>
                client.conversations.history({ channel: slackChannelId, limit }),
              ),
          client.auth.test(),
        ]);
        if (fetchedSettled.status === "rejected") throw fetchedSettled.reason;
        if (authSettled.status === "rejected") throw authSettled.reason;
        const rawMessages = (fetchedSettled.value.messages || []) as RawMessage[];
        const botUserId = authSettled.value.user_id as string;

        // One users.info per distinct user, shared by every message they wrote.
        const userNameCache = new Map<string, Promise<string>>();

        function getUserDisplayName(userId: string): Promise<string> {
          let name = userNameCache.get(userId);
          if (!name) {
            name = client.users
              .info({ user: userId })
              .then(
                (result) => result.user?.profile?.display_name || result.user?.real_name || userId,
              )
              .catch(() => userId);
            userNameCache.set(userId, name);
          }
          return name;
        }

        // Resolve the human authors up front, a few at a time, instead of one
        // round trip per author inside the formatting loop below.
        const authorIds = [
          ...new Set(
            rawMessages.flatMap((m) =>
              m.user &&
              m.user !== botUserId &&
              m.bot_id === undefined &&
              m.subtype !== "bot_message" &&
              // Same filter as the loop below: skipped messages need no name.
              (extractSlackMessageText(m) || collectSlackMessageFiles(m).length > 0)
                ? [m.user]
                : [],
            ),
          ),
        ];
        await Promise.all(
          Array.from({ length: Math.min(USERS_INFO_CONCURRENCY, authorIds.length) }, async () => {
            for (let id = authorIds.shift(); id; id = authorIds.shift()) {
              await getUserDisplayName(id);
            }
          }),
        );

        // Get token for auto-download
        const token = process.env.SLACK_BOT_TOKEN;

        // Files go to the calling task's attachments; without one, to the API disk.
        const attachTo =
          contextTask ?? (await attachableTask(agent.id, taskId ?? requestInfo.sourceTaskId));
        if (taskId && !attachTo) {
          return toolErr("You don't have context for this task.", { data: { messages: [] } });
        }

        type FileInfo = {
          id: string;
          name: string;
          mimetype: string;
          filetype: string;
          size: number;
          url_private_download: string;
          attachmentId?: string;
          fetchCommand?: string;
          notAttached?: string;
          localPath?: string;
        };
        const toAttach: Array<{ raw: RawFile; info: FileInfo }> = [];

        // Format messages
        const messages: Array<{
          user: string | undefined;
          username: string | undefined;
          isBot: boolean;
          text: string;
          ts: string;
          files?: FileInfo[];
        }> = [];

        for (const m of rawMessages) {
          // Include messages with text, attachments, blocks, or files
          const extractedText = extractSlackMessageText(m);
          // A shared/forwarded message keeps its files on attachments[].files.
          const messageFiles = collectSlackMessageFiles(m);
          if (!extractedText && messageFiles.length === 0) continue;

          const isBot =
            m.user === botUserId || m.bot_id !== undefined || m.subtype === "bot_message";
          let username: string | undefined;

          if (isBot) {
            username = m.username || "Agent";
          } else if (m.user) {
            username = await getUserDisplayName(m.user);
          }

          // Extract file information if includeFiles is true
          let files: FileInfo[] | undefined;

          if (includeFiles && messageFiles.length > 0) {
            files = [];
            for (const f of messageFiles) {
              const fileInfo: FileInfo = {
                id: f.id,
                name: f.name,
                mimetype: f.mimetype,
                filetype: f.filetype,
                size: f.size,
                url_private_download: f.url_private_download,
              };

              if (attachTo) {
                toAttach.push({ raw: f, info: fileInfo });
              } else if (token && f.url_private_download) {
                // Auto-download file if token is available
                try {
                  const savePath = `${AUTO_DOWNLOAD_DIR}/${f.id}_${basename(f.name)}`;
                  const downloadResult = await downloadFile({
                    file: f.url_private_download,
                    savePath,
                    root: AUTO_DOWNLOAD_DIR,
                    token,
                  });
                  if (downloadResult.success && downloadResult.savedPath) {
                    fileInfo.localPath = downloadResult.savedPath;
                  }
                } catch {
                  // Download failed silently, localPath will be undefined
                }
              }

              files.push(fileInfo);
            }
          }

          messages.push({
            user: m.user,
            username,
            isBot,
            text: extractedText,
            ts: m.ts,
            files,
          });
        }

        if (attachTo && toAttach.length > 0) {
          const outcomes = await attachSlackFilesForAgent(
            client,
            attachTo,
            toAttach.map(({ raw }) => raw as SlackFile),
            agent.id,
          );
          for (const { info } of toAttach) {
            const outcome = outcomes.get(info.id);
            if (outcome && "attachment" in outcome) {
              info.attachmentId = outcome.attachment.id;
              info.fetchCommand = outcome.fetchCommand;
            } else {
              info.notAttached = outcome?.reason ?? "not downloaded";
            }
          }
        }

        // Format for text output
        const textOutput = messages
          .map((m) => {
            let text = `[${m.username || m.user || "Unknown"}]: ${m.text}`;
            if (m.files && m.files.length > 0) {
              const fileList = m.files
                .map((f) => {
                  let line = `  - ${f.name} (${f.mimetype}, ${Math.round(f.size / 1024)} KB)`;
                  if (f.fetchCommand) {
                    line += ` [Task attachment ${f.attachmentId}: ${f.fetchCommand}]`;
                  } else if (f.notAttached) {
                    line += ` [Not attached: ${f.notAttached}]`;
                  } else if (f.localPath) {
                    line += ` [Downloaded on the API server: ${f.localPath}]`;
                  }
                  return line;
                })
                .join("\n");
              text += `\n  [Attachments: ${m.files.length} file(s)]\n${fileList}`;
            }
            return text;
          })
          .join("\n\n");

        return toolOk(`Retrieved ${messages.length} message(s).`, {
          details: textOutput || undefined,
          data: { channelId: slackChannelId, threadTs: slackThreadTs, messages },
          omitStructuredDetails: true,
        });
      } catch (error) {
        const errorMsg = error instanceof Error ? error.message : String(error);
        return toolErr(`Failed to read Slack messages: ${errorMsg}`, { data: { messages: [] } });
      }
    },
  );
};
