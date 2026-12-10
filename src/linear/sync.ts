import {
  type ApprovalRequest,
  cancelTask,
  createTrackerContextFollowUpTask,
  deleteKv,
  type ExistingTrackerContextWork,
  findExistingLinearTrackerContextWork,
  getAllAgents,
  getApprovalRequestById,
  getKv,
  getPendingApprovalsForTasks,
  getTaskById,
  incrKv,
  upsertKv,
} from "../be/db";
import { deleteKvMany, upsertKvMany } from "../be/db/kv";
import { getOAuthTokens } from "../be/db-queries/oauth";
import {
  createTrackerSync,
  deleteTrackerSync,
  getTrackerSyncByExternalId,
  updateTrackerSync,
} from "../be/db-queries/tracker";
import { getStorage } from "../be/storage";
import { isUnmappedIdentityDismissed } from "../be/unmapped-identities";
import { findOrCreateUserByEmail, findUserByExternalId, linkIdentity } from "../be/users";
import { answerApprovalFromChat } from "../http/approval-chat-answer";
import { ensureToken } from "../oauth/ensure-token";
import { resolveTemplate } from "../prompts/resolver";
import { linearContextKey } from "../tasks/context-key";
import {
  createTaskWithSiblingAwareness,
  prepareTaskWithSiblingAwareness,
} from "../tasks/sibling-awareness";
import { type AgentTask, type CreateTaskOptions, isTerminalTaskStatus } from "../types";
import { getAppUrl } from "../utils/constants";
import {
  type ApprovalQuestionLike,
  type InlineApprovalQuestion,
  inlineApprovalChoices,
  inlineApprovalQuestion,
} from "../workflows/approval-inline";
import {
  buildSkipMessage,
  getLinearGateConfig,
  type LinearGateInput,
  shouldCreateTaskFromLinearEvent,
} from "./gate";
import { linearApiUrl } from "./host";
import { fetchLinear } from "./rate-limit";
// Side-effect import: registers all Linear event templates in the in-memory registry
import "./templates";

/**
 * In-memory map: swarmTaskId → Linear agentSessionId.
 * Used by outbound sync to post activities back to the AgentSession.
 * Not persisted — sessions are ephemeral and tied to the process lifetime.
 */
export const taskSessionMap = new Map<string, string>();

const AGENT_ACTIVITY_MUTATION = `
  mutation AgentActivityCreate($input: AgentActivityCreateInput!) {
    agentActivityCreate(input: $input) { success }
  }
`;

const AGENT_SESSION_UPDATE_MUTATION = `
  mutation AgentSessionUpdate($id: String!, $input: AgentSessionUpdateInput!) {
    agentSessionUpdate(id: $id, input: $input) { success }
  }
`;

/**
 * Low-level helper to post an activity to a Linear AgentSession via GraphQL.
 *
 * Activity types and their effect on session state:
 * - `thought` — internal note (dimmed), session becomes active
 * - `action`  — tool invocation, session becomes active
 * - `response` — final result, session auto-completes
 * - `error`   — error message, session transitions to error state
 * - `elicitation` — asks the human a question, session becomes awaitingInput
 *
 * Session state follows the activity type. The only `signal` we send is `select`, which
 * turns an elicitation's options into buttons.
 */
async function postAgentActivity(
  sessionId: string,
  content:
    | { type: "thought" | "response" | "error" | "elicitation"; body: string }
    | { type: "action"; action: string; parameter?: string; result?: string },
  signal?: { signal: "select"; signalMetadata: { options: { label: string; value: string }[] } },
  isStale?: () => boolean,
): Promise<boolean> {
  await ensureToken("linear");
  const tokens = await getOAuthTokens("linear");
  if (!tokens) {
    console.log("[Linear Sync] No OAuth tokens, cannot post AgentSession activity");
    return false;
  }

  const input = {
    agentSessionId: sessionId,
    content,
    ...signal,
  };

  const res = await fetchLinear(
    linearApiUrl("/graphql"),
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokens.accessToken}`,
      },
      body: JSON.stringify({
        query: AGENT_ACTIVITY_MUTATION,
        variables: { input },
      }),
    },
    isStale,
  );
  if (res === null) return false;

  if (!res.ok) {
    console.error(
      `[Linear Sync] Failed to post activity to AgentSession ${sessionId}: ${res.status} ${res.statusText}`,
    );
    return false;
  }

  const result = (await res.json()) as {
    data?: { agentActivityCreate?: { success: boolean } };
    errors?: unknown[];
  };
  if (result.errors) {
    console.error("[Linear Sync] GraphQL errors posting AgentSession activity:", result.errors);
    return false;
  }
  if (result.data?.agentActivityCreate?.success !== true) {
    console.error(`[Linear Sync] Linear did not confirm the activity on AgentSession ${sessionId}`);
    return false;
  }

  return true;
}

/**
 * Update an AgentSession via the agentSessionUpdate mutation.
 * Used to set externalUrls, plan, etc.
 */
async function updateAgentSession(
  sessionId: string,
  input: Record<string, unknown>,
): Promise<boolean> {
  await ensureToken("linear");
  const tokens = await getOAuthTokens("linear");
  if (!tokens) {
    console.log("[Linear Sync] No OAuth tokens, cannot update AgentSession");
    return false;
  }

  const res = await fetchLinear(linearApiUrl("/graphql"), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${tokens.accessToken}`,
    },
    body: JSON.stringify({
      query: AGENT_SESSION_UPDATE_MUTATION,
      variables: { id: sessionId, input },
    }),
  });

  if (!res.ok) {
    console.error(
      `[Linear Sync] Failed to update AgentSession ${sessionId}: ${res.status} ${res.statusText}`,
    );
    return false;
  }

  const result = (await res.json()) as {
    data?: { agentSessionUpdate?: { success: boolean } };
    errors?: unknown[];
  };
  if (result.errors) {
    console.error("[Linear Sync] GraphQL errors updating AgentSession:", result.errors);
    return false;
  }
  if (result.data?.agentSessionUpdate?.success !== true) {
    console.error(`[Linear Sync] Linear did not confirm the update of AgentSession ${sessionId}`);
    return false;
  }

  return true;
}

/**
 * Acknowledge a Linear AgentSession by posting a thought activity.
 * Creating an activity transitions the session from "pending" to "active".
 */
async function acknowledgeAgentSession(sessionId: string, message: string): Promise<void> {
  const ok = await postAgentActivity(sessionId, { type: "thought", body: message });
  if (ok) {
    console.log(`[Linear Sync] AgentSession ${sessionId} acknowledged`);
  }
}

/**
 * Post a response activity to a Linear AgentSession (visible as a comment).
 */
export async function postAgentSessionResponse(sessionId: string, body: string): Promise<void> {
  await postAgentActivity(sessionId, { type: "response", body });
}

/**
 * Post a thought activity to a Linear AgentSession (dimmed internal thinking).
 */
export async function postAgentSessionThought(sessionId: string, body: string): Promise<void> {
  await postAgentActivity(sessionId, { type: "thought", body });
}

/**
 * Post an error activity to a Linear AgentSession.
 */
