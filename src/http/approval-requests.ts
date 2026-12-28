import type { IncomingMessage, ServerResponse } from "node:http";
import type { ApprovalViewer } from "@desplega/storage";
import { z } from "zod";
import {
  applyConfigAnswer,
  type ConfigAnswer,
  ConfigQuestionSettingsSchema,
  type ConfigResult,
  type ConfigState,
  ConfigStateSchema,
  isConfigQuestion,
  keptConfigResult,
  normalizeApprovalQuestions,
  parseConfigAnswer,
  readConfigState,
  type StoredConfigQuestion,
  skippedConfigResult,
} from "../be/approval-config-question";
import { resolveTaskAuditUserId } from "../be/audit-user";
import {
  type ApprovalRequest,
  type ApprovalVote,
  createApprovalRequest,
  getApprovalRequestById,
  getPendingApprovalVoteState,
  getWorkflowRun,
  getWorkflowRunStep,
  listApprovalRequestSummaries,
  listApprovalRequests,
  recordApprovalVotes,
  resolveApprovalRequest,
} from "../be/db";
import { approvalRoleWarnings, getUserGrant } from "../be/rbac-roles";
import { getStorage } from "../be/storage";
import { DefaultRoleConfigError } from "../be/swarm-config-guard";
import { findUserById } from "../be/users";
import { setupApprovalNotifications } from "../extensions/setup-task";
import { can, isRbacEnabled, type RbacPrincipal } from "../rbac";
import type { User } from "../types";
import { getRequestAuth } from "../utils/request-auth-context";
import { scrubSecrets } from "../utils/secret-scrubber";
import { cancelApprovalRequest } from "../workflows/approval-cancel";
import { CHAT_APPROVAL_CHANNELS, isChatApprovalChannel } from "../workflows/approval-inline";
import {
  createApprovalFollowUpTask,
  dispatchApprovalNotifications,
} from "../workflows/approval-notifications";
import { workflowEventBus } from "../workflows/event-bus";
import { isActiveUser } from "./auth";
import { ensureConfigAdmin, ensureHumanOnlyConfigWrite, runConfigWriteSideEffects } from "./config";
import { type ApprovalResponder, approvalResponder, responderKey } from "./person-responder";
import { agentFirstPrincipal, authUserId } from "./request-principal";
import { bodyTask, route } from "./route-def";
import {
  headerAgentId,
  readableByFor,
  resolveSessionActor,
  SESSION_READ_DENIED,
  type SessionActor,
} from "./session-access";
import { jsonError } from "./utils";

/** A config value an approved answer wrote, for the post-commit side effects. */
type ConfigWrite = { result: ConfigResult; value: string };

// ─── Route Definitions ───────────────────────────────────────────────────────

const QuestionSchema = z.object({
  id: z.string(),
  type: z.enum(["approval", "text", "single-select", "multi-select", "boolean", "config"]),
  label: z.string(),
  required: z.boolean().optional(),
  description: z.string().optional(),
  placeholder: z.string().optional(),
  multiline: z.boolean().optional(),
  options: z
    .array(
      z.object({
        value: z.string(),
        label: z.string(),
        description: z.string().optional(),
      }),
    )
    .optional(),
  minSelections: z.number().int().min(0).optional(),
  maxSelections: z.number().int().min(1).optional(),
  allowOther: z
    .boolean()
    .optional()
    .describe(
      'Select questions only: also offer "Other" with a free-text answer, stored as the typed string (one extra entry in a multi-select array)',
    ),
  defaultValue: z.boolean().optional(),
  config: ConfigQuestionSettingsSchema.optional().describe(
    "Config question settings. Answers are written to swarm_config and replaced by a result that never holds a secret value.",
  ),
});

/**
 * Create input: `label` may be omitted on a config question (it defaults to the key), and
 * `required` defaults to true like the request-human-input tool and the workflow node.
 */
const QuestionInputSchema = QuestionSchema.extend({
  label: z.string().optional(),
  required: z.boolean().default(true),
});

export type ApprovalQuestion = z.infer<typeof QuestionSchema>;

// ─── Response Schemas ────────────────────────────────────────────────────────
// `ApprovalRequest` (src/be/db.ts) types `questions`/`approvers`/`responses`/
// `notificationChannels` as `unknown` — the DB layer stores opaque JSON blobs.
// Reading every writer (this file's create route, tools/request-human-input.ts,
// workflows/executors/human-in-the-loop.ts) confirms they always conform to the
// shapes below, so we describe them precisely here and cast at the call sites
// (matching the existing `existing.questions as ApprovalQuestion[]` pattern in
// this file) rather than degrading the documented contract to `z.unknown()`.

const ApproversSchema = z.object({
  users: z.array(z.string()).optional(),
  roles: z
    .array(z.string())
    .optional()
    .describe("RBAC role names. Users also need approval.respond."),
  policy: z.union([z.literal("any"), z.literal("all"), z.object({ min: z.number().int().min(1) })]),
});
export type ApproversShape = z.infer<typeof ApproversSchema>;

const NotificationChannelSchema = z.object({
  channel: z.enum(["slack", "email", ...CHAT_APPROVAL_CHANNELS]),
  target: z.string(),
  // Added post-creation by workflows/executors/human-in-the-loop.ts once the
  // notification message is sent (see `updateApprovalRequestNotifications`).
  messageTs: z.string().optional(),
  threadId: z.string().optional().describe("Chat SDK channels: the thread the card was posted in."),
  messageId: z.string().optional().describe("Chat SDK channels: the card's message id."),
});
type NotificationChannelShape = z.infer<typeof NotificationChannelSchema>;

const ApprovalVoteSchema = z.object({
  responder: z
    .string()
    .describe("Who answered, from the credential: a user id, or `operator` for the shared key."),
  approved: z.boolean(),
  responses: z.record(z.string(), z.unknown()),
  claimedRespondedBy: z
    .string()
    .optional()
    .describe("The `respondedBy` the client sent. Unverified; display only."),
  respondedAt: z.string(),
  via: z
    .object({ channel: z.string(), platformUserId: z.string() })
    .optional()
    .describe("Set when the answer came from a chat button: the channel and the platform user."),
});

