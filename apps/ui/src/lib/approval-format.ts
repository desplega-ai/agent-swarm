import type { ApprovalQuestion, ApprovalRequest } from "../api/types";
import { hasRequiredResponse } from "./approval-responses";
import { parseUTCDate } from "./utils";

/**
 * Human rendering for approval-request answers and state, so the page never
 * shows raw JSON (`{"approved":false}`) where a person expects a word.
 */

export type AnswerTone = "success" | "error" | "neutral" | "empty";

export interface FormattedAnswer {
  /** How to draw it: a decision word, option chips, free text, or nothing. */
  kind: "decision" | "choice" | "choices" | "text" | "empty" | "raw";
  tone: AnswerTone;
  /** One-line summary ("Rejected", "Staging", "Lint, Tests", the typed text). */
  text: string;
  /** Multi-select: one label per picked option. */
  items?: string[];
  /** A free-text note sent with a decision (`{ approved, comment }`). */
  note?: string;
}

const EMPTY: FormattedAnswer = { kind: "empty", tone: "empty", text: "No answer" };

function optionLabel(question: ApprovalQuestion, value: string): string {
  return question.options?.find((option) => option.value === value)?.label ?? value;
}

/** "23 Oct 2026, 18:40" in the viewer's local time zone, never UTC. */
export function formatLocalDateTime(value: string): string {
  return parseUTCDate(value).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
}

/**
 * A config answer: the stored result (`{ status, isSecret, ... }`) or a
 * pending dashboard answer (`{ action, value }`). A secret value is never
 * part of the output.
 */
function formatConfigAnswer(question: ApprovalQuestion, response: unknown): FormattedAnswer {
  if (typeof response !== "object" || Array.isArray(response) || response === null) {
    return { kind: "text", tone: "neutral", text: "Config answer" };
  }
  const answer = response as {
    status?: unknown;
    action?: unknown;
    isSecret?: unknown;
    updatedAt?: unknown;
    value?: unknown;
  };
  const isSecret = answer.isSecret === true || question.config?.isSecret !== false;
  const updated =
    typeof answer.updatedAt === "string"
      ? `, updated ${formatLocalDateTime(answer.updatedAt)}`
      : "";
  const status = answer.status ?? answer.action;
  if (status === "kept" || status === "keep") {
    return { kind: "text", tone: "neutral", text: `Kept${updated}` };
  }
  if (status === "skipped" || status === "skip") {
    return { kind: "text", tone: "empty", text: "Skipped" };
  }
  if (status === "set") {
    if (isSecret) {
      return {
        kind: "text",
        tone: "success",
        text: answer.status === "set" ? `Set (secret)${updated}` : "New value entered",
      };
    }
    const picked = typeof answer.value === "string" ? answer.value : "";
    const value =
      question.config?.options?.find((option) => option.value === picked)?.label ?? picked;
    return { kind: "text", tone: "success", text: value ? `Set: ${value}` : `Set${updated}` };
  }
  return { kind: "text", tone: "neutral", text: "Config answer" };
}

function raw(response: unknown): FormattedAnswer {
  let text: string;
  try {
    text = JSON.stringify(response) ?? String(response);
  } catch {
    text = String(response);
  }
  return { kind: "raw", tone: "neutral", text };
}

