import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import {
  ConfigQuestionSettingsSchema,
  normalizeApprovalQuestions,
} from "@/be/approval-config-question";
import {
  askPauseBlocker,
  isAskStopResumeOn,
  pauseTaskForQuestion,
  postAskNotice,
} from "@/be/ask-pause";
import { resolveTaskAuditUserId } from "@/be/audit-user";
import {
  createApprovalRequest,
  getActiveTaskCount,
  getAgentCurrentTask,
  getTaskById,
} from "@/be/db";
import { getStorage } from "@/be/storage";
import { extensionActorId } from "@/extensions/principal";
import { setupApprovalNotifications } from "@/extensions/setup-task";
import { extensionApprovalTitle } from "@/tools/extension-scope";
import {
  createToolRegistrar,
  requestExtension,
  swarmToolOutputSchema,
  toolErr,
  toolOk,
} from "@/tools/utils";
import { isPausedOnQuestion } from "@/types";
import { getAppUrl } from "@/utils/constants";
import { TASK_PAUSED_MARKER } from "@/utils/task-close";
import { dispatchApprovalNotifications } from "@/workflows/approval-notifications";
import { workflowEventBus } from "@/workflows/event-bus";

const QuestionSchema = z.object({
  id: z.string().describe("Unique ID for the question (used as key in responses)"),
  type: z
    .enum(["approval", "text", "single-select", "multi-select", "boolean", "config"])
    .describe("Question type"),
  label: z
    .string()
    .optional()
    .describe(
      "The question text displayed to the user (required except for config, which defaults to the key)",
    ),
  required: z.boolean().default(true).describe("Whether this question is required (default: true)"),
  description: z
    .string()
    .optional()
    .describe("Optional help text, rendered as markdown (code fences, inline images and videos)"),
  placeholder: z.string().optional().describe("Placeholder text (for text type)"),
  multiline: z.boolean().optional().describe("Use textarea instead of input (for text type)"),
  options: z
    .array(
      z.object({
        value: z.string(),
        label: z.string(),
        description: z.string().optional(),
      }),
    )
    .optional()
    .describe("Options (for single-select/multi-select types)"),
  minSelections: z.number().int().min(0).optional().describe("Min selections (for multi-select)"),
  maxSelections: z.number().int().min(1).optional().describe("Max selections (for multi-select)"),
  allowOther: z
    .boolean()
    .optional()
    .describe(
      'Also offer "Other" with a free-text answer (for single-select/multi-select). The typed text is the answer: the value for single-select, one extra array entry for multi-select',
    ),
  defaultValue: z.boolean().optional().describe("Default value (for boolean type)"),
  config: ConfigQuestionSettingsSchema.optional().describe(
    "Settings for a config question: the key and scope to set, plus options or defaultValue for non-secret keys",
  ),
});

