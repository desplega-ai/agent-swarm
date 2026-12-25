import { z } from "zod";
import {
  ConfigQuestionSettingsSchema,
  normalizeApprovalQuestions,
} from "../../be/approval-config-question";
import { getUserGrant } from "../../be/rbac-roles";
import { can, isRbacEnabled } from "../../rbac";
import type { ExecutorMeta } from "../../types";
import { scrubSecrets } from "../../utils/secret-scrubber";
import { CHAT_APPROVAL_CHANNELS, isChatApprovalChannel } from "../approval-inline";
import { dispatchApprovalNotifications } from "../approval-notifications";
import type { ExecutorDependencies, ExecutorInput, ExecutorResult } from "./base";
import { BaseExecutor } from "./base";

// ─── Config / Output Schemas ────────────────────────────────

const SelectOptionSchema = z.object({
  value: z.string(),
  label: z.string(),
  description: z.string().optional(),
});

const QuestionSchema = z.discriminatedUnion("type", [
  z.object({
    id: z.string(),
    type: z.literal("approval"),
    label: z.string(),
    required: z.boolean().default(true),
    description: z.string().optional(),
  }),
  z.object({
    id: z.string(),
    type: z.literal("text"),
    label: z.string(),
    required: z.boolean().default(true),
    description: z.string().optional(),
    placeholder: z.string().optional(),
    multiline: z.boolean().optional(),
  }),
  z.object({
    id: z.string(),
    type: z.literal("single-select"),
    label: z.string(),
    required: z.boolean().default(true),
    description: z.string().optional(),
    options: z.array(SelectOptionSchema),
    allowOther: z.boolean().optional(),
  }),
  z.object({
    id: z.string(),
    type: z.literal("multi-select"),
    label: z.string(),
    required: z.boolean().default(true),
    description: z.string().optional(),
    options: z.array(SelectOptionSchema),
    minSelections: z.number().int().min(0).optional(),
    maxSelections: z.number().int().min(1).optional(),
    allowOther: z.boolean().optional(),
  }),
  z.object({
    id: z.string(),
    type: z.literal("boolean"),
    label: z.string(),
    required: z.boolean().default(true),
    description: z.string().optional(),
    defaultValue: z.boolean().optional(),
  }),
  z.object({
    id: z.string(),
    type: z.literal("config"),
    // Defaults to the config key during normalization in `run`.
    label: z.string().optional(),
    required: z.boolean().default(true),
    description: z.string().optional(),
    config: ConfigQuestionSettingsSchema,
  }),
]);

export const ApproverConfigSchema = z.object({
  users: z.array(z.string()).optional(),
  roles: z.array(z.string()).optional(),
  policy: z.union([z.literal("any"), z.literal("all"), z.object({ min: z.number().int().min(1) })]),
});

export const NotificationConfigSchema = z.object({
  channel: z.enum(["slack", "email", ...CHAT_APPROVAL_CHANNELS]),
  // Chat SDK channels: the thread id `chat-post` takes. Telegram also takes a bare chat id.
  target: z.string(),
});

export const HITLTimeoutSchema = z.object({
  seconds: z.number().int().min(1),
  action: z.literal("reject"),
});

type HITLQuestion = z.infer<typeof QuestionSchema>;

/** Exactly one `{{path}}` token: the dynamic-questions form. */
const DYNAMIC_QUESTIONS_TOKEN_RE = /^\{\{[^}]+\}\}$/;

/**
 * Upper bound on questions per card. Not a render limit (the dashboard lists
 * every question and Slack only shows a truncated summary); a guard against a
 * runaway upstream producing a card nobody can answer. Over the limit the node
 * fails instead of silently dropping items.
 */
export const MAX_HITL_QUESTIONS = 100;

const MAX_REPORTED_ISSUES = 5;

const HITLConfigSchema = z.object({
  title: z.string(),
  // Static array, or one exact `{{token}}` resolved at execute time to an
  // upstream array (see interpolateNodeConfig). `run` validates the resolved
  // value before this schema sees it.
  questions: z.union([
    z.array(QuestionSchema).min(1),
    z
      .string()
      .regex(
        DYNAMIC_QUESTIONS_TOKEN_RE,
        "questions must be an array or one exact {{interpolation}} token",
      ),
  ]),
  approvers: ApproverConfigSchema,
  timeout: HITLTimeoutSchema.optional(),
  notifications: z.array(NotificationConfigSchema).optional(),
});