export function formatApprovalAnswer(
  question: ApprovalQuestion,
  response: unknown,
): FormattedAnswer {
  if (response === null || response === undefined) return EMPTY;
  switch (question.type) {
    case "approval": {
      if (typeof response !== "object" || Array.isArray(response)) return raw(response);
      const { approved, comment, reason } = response as {
        approved?: unknown;
        comment?: unknown;
        reason?: unknown;
      };
      if (typeof approved !== "boolean") return raw(response);
      const noteSource = typeof comment === "string" ? comment : reason;
      const note =
        typeof noteSource === "string" && noteSource.trim() ? noteSource.trim() : undefined;
      return approved
        ? { kind: "decision", tone: "success", text: "Approved", note }
        : { kind: "decision", tone: "error", text: "Rejected", note };
    }
    case "boolean":
      if (typeof response !== "boolean") return raw(response);
      return { kind: "decision", tone: "neutral", text: response ? "Yes" : "No" };
    case "single-select":
      if (typeof response !== "string") return raw(response);
      if (!response) return EMPTY;
      return { kind: "choice", tone: "neutral", text: optionLabel(question, response) };
    case "multi-select": {
      if (!Array.isArray(response)) return raw(response);
      if (response.length === 0) return { kind: "empty", tone: "empty", text: "None selected" };
      const items = response.map((value) =>
        typeof value === "string" ? optionLabel(question, value) : String(value),
      );
      return { kind: "choices", tone: "neutral", text: items.join(", "), items };
    }
    case "text":
      if (typeof response !== "string") return raw(response);
      if (!response.trim()) return EMPTY;
      return { kind: "text", tone: "neutral", text: response };
    case "config":
      return formatConfigAnswer(question, response);
    default:
      return raw(response);
  }
}

/** True when the response is a complete, valid answer (optional or not). */
export function isAnswered(question: ApprovalQuestion, response: unknown): boolean {
  return hasRequiredResponse(question, response);
}

/**
 * What the question still needs, in words ("Pick at least 2"). `null` when
 * nothing blocks: answered, or optional and untouched.
 */
export function answerHint(question: ApprovalQuestion, response: unknown): string | null {
  if (isAnswered(question, response)) return null;
  if (question.type === "config" && (response as { action?: unknown } | null)?.action === "skip") {
    return question.required ? "This key is required; keep or set it" : null;
  }
  const touched =
    response !== undefined &&
    response !== null &&
    !(typeof response === "string" && response.trim() === "") &&
    !(Array.isArray(response) && response.length === 0);
  if (!question.required && !touched) return null;
  switch (question.type) {
    case "approval":
      return "Approve or reject to continue";
    case "boolean":
      return "Choose yes or no";
    case "text":
      return "Type a response";
    case "single-select":
      return "Pick one option";
    case "config":
      return "Enter a value or keep the current one";
    case "multi-select": {
      const count = Array.isArray(response) ? response.length : 0;
      const min = Math.max(1, question.minSelections ?? 0);
      if (question.maxSelections !== undefined && count > question.maxSelections) {
        return `Pick at most ${question.maxSelections}`;
      }
      return `Pick at least ${min}`;
    }
    default:
      return "Answer this question";
  }
}

/** "Pick 1–3" style range for a multi-select, or null when it is just "any". */
export function selectionRange(question: ApprovalQuestion): string | null {
  const min = question.minSelections;
  const max = question.maxSelections;
  if (min && max) return min === max ? `Pick ${min}` : `Pick ${min}–${max}`;
  if (min && min > 1) return `Pick at least ${min}`;
  if (max) return `Pick up to ${max}`;
  return null;
}

export interface AnswerProgress {
  answered: number;
  total: number;
  /** Required questions without a valid answer. */
  missingRequired: number;
  /** Invalid answers on optional questions (for example too many picks). */
  invalidOptional: number;
  /** Why Submit is blocked, or null when it can submit. */
  blockedReason: string | null;
  /** At least one approval question is answered "reject". */
  rejects: boolean;
}

export function answerProgress(
  questions: ApprovalQuestion[],
  responses: Record<string, unknown>,
): AnswerProgress {
  let answered = 0;
  let missingRequired = 0;
  let invalidOptional = 0;
  let rejects = false;
  for (const question of questions) {
    const response = responses[question.id];
    if (isAnswered(question, response)) answered += 1;
    else if (question.required) missingRequired += 1;
    else if (answerHint(question, response)) invalidOptional += 1;
    if (
      question.type === "approval" &&
      (response as { approved?: unknown } | undefined)?.approved === false
    ) {
      rejects = true;
    }
  }
  let blockedReason: string | null = null;
  if (missingRequired > 0) {
    blockedReason =
      missingRequired === 1
        ? "Answer 1 more required question"
        : `Answer ${missingRequired} more required questions`;
  } else if (invalidOptional > 0) {
    blockedReason = invalidOptional === 1 ? "Fix 1 answer" : `Fix ${invalidOptional} answers`;
  }
  return {
    answered,
    total: questions.length,
    missingRequired,
    invalidOptional,
    blockedReason,
    rejects,
  };
}