const ApprovalProgressSchema = z
  .object({
    approved: z.number().int().describe("Approvals that count toward the policy so far."),
    required: z.number().int().describe("Approvals the policy needs before the request resolves."),
  })
  .nullable()
  .describe("Quorum progress while the request is pending; null once it is resolved.");

const ApprovalRequestSchema = z.object({
  id: z.string(),
  title: z.string(),
  questions: z.array(QuestionSchema),
  workflowRunId: z.string().nullable(),
  workflowRunStepId: z.string().nullable(),
  sourceTaskId: z.string().nullable(),
  approvers: ApproversSchema,
  status: z.enum(["pending", "approved", "rejected", "timeout", "cancelled"]),
  responses: z.record(z.string(), z.unknown()).nullable(),
  approvals: z
    .array(ApprovalVoteSchema)
    .nullable()
    .describe(
      "Every accepted answer, in order. A request with an `all` or `{ min: N }` policy stays pending until enough approve.",
    ),
  approvalProgress: ApprovalProgressSchema,
  viewerCanRespond: z
    .boolean()
    .optional()
    .describe("Whether the caller is eligible to answer a pending request."),
  resolvedBy: z
    .string()
    .nullable()
    .describe(
      "Who resolved the request, from the credential: a user id, `operator` for the shared key, or an agent id for a cancellation.",
    ),
  resolvedAt: z.string().nullable(),
  resolutionReason: z.string().nullable(),
  timeoutSeconds: z.number().nullable(),
  expiresAt: z.string().nullable(),
  notificationChannels: z.array(NotificationChannelSchema).nullable(),
  createdByAgentId: z
    .string()
    .nullable()
    .optional()
    .describe("Actor ID of the extension that created this request, when created by an extension."),
  createdBy: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  configState: z
    .record(z.string(), ConfigStateSchema)
    .optional()
    .describe(
      "Live state of each config question's key, by question id. Read at request time and never stored. `value` appears only for non-secret keys.",
    ),
});

/** Slim list row (`?fields=slim`) — see `ApprovalRequestSummary`. */
const ApprovalRequestSummarySchema = ApprovalRequestSchema.omit({
  questions: true,
  approvers: true,
  responses: true,
  approvals: true,
  resolutionReason: true,
  notificationChannels: true,
  configState: true,
  viewerCanRespond: true,
}).extend({
  questionCount: z.number().int(),
  viewerCanRespond: z
    .boolean()
    .optional()
    .describe(
      "Pending rows only: whether the caller may answer, by the same rule as the respond route (a listed user or role, or no users and roles listed). False for a request that the caller sees only with the all-users session scope.",
    ),
});

/**
 * Reshapes a DB `ApprovalRequest` row for `respond()` — identical values,
 * narrowed from the DB layer's `unknown` fields to the precise wire shape
 * (see comment above `ApproversSchema`), plus the derived `approvalProgress`.
 */
async function toApprovalRequestResponse(
  request: ApprovalRequest,
  options: {
    withConfigState?: boolean;
    viewerCanRespond?: boolean;
    voterEmails?: VoterEmails;
  } = {},
): Promise<z.infer<typeof ApprovalRequestSchema>> {
  const approvers = request.approvers as ApproversShape;
  const approvals = request.approvals ?? null;
  const configState = options.withConfigState
    ? await readConfigStates(request.questions as ApprovalQuestion[])
    : undefined;
  return {
    ...request,
    ...(options.viewerCanRespond !== undefined && { viewerCanRespond: options.viewerCanRespond }),
    ...(configState ? { configState } : {}),
    questions: request.questions as ApprovalQuestion[],
    approvers,
    responses: request.responses as Record<string, unknown> | null,
    approvals,
    approvalProgress:
      request.status === "pending"
        ? await approvalProgress(approvers, approvals ?? [], options.voterEmails)
        : null,
    notificationChannels: request.notificationChannels as NotificationChannelShape[] | null,
  };
}

/**
 * Slim rows plus `approvalProgress` and `viewerCanRespond` for the pending ones
 * (one extra read). `viewer` is null when the caller cannot answer any request.
 * With the all-users scope, `actor` reads requests that they cannot answer.
 */
async function withApprovalProgress(
  rows: Awaited<ReturnType<typeof listApprovalRequestSummaries>>,
  viewer: ApprovalResponder | null,
  actor: SessionActor,
): Promise<z.infer<typeof ApprovalRequestSummarySchema>[]> {
  const pendingIds = rows.filter((row) => row.status === "pending").map((row) => row.id);
  const entries = await getPendingApprovalVoteState(pendingIds);
  const state = new Map(entries.map((entry) => [entry.id, entry]));
  const [roles, voterEmails, answerable] = await Promise.all([
    approverRoleNames(viewer, entries),
    loadApprovalVoterEmails(entries),
    readsAll(actor) ? visibleWithoutScope(actor, pendingIds) : null,
  ]);
  return Promise.all(
    rows.map(async (row) => {
      const entry = state.get(row.id);
      return {
        ...row,
        approvalProgress: entry
          ? await approvalProgress(
              entry.approvers as ApproversShape,
              entry.approvals ?? [],
              voterEmails,
            )
          : null,
        ...(entry && {
          viewerCanRespond:
            viewer !== null &&
            (answerable?.has(row.id) ?? true) &&
            isListedApprover(entry.approvers as ApproversShape, viewer, roles),
        }),
      };
    }),
  );
}

/** The person for the SQL rule who may see a request (`approvalVisibleTo` in the repository). */
async function approvalViewer(userId: string | null): Promise<ApprovalViewer> {
  if (!userId) return { userId, email: null, roles: [] };
  const [user, roles] = await Promise.all([
    findUserById(userId),
    getStorage().repos.rbac.listUserRoleNames([userId]),
  ]);
  return { userId, email: user?.email ?? null, roles: roles.map(({ name }) => name) };
}

const readsAll = (actor: SessionActor) => actor.kind === "user" && actor.readAll === true;

/** Those of the requests that the caller sees without the all-users scope, which lifts reads only. */
async function visibleWithoutScope(actor: SessionActor, ids: string[]): Promise<Set<string>> {
  if (actor.kind === "bypass" || ids.length === 0) return new Set(ids);
  const visibleTo = await approvalViewer(actor.userId);
  const rows = await listApprovalRequestSummaries({ ids, visibleTo, limit: ids.length });
  return new Set(rows.map(({ id }) => id));
}