const HITLOutputSchema = z.object({
  requestId: z.string().uuid(),
  status: z.string(),
  responses: z.record(z.string(), z.unknown()).nullable(),
});

type HITLOutput = z.infer<typeof HITLOutputSchema>;

/**
 * Validate the questions a HITL node will put on its card. Static arrays and
 * arrays injected from upstream output (`questions: "{{node.field}}"`) take the
 * same path, so a bad upstream value fails the node with a readable error and
 * never creates a card with zero or malformed questions. Unknown fields are
 * stripped by QuestionSchema; values are stored as display data only.
 */
export function resolveHitlQuestions(
  value: unknown,
): { ok: true; questions: HITLQuestion[] } | { ok: false; error: string } {
  const fail = (reason: string) => ({
    ok: false as const,
    error: `human-in-the-loop questions ${reason}`,
  });

  if (typeof value === "string") {
    return fail(
      value.trim() === ""
        ? "resolved to an empty value: the {{token}} did not resolve (check the node's inputs mapping and the upstream output)"
        : "resolved to a string; they must resolve to an array of question objects (use one exact {{token}} pointing at an array)",
    );
  }
  if (!Array.isArray(value)) {
    return fail(
      `must resolve to an array of question objects, got ${value === null ? "null" : typeof value}`,
    );
  }
  if (value.length === 0) {
    return fail(
      "resolved to an empty array; refusing to create an approval card with no questions",
    );
  }
  if (value.length > MAX_HITL_QUESTIONS) {
    return fail(
      `resolved to ${value.length} questions, over the limit of ${MAX_HITL_QUESTIONS} per card; split or group them upstream`,
    );
  }

  const issues: string[] = [];
  const questions: HITLQuestion[] = [];
  const seenIds = new Set<string>();
  value.forEach((raw, index) => {
    const parsed = QuestionSchema.safeParse(raw);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        const path = issue.path.length > 0 ? `.${issue.path.map(String).join(".")}` : "";
        issues.push(`[${index}]${path}: ${issue.message}`);
      }
      return;
    }
    const question = parsed.data;
    if (question.id.trim() === "") {
      issues.push(`[${index}].id: must be a non-empty string`);
    } else if (seenIds.has(question.id)) {
      issues.push(`[${index}].id: duplicate id "${question.id}" (responses are keyed by id)`);
    }
    seenIds.add(question.id);
    if (
      (question.type === "single-select" || question.type === "multi-select") &&
      question.options.length === 0
    ) {
      issues.push(`[${index}].options: a ${question.type} question needs at least one option`);
    }
    questions.push(question);
  });

  if (issues.length > 0) {
    const shown = issues.slice(0, MAX_REPORTED_ISSUES).join("; ");
    const more =
      issues.length > MAX_REPORTED_ISSUES
        ? `; and ${issues.length - MAX_REPORTED_ISSUES} more issue(s)`
        : "";
    return fail(`are invalid: ${shown}${more}`);
  }
  return { ok: true, questions };
}

// ─── Chat authorization ─────────────────────────────────────

export const CHAT_HITL_NOTIFICATION_REFUSED =
  "Chat notifications require lead privileges (integration.chat.post): a writer of this workflow lacks them. Remove the notification, or have the lead save the workflow.";

type ExecutorDb = ExecutorDependencies["db"];

/**
 * May one writer of a workflow post to a Chat SDK destination? The same verb the
 * REST create path and `chat-post` require. An agent needs `integration.chat.post`
 * (lead-only by default); a user needs admin or a role granting it. A write with
 * no recorded actor (operator key, system write) passes, as on the REST path.
 */
async function writerMayPostChat(
  db: ExecutorDb,
  agentId: string | undefined,
  userId: string | undefined,
): Promise<boolean> {
  if (agentId) {
    const agent = await db.getAgentById(agentId);
    if (!agent) return false;
    return can({
      principal: { kind: "agent", agentId: agent.id, isLead: agent.isLead },
      verb: "integration.chat.post",
      resource: { kind: "none" },
      source: "mcp",
    }).allow;
  }
  if (userId) {
    if (!isRbacEnabled()) return true;
    const grant = await getUserGrant(userId);
    return grant.grantsAll || grant.verbs.has("integration.chat.post");
  }
  return true;
}

/**
 * A workflow node chooses its chat target and card text, so both its creator
 * and its last writer must hold the chat post verb. Otherwise a non-lead agent
 * could author a workflow that makes the bot post anywhere.
 */