export async function postAgentSessionError(sessionId: string, body: string): Promise<void> {
  await postAgentActivity(sessionId, { type: "error", body });
}

/**
 * End a Linear AgentSession by posting a response or error activity.
 * A `response` activity auto-completes the session; an `error` activity marks it as errored.
 * No explicit signal is needed — Linear derives state from the activity type.
 */
export async function endAgentSession(
  sessionId: string,
  body: string,
  type: "response" | "error" = "response",
): Promise<void> {
  await postAgentActivity(sessionId, { type, body });
}

/**
 * Post an action activity to a Linear AgentSession (tool invocation).
 */
export async function postAgentSessionAction(
  sessionId: string,
  action: string,
  parameter?: string,
  result?: string,
  /** Checked before each attempt: true drops the activity (the session already ended). */
  isStale?: () => boolean,
): Promise<void> {
  const content: { type: "action"; action: string; parameter?: string; result?: string } = {
    type: "action",
    action,
  };
  if (parameter) content.parameter = parameter;
  if (result) content.result = result;
  await postAgentActivity(sessionId, content, undefined, isStale);
}

/**
 * Set externalUrls on an AgentSession so users can click through to the swarm dashboard.
 */
export async function updateAgentSessionExternalUrls(
  sessionId: string,
  urls: { label: string; url: string }[],
): Promise<void> {
  const ok = await updateAgentSession(sessionId, { externalUrls: urls });
  if (ok) {
    console.log(`[Linear Sync] Set externalUrls on AgentSession ${sessionId}`);
  }
}

/**
 * Append links (PRs, previews) to an AgentSession, keeping the ones already there. True only
 * when Linear confirmed the update, so a caller can retry links that did not land.
 */
export async function addAgentSessionExternalUrls(
  sessionId: string,
  urls: { label: string; url: string }[],
): Promise<boolean> {
  return updateAgentSession(sessionId, { addedExternalUrls: urls });
}

export type AgentSessionPlanStep = {
  content: string;
  status: "pending" | "inProgress" | "completed" | "canceled";
};

/** Replace an AgentSession's plan checklist. Linear takes 1 to 100 steps and no partial edits. */
export async function updateAgentSessionPlan(
  sessionId: string,
  plan: AgentSessionPlanStep[],
): Promise<void> {
  await updateAgentSession(sessionId, { plan });
}

/**
 * Ask the human a question in the AgentSession (session state awaitingInput). With
 * `options`, Linear shows them as buttons; a pick or a free-text reply comes back as a
 * `prompted` webhook.
 */
export async function postAgentSessionElicitation(
  sessionId: string,
  body: string,
  options?: { label: string; value: string }[],
): Promise<boolean> {
  return postAgentActivity(
    sessionId,
    { type: "elicitation", body },
    options?.length ? { signal: "select", signalMetadata: { options } } : undefined,
  );
}

/**
 * AgentSessionId → the approval request its open elicitation shows, so a request is asked
 * once. Only a cache of the KV record below, which survives a restart.
 */
export const shownElicitations = new Map<string, string>();

/**
 * kv: AgentSessionId → the request Linear confirmed it shows there, and the session's tasks
 * then. A reply answers only the request its own session shows, so a prompt in another
 * session on the issue stays a prompt, before and after a restart.
 */
const ELICITATION_NAMESPACE = "integration:linear:elicitation";
const ELICITATION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
type ShownElicitation = { requestId: string; taskIds: string[] };

async function readShownElicitation(sessionId: string): Promise<ShownElicitation | null> {
  const value = (await getKv(ELICITATION_NAMESPACE, sessionId))?.value as
    | Partial<ShownElicitation>
    | undefined;
  return typeof value?.requestId === "string" && Array.isArray(value.taskIds)
    ? { requestId: value.requestId, taskIds: value.taskIds }
    : null;
}

/** The session ended: it shows no question any more. */
export async function forgetShownElicitation(sessionId: string): Promise<void> {
  shownElicitations.delete(sessionId);
  await deleteKv(ELICITATION_NAMESPACE, sessionId);
}

/** Every task the session map ties to a session: the one it ran for and its continuations. */
export function sessionTasks(sessionId: string): string[] {
  return [...taskSessionMap].filter(([, mapped]) => mapped === sessionId).map(([id]) => id);
}

// taskId → its session and every task in it once a continuation joined, so the session's
// tasks still close it together after a restart empties taskSessionMap.
const SESSION_MEMBERS_NAMESPACE = "integration:linear:session-members";

/** Every member's record lists the whole session; a task that left it loses its record. */
async function storeSessionMembers(sessionId: string, left: string[] = []): Promise<void> {
  const taskIds = sessionTasks(sessionId);
  const expiresAt = Date.now() + ELICITATION_TTL_MS;
  // One transaction: a crash never leaves a member listing the task that left, or the reverse.
  await getStorage().transaction(async () => {
    await upsertKvMany(
      taskIds.map((key) => ({
        namespace: SESSION_MEMBERS_NAMESPACE,
        key,
        value: { sessionId, taskIds },
        valueType: "json" as const,
        expiresAt,
      })),
    );
    await deleteKvMany(SESSION_MEMBERS_NAMESPACE, left);
  });
}

/** A task joins its session: the one it was created for, or as a continuation. */
export async function joinSession(taskId: string, sessionId: string): Promise<void> {
  taskSessionMap.set(taskId, sessionId);
  await storeSessionMembers(sessionId);
}

/**
 * A deferral's wake-up takes the deferred task's place in its session, next to any other
 * task still in it. Call after `sessionForTask(deferredId)` so those are known after a restart.
 */
export async function replaceSessionMember(
  deferredId: string,
  wakeId: string,
  sessionId: string,
): Promise<void> {
  taskSessionMap.delete(deferredId);
  taskSessionMap.set(wakeId, sessionId);
  await storeSessionMembers(sessionId, [deferredId]);
}

/** The task's session; after a restart, read from storage with every other task in it. */
export async function sessionForTask(taskId: string): Promise<string | undefined> {
  const mapped = taskSessionMap.get(taskId);
  if (mapped) return mapped;
  const value = (await getKv(SESSION_MEMBERS_NAMESPACE, taskId))?.value as
    | { sessionId?: unknown; taskIds?: unknown }
    | undefined;
  if (typeof value?.sessionId !== "string" || !Array.isArray(value.taskIds)) return undefined;
  for (const id of value.taskIds) {
    if (typeof id === "string" && !taskSessionMap.has(id)) taskSessionMap.set(id, value.sessionId);
  }
  return value.sessionId;
}

/** The session closed: its tasks leave the map and storage. */
export async function forgetSessionTasks(sessionId: string): Promise<void> {
  const members = sessionTasks(sessionId);
  for (const member of members) taskSessionMap.delete(member);
  await deleteKvMany(SESSION_MEMBERS_NAMESPACE, members);
}

/**
 * A task and its ancestors: the tasks whose open questions a session can still be waiting on
 * (an elicitation's follow-up task continues the task that asked).
 */