/**
 * Refuses to change a request that the caller may not see: writes the 403 and returns true. An
 * unknown id passes, so the handler answers 404. Only for HTTP callers: a chat button works for
 * the people of its channel.
 */
async function refuseHiddenApproval(
  req: IncomingMessage,
  res: ServerResponse,
  id: string,
): Promise<boolean> {
  const actor = await resolveSessionActor(req, headerAgentId(req));
  const visible = await visibleWithoutScope(actor, [id]);
  if (visible.has(id) || !(await getApprovalRequestById(id))) return false;
  jsonError(res, SESSION_READ_DENIED, 403);
  return true;
}

/** Live state per config question id, or undefined when there are none. */
async function readConfigStates(
  questions: ApprovalQuestion[],
): Promise<Record<string, ConfigState> | undefined> {
  const configQuestions = questions.filter(isConfigQuestion);
  if (configQuestions.length === 0) return undefined;
  const entries = await Promise.all(
    configQuestions.map(async (q) => [q.id, await readConfigState(q.config)] as const),
  );
  return Object.fromEntries(entries);
}

/** Thrown inside the respond transaction to roll back config writes. */
class ConfigRespondAbort extends Error {
  constructor(
    readonly kind: "unavailable" | "conflict",
    message: string = kind,
  ) {
    super(message);
  }
}

export async function getWorkflowApprovalUnavailableReason(
  request: ApprovalRequest,
): Promise<string | null> {
  if (!request.workflowRunId || !request.workflowRunStepId) return null;

  const run = await getWorkflowRun(request.workflowRunId);
  if (!run) return "The workflow run no longer exists";
  if (run.status !== "running" && run.status !== "waiting") {
    return `The workflow run is ${run.status} and this approval is no longer actionable`;
  }

  const step = await getWorkflowRunStep(request.workflowRunStepId);
  if (!step) return "The human-in-the-loop step no longer exists";
  if (step.runId !== run.id) {
    return "The human-in-the-loop step belongs to a different workflow run";
  }
  if (step.status !== "waiting") {
    return `The human-in-the-loop step is ${step.status} and this approval is no longer actionable`;
  }
  return null;
}

function isOption(question: ApprovalQuestion, value: unknown): boolean {
  return !question.options || question.options.some((option) => option.value === value);
}

/** A free-text "Other" answer: offered by the question and not blank. */
function isOtherAnswer(question: ApprovalQuestion, value: unknown): boolean {
  return question.allowOther === true && typeof value === "string" && value.trim() !== "";
}

function hasRequiredResponse(question: ApprovalQuestion, response: unknown): boolean {
  switch (question.type) {
    case "approval":
      return (
        typeof response === "object" &&
        response !== null &&
        typeof (response as { approved?: unknown }).approved === "boolean"
      );
    case "text":
      return typeof response === "string" && response.trim().length > 0;
    case "single-select":
      return (
        typeof response === "string" &&
        response.length > 0 &&
        (isOption(question, response) || isOtherAnswer(question, response))
      );
    case "multi-select": {
      if (!Array.isArray(response)) return false;
      const minimum = Math.max(1, question.minSelections ?? 0);
      if (response.length < minimum) return false;
      if (question.maxSelections !== undefined && response.length > question.maxSelections) {
        return false;
      }
      if (!response.every((value) => typeof value === "string")) return false;
      // At most one free-text "Other" entry, and only when the question offers it.
      const others = response.filter((value) => !isOption(question, value));
      return others.length === 0 || (others.length === 1 && isOtherAnswer(question, others[0]));
    }
    case "boolean":
      return typeof response === "boolean";
    case "config": {
      // Shape only. The respond handler checks `keep` against the live row.
      if (typeof response !== "object" || response === null) return false;
      const answer = response as { action?: unknown; value?: unknown };
      if (answer.action === "keep") return true;
      return (
        answer.action === "set" && typeof answer.value === "string" && answer.value.trim() !== ""
      );
    }
  }
}

/** No answer given: absent, null, a blank string or an empty list. */
function isUnanswered(response: unknown): boolean {
  return (
    response === undefined ||
    response === null ||
    (typeof response === "string" && response.trim() === "") ||
    (Array.isArray(response) && response.length === 0)
  );
}

/**
 * Questions whose answer blocks the response: a required question without a valid answer,
 * or an optional one that was answered with an invalid value. An unanswered optional
 * question passes. Config answers are checked later by `parseConfigAnswer`.
 */
export function missingRequiredResponseIds(
  questions: ApprovalQuestion[],
  responses: Record<string, unknown>,
): string[] {
  return questions
    .filter((question) => {
      const response = responses[question.id];
      if (hasRequiredResponse(question, response)) return false;
      if (question.required) return true;
      return question.type !== "config" && !isUnanswered(response);
    })
    .map((question) => question.id);
}

