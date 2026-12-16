import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import {
  ConfigQuestionSettingsSchema,
  normalizeApprovalQuestions,
} from "@/be/approval-config-question";
import { resolveTaskAuditUserId } from "@/be/audit-user";
import { type ApprovalRequest, createApprovalRequest, getAgentCurrentTask } from "@/be/db";
import {
  createReviewApprovalRequest,
  findReviewSourceTask,
  isReservedReviewQuestionId,
  REVIEW_APPROVERS,
} from "@/be/extensions/replaced-review-task";
import { approvalRoleWarnings } from "@/be/rbac-roles";
import { createToolRegistrar, swarmToolOutputSchema, toolErr, toolOk } from "@/tools/utils";
import { ApproverConfigSchema } from "@/types";
import { getAppUrl } from "@/utils/constants";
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
        "Create an approval request and return at once with the request id and URL. The answer arrives later as a hitl-follow-up task. " +
        "Supports multiple question types: approval (yes/no), text, single-select, " +
        "multi-select, boolean, and config. Returns the request ID and URL for the human to respond. " +
        "config asks a person to set one swarm config key on the dashboard; secrets are stored encrypted and you receive only {key, scope, isSecret, status, updatedAt}, never the value. " +
        "The dashboard renders each label and description as markdown: put long content in description, fence code with a language, and link an image or video to show it inline (the URL path ends in .png, .jpg, .gif, .webp, .mp4, .webm or .mov; for a URL without one, such as an agent-fs share /raw link, make the label the file name: ![demo.mp4](url)). " +
        "No Slack message is sent; share the URL yourself. " +
        "From a replaced-asset review task (type extension-replaced-review), add one single-select question per asset: id = its reviewRevision, option values keep and restore. The server then writes the text and sends the request to admins.",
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
        detached: z
          .boolean()
          .optional()
          .describe(
            "Do not attach the request to your current task, so no hitl-follow-up task is created. For scripts that read the request's status themselves.",
          ),
        approvers: ApproverConfigSchema.optional().describe(
          'Who may answer: users (user IDs or emails), roles (RBAC role names; users also need approval.respond) and policy ("any", "all" or { min: N }). Default: { policy: "any" }, any person. A config question needs policy "any".',
        ),
      }),
      outputSchema: swarmToolOutputSchema({
        yourAgentId: z.string().optional(),
        requestId: z.string().optional(),
        url: z.string().optional(),
      }),
    },
    async (
      { title, questions, timeoutSeconds, detached, approvers: approversInput },
      requestInfo,
    ) => {
      if (!requestInfo.agentId) {
        return toolErr(
          'Agent ID not found. The MCP client should define the "X-Agent-ID" header.',
          { data: { yourAgentId: requestInfo.agentId } },
        );
      }

      // Resolve sourceTaskId: prefer header, fall back to agent's current in-progress task.
      // The X-Source-Task-Id header may be missing when the per-session MCP config wasn't
      // created (e.g. .mcp.json not found, session resumed, or lead agent on a non-task trigger).
      // A detached request has no source task: a script call carries no task
      // header, and the agent's current task is unrelated to the script.
      let sourceTaskId = detached ? undefined : requestInfo.sourceTaskId;
      if (!sourceTaskId && !detached && requestInfo.agentId) {
        const currentTask = await getAgentCurrentTask(requestInfo.agentId);
        if (currentTask) {
          sourceTaskId = currentTask.id;
        }
      }

      // A replaced-asset review is detected from the server's own task link,
      // never from the caller's text. A detached request has no task, so a
      // review task header refuses it.
      const reviewTaskId = await findReviewSourceTask(
        detached ? requestInfo.sourceTaskId : sourceTaskId,
      );
      let request: ApprovalRequest;
      let warnings: string[] = [];
      if (reviewTaskId) {
        if (detached) {
          return toolErr("A replaced-asset review request cannot be detached.", {
            data: { yourAgentId: requestInfo.agentId },
          });
        }
        const review = await createReviewApprovalRequest({
          agentId: requestInfo.agentId,
          reviewTaskId,
          questions,
          approvers: approversInput,
          timeoutSeconds,
          createdBy: (await resolveTaskAuditUserId(reviewTaskId, requestInfo.agentId)) ?? undefined,
        });
        if (!review.ok) {
          return toolErr(review.error, { data: { yourAgentId: requestInfo.agentId } });
        }
        request = review.request;
      } else {
        // A review revision ID belongs to the review task. Elsewhere it could
        // pass for a review decision.
        const reserved = questions.find((question) => isReservedReviewQuestionId(question.id));
        if (reserved) {
          return toolErr(
            `Question ID ${reserved.id} is a reserved replaced-asset review revision. Only the current replaced-asset review task can ask about it. Use another question ID, or ask from the review task.`,
            { data: { yourAgentId: requestInfo.agentId } },
          );
        }
        const approvers = approversInput ?? { policy: "any" as const };
        const normalized = await normalizeApprovalQuestions(questions, {
          approvers,
          callerAgentId: requestInfo.agentId,
        });
        if (!normalized.ok) {
          return toolErr(normalized.error, { data: { yourAgentId: requestInfo.agentId } });
        }

        warnings = await approvalRoleWarnings(approvers);
        request = await createApprovalRequest({
          id: crypto.randomUUID(),
          title,
          questions: normalized.questions,
          approvers,
          sourceTaskId: sourceTaskId ?? undefined,
          timeoutSeconds,
          createdBy: (await resolveTaskAuditUserId(sourceTaskId, requestInfo.agentId)) ?? undefined,
        });
      }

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

      const appUrl = getAppUrl();
      const url = `${appUrl}/approval-requests/${request.id}`;

      const audience = reviewTaskId
        ? ` Approvers: role ${REVIEW_APPROVERS.roles[0]}. The server wrote the question text.`
        : warnings.length > 0
          ? ` Warning: no one may be able to answer. Approver roles: ${warnings.join("; ")}.`
          : "";
      return toolOk(
        `Created approval request "${request.id}". Human can respond at: ${url}${audience}`,
        {
          data: { yourAgentId: requestInfo.agentId, requestId: request.id, url },
        },
      );
    },
  );
};