async function sessionTaskChain(taskId: string): Promise<string[]> {
  const chain: string[] = [];
  let id: string | null | undefined = taskId;
  while (id && chain.length < 20 && !chain.includes(id)) {
    chain.push(id);
    id = (await getTaskById(id))?.parentTaskId;
  }
  return chain;
}

/** Pending approval requests the session's tasks (and their ancestors) asked, oldest first. */
export async function pendingSessionRequests(sessionId: string) {
  const chains = await Promise.all(sessionTasks(sessionId).map(sessionTaskChain));
  return getPendingApprovalsForTasks([...new Set(chains.flat())]);
}

/** The elicitation body and option buttons for an approval request. */
function elicitationFor(request: ApprovalRequest): {
  body: string;
  options: { label: string; value: string }[];
} {
  const questions = request.questions as ApprovalQuestionLike[];
  const question = inlineApprovalQuestion(questions);
  const url = `${getAppUrl()}/approval-requests/${request.id}`;
  const asked = questions.map((q) => q.label).filter(Boolean);
  const body = [
    request.title || "Input needed",
    ...(asked.length > 1 || asked[0] !== request.title ? asked.map((label) => `- ${label}`) : []),
    "",
    question ? `Reply here, or answer on the dashboard: ${url}` : `Answer on the dashboard: ${url}`,
  ].join("\n");
  // Buttons only for choices that need no typed text; text answers come as a reply.
  const options = question
    ? inlineApprovalChoices(question)
        .filter((c) => c.needsText !== "required")
        .map((c) => ({ label: c.label, value: c.label }))
    : [];
  return { body, options };
}

// sessionId → the tail of its elicitation posts, so two callers never ask one question twice.
const elicitationPosts = new Map<string, Promise<void>>();

/**
 * Ask the session's oldest pending question, one at a time: a reply always answers the
 * question on screen. No-op when nothing is pending or that question is already shown.
 */
export function postNextElicitation(sessionId: string): Promise<void> {
  const run = (elicitationPosts.get(sessionId) ?? Promise.resolve())
    .catch(() => {})
    .then(() => postNextElicitationNow(sessionId));
  elicitationPosts.set(sessionId, run);
  run
    .finally(() => {
      if (elicitationPosts.get(sessionId) === run) elicitationPosts.delete(sessionId);
    })
    .catch(() => {});
  return run;
}

async function postNextElicitationNow(sessionId: string): Promise<void> {
  const [next] = await pendingSessionRequests(sessionId);
  if (!next || shownElicitations.get(sessionId) === next.id) return;
  if ((await readShownElicitation(sessionId))?.requestId === next.id) {
    shownElicitations.set(sessionId, next.id);
    return;
  }
  const request = await getApprovalRequestById(next.id);
  if (!request) return;
  const { body, options } = elicitationFor(request);
  // Recorded only once Linear confirms the post: a reply to a refused post is a prompt, and a
  // crash mid-post leaves no record.
  const posted = await postAgentSessionElicitation(sessionId, body, options).catch(() => false);
  if (!posted) return;
  const shown: ShownElicitation = { requestId: next.id, taskIds: sessionTasks(sessionId) };
  await upsertKv({
    namespace: ELICITATION_NAMESPACE,
    key: sessionId,
    value: shown,
    valueType: "json",
    expiresAt: Date.now() + ELICITATION_TTL_MS,
  });
  shownElicitations.set(sessionId, next.id);
}

// Status mapping: Linear state names → swarm task statuses
const LINEAR_STATUS_MAP: Record<string, string> = {
  Backlog: "skip",
  Todo: "unassigned",
  "In Progress": "in_progress",
  Done: "completed",
  Canceled: "cancelled",
  Cancelled: "cancelled",
};

export function mapLinearStatusToSwarm(linearStateName: string): string | null {
  return LINEAR_STATUS_MAP[linearStateName] ?? null;
}

/**
 * Try to read state.type and label names directly from the webhook payload.
 *
 * Returns null if neither field is present so the caller can fetch via
 * GraphQL. As of the Linear AgentSessionEvent webhook schema (April 2026),
 * `agentSession.issue` only includes `id`, `identifier`, `title`, `url`,
 * `description`, `team`, and `teamId` — but we still try inline extraction
 * to keep tests hermetic and to be forward-compatible if Linear ever extends
 * the payload.
 */
function extractInlineGateInput(issue: Record<string, unknown>): LinearGateInput | null {
  const stateRaw = issue.state as Record<string, unknown> | undefined;
  const stateType =
    stateRaw && typeof stateRaw.type === "string" ? (stateRaw.type as string) : null;

  const labelsRaw = issue.labels;
  let labelNames: string[] | null = null;
  if (Array.isArray(labelsRaw)) {
    labelNames = labelsRaw
      .map((l) =>
        l && typeof l === "object" ? String((l as Record<string, unknown>).name ?? "") : "",
      )
      .filter((n) => n.length > 0);
  } else if (
    labelsRaw &&
    typeof labelsRaw === "object" &&
    Array.isArray((labelsRaw as { nodes?: unknown }).nodes)
  ) {
    labelNames = ((labelsRaw as { nodes: unknown[] }).nodes ?? [])
      .map((l) =>
        l && typeof l === "object" ? String((l as Record<string, unknown>).name ?? "") : "",
      )
      .filter((n) => n.length > 0);
  }

  if (stateType === null && labelNames === null) return null;
  return { stateType, labelNames: labelNames ?? [] };
}

const ISSUE_GATE_QUERY = `
  query AgentSwarmIssueGate($id: String!) {
    issue(id: $id) {
      state { type }
      labels { nodes { name } }
    }
  }
`;

/**
 * Fetch the workflow-state type and label names for an issue via GraphQL.
 * Used as a fallback when the AgentSessionEvent payload doesn't include them
 * inline (today, it never does).
 *
 * Exported for testing — not part of the public API.
 */