const createRoute = route({
  method: "post",
  path: "/api/approval-requests",
  pattern: ["api", "approval-requests"],
  session: bodyTask("sourceTaskId"),
  summary: "Create a new approval request",
  tags: ["ApprovalRequests"],
  body: z.object({
    title: z.string().min(1),
    questions: z
      .array(QuestionInputSchema)
      .min(1)
      .describe(
        'A request with a `config` question needs `approvers.policy: "any"`. The answer is written to swarm_config; the request stores only `{ key, scope, scopeId, isSecret, status, updatedAt }` (plus `value` for non-secret keys).',
      ),
    approvers: z.object({
      users: z.array(z.string()).optional(),
      roles: z.array(z.string()).optional(),
      policy: z.union([
        z.literal("any"),
        z.literal("all"),
        z.object({ min: z.number().int().min(1) }),
      ]),
    }),
    workflowRunId: z.string().uuid().optional(),
    workflowRunStepId: z
      .string()
      .uuid()
      .optional()
      .describe("Refused with 403: only the workflow engine creates the request of a step."),
    sourceTaskId: z.string().uuid().optional(),
    timeoutSeconds: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe(
        "Seconds until the request expires. After that the request becomes 'timeout' and you get a hitl-follow-up task. A request with no timeout is cancelled after APPROVAL_REQUEST_AUTO_CANCELLATION_DAYS days (default 7).",
      ),
    notifications: z
      .array(
        z.object({
          channel: z.enum(["slack", "email", ...CHAT_APPROVAL_CHANNELS]),
          target: z.string(),
        }),
      )
      .optional()
      .describe(
        "Where to announce the request. A Slack target (channel or user ID) gets a card with the title, the questions and a link to the dashboard page that answers it. `telegram` takes a chat id or a `telegram:<chat>[:<topic>]` thread id; `discord` and `teams` take the Chat SDK thread id `chat-post` takes, for example `discord:<guild>:<channel>`. These cards also get answer buttons for a simple request. Slack targets need a caller with `integration.slack.post` and the Chat SDK channels one with `integration.chat.post`: by default a lead agent (403 otherwise). Email is not supported yet and is skipped.",
      ),
  }),
  responses: {
    201: {
      description: "Approval request created",
      schema: z.object({
        approvalRequest: ApprovalRequestSchema,
        warnings: z.array(z.string()).optional().describe("Listed roles that cannot respond."),
      }),
    },
    400: { description: "Validation error" },
    403: {
      description:
        "The request names a workflow step, or the caller may not post to a requested Slack or Chat SDK channel",
    },
  },
  auth: { apiKey: true },
  rbac: {
    ungated:
      "agents raise approval requests for their task (session posture checks it); the notification branches gate integration.slack.post and integration.chat.post in the handler",
  },
});

const getByIdRoute = route({
  method: "get",
  path: "/api/approval-requests/{id}",
  pattern: ["api", "approval-requests", null],
  summary: "Get approval request details",
  tags: ["ApprovalRequests"],
  params: z.object({ id: z.string().uuid() }),
  responses: {
    200: {
      description: "Approval request details",
      schema: z.object({ approvalRequest: ApprovalRequestSchema }),
    },
    403: { description: "Caller may not see this request" },
    404: { description: "Not found" },
  },
  auth: { apiKey: true },
  description:
    "Includes `configState` when the request has `config` questions: the live state of each target key, read now.",
});

const respondRoute = route({
  method: "post",
  path: "/api/approval-requests/{id}/respond",
  pattern: ["api", "approval-requests", null, "respond"],
  summary: "Submit a response to an approval request",
  description:
    'Only a person may answer: a user token, a page session signed for a user, or the shared key with no agent identity (recorded as `operator`). The responder is taken from the credential. When the request lists `approvers.users` or `approvers.roles`, a user must match a listed user or RBAC role and hold the approval.respond permission. A rejection resolves the request at once; approvals resolve it when the `any`, `all` or `{ min: N }` policy is met, and until then it stays pending with the answer recorded in `approvals`. A `config` question takes `{ action: "set", value }`, `{ action: "keep" }` (key must exist) or `{ action: "skip" }` (optional questions only); `set` also needs the config write permission. The value is written only when the request is approved, and the stored answer is the result, never a secret value.',
  tags: ["ApprovalRequests"],
  params: z.object({ id: z.string().uuid() }),
  body: z.object({
    responses: z.record(z.string(), z.unknown()),
    respondedBy: z
      .string()
      .optional()
      .describe(
        "Unverified display name. Stored as `claimedRespondedBy` on the answer; never used as the responder.",
      ),
  }),
  responses: {
    200: {
      description:
        "Response recorded. `status` stays `pending` while the policy needs more approvals.",
      schema: z.object({ approvalRequest: ApprovalRequestSchema }),
    },
    400: { description: "Validation error" },
    403: {
      description:
        "Caller is an agent, may not see this request, or is not one of the request's approvers",
    },
    404: { description: "Not found" },
    409: { description: "Already resolved, or this responder already answered" },
  },
  auth: { apiKey: true },
  rbac: { permission: "approval.respond" },
});

const cancelRoute = route({
  method: "post",
  path: "/api/approval-requests/{id}/cancel",
  pattern: ["api", "approval-requests", null, "cancel"],
  summary: "Cancel a pending approval request",
  tags: ["ApprovalRequests"],
  params: z.object({ id: z.string().uuid() }),
  body: z.object({ reason: z.string().max(500).optional() }),
  responses: {
    200: {
      description:
        "Request cancelled, or already cancelled. A request that gates a running or waiting workflow run cancels that run too.",
      schema: z.object({
        approvalRequest: ApprovalRequestSchema,
        alreadyCancelled: z.boolean(),
        runCancelled: z.boolean(),
      }),
    },
    403: { description: "Caller may not see or cancel this request" },
    404: { description: "Not found" },
    409: {
      description: "Already resolved with approved, rejected, or timeout, or its expiresAt passed",
    },
  },
  auth: { apiKey: true },
  rbac: { permission: "approval.cancel.any" },
});

const listRoute = route({
  method: "get",
  path: "/api/approval-requests",
  pattern: ["api", "approval-requests"],
  summary: "List approval requests with optional filters",
  description:
    "A person gets the requests that they may see: without a source task, from a session that they may read, or about them (they or their role are listed as approvers, they answered, or it was asked for them). Agents and the shared key with no picked person get all. Returns full approval requests by default. Pass `fields=slim` for the list-view shape: `questions`, `approvers`, `responses`, `resolutionReason` and `notificationChannels` are dropped and `questionCount` is added, plus `viewerCanRespond` on pending rows. Fetch one request in full via `GET /api/approval-requests/{id}`.",
  tags: ["ApprovalRequests"],
  query: z.object({
    status: z.string().optional(),
    workflowRunId: z.string().optional(),
    limit: z.coerce.number().optional(),
    /** `slim` is the list-view shape; default is full. */
    fields: z.enum(["full", "slim"]).optional(),
  }),
  responses: {
    200: {
      description: "List of approval requests",
      schema: z.object({
        approvalRequests: z.union([
          z.array(ApprovalRequestSchema),
          z.array(ApprovalRequestSummarySchema),
        ]),
      }),
    },
  },
  auth: { apiKey: true },
});

// ─── Handler ─────────────────────────────────────────────────────────────────