/** "1 hour", "90 minutes" → "1 hour 30 minutes", "2 days". */
export function humanizeSeconds(totalSeconds: number): string {
  const seconds = Math.max(0, Math.round(totalSeconds));
  const units: [number, string][] = [
    [86_400, "day"],
    [3_600, "hour"],
    [60, "minute"],
    [1, "second"],
  ];
  const parts: string[] = [];
  let rest = seconds;
  for (const [size, name] of units) {
    const count = Math.floor(rest / size);
    if (count > 0) {
      parts.push(`${count} ${name}${count === 1 ? "" : "s"}`);
      rest -= count * size;
    }
    if (parts.length === 2) break;
  }
  return parts.length ? parts.join(" ") : "0 seconds";
}

/** Compact remaining time for a live countdown: "58m left", "2h 5m left", "40s left". */
export function formatRemaining(ms: number): string {
  if (ms <= 0) return "expiring";
  const seconds = Math.floor(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  if (days > 0) return `${days}d ${hours % 24}h left`;
  if (hours > 0) return `${hours}h ${minutes % 60}m left`;
  if (minutes > 0) return `${minutes}m left`;
  return `${seconds}s left`;
}

export type ApproverRef = { kind: "user"; ref: string } | { kind: "role"; role: string };

/**
 * The approver sentence split into its words and its people, so the header can
 * render each person as a chip: `{ lead: "Needs an answer from", people, tail: "" }`.
 * `people` is empty for "Any approver can answer". The words never say that a
 * listed person can answer: their role must also allow it.
 */
export function approverParts(approvers: ApprovalRequest["approvers"] | null | undefined): {
  lead: string;
  people: ApproverRef[];
  tail: string;
} {
  const people: ApproverRef[] = [
    ...(approvers?.users ?? []).map((ref) => ({ kind: "user" as const, ref })),
    ...(approvers?.roles ?? []).map((role) => ({ kind: "role" as const, role })),
  ];
  const policy = approvers?.policy ?? "any";
  if (people.length === 0) return { lead: "Any approver can answer", people, tail: "" };
  if (typeof policy === "object") {
    return { lead: `Needs ${policy.min} of ${people.length}:`, people, tail: "" };
  }
  if (people.length === 1) return { lead: "Needs an answer from", people, tail: "" };
  return policy === "all"
    ? { lead: "Needs every approver:", people, tail: "" }
    : { lead: "Needs an answer from one of:", people, tail: "" };
}

/**
 * "Needs an answer from Taras" / "Needs 2 of 3: a, b, c" / "Any approver can answer".
 * `nameFor` maps a stored approver (user id or email) to a display name;
 * unresolved entries show as stored.
 */
export function describeApprovers(
  approvers: ApprovalRequest["approvers"] | null | undefined,
  nameFor: (idOrEmail: string) => string | undefined = () => undefined,
): string {
  const { lead, people, tail } = approverParts(approvers);
  if (people.length === 0) return lead;
  const list = people
    .map((p) => (p.kind === "user" ? (nameFor(p.ref) ?? p.ref) : `@${p.role}`))
    .join(", ");
  return [lead, list, tail].filter(Boolean).join(" ");
}

/** Workflow / agent / manual, for list rows and the header meta line. */
export function approvalRequestSource(
  request: Pick<ApprovalRequest, "workflowRunId" | "sourceTaskId">,
): "workflow" | "agent" | "manual" {
  if (request.workflowRunId) return "workflow";
  if (request.sourceTaskId) return "agent";
  return "manual";
}

/**
 * Pending first, in three bands: live deadlines (the one that expires soonest
 * on top, equal deadlines newest first), then no deadline, then deadlines
 * already past, each of the last two newest first. Resolved requests come last, newest first. Oldest-first used
 * to put stale March requests, long past their deadline, on top of today's.
 */
export function sortApprovalRequests<
  T extends Pick<ApprovalRequest, "status" | "createdAt"> & { expiresAt?: string | null },
>(requests: readonly T[], now: number = Date.now()): T[] {
  const time = (value: string | null | undefined) => {
    if (!value) return null;
    const ms = parseUTCDate(value).getTime();
    return Number.isFinite(ms) ? ms : null;
  };
  // 0 live deadline, 1 no deadline, 2 overdue, 3 resolved.
  const band = (r: T) => {
    if (r.status !== "pending") return 3;
    const expires = time(r.expiresAt);
    if (expires === null) return 1;
    return expires > now ? 0 : 2;
  };
  return [...requests].sort((a, b) => {
    const aBand = band(a);
    const bBand = band(b);
    if (aBand !== bBand) return aBand - bBand;
    if (aBand === 0) {
      const byDeadline = (time(a.expiresAt) ?? 0) - (time(b.expiresAt) ?? 0);
      if (byDeadline !== 0) return byDeadline;
    }
    return (time(b.createdAt) ?? 0) - (time(a.createdAt) ?? 0);
  });
}

/**
 * Whether `user` is named among the approvers: by id or email in `users`, or
 * by a role it holds in `roles`. A request with no list names nobody. Mirrors
 * `isListedApprover` in `src/http/approval-requests.ts`.
 */
export function isNamedApprover(
  approvers: ApprovalRequest["approvers"] | null | undefined,
  user: { id: string; email?: string | null } | null | undefined,
  roleNames: readonly string[] = [],
): boolean {
  const email = user?.email?.toLowerCase();
  const byUser =
    !!user &&
    (approvers?.users ?? []).some(
      (listed) => listed === user.id || (!!email && listed.toLowerCase() === email),
    );
  return byUser || (approvers?.roles ?? []).some((role) => roleNames.includes(role));
}

/** Why a person without `approval.respond` sees the request read-only. */
export function cannotAnswerReason(named: boolean): string {
  return named
    ? "You are listed as an approver, but your role cannot answer approval requests."
    : "Your role cannot answer approval requests. An admin or an approver can.";
}

/** The responder the API records for an answer given with the shared operator key. */
export const OPERATOR_RESPONDER = "operator";

/**
 * "1 of 2 approved" while a request with an `all` or `{ min: N }` policy
 * collects answers; null when one approval resolves it or it is no longer
 * pending.
 */
export function quorumLabel(progress: ApprovalRequest["approvalProgress"]): string | null {
  if (!progress || progress.required <= 1) return null;
  return `${progress.approved} of ${progress.required} approved`;
}

/** Whether `responder` (a user id, or `operator`) already answered this request. */
export function hasAnswered(
  request: Pick<ApprovalRequest, "approvals">,
  responder: string | null,
): boolean {
  if (!responder) return false;
  return (request.approvals ?? []).some((vote) => vote.responder === responder);
}

/**
 * The submit-bar text for a failed answer. A 403 means this credential may
 * not answer (an agent identity, or a user who is not a listed approver), so
 * it says so before the server's reason instead of reading like a retryable
 * error.
 */
export function respondErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : "Failed to submit response";
  const status = (error as { status?: unknown } | null)?.status;
  if (status === 403) return `You can't answer this request. ${message}`;
  return message;
}

/** The unverified name sent with `responder`'s latest answer, if any. */
export function claimedNameFor(
  request: Pick<ApprovalRequest, "approvals">,
  responder: string | null,
): string | undefined {
  const votes = request.approvals ?? [];
  for (let i = votes.length - 1; i >= 0; i--) {
    if (votes[i].responder === responder) return votes[i].claimedRespondedBy;
  }
  return undefined;
}

/** How often a live approval card re-reads its request: 5 s until it leaves `pending`, then never. */
export function approvalPollInterval(
  status: ApprovalRequest["status"] | undefined,
): number | false {
  return status === undefined || status === "pending" ? 5000 : false;
}