export async function _fetchIssueGatingInfo(issueId: string): Promise<LinearGateInput> {
  await ensureToken("linear");
  const tokens = await getOAuthTokens("linear");
  if (!tokens) {
    console.log(
      `[Linear Sync] No OAuth tokens; cannot fetch issue ${issueId} gating info — defaulting to allow.`,
    );
    return { stateType: null, labelNames: [] };
  }
  const res = await fetchLinear(linearApiUrl("/graphql"), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${tokens.accessToken}`,
    },
    body: JSON.stringify({ query: ISSUE_GATE_QUERY, variables: { id: issueId } }),
  });
  if (!res.ok) {
    console.error(
      `[Linear Sync] Failed to fetch issue ${issueId} gating info: ${res.status} ${res.statusText}`,
    );
    return { stateType: null, labelNames: [] };
  }
  const json = (await res.json()) as {
    data?: {
      issue?: {
        state?: { type?: string };
        labels?: { nodes?: Array<{ name?: string }> };
      };
    };
    errors?: unknown[];
  };
  if (json.errors) {
    console.error("[Linear Sync] GraphQL errors fetching issue gating info:", json.errors);
    return { stateType: null, labelNames: [] };
  }
  const stateType = json.data?.issue?.state?.type ?? null;
  const labelNames = (json.data?.issue?.labels?.nodes ?? [])
    .map((n) => n?.name ?? "")
    .filter((n) => n.length > 0);
  return { stateType, labelNames };
}

/**
 * Find the lead agent to receive Linear tasks.
 * Returns null if no lead is available (task will go to pool).
 */
async function findLeadAgent() {
  const agents = await getAllAgents();
  const onlineLead = agents.find((a) => a.isLead && a.status !== "offline");
  if (onlineLead) return onlineLead;
  return agents.find((a) => a.isLead) ?? null;
}

// ─── Identity resolution (Q21.A / Q21.C / Q17.B) ──────────────────────────
//
// Linear app config is currently agent-session-events-only — only
// AgentSessionEvent.created/prompted arrive. If subscriptions widen to
// Issue/Comment events later, handle system-actor case (per Q21.B / Q22).
// Identity primitives in src/be/users.ts are event-type-agnostic; only the
// extraction shape changes.

const UNMAPPED_NAMESPACE = "integration:unmapped:linear";
const UNMAPPED_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const LINEAR_WEBHOOK_ACTOR = { kind: "system", id: "webhook:linear" } as const;

/** kv namespace for the Linear bot's appUserId (Q21.C). Keyed by workspace ID. */
const APP_USER_ID_NAMESPACE = "integration:linear:bot-app-user-id";

/**
 * Read the bot's persisted appUserId for the given workspace (or the default
 * slot). Returns null when not yet captured (early OAuth installs).
 */
async function getStoredAppUserId(workspaceId: string | null): Promise<string | null> {
  const key = workspaceId && workspaceId !== "" ? workspaceId : "default";
  const entry = await getKv(APP_USER_ID_NAMESPACE, key);
  if (!entry) return null;
  return typeof entry.value === "string" ? entry.value : null;
}

/**
 * Cascade per Q17.B:
 *   1. `findUserByExternalId('linear', linearUserId)` (fast path).
 *   2. On miss + email present → `findOrCreateUserByEmail(email, {name})` then
 *      `linkIdentity(...)`.
 *   3. Else record unmapped kv entries for operator triage.
 *
 * Q21.C bot-self-link guard: if `linearUserId === storedAppUserId` (the swarm
 * hearing itself), short-circuit — no users row, no unmapped entry.
 *
 * Returns `undefined` when no mapping could be established — callers pass
 * that straight to `requestedByUserId`.
 */
async function resolveLinearActor(
  linearUserId: string,
  email: string,
  name: string,
  workspaceId: string | null,
  sampleEventType: string,
  sampleContext: string | null,
): Promise<string | undefined> {
  if (!linearUserId) {
    // No identifier — nothing to map. We don't even know what to track as
    // unmapped, so just return undefined.
    return undefined;
  }

  // Q21.C bot-self-link guard.
  const storedAppUserId = await getStoredAppUserId(workspaceId);
  if (storedAppUserId && linearUserId === storedAppUserId) {
    return undefined;
  }
  if (!storedAppUserId) {
    // Non-fatal: log once per call. Real guard re-engages after the next
    // OAuth refresh or admin capture step persists the appUserId.
    console.warn("[linear] appUserId not yet stored; bot-self-link guard disabled");
  }

  const existing = await findUserByExternalId("linear", linearUserId);
  if (existing) return existing.id;

  const trimmedEmail = typeof email === "string" ? email.trim() : "";
  if (trimmedEmail !== "") {
    const { user: linked } = await findOrCreateUserByEmail(
      trimmedEmail,
      { name: name?.trim() || undefined },
      LINEAR_WEBHOOK_ACTOR,
    );
    await linkIdentity(linked.id, "linear", linearUserId, LINEAR_WEBHOOK_ACTOR);
    return linked.id;
  }

  // No mapping + no inline email → unmapped tracker (Q14/Q17.D), unless an operator dismissed it.
  if (await isUnmappedIdentityDismissed("linear", linearUserId)) return undefined;
  await upsertKv({
    namespace: UNMAPPED_NAMESPACE,
    key: `${linearUserId}:meta`,
    value: {
      lastSeenAt: new Date().toISOString(),
      sampleEventType,
      sampleContext: sampleContext ? sampleContext.slice(0, 100) : null,
    },
    valueType: "json",
    expiresAt: Date.now() + UNMAPPED_TTL_MS,
  });
  await incrKv(UNMAPPED_NAMESPACE, `${linearUserId}:count`, 1);
  return undefined;
}

const REQUEST_SECTION_LABEL = "Request (comment that opened this session)";
const REQUEST_THREAD_LABEL = "Request (comment thread that opened this session)";
const PRIMARY_DIRECTIVE_THREAD_RE =
  /<primary-directive-thread\b[^>]*>([\s\S]*?)<\/primary-directive-thread>/;

/**
 * Build the "Request" section from the comment that opened an AgentSession.
 *
 * Linear's `created` event carries `agentSession.comment`, the ROOT comment of
 * the thread the session is attached to. For a top-level @mention that root is
 * the triggering comment. For a mention in a reply (`previousComments` is
 * non-empty) the trigger is a later reply, so we use the thread block of the
 * top-level `promptContext` string instead, falling back to the root comment.
 * `creator` is the human who opened the session, i.e. the mention author.
 * Returns "" for assignment/delegation-triggered sessions, which carry no comment.
 */
export function buildSessionRequestSection(
  event: Record<string, unknown>,
  authorName: string,
): string {
  const session = event.agentSession as Record<string, unknown> | undefined;
  const comment = session?.comment as { body?: unknown } | null | undefined;
  const rootBody = typeof comment?.body === "string" ? comment.body.trim() : "";
  if (!rootBody) return "";

  const from = authorName ? ` from ${authorName}` : "";
  const isReplyMention = Array.isArray(event.previousComments) && event.previousComments.length > 0;
  if (isReplyMention && typeof event.promptContext === "string") {
    const thread = event.promptContext.match(PRIMARY_DIRECTIVE_THREAD_RE)?.[1]?.trim();
    if (thread) return `\n${REQUEST_THREAD_LABEL}${from}:\n${thread}\n`;
  }
  const label = isReplyMention ? REQUEST_THREAD_LABEL : REQUEST_SECTION_LABEL;
  return `\n${label}${from}:\n${rootBody}\n`;
}

/**
 * Create the task for a Linear ingress. With a finished `parentTaskId` it is a follow-up:
 * the dedup check and the INSERT share one transaction, so parallel prompts or sessions on
 * one issue create one task and the others get the existing work back.
 */
async function createLinearIngressTask(
  text: string,
  options: CreateTaskOptions & { contextKey: string },
  parentTaskId: string | undefined,
): Promise<{ task: AgentTask } | { existing: ExistingTrackerContextWork }> {
  if (!parentTaskId) {
    return { task: await createTaskWithSiblingAwareness(text, options, { origin: "webhook" }) };
  }
  const prepared = await prepareTaskWithSiblingAwareness(
    text,
    { ...options, parentTaskId },
    { origin: "webhook" },
  );
  return createTrackerContextFollowUpTask(prepared.description, {
    ...prepared.options,
    contextKey: options.contextKey,
    parentTaskId,
  });
}

/**
 * The workspace and team agent guidance Linear sends on AgentSessionEvent webhooks
 * (`guidance: [{ body, origin: { type, team? } }]`), as a task-prompt section. Linear's
 * rule is that team guidance wins over workspace guidance, so workspace rules come first
 * and the section says so. Returns "" when the event carries none.
 */
export function buildGuidanceSection(event: Record<string, unknown>): string {
  const rules = (Array.isArray(event.guidance) ? event.guidance : []).flatMap((raw) => {
    const rule = raw as { body?: unknown; origin?: { type?: unknown; team?: unknown } } | null;
    const body = typeof rule?.body === "string" ? rule.body.trim() : "";
    if (!body) return [];
    const team = rule?.origin?.team as { name?: unknown; key?: unknown } | undefined;
    const isTeam = Boolean(team) || /team/i.test(String(rule?.origin?.type ?? ""));
    const teamName = String(team?.name ?? team?.key ?? "").trim();
    const label = isTeam
      ? `Team guidance${teamName ? ` (${teamName})` : ""}`
      : "Workspace guidance";
    return [{ isTeam, text: `${label}:\n${body}` }];
  });
  if (rules.length === 0) return "";
  const ordered = [...rules.filter((r) => !r.isTeam), ...rules.filter((r) => r.isTeam)];
  return `\n\nLinear agent guidance (set by the Linear workspace admins; team guidance overrides workspace guidance where they conflict):\n${ordered.map((r) => r.text).join("\n\n")}\n`;
}

/**
 * A customized (DB-overridden) `linear.issue.assigned` / `.reassigned` body
 * written before `{{request_section}}` existed would silently drop the
 * comment. When the resolved text lacks the section, insert it right after
 * the header so the human's request always reaches the task.
 */
export function ensureRequestSection(text: string, requestSection: string): string {
  if (!requestSection || text.includes(requestSection.trim())) return text;
  const block = requestSection.trim();
  const headerEnd = text.indexOf("\n\n");
  if (headerEnd === -1) return `${text}\n\n${block}\n`;
  return `${text.slice(0, headerEnd)}\n\n${block}${text.slice(headerEnd)}`;
}

/**
 * Handle AgentSession events from Linear.
 * These are fired when an issue is assigned to the Linear agent integration,
 * triggering a new swarm task.
 */
export async function handleAgentSessionEvent(event: Record<string, unknown>): Promise<void> {
  // Linear sends AgentSessionEvent with agentSession.issue (not data.issue)
  const agentSession = event.agentSession as Record<string, unknown> | undefined;
  const data = agentSession ?? (event.data as Record<string, unknown> | undefined);
  if (!data) {
    console.log("[Linear Sync] AgentSession event has no agentSession/data, skipping");
    return;
  }

  const issue = data.issue as Record<string, unknown> | undefined;
  if (!issue) {
    console.log("[Linear Sync] AgentSession event has no issue data, skipping");
    return;
  }

  const issueId = String(issue.id ?? "");
  const issueIdentifier = String(issue.identifier ?? "");
  const issueTitle = String(issue.title ?? "");
  const issueUrl = String(issue.url ?? "");
  const issueDescription = issue.description ? String(issue.description) : "";
  const sessionUrl = agentSession ? String(agentSession.url ?? "") : "";

  if (!issueId) {
    console.log("[Linear Sync] AgentSession event has no issue ID, skipping");
    return;
  }

  // Extract actor identity from Linear webhook payload (Q21.A bug fix).
  // The old code read a top-level `actor` field that does NOT exist in
  // AgentSessionEvent payloads. The human is at agentSession.creator for
  // the `created` action and agentActivity.user for `prompted`.
  const session = event.agentSession as Record<string, unknown> | undefined;
  const creator = session?.creator as Record<string, unknown> | undefined;
  const linearUserId = creator ? String(creator.id ?? "") : "";
  const actorEmail = creator ? String(creator.email ?? "") : "";
  const actorName = creator ? String(creator.name ?? "") : "";
  const workspaceId = (event.organizationId ?? event.workspaceId) as string | undefined;
  const sampleContext =
    (session?.comment as { body?: string } | undefined)?.body ?? issueTitle ?? null;
  const requestedByUserId = await resolveLinearActor(
    linearUserId,
    actorEmail,
    actorName,
    workspaceId ?? null,
    "AgentSessionEvent.created",
    sampleContext,
  );

  // Check if we already track this issue
  const existing = await getTrackerSyncByExternalId("linear", "task", issueId);
  const sessionId = agentSession ? String(agentSession.id ?? "") : "";

  if (existing) {
    const existingTask = await getTaskById(existing.swarmId);

    // If the task is still active, post a user-visible response on the new
    // session explaining that a sibling is already in flight and the new
    // session can be closed. Do NOT create a duplicate swarm task. If the user
    // wants to force a fresh run, they can re-assign the issue after the
    // current task finishes.
    if (existingTask && !isTerminalTaskStatus(existingTask.status)) {
      console.log(
        `[Linear Sync] Issue ${issueIdentifier} already tracked as active task ${existing.swarmId} (status: ${existingTask.status}), skipping duplicate`,
      );
      if (sessionId) {
        taskSessionMap.set(existingTask.id, sessionId);
        const refuseMsg = [
          `This issue is already being worked on — task \`${existing.swarmId}\` is currently \`${existingTask.status}\`.`,
          "",
          "To avoid duplicating work, I'm not starting a new session for this re-assignment. Progress on the active task will continue to be posted here.",
          "",
          "If you want to force a fresh run, wait for the current task to finish (or cancel it) and re-assign the issue.",
        ].join("\n");
        postAgentSessionResponse(sessionId, refuseMsg).catch((err) => {
          console.error("[Linear Sync] Failed to post hard-refuse response:", err);
        });
      }
      return;
    }

    // Task is done/failed/cancelled — create a follow-up task below
    console.log(
      `[Linear Sync] Issue ${issueIdentifier} was tracked as ${existingTask?.status ?? "unknown"} task ${existing.swarmId}, creating follow-up`,
    );
  }

  // State gate: only trigger task creation when the issue is in an allowed
  // workflow state (Todo / In Progress / etc). States outside the allowlist
  // (Backlog, Triage by default) are skipped unless the swarm-ready label
  // override is attached. Both the allowlist and the override label name are
  // configurable via LINEAR_ALLOWED_STATES and LINEAR_SWARM_READY_LABEL.
  const gateConfig = getLinearGateConfig();
  const inlineGate = extractInlineGateInput(issue);
  const gateInput = inlineGate ?? (await _fetchIssueGatingInfo(issueId));
  const decision = shouldCreateTaskFromLinearEvent(gateInput, gateConfig);
  if (!decision.create) {
    console.log(
      `[Linear Sync] Issue ${issueIdentifier} skipped — workflow state "${decision.reason}" is gated (labels: [${gateInput.labelNames.join(", ")}])`,
    );
    if (sessionId) {
      const skipMsg = buildSkipMessage(decision.reason, gateConfig.swarmReadyLabel);
      // Use response so the AgentSession auto-completes — leaves a visible
      // comment on the issue without orphaning the session in pending state.
      endAgentSession(sessionId, skipMsg, "response").catch((err) => {
        console.error("[Linear Sync] Failed to post skip response on AgentSession:", err);
      });
    }
    return;
  }

  const lead = await findLeadAgent();

  const sessionSection = sessionUrl ? `\nSession: ${sessionUrl}` : "";
  const requestSection = buildSessionRequestSection(event, actorName);
  const descriptionSection = issueDescription ? `\nDescription:\n${issueDescription}\n` : "";
  const templateName = existing ? "linear.issue.reassigned" : "linear.issue.assigned";
  const templateResult = await resolveTemplate(templateName, {
    issue_identifier: issueIdentifier,
    issue_title: issueTitle,
    issue_url: issueUrl,
    session_section: sessionSection,
    request_section: requestSection,
    description_section: descriptionSection,
  });

  if (templateResult.skipped) {
    return;
  }
  const taskText =
    ensureRequestSection(templateResult.text, requestSection) + buildGuidanceSection(event);

  // A session opened on an issue whose task is done continues that task: the earlier task
  // is the parent, and its own PR does not count as duplicate work. Live work still does,
  // the parent's descendants included.
  const parentTaskId = existing ? (await getTaskById(existing.swarmId))?.id : undefined;
  const contextKey = linearContextKey({ issueIdentifier });
  const refuseDuplicate = async (existingContextWork: ExistingTrackerContextWork) => {
    console.log(
      `[Linear Sync] Issue ${issueIdentifier} skipped — contextKey ${contextKey} already has ${existingContextWork.reason} task ${existingContextWork.task.id}`,
    );
    if (!existing) {
      await createTrackerSync({
        provider: "linear",
        entityType: "task",
        providerEntityType: "Issue",
        swarmId: existingContextWork.task.id,
        externalId: issueId,
        externalIdentifier: issueIdentifier,
        externalUrl: issueUrl,
        lastSyncOrigin: "external",
        syncDirection: "inbound",
      });
    }
    if (sessionId) {
      taskSessionMap.set(existingContextWork.task.id, sessionId);
      const refuseMsg = [
        `This issue already has existing Agent Swarm work — task \`${existingContextWork.task.id}\` (${existingContextWork.reason}).`,
        "",
        "To avoid duplicating work, I'm not starting a second task for this re-assignment.",
      ].join("\n");
      postAgentSessionResponse(sessionId, refuseMsg).catch((err) => {
        console.error("[Linear Sync] Failed to post contextKey dedup response:", err);
      });
    }
  };
  const existingContextWork = await findExistingLinearTrackerContextWork(
    contextKey,
    undefined,
    parentTaskId,
  );
  if (existingContextWork) {
    await refuseDuplicate(existingContextWork);
    return;
  }

  const created = await createLinearIngressTask(
    taskText,
    {
      agentId: lead?.id ?? "",
      routingReason: lead ? "skill" : undefined,
      routingSource: lead ? "engine_default" : undefined,
      source: "linear",
      taskType: "linear-issue",
      requestedByUserId,
      contextKey,
    },
    parentTaskId,
  );
  if ("existing" in created) {
    // A parallel delivery for this issue won the insert.
    await refuseDuplicate(created.existing);
    return;
  }
  const { task } = created;

  // Delete old tracker_sync before creating new one (UNIQUE constraint)
  if (existing) {
    await deleteTrackerSync(existing.id);
  }

  await createTrackerSync({
    provider: "linear",
    entityType: "task",
    providerEntityType: "Issue",
    swarmId: task.id,
    externalId: issueId,
    externalIdentifier: issueIdentifier,
    externalUrl: issueUrl,
    lastSyncOrigin: "external",
    syncDirection: "inbound",
  });

  // Track the AgentSession so outbound sync can post activities to it
  if (sessionId) {
    // Stored too, so a question the task asks after a restart still reaches its session.
    await joinSession(task.id, sessionId).catch((err) => {
      console.error(`[Linear Sync] Failed to store task ${task.id}'s AgentSession:`, err);
    });

    // Acknowledge the AgentSession (pending → active)
    const ackMsg = existing
      ? `Follow-up task created (${task.id}). Previous task was ${existing.swarmId}. Processing...`
      : `Task received by Agent Swarm (${task.id}). Processing...`;
    acknowledgeAgentSession(sessionId, ackMsg).catch((err) => {
      console.error("[Linear Sync] Failed to acknowledge AgentSession:", err);
    });

    // Set externalUrls so users can click through to the swarm dashboard
    const dashboardUrl = process.env.SWARM_DASHBOARD_URL || process.env.APP_URL;
    if (dashboardUrl) {
      updateAgentSessionExternalUrls(sessionId, [
        { label: "View in Agent Swarm", url: `${dashboardUrl}/tasks/${task.id}` },
      ]).catch((err) => {
        console.error("[Linear Sync] Failed to set externalUrls on AgentSession:", err);
      });
    }
  }

  const action = existing ? "follow-up" : "new";
  console.log(
    `[Linear Sync] Created ${action} task ${task.id} for ${issueIdentifier} -> ${lead?.name ?? "unassigned"}`,
  );
}