export type ApprovalAnswerResult =
  | { kind: "resolved" | "recorded"; request: ApprovalRequest }
  | { kind: "error"; status: 400 | 403 | 404 | 409; message: string }
  /** `authorizeConfigSet` refused and already sent its own HTTP reply. */
  | { kind: "handled" };

export interface ApprovalAnswerInput {
  id: string;
  /** Who answers, from a verified identity (`approvalResponder` or `userApprovalResponder`). */
  responder: ApprovalResponder;
  responses: Record<string, unknown>;
  respondedBy?: string;
  via?: ApprovalVote["via"];
  /** HTTP only: checks the caller may write config. Without it a config `set` answer is refused. */
  authorizeConfigSet?: (keys: string[]) => Promise<boolean>;
}

/**
 * Answer an approval request as an already verified responder. The respond
 * route and the chat buttons both go through here, so every check (expiry,
 * approver list, required answers, quorum, first-write-wins resolve) and every
 * side effect (`approval.resolved`, the follow-up task) is the same.
 */
export async function answerApprovalRequest(
  input: ApprovalAnswerInput,
): Promise<ApprovalAnswerResult> {
  const { responder } = input;

  const existing = await getApprovalRequestById(input.id);
  if (!existing) {
    return { kind: "error", status: 404, message: "Approval request not found" };
  }

  if (existing.status !== "pending") {
    const reason = existing.resolutionReason ? `: ${existing.resolutionReason}` : "";
    return {
      kind: "error",
      status: 409,
      message: `Approval request already resolved with status: ${existing.status}${reason}`,
    };
  }

  // A late answer never resolves the request: it becomes timeout at once.
  // A workflow run then routes on its timeout port on the next heartbeat
  // tick through getStuckApprovalRuns, so no approval.resolved is emitted.
  if (existing.expiresAt && new Date(existing.expiresAt) < new Date()) {
    // The status change and the follow-up task commit together.
    await getStorage().transaction(async () => {
      const timedOut = await resolveApprovalRequest(existing.id, {
        status: "timeout",
        resolutionReason: `Timed out: the answer arrived after the deadline ${existing.expiresAt}`,
      });
      if (timedOut && !existing.workflowRunId) {
        await createApprovalFollowUpTask(timedOut, "hitl.timeout");
      }
    });
    return {
      kind: "error",
      status: 409,
      message: `Approval request expired at ${existing.expiresAt}`,
    };
  }

  const unavailableReason = await getWorkflowApprovalUnavailableReason(existing);
  if (unavailableReason) {
    return { kind: "error", status: 409, message: unavailableReason };
  }

  const approvers = existing.approvers as ApproversShape;
  const roles = await approverRoleNames(responder, [existing]);
  if (!isListedApprover(approvers, responder, roles)) {
    return { kind: "error", status: 403, message: "You are not one of this request's approvers" };
  }

  const questions = existing.questions as ApprovalQuestion[];
  const missingRequired = missingRequiredResponseIds(questions, input.responses);
  if (missingRequired.length > 0) {
    return {
      kind: "error",
      status: 400,
      message: `Responses missing or invalid: ${missingRequired.join(", ")}`,
    };
  }

  // Config answers (D6) are checked here and replaced by their results (D7)
  // before the vote exists, so no plaintext reaches any stored or sent copy.
  const configQuestions = questions.filter(isConfigQuestion);
  const configAnswers = new Map<string, { question: StoredConfigQuestion; answer: ConfigAnswer }>();
  for (const question of configQuestions) {
    const state = await readConfigState(question.config);
    const answer = parseConfigAnswer(question, input.responses[question.id], state);
    if (!answer.ok) {
      return { kind: "error", status: 400, message: answer.error };
    }
    configAnswers.set(question.id, { question, answer: answer.answer });
  }
  if (configAnswers.size > 0 && approvers.policy !== "any") {
    return { kind: "error", status: 409, message: 'Config questions need approvers.policy "any"' };
  }
  const setKeys = [...configAnswers.values()]
    .filter(({ answer }) => answer.action === "set")
    .map(({ question }) => question.config.key);
  if (setKeys.length > 0) {
    if (!input.authorizeConfigSet) {
      return { kind: "error", status: 409, message: "Config values are set on the dashboard" };
    }
    if (!(await input.authorizeConfigSet(setKeys))) return { kind: "handled" };
  }
  const safeResponses: Record<string, unknown> = { ...input.responses };
  for (const id of configAnswers.keys()) delete safeResponses[id];

  // Determine status from responses: if any approval question has approved: false → rejected
  let status: "approved" | "rejected" = "approved";
  for (const q of questions) {
    if (q.type === "approval") {
      const answer = safeResponses[q.id] as { approved?: boolean } | undefined;
      if (answer && answer.approved === false) {
        status = "rejected";
        break;
      }
    }
  }

  const responderId = responderKey(responder);
  const respondedAt = new Date().toISOString();
  // One write transaction (BEGIN IMMEDIATE) so concurrent answers to an
  // `all` / `{ min: N }` request append in turn and never drop each other.
  // Config writes share it, so a lost race writes nothing.
  const outcome = await getStorage()
    .transaction(async () => {
      // Local to the attempt: a replayed attempt (decision D6) collects its own.
      const configWrites: ConfigWrite[] = [];
      const current = await getApprovalRequestById(input.id);
      if (!current || current.status !== "pending")
        return { kind: "unavailable" as const, configWrites };
      const currentApprovers = current.approvers as ApproversShape;
      if (responder.kind === "user") {
        const user = await findUserById(responderId);
        if (!isActiveUser(user)) {
          return { kind: "forbidden" as const, configWrites };
        }
        // The verb check follows admission (approvalResponder): RBAC on. A role list
        // keeps its check with RBAC off too, as before.
        if (isRbacEnabled() || currentApprovers.roles?.length) {
          const grant = await getUserGrant(responderId);
          if (!grant.grantsAll && !grant.verbs.has("approval.respond")) {
            return { kind: "forbidden" as const, configWrites };
          }
        }
        if (currentApprovers.roles?.length) {
          const rows = await getStorage().repos.rbac.listUserRoleNames([responderId]);
          if (
            !isListedApprover(
              currentApprovers,
              { kind: "user", user },
              rows.map(({ name }) => name),
            )
          ) {
            return { kind: "forbidden" as const, configWrites };
          }
        }
      }
      const prior = current.approvals ?? [];
      if (prior.some((v) => v.responder === responderId))
        return { kind: "duplicate" as const, configWrites };

      // Config values are written only when the request resolves approved (D8).
      const responses = { ...safeResponses };
      for (const [id, { question, answer }] of configAnswers) {
        if (status === "rejected" || answer.action === "skip") {
          responses[id] = skippedConfigResult(question);
        } else if (answer.action === "keep") {
          const kept = await keptConfigResult(question);
          if (!kept) {
            throw new ConfigRespondAbort(
              "conflict",
              `config question "${id}": the key was removed before the answer was saved`,
            );
          }
          responses[id] = kept;
        } else {
          const written = await applyConfigAnswer(question, answer.value);
          configWrites.push({ result: written, value: answer.value });
          responses[id] = written;
        }
      }

      // `responder` and `approved` stay first: `approvalVisibleTo` finds a vote by this text.
      const vote: ApprovalVote = {
        responder: responderId,
        approved: status === "approved",
        responses,
        ...(input.respondedBy ? { claimedRespondedBy: input.respondedBy } : {}),
        ...(input.via ? { via: input.via } : {}),
        respondedAt,
      };
      const votes = [...prior, vote];
      if (status === "rejected" || (await approvalQuorumMet(approvers, votes))) {
        const resolved = await resolveApprovalRequest(
          input.id,
          { status, responses, approvals: votes, resolvedBy: responderId },
          { requireActionableWorkflow: true },
        );
        if (!resolved && configWrites.length > 0) throw new ConfigRespondAbort("unavailable");
        return resolved
          ? { kind: "resolved" as const, request: resolved, configWrites }
          : { kind: "unavailable" as const, configWrites };
      }
      const recorded = (await recordApprovalVotes(input.id, votes))
        ? await getApprovalRequestById(input.id)
        : null;
      return recorded
        ? { kind: "recorded" as const, request: recorded, configWrites }
        : { kind: "unavailable" as const, configWrites };
    })
    .catch((error: unknown) => {
      if (error instanceof DefaultRoleConfigError) {
        return { kind: "invalid-config" as const, message: error.message };
      }
      if (!(error instanceof ConfigRespondAbort)) throw error;
      // Rolled back: nothing was written.
      return error.kind === "conflict"
        ? { kind: "conflict" as const, message: error.message }
        : { kind: "unavailable" as const, configWrites: [] as ConfigWrite[] };
    });

  if (outcome.kind === "invalid-config") {
    return { kind: "error", status: 400, message: outcome.message };
  }
  if (outcome.kind === "conflict") {
    return { kind: "error", status: 409, message: outcome.message };
  }
  if (outcome.kind === "forbidden") {
    return { kind: "error", status: 403, message: "You are not one of this request's approvers" };
  }
  // The transaction has committed: run what PUT /api/config runs after a write.
  for (const { result, value } of outcome.configWrites) {
    try {
      await runConfigWriteSideEffects(result.scope, result.key, value);
    } catch (err) {
      console.error(
        "[approval-requests] Config side effects failed:",
        scrubSecrets(err instanceof Error ? err.message : String(err)),
      );
    }
  }

  if (outcome.kind === "duplicate") {
    return { kind: "error", status: 409, message: "You already answered this approval request" };
  }
  if (outcome.kind === "recorded") {
    return { kind: "recorded", request: outcome.request };
  }
  const updated = outcome.kind === "resolved" ? outcome.request : null;

  if (!updated) {
    const latest = await getApprovalRequestById(input.id);
    const unavailableAfterRace = latest ? await getWorkflowApprovalUnavailableReason(latest) : null;
    return {
      kind: "error",
      status: 409,
      message:
        unavailableAfterRace ??
        `Failed to resolve approval request (status: ${latest?.status ?? "unknown"})`,
    };
  }

  // Emit for every answered request, workflow or standalone. Workflow resume
  // ignores a payload without a run and step id, and the extension bridge
  // (`post.approval.resolved`) needs the standalone ones.
  workflowEventBus.emit("approval.resolved", {
    requestId: updated.id,
    status: updated.status,
    responses: updated.responses,
    workflowRunId: updated.workflowRunId ?? undefined,
    workflowRunStepId: updated.workflowRunStepId ?? undefined,
    sourceTaskId: updated.sourceTaskId ?? undefined,
  });

  // For standalone (non-workflow) requests, create a follow-up task
  // so the requesting agent is notified of the human's response
  await createApprovalFollowUpTask(updated, "hitl.follow_up");

  return { kind: "resolved", request: updated };
}