export async function workflowMaySendChat(db: ExecutorDb, workflowId: string): Promise<boolean> {
  const workflow = await db.getWorkflow(workflowId);
  if (!workflow) return false;
  return (
    (await writerMayPostChat(db, workflow.createdByAgentId, workflow.createdBy)) &&
    (await writerMayPostChat(db, workflow.updatedByAgentId, workflow.updatedBy))
  );
}

// ─── Executor ───────────────────────────────────────────────

export class HumanInTheLoopExecutor extends BaseExecutor<
  typeof HITLConfigSchema,
  typeof HITLOutputSchema
> {
  readonly type = "human-in-the-loop";
  readonly mode = "async" as const;
  readonly configSchema = HITLConfigSchema;
  readonly outputSchema = HITLOutputSchema;

  override async run(input: ExecutorInput): Promise<ExecutorResult<HITLOutput>> {
    const resolved = resolveHitlQuestions(input.config?.questions);
    if (!resolved.ok) return { status: "failed", error: resolved.error };
    // Config questions: the same create-time rules as the tool and REST paths.
    const approvers = input.config?.approvers as { policy?: unknown } | undefined;
    const normalized = await normalizeApprovalQuestions(resolved.questions, {
      approvers: { policy: approvers?.policy },
    });
    if (!normalized.ok) {
      return {
        status: "failed",
        error: `human-in-the-loop questions are invalid: ${normalized.error}`,
      };
    }
    return super.run({ ...input, config: { ...input.config, questions: normalized.questions } });
  }

  protected async execute(
    config: z.infer<typeof HITLConfigSchema>,
    _context: Readonly<Record<string, unknown>>,
    meta: ExecutorMeta,
  ): Promise<ExecutorResult<HITLOutput>> {
    const { db } = this.deps;

    // 1. Idempotency: check if an approval request was already created for this step
    const existing = await db.getApprovalRequestByStepId(meta.stepId);
    if (existing) {
      if (existing.status !== "pending") {
        if (existing.status === "cancelled") {
          return {
            status: "failed",
            error: `Approval request was cancelled: ${existing.resolutionReason ?? "workflow run cancelled"}`,
          };
        }
        // Already resolved — return result
        const nextPort =
          existing.status === "timeout"
            ? "timeout"
            : existing.status === "rejected"
              ? "rejected"
              : "approved";
        return {
          status: "success",
          output: {
            requestId: existing.id,
            status: existing.status,
            responses: existing.responses as Record<string, unknown> | null,
          },
          nextPort,
        };
      }
      // Still pending — return async marker
      return {
        status: "success",
        async: true,
        waitFor: "approval.resolved",
        correlationId: existing.id,
      } as ExecutorResult<HITLOutput>;
    }

    // 2. Create the approval request. `run` already replaced a dynamic token
    // with the validated array; this guards direct execute callers.
    if (!Array.isArray(config.questions)) {
      return { status: "failed", error: "human-in-the-loop questions did not resolve to an array" };
    }
    if (
      config.notifications?.some(({ channel }) => isChatApprovalChannel(channel)) &&
      !(await workflowMaySendChat(db, meta.workflowId))
    ) {
      return { status: "failed", error: CHAT_HITL_NOTIFICATION_REFUSED };
    }
    const requestId = crypto.randomUUID();
    const created = await db.createApprovalRequest({
      id: requestId,
      title: config.title,
      questions: config.questions,
      approvers: config.approvers,
      workflowRunId: meta.runId,
      workflowRunStepId: meta.stepId,
      timeoutSeconds: config.timeout?.seconds,
      notificationChannels: config.notifications,
      createdBy: meta.requestedByUserId,
      requireActionableWorkflow: true,
    });

    if (created.status === "cancelled") {
      return {
        status: "success",
        async: true,
        waitFor: "approval.resolved",
        correlationId: requestId,
      } as ExecutorResult<HITLOutput>;
    }

    // 3. Dispatch notifications (fire-and-forget — failures must not block the workflow)
    if (config.notifications?.length) {
      dispatchApprovalNotifications(
        {
          requestId,
          title: config.title,
          questions: config.questions,
          timeoutSeconds: config.timeout?.seconds,
          notifications: config.notifications,
        },
        db,
      ).catch((err) => {
        console.error(
          "[HITL] Unexpected error dispatching notifications:",
          scrubSecrets(err instanceof Error ? err.message : String(err)),
        );
      });
    }

    // 4. Return async result — engine will pause the workflow
    return {
      status: "success",
      async: true,
      waitFor: "approval.resolved",
      correlationId: requestId,
    } as ExecutorResult<HITLOutput>;
  }
}