/**
 * Handle Issue update events from Linear webhooks.
 * Updates swarm task status when a tracked Linear issue changes state.
 */
export async function handleIssueUpdate(
  event: Record<string, unknown>,
  deliveryId?: string,
): Promise<void> {
  const data = event.data as Record<string, unknown> | undefined;
  if (!data) return;

  const issueId = String(data.id ?? "");
  if (!issueId) return;

  const sync = await getTrackerSyncByExternalId("linear", "task", issueId);
  if (!sync) {
    // We don't track this issue — ignore
    return;
  }

  // Check if the status (state) changed
  const updatedFrom = event.updatedFrom as Record<string, unknown> | undefined;
  if (!updatedFrom) return;

  const state = data.state as Record<string, unknown> | undefined;
  if (!state) return;

  const stateName = String(state.name ?? "");
  const swarmStatus = mapLinearStatusToSwarm(stateName);

  if (!swarmStatus) {
    console.log(
      `[Linear Sync] Unknown Linear status "${stateName}" for issue ${issueId}, skipping`,
    );
    return;
  }

  // Update tracker_sync metadata
  await updateTrackerSync(sync.id, {
    lastSyncOrigin: "external",
    lastSyncedAt: new Date().toISOString(),
    lastDeliveryId: deliveryId ?? null,
  });

  // Map status to swarm actions
  if (swarmStatus === "cancelled") {
    const task = await getTaskById(sync.swarmId);
    if (task && !isTerminalTaskStatus(task.status)) {
      await cancelTask(sync.swarmId, `Linear issue cancelled`, { statusKind: "external" });
      console.log(
        `[Linear Sync] Cancelled task ${sync.swarmId} (Linear issue ${data.identifier ?? issueId} cancelled)`,
      );
    }
    return;
  }

  if (swarmStatus === "completed") {
    // We don't auto-complete tasks from Linear — the agent decides when work is done
    console.log(
      `[Linear Sync] Linear issue ${data.identifier ?? issueId} marked Done — not auto-completing task ${sync.swarmId}`,
    );
    return;
  }

  // For skip / unassigned / in_progress — log but don't force status changes
  console.log(
    `[Linear Sync] Issue ${data.identifier ?? issueId} status → ${stateName} (mapped: ${swarmStatus})`,
  );
}