/** The config write checks PUT /api/config runs, for a respond call that sets config values. */
async function authorizeHttpConfigSet(
  req: IncomingMessage,
  res: ServerResponse,
  keys: string[],
): Promise<boolean> {
  if (!(await ensureConfigAdmin(req, res, "config.write.any"))) return false;
  for (const key of keys) {
    if (!(await ensureHumanOnlyConfigWrite(req, res, key))) return false;
  }
  // Admission only checked `approval.respond`; `ensureConfigAdmin` passes
  // every user, so check the config write grant here as PUT /api/config would.
  const userId = authUserId(getRequestAuth(req));
  if (userId && isRbacEnabled()) {
    const grant = await getUserGrant(userId);
    if (!grant.grantsAll && !grant.verbs.has("config.write.any")) {
      jsonError(res, "Forbidden: setting a config value needs 'config.write.any'", 403);
      return false;
    }
  }
  return true;
}

export async function handleApprovalRequests(
  req: IncomingMessage,
  res: ServerResponse,
  pathSegments: string[],
  queryParams: URLSearchParams,
): Promise<boolean> {
  // 4-segment: POST /api/approval-requests/{id}/respond
  if (respondRoute.match(req.method, pathSegments)) {
    const parsed = await respondRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;

    const responder = await approvalResponder(req);
    if (!responder.ok) {
      jsonError(res, responder.message, 403);
      return true;
    }
    if (await refuseHiddenApproval(req, res, parsed.params.id)) return true;
    const result = await answerApprovalRequest({
      id: parsed.params.id,
      responder: responder.responder,
      responses: parsed.body.responses,
      respondedBy: parsed.body.respondedBy,
      authorizeConfigSet: (keys) => authorizeHttpConfigSet(req, res, keys),
    });
    if (result.kind === "handled") return true;
    if (result.kind === "error") {
      jsonError(res, result.message, result.status);
      return true;
    }
    respondRoute.respond(res, 200, {
      approvalRequest: await toApprovalRequestResponse(
        result.request,
        result.kind === "resolved" ? { withConfigState: true } : undefined,
      ),
    });
    return true;
  }

  // 4-segment: POST /api/approval-requests/{id}/cancel
  if (cancelRoute.match(req.method, pathSegments)) {
    const parsed = await cancelRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;

    if (await refuseHiddenApproval(req, res, parsed.params.id)) return true;
    const { principal, resolvedBy } = await approvalCallerPrincipal(req);
    const result = await cancelApprovalRequest({
      id: parsed.params.id,
      reason: parsed.body.reason,
      principal,
      resolvedBy,
    });
    if (!result.ok) {
      jsonError(res, result.message, result.status);
      return true;
    }
    cancelRoute.respond(res, 200, {
      approvalRequest: await toApprovalRequestResponse(result.request),
      alreadyCancelled: result.alreadyCancelled,
      runCancelled: result.runCancelled,
    });
    return true;
  }

  // 3-segment with param: GET /api/approval-requests/{id}
  if (getByIdRoute.match(req.method, pathSegments)) {
    const parsed = await getByIdRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;

    const request = await getApprovalRequestById(parsed.params.id);
    if (!request) {
      jsonError(res, "Approval request not found", 404);
      return true;
    }
    const actor = await resolveSessionActor(req, headerAgentId(req));
    const needsScope = !(await visibleWithoutScope(actor, [request.id])).has(request.id);
    if (needsScope && !readsAll(actor)) {
      jsonError(res, SESSION_READ_DENIED, 403);
      return true;
    }

    const approvers = request.approvers as ApproversShape;
    let viewerCanRespond: boolean | undefined;
    if (request.status === "pending" && needsScope) {
      viewerCanRespond = false;
    } else if (request.status === "pending" && approvers.roles?.length) {
      const viewer = await approvalResponder(req);
      const roles = await approverRoleNames(viewer.ok ? viewer.responder : null, [request]);
      viewerCanRespond = viewer.ok && isListedApprover(approvers, viewer.responder, roles);
    }
    getByIdRoute.respond(res, 200, {
      approvalRequest: await toApprovalRequestResponse(request, {
        withConfigState: true,
        viewerCanRespond,
      }),
    });
    return true;
  }

  // 2-segment: POST /api/approval-requests (create)
  if (createRoute.match(req.method, pathSegments)) {
    const parsed = await createRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;

    // A step goes on with the answer to the request that names it, so only the engine names one.
    if (parsed.body.workflowRunStepId) {
      jsonError(res, STEP_REQUEST_REFUSED, 403);
      return true;
    }

    // Posting to Slack is lead-only everywhere else (slack-post); a caller that
    // may not post must not reach an arbitrary channel through this route.
    if (parsed.body.notifications?.some((notification) => notification.channel === "slack")) {
      const { principal } = await approvalCallerPrincipal(req);
      const decision = can({ principal, verb: "integration.slack.post", source: "http" });
      if (!decision.allow) {
        jsonError(res, SLACK_NOTIFICATION_REFUSED, 403);
        return true;
      }
    }
    if (parsed.body.notifications?.some(({ channel }) => isChatApprovalChannel(channel))) {
      const { principal } = await approvalCallerPrincipal(req);
      if (!can({ principal, verb: "integration.chat.post", source: "http" }).allow) {
        jsonError(res, CHAT_NOTIFICATION_REFUSED, 403);
        return true;
      }
    }

    const normalized = await normalizeApprovalQuestions(parsed.body.questions, {
      approvers: parsed.body.approvers,
    });
    if (!normalized.ok) {
      jsonError(res, normalized.error, 400);
      return true;
    }
    const questions = normalized.questions;
    const warnings = await approvalRoleWarnings(parsed.body.approvers);

    const id = crypto.randomUUID();
    // Prefer a trusted authenticated user (never client-controlled); else fall
    // back to the ownership-validated sourceTaskId the request body carries.
    const rawCallerAgentId = req.headers["x-agent-id"];
    const callerAgentId = Array.isArray(rawCallerAgentId) ? rawCallerAgentId[0] : rawCallerAgentId;
    const createdBy =
      authUserId(getRequestAuth(req)) ??
      (await resolveTaskAuditUserId(parsed.body.sourceTaskId, callerAgentId)) ??
      undefined;
    const request = await createApprovalRequest({
      id,
      title: parsed.body.title,
      questions,
      approvers: parsed.body.approvers,
      workflowRunId: parsed.body.workflowRunId,
      workflowRunStepId: parsed.body.workflowRunStepId,
      sourceTaskId: parsed.body.sourceTaskId,
      timeoutSeconds: parsed.body.timeoutSeconds,
      notificationChannels: parsed.body.notifications,
      createdBy,
    });

    // Fire-and-forget: Slack must not delay or fail the 201. Workflow HITL
    // requests are created by the executor directly, so they never post here.
    const notifications = [
      ...(parsed.body.notifications ?? []),
      ...(await setupApprovalNotifications(parsed.body.sourceTaskId, callerAgentId)),
    ];
    if (notifications.length && request.status === "pending") {
      dispatchApprovalNotifications({
        requestId: request.id,
        title: request.title,
        questions,
        timeoutSeconds: parsed.body.timeoutSeconds,
        notifications,
      }).catch((err) => {
        console.error(
          "[approval-requests] Unexpected error dispatching notifications:",
          scrubSecrets(err instanceof Error ? err.message : String(err)),
        );
      });
    }

    createRoute.respond(res, 201, {
      approvalRequest: await toApprovalRequestResponse(request),
      ...(warnings.length > 0 ? { warnings } : {}),
    });
    return true;
  }

  // 2-segment: GET /api/approval-requests (list)
  if (listRoute.match(req.method, pathSegments)) {
    const parsed = await listRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;

    const actor = await resolveSessionActor(req, headerAgentId(req));
    const reader = readableByFor(actor);
    const filters = {
      status: parsed.query.status || undefined,
      workflowRunId: parsed.query.workflowRunId || undefined,
      visibleTo: reader && (await approvalViewer(reader.userId)),
      limit: parsed.query.limit || undefined,
    };
    // Opt-in: API, MCP and script callers that don't ask keep the full rows.
    if (parsed.query.fields === "slim") {
      const viewer = await approvalResponder(req);
      listRoute.respond(res, 200, {
        approvalRequests: await withApprovalProgress(
          await listApprovalRequestSummaries(filters),
          viewer.ok ? viewer.responder : null,
          actor,
        ),
      });
      return true;
    }

    const requests = await listApprovalRequests(filters);
    const voterEmails = await loadApprovalVoterEmails(
      requests.filter((request) => request.status === "pending"),
    );
    listRoute.respond(res, 200, {
      approvalRequests: await Promise.all(
        requests.map((request) => toApprovalRequestResponse(request, { voterEmails })),
      ),
    });
    return true;
  }

  return false;
}