export const registerRequestHumanInputTool = (server: McpServer) => {
  createToolRegistrar(server)(
    "request-human-input",
    {
      title: "Request human input",
      annotations: { destructiveHint: false },
      description:
        "Ask a person: creates an approval request and returns the request id and URL. From your own task this pauses the task (see blocking): the result says so, and you stop working. The answer arrives in a continuation task. " +
        "Supports multiple question types: approval (yes/no), text, single-select, " +
        "multi-select, boolean, and config. Returns the request ID and URL for the human to respond. " +
        "config asks a person to set one swarm config key on the dashboard; secrets are stored encrypted and you receive only {key, scope, isSecret, status, updatedAt}, never the value. " +
        "The dashboard renders each label and description as markdown: put long content in description, fence code with a language, and link an image or video to show it inline (the URL path ends in .png, .jpg, .gif, .webp, .mp4, .webm or .mov; for a URL without one, such as an agent-fs share /raw link, make the label the file name: ![demo.mp4](url)). " +
        "When a task from a Slack thread pauses, the server posts the question link there. Otherwise no Slack message is sent; share the URL yourself. One exception: from an extension setup task, the person who enabled the extension gets the link.",
      inputSchema: z.object({
        title: z.string().min(1).describe("Title of the approval request"),
        questions: z.array(QuestionSchema).min(1).describe("Questions to ask the human"),
        timeoutSeconds: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe(
            "Seconds until the request expires. After that the request becomes 'timeout' and you get a hitl-follow-up task. A request with no timeout is cancelled after APPROVAL_REQUEST_AUTO_CANCELLATION_DAYS days (default 7).",
          ),
        blocking: z
          .boolean()
          .optional()
          .describe(
            "Default true: asking pauses your task, your session ends, and a continuation task starts with the answer, a timeout or a cancellation. Pass false for a question you can work past. Workflow steps, script-run steps, extension setup tasks, tasks with an outputSchema and chat tasks the server cannot post to never pause.",
          ),
        detached: z
          .boolean()
          .optional()
          .describe(
            "Do not attach the request to your current task, so no hitl-follow-up task is created. For scripts that read the request's status themselves.",
          ),
      }),
      outputSchema: swarmToolOutputSchema({
        yourAgentId: z.string().optional(),
        requestId: z.string().optional(),
        url: z.string().optional(),
        taskPaused: z.boolean().optional(),
      }),
    },
    async ({ title, questions, timeoutSeconds, blocking, detached }, requestInfo) => {
      const extension = requestExtension(requestInfo);
      if (extension) {
        if (questions.some((q) => q.type === "config")) {
          return toolErr(
            'Forbidden: an extension cannot include "config" questions in request-human-input.',
            { data: { code: "forbidden" } },
          );
        }
      } else if (!requestInfo.agentId) {
        return toolErr(
          'Agent ID not found. The MCP client should define the "X-Agent-ID" header.',
          { data: { yourAgentId: requestInfo.agentId } },
        );
      }

      // Resolve sourceTaskId: prefer header, fall back to agent's current in-progress task.
      // An extension request is always detached so it cannot attach to a foreign task or spawn a
      // hitl-follow-up task on an agent.
      let sourceTaskId = extension || detached ? undefined : requestInfo.sourceTaskId;
      if (!extension && !sourceTaskId && !detached && requestInfo.agentId) {
        const currentTask = await getAgentCurrentTask(requestInfo.agentId);
        if (currentTask) {
          sourceTaskId = currentTask.id;
        }
      }

      const approvers = { policy: "any" as const };
      const normalized = await normalizeApprovalQuestions(questions, {
        approvers,
        callerAgentId: extension ? undefined : requestInfo.agentId,
      });
      if (!normalized.ok) {
        return toolErr(normalized.error, { data: { yourAgentId: requestInfo.agentId } });
      }

      // Pause only the caller's own task, and only with ASK_STOP_RESUME on.
      const source = sourceTaskId ? await getTaskById(sourceTaskId) : null;
      const asker =
        source &&
        source.agentId === requestInfo.agentId &&
        (await isAskStopResumeOn(source.agentId!))
          ? source
          : null;
      if (asker && isPausedOnQuestion(asker)) {
        return toolErr(
          `Task ${asker.id} is already paused on an earlier question. Ask every question in one call. Stop working on this task.`,
          { data: { yourAgentId: requestInfo.agentId } },
        );
      }

      const id = crypto.randomUUID();
      const effectiveTitle = extension ? extensionApprovalTitle(extension, title) : title;
      const appUrl = getAppUrl();
      const url = `${appUrl}/approval-requests/${id}`;
      // Without the header the source task is a guess, which only one active task makes safe.
      const guessed =
        !!asker && !requestInfo.sourceTaskId && (await getActiveTaskCount(asker.agentId!)) > 1;
      let blocker =
        blocking === false
          ? "you passed blocking: false"
          : guessed
            ? "the call does not say which of your tasks is asking"
            : asker
              ? askPauseBlocker(asker)
              : null;
      // Posted first: a task must not pause on a question its thread never got.
      if (asker?.slackChannelId && asker.slackThreadTs && !blocker) {
        blocker = await postAskNotice(asker, effectiveTitle, url);
      }
      // One transaction: an answer or timeout never sees the request without the pause.
      const auditUserId = extension
        ? undefined
        : ((await resolveTaskAuditUserId(sourceTaskId, requestInfo.agentId)) ?? undefined);
      const createRequest = () =>
        createApprovalRequest({
          id,
          title: effectiveTitle,
          questions: normalized.questions,
          approvers,
          sourceTaskId: sourceTaskId ?? undefined,
          timeoutSeconds,
          createdByAgentId: extension ? extensionActorId(extension) : undefined,
          createdBy: auditUserId,
        });
      const { request, paused } = await getStorage().transaction(async () => {
        const created = await createRequest();
        const paused =
          !!asker && !blocker && created.status === "pending"
            ? await pauseTaskForQuestion(asker, created.id, url)
            : false;
        return { request: created, paused };
      });

      // Channels that can ask the question where the task came from (Linear's
      // AgentSession elicitation) pick this up.
      if (request.status === "pending" && request.sourceTaskId) {
        workflowEventBus.emit("approval.created", {
          requestId: request.id,
          sourceTaskId: request.sourceTaskId,
          title: request.title,
          questions: request.questions,
        });
      }

      const notifications = await setupApprovalNotifications(sourceTaskId, requestInfo.agentId);
      if (request.status === "pending" && notifications.length) {
        // Fire and forget: the dispatch logs its own failures.
        void dispatchApprovalNotifications({
          requestId: request.id,
          title: request.title,
          questions: normalized.questions,
          timeoutSeconds,
          notifications,
        });
      }

      const data = { yourAgentId: requestInfo.agentId, requestId: request.id, url };
      const message = `Created approval request "${id}". Human can respond at: ${url}`;
      if (!asker) return toolOk(message, { data });
      return toolOk(
        paused
          ? `${message} ${TASK_PAUSED_MARKER} Stop now: a continuation task starts with the answer.`
          : `${message} Your task is still running: ${blocker ?? "it ended while you asked"}. Keep working.`,
        { data: { ...data, taskPaused: paused } },
      );
    },
  );
};