/**
 * Handle Issue delete events from Linear webhooks.
 * Cancels the swarm task if the tracked Linear issue is removed.
 */
export async function handleIssueDelete(event: Record<string, unknown>): Promise<void> {
  const data = event.data as Record<string, unknown> | undefined;
  if (!data) return;

  const issueId = String(data.id ?? "");
  if (!issueId) return;

  const sync = await getTrackerSyncByExternalId("linear", "task", issueId);
  if (!sync) return;

  const task = await getTaskById(sync.swarmId);
  if (task && !isTerminalTaskStatus(task.status)) {
    await cancelTask(sync.swarmId, "Linear issue deleted", { statusKind: "external" });
    console.log(`[Linear Sync] Cancelled task ${sync.swarmId} (Linear issue ${issueId} deleted)`);
  }
}

const YES_REPLY = /^(y|yes|approve|approved|ok|lgtm)[.!]?$/i;
const NO_REPLY = /^(n|no|deny|denied|reject|rejected)[.!]?$/i;

/**
 * Map a Linear reply (a picked elicitation option or free text) to the chat-button choice
 * of an inline approval question. Null when the reply is not an answer to it.
 */
export function linearReplyChoice(
  question: InlineApprovalQuestion,
  reply: string,
): { choice: string; text?: string } | null {
  const text = reply.trim();
  if (question.type === "text") return { choice: "t", text };
  // inlineApprovalQuestion keeps a multi-select only with allowOther: the text is the answer.
  if (question.type === "multi-select") return { choice: "m", text };
  const lower = text.toLowerCase();
  const button = inlineApprovalChoices(question).find(
    (c) => c.needsText !== "required" && c.label.toLowerCase() === lower,
  );
  if (button) return { choice: button.choice };
  if (question.type === "single-select") {
    const index = question.options.findIndex(
      (o) => o.value.toLowerCase() === lower || o.label.toLowerCase() === lower,
    );
    if (index >= 0) return { choice: String(index) };
    return question.allowOther ? { choice: "o", text } : null;
  }
  if (YES_REPLY.test(text)) return { choice: "y" };
  if (NO_REPLY.test(text)) return { choice: "n" };
  return null;
}