const CHAT_NOTIFICATION_REFUSED =
  "Chat notifications require lead privileges (integration.chat.post). Create the request without them, or ask the lead to post the link.";

const STEP_REQUEST_REFUSED =
  "Only the workflow engine creates the request of a step. Leave out workflowRunStepId.";

const SLACK_NOTIFICATION_REFUSED =
  "Slack notifications require lead privileges (integration.slack.post). Create the request without them, or ask the lead to post the link.";

/**
 * The caller of the create and cancel routes. The shared API key with an
 * `X-Agent-ID` header identifies that agent.
 */
async function approvalCallerPrincipal(
  req: IncomingMessage,
): Promise<{ principal: RbacPrincipal; resolvedBy: string | null }> {
  const principal = await agentFirstPrincipal(req, headerAgentId(req));
  const resolvedBy =
    principal.kind === "user"
      ? principal.userId
      : principal.kind === "agent"
        ? principal.agentId
        : principal.kind === "operator"
          ? "operator"
          : null;
  return { principal, resolvedBy };
}

function userMatchesListed(user: Pick<User, "id" | "email">, listed: string): boolean {
  if (listed === user.id) return true;
  return !!user.email && listed.toLowerCase() === user.email.toLowerCase();
}

/** Read the viewer's role names once for the requests that use a role list. */
export async function approverRoleNames(
  viewer: ApprovalResponder | null,
  requests: { approvers: unknown }[],
): Promise<string[] | null> {
  if (
    viewer?.kind !== "user" ||
    !requests.some(({ approvers }) => (approvers as ApproversShape).roles?.length)
  ) {
    return [];
  }
  // Role-scoped requests require this verb even when the global admission check is off.
  if (!isRbacEnabled()) {
    const grant = await getUserGrant(viewer.user.id);
    if (!grant.grantsAll && !grant.verbs.has("approval.respond")) return null;
  }
  const rows = await getStorage().repos.rbac.listUserRoleNames([viewer.user.id]);
  return rows.map(({ name }) => name);
}

export function isListedApprover(
  approvers: ApproversShape,
  responder: ApprovalResponder,
  roleNames: string[] | null,
): boolean {
  const users = approvers.users ?? [];
  const roles = approvers.roles ?? [];
  if (users.length === 0 && roles.length === 0) return true;
  if (responder.kind === "operator") return true;
  if (roles.length > 0 && roleNames === null) return false;
  const { user } = responder;
  if (users.some((listed) => userMatchesListed(user, listed))) return true;
  return roleNames !== null && roles.some((role) => roleNames.includes(role));
}

type VoterEmails = ReadonlyMap<string, string | null>;

/** Resolve email-based quorum entries in one query for an entire list. */
async function loadApprovalVoterEmails(
  requests: { approvers: unknown; approvals?: ApprovalVote[] | null }[],
): Promise<VoterEmails> {
  const ids = new Set<string>();
  for (const request of requests) {
    const approvers = request.approvers as ApproversShape;
    if (approvers.policy !== "all" || !approvers.users?.length) continue;
    for (const vote of request.approvals ?? []) {
      if (vote.approved && vote.responder !== "operator") ids.add(vote.responder);
    }
  }
  const rows = await getStorage().repos.users.listUserEmailsByIds([...ids]);
  return new Map(rows.map(({ id, email }) => [id, email]));
}

/**
 * How far the approving answers are toward the policy. `any`: one approval.
 * `{ min: N }`: N distinct responders. `all`: every user in `approvers.users`
 * (one approval when no users are listed, since roles cannot be enumerated).
 */
export async function approvalProgress(
  approvers: ApproversShape,
  votes: ApprovalVote[],
  voterEmails?: VoterEmails,
): Promise<{ approved: number; required: number }> {
  const approving = votes.filter((v) => v.approved);
  const distinct = new Set(approving.map((v) => v.responder)).size;
  const policy = approvers.policy;
  if (policy === "any") return { approved: Math.min(distinct, 1), required: 1 };
  if (policy === "all") {
    const listed = approvers.users ?? [];
    if (listed.length === 0) return { approved: Math.min(distinct, 1), required: 1 };
    const emails =
      voterEmails ?? (await loadApprovalVoterEmails([{ approvers, approvals: votes }]));
    const approvingUsers = approving
      .filter((vote) => vote.responder !== "operator")
      .map(({ responder: id }) => ({ id, email: emails.get(id) ?? undefined }));
    const approved = listed.filter((entry) =>
      approvingUsers.some((u) => userMatchesListed(u, entry)),
    ).length;
    return { approved, required: listed.length };
  }
  return { approved: Math.min(distinct, policy.min), required: policy.min };
}

/** Whether the approving answers satisfy the policy (see `approvalProgress`). */
export async function approvalQuorumMet(
  approvers: ApproversShape,
  votes: ApprovalVote[],
): Promise<boolean> {
  const { approved, required } = await approvalProgress(approvers, votes);
  return approved >= required;
}