/**
 * Answer a pending approval request with a Linear reply, as the Linear user who sent it.
 * Same checks as a chat button: the user must map to a swarm user who may answer.
 * Returns the note to show in the session, or null when the request is no longer pending.
 */
async function answerElicitation(
  requestId: string,
  linearUserId: string,
  reply: string,
): Promise<{ note: string; resolved: boolean } | null> {
  const request = await getApprovalRequestById(requestId);
  if (!request || request.status !== "pending") return null;
  const dashboard = `Answer it on the dashboard: ${getAppUrl()}/approval-requests/${requestId}`;
  const question = inlineApprovalQuestion(request.questions as ApprovalQuestionLike[]);
  const pick = question && linearReplyChoice(question, reply);
  const refused = (note: string) => ({ note, resolved: false });
  if (!pick)
    return refused(`I could not read that as an answer to "${request.title}". ${dashboard}`);
  if (!linearUserId) return refused(`I could not tell who sent that answer. ${dashboard}`);
  const outcome = await answerApprovalFromChat({
    requestId,
    ...pick,
    identity: { kind: "linear", externalId: linearUserId },
  });
  if (outcome.kind === "resolved") {
    return { note: "Answer recorded. The agent continues with it.", resolved: true };
  }
  return refused(outcome.message);
}

const PROMPT_NAMESPACE = "integration:linear:prompt";
const PROMPT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** False when this prompt activity was handled before. A prompt with no id always runs. */
async function firstPromptDelivery(activityId: string): Promise<boolean> {
  if (!activityId) return true;
  // incrKv is atomic: only the first delivery reads 1. The upsert then adds the expiry.
  if ((await incrKv(PROMPT_NAMESPACE, activityId, 1)).value !== 1) return false;
  await upsertKv({
    namespace: PROMPT_NAMESPACE,
    key: activityId,
    value: 1,
    valueType: "integer",
    expiresAt: Date.now() + PROMPT_TTL_MS,
  });
  return true;
}

/**
 * Handle "prompted" AgentSession events — user sent a follow-up message
 * in the Linear agent chat UI.
 */
export async function handleAgentSessionPrompted(event: Record<string, unknown>): Promise<void> {
  const agentSession = event.agentSession as Record<string, unknown> | undefined;
  if (!agentSession) {
    console.log("[Linear Sync] Prompted event has no agentSession, skipping");
    return;
  }

  const sessionId = String(agentSession.id ?? "");
  const issue = agentSession.issue as Record<string, unknown> | undefined;

  // User message is in event.agentActivity.content.body (not agentSession.comment.body);
  // Linear's docs name `agentActivity.body`, so read that too.
  const agentActivity = event.agentActivity as Record<string, unknown> | undefined;
  const activityContent = agentActivity?.content as Record<string, unknown> | undefined;
  const userMessage = String(activityContent?.body ?? agentActivity?.body ?? "");
  const activitySignal = agentActivity ? String(agentActivity.signal ?? "") : "";

  if (!issue) {
    console.log("[Linear Sync] Prompted event has no issue data, skipping");
    return;
  }

  const issueId = String(issue.id ?? "");
  const issueIdentifier = String(issue.identifier ?? "");
  const issueTitle = String(issue.title ?? "");
  const issueUrl = String(issue.url ?? "");

  // Handle stop signal — cancel the active task
  if (activitySignal === "stop") {
    const existing = await getTrackerSyncByExternalId("linear", "task", issueId);
    if (existing) {
      const existingTask = await getTaskById(existing.swarmId);
      if (existingTask && !isTerminalTaskStatus(existingTask.status)) {
        await cancelTask(existing.swarmId, "Stopped by user from Linear", {
          statusKind: "user",
        });
        console.log(`[Linear Sync] Cancelled task ${existing.swarmId} (stop signal from Linear)`);
      }
    }
    if (sessionId) {
      endAgentSession(sessionId, "Task cancelled by user.", "response").catch((err) => {
        console.error("[Linear Sync] Failed to end session on stop:", err);
      });
    }
    return;
  }

  if (!issueId || !userMessage) {
    console.log("[Linear Sync] Prompted event missing issue ID or message, skipping");
    return;
  }

  // Extract actor identity from Linear webhook payload (Q21.A bug fix).
  // For `prompted` action, the human is at `event.agentActivity.user`.
  const activity = event.agentActivity as Record<string, unknown> | undefined;
  const promptUser = activity?.user as Record<string, unknown> | undefined;
  const promptedActorLinearId = promptUser ? String(promptUser.id ?? "") : "";
  const promptedActorEmail = promptUser ? String(promptUser.email ?? "") : "";
  const promptedActorName = promptUser ? String(promptUser.name ?? "") : "";
  const promptedWorkspaceId = (event.organizationId ?? event.workspaceId) as string | undefined;
  const promptedSampleContext =
    (activity?.content as { body?: string } | undefined)?.body ?? userMessage ?? null;
  const promptedRequestedByUserId = await resolveLinearActor(
    promptedActorLinearId,
    promptedActorEmail,
    promptedActorName,
    promptedWorkspaceId ?? null,
    "AgentSessionEvent.prompted",
    promptedSampleContext,
  );

  // Look up existing tracker_sync for this issue
  const existing = await getTrackerSyncByExternalId("linear", "task", issueId);

  // Linear can deliver one prompt twice (a retry after a restart). Once is enough: a repeat
  // would answer the question shown since.
  if (!(await firstPromptDelivery(String(agentActivity?.id ?? "")))) {
    console.log(`[Linear Sync] Prompt ${String(agentActivity?.id)} already handled, skipping`);
    return;
  }

  // A reply answers the question this session shows, read from the database so it holds after
  // a restart. A prompt in another session on the issue is a prompt. The approval's
  // follow-up task then continues this session (see linear/outbound.ts).
  // A question post still in flight settles first: the reply answers it only if Linear shows it.
  await elicitationPosts.get(sessionId)?.catch(() => {});
  const shown = sessionId ? await readShownElicitation(sessionId) : null;
  if (shown) {
    // After a restart the session map is empty: put back the tasks the session had.
    for (const taskId of shown.taskIds) {
      if (!taskSessionMap.has(taskId)) taskSessionMap.set(taskId, sessionId);
    }
    const reply = await answerElicitation(shown.requestId, promptedActorLinearId, userMessage);
    if (reply !== null) {
      const [next] = await pendingSessionRequests(sessionId);
      // A next question replaces the note: its elicitation keeps the session awaiting input.
      if (!reply.resolved || !next) {
        await postAgentSessionThought(sessionId, reply.note).catch((err) => {
          console.error("[Linear Sync] Failed to post elicitation answer thought:", err);
        });
      }
      await postNextElicitation(sessionId).catch((err) => {
        console.error("[Linear Sync] Failed to post the next elicitation:", err);
      });
      return;
    }
    // Answered or closed elsewhere meanwhile: treat the message as a normal prompt.
  }

  if (existing) {
    const existingTask = await getTaskById(existing.swarmId);

    // If the task is still in progress, acknowledge but don't create a new one
    if (existingTask && !isTerminalTaskStatus(existingTask.status)) {
      console.log(`[Linear Sync] Prompted on in-progress task ${existing.swarmId}, acknowledging`);
      if (sessionId) {
        postAgentSessionThought(
          sessionId,
          "Message received, but the agent is currently working on this task. Your message will be considered when possible.",
        ).catch((err) => {
          console.error("[Linear Sync] Failed to post thought for prompted event:", err);
        });
      }
      return;
    }
  }

  // Task is completed/failed/cancelled or doesn't exist — create a new follow-up task.
  // This is also where a mention on an issue whose latest session is complete lands:
  // Linear routes it to that session as a `prompted` event.
  const lead = await findLeadAgent();

  const followupResult = await resolveTemplate("linear.issue.followup", {
    issue_identifier: issueIdentifier,
    issue_title: issueTitle,
    issue_url: issueUrl,
    user_message: userMessage,
  });

  if (followupResult.skipped) {
    return;
  }

  // The finished task is the parent, and its own PR is not duplicate work. Any live task on
  // the issue (the parent's descendants included) or another lineage's PR refuses the message.
  const parentTaskId = existing ? (await getTaskById(existing.swarmId))?.id : undefined;
  const contextKey = linearContextKey({ issueIdentifier });
  const refuseDuplicate = async (existingContextWork: ExistingTrackerContextWork) => {
    console.log(
      `[Linear Sync] Prompted event for ${issueIdentifier} skipped — contextKey ${contextKey} already has ${existingContextWork.reason} task ${existingContextWork.task.id}`,
    );
    if (!existing) {
      await createTrackerSync({
        provider: "linear",
        entityType: "task",
        providerEntityType: "Issue",
        swarmId: existingContextWork.task.id,
        externalId: issueId,
        externalIdentifier: issueIdentifier,
        externalUrl: issueUrl,
        lastSyncOrigin: "external",
        syncDirection: "inbound",
      });
    }
    if (sessionId) {
      taskSessionMap.set(existingContextWork.task.id, sessionId);
      postAgentSessionThought(
        sessionId,
        "Message received, but this issue already has existing Agent Swarm work. I am not starting a duplicate task.",
      ).catch((err) => {
        console.error("[Linear Sync] Failed to post contextKey dedup thought:", err);
      });
    }
  };
  const existingContextWork = await findExistingLinearTrackerContextWork(
    contextKey,
    undefined,
    parentTaskId,
  );
  if (existingContextWork) {
    await refuseDuplicate(existingContextWork);
    return;
  }

  const created = await createLinearIngressTask(
    followupResult.text + buildGuidanceSection(event),
    {
      agentId: lead?.id ?? "",
      routingReason: lead ? "skill" : undefined,
      routingSource: lead ? "engine_default" : undefined,
      source: "linear",
      taskType: "linear-issue",
      requestedByUserId: promptedRequestedByUserId,
      contextKey,
    },
    parentTaskId,
  );
  if ("existing" in created) {
    // A parallel prompt on this issue won the insert.
    await refuseDuplicate(created.existing);
    return;
  }
  const { task } = created;

  // Repoint the existing tracker_sync to the new follow-up task (can't create a
  // duplicate due to UNIQUE(provider, entityType, externalId) constraint)
  if (existing) {
    await deleteTrackerSync(existing.id);
  }
  await createTrackerSync({
    provider: "linear",
    entityType: "task",
    providerEntityType: "Issue",
    swarmId: task.id,
    externalId: issueId,
    externalIdentifier: issueIdentifier,
    externalUrl: issueUrl,
    lastSyncOrigin: "external",
    syncDirection: "inbound",
  });

  // Track session and acknowledge
  if (sessionId) {
    // Stored too, so a question the task asks after a restart still reaches its session.
    await joinSession(task.id, sessionId).catch((err) => {
      console.error(`[Linear Sync] Failed to store task ${task.id}'s AgentSession:`, err);
    });
    acknowledgeAgentSession(
      sessionId,
      `Follow-up task created (${task.id}). Processing your message...`,
    ).catch((err) => {
      console.error("[Linear Sync] Failed to acknowledge prompted AgentSession:", err);
    });

    // Set externalUrls for the follow-up task
    const dashboardUrl = process.env.SWARM_DASHBOARD_URL || process.env.APP_URL;
    if (dashboardUrl) {
      updateAgentSessionExternalUrls(sessionId, [
        { label: "View in Agent Swarm", url: `${dashboardUrl}/tasks/${task.id}` },
      ]).catch((err) => {
        console.error("[Linear Sync] Failed to set externalUrls on prompted AgentSession:", err);
      });
    }
  }

  console.log(
    `[Linear Sync] Created follow-up task ${task.id} for ${issueIdentifier} (prompted) -> ${lead?.name ?? "unassigned"}`,
  );
}
