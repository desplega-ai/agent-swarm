/**
 * Which approval requests a chat button can answer, and the answer a button
 * maps to. Chat cards (Slack, Chat SDK) share this so every channel offers the
 * same choices and stores the same response the dashboard would.
 */

/** Approval notification channels posted through a Chat SDK adapter of the same name. */
export const CHAT_APPROVAL_CHANNELS = ["telegram", "discord", "teams"] as const;
export type ChatApprovalChannel = (typeof CHAT_APPROVAL_CHANNELS)[number];

export function isChatApprovalChannel(channel: unknown): channel is ChatApprovalChannel {
  return (CHAT_APPROVAL_CHANNELS as readonly unknown[]).includes(channel);
}

export interface ApprovalQuestionLike {
  id?: string;
  type?: string;
  label?: string;
  multiline?: boolean;
  options?: ReadonlyArray<{ value: string; label: string }>;
  allowOther?: boolean;
}

export interface InlineApprovalQuestion {
  id: string;
  type: "approval" | "boolean" | "single-select" | "multi-select" | "text";
  label: string;
  options: ReadonlyArray<{ value: string; label: string }>;
  /** Single-select: add an "Other" button that asks for a free-text answer. */
  allowOther: boolean;
}

/** Select questions with more options than this go to the dashboard. */
export const INLINE_MAX_OPTIONS = 5;

/** Longest one-line text answer a chat modal accepts. */
export const INLINE_TEXT_MAX_LENGTH = 500;

/**
 * The one question a chat button can answer, or null when the request needs
 * the dashboard: several questions, config, multiline text, a multi-select
 * without `allowOther`, or a select with no options or more than
 * `INLINE_MAX_OPTIONS`.
 */
export function inlineApprovalQuestion(
  questions: ReadonlyArray<ApprovalQuestionLike> | null | undefined,
): InlineApprovalQuestion | null {
  // shortcut: one question per inline card; several simple questions could share one Slack modal later.
  if (!questions || questions.length !== 1) return null;
  const [q] = questions;
  if (!q?.id) return null;
  const base = {
    id: q.id,
    label: q.label ?? "",
    options: q.options ?? [],
    allowOther: (q.type === "single-select" || q.type === "multi-select") && q.allowOther === true,
  };
  const fits = base.options.length > 0 && base.options.length <= INLINE_MAX_OPTIONS;
  switch (q.type) {
    case "approval":
    case "boolean":
      return { ...base, type: q.type };
    case "single-select":
      return fits ? { ...base, type: q.type } : null;
    // Only with Other: a plain multi-select stays a dashboard answer, as before.
    case "multi-select":
      return fits && base.allowOther ? { ...base, type: q.type } : null;
    case "text":
      return q.multiline ? null : { ...base, type: q.type };
    default:
      return null;
  }
}

/**
 * A button's choice: `y` / `n` for approval and boolean questions, the option
 * index for single-select (`o` for its free-text "Other"), `m` for the
 * multi-select form, `t` for text. Short on purpose: Telegram callback data is
 * capped at 64 bytes.
 */
export interface InlineChoice {
  /** Label and style of the button. */
  label: string;
  choice: string;
  style?: "primary" | "danger";
  /**
   * The button opens a form first (Deny reason, text answer, multi-select
   * checkboxes) where the channel has modals.
   */
  needsText?: "optional" | "required";
}

export function inlineApprovalChoices(question: InlineApprovalQuestion): InlineChoice[] {
  switch (question.type) {
    case "approval":
      return [
        { label: "Approve", choice: "y", style: "primary" },
        { label: "Deny", choice: "n", style: "danger", needsText: "optional" },
      ];
    case "boolean":
      return [
        { label: "Yes", choice: "y" },
        { label: "No", choice: "n" },
      ];
    case "single-select": {
      const choices: InlineChoice[] = question.options.map((option, index) => ({
        label: option.label || option.value,
        choice: String(index),
      }));
      if (question.allowOther)
        choices.push({ label: "Other…", choice: "o", needsText: "required" });
      return choices;
    }
    case "multi-select":
      return [{ label: "Answer…", choice: "m", needsText: "required" }];
    case "text":
      return [{ label: "Answer", choice: "t", needsText: "required" }];
  }
}

/**
 * The respond-route `responses` for a choice, or null for a choice this
 * question does not offer (a forged or stale button). `picked` holds the
 * option indexes checked in a multi-select form.
 */
export function inlineApprovalResponses(
  question: InlineApprovalQuestion,
  choice: string,
  text?: string,
  picked?: ReadonlyArray<string>,
): Record<string, unknown> | null {
  const trimmed = (text ?? "").trim().slice(0, INLINE_TEXT_MAX_LENGTH);
  let answer: unknown;
  switch (question.type) {
    case "approval":
      if (choice === "y") answer = { approved: true };
      else if (choice === "n")
        answer = trimmed ? { approved: false, comment: trimmed } : { approved: false };
      break;
    case "boolean":
      if (choice === "y" || choice === "n") answer = choice === "y";
      break;
    case "single-select": {
      if (choice === "o") {
        if (question.allowOther && trimmed) answer = trimmed;
        break;
      }
      const option = /^\d+$/.test(choice) ? question.options[Number(choice)] : undefined;
      answer = option?.value;
      break;
    }
    case "multi-select": {
      if (choice !== "m") break;
      const values = [...new Set(picked ?? [])].map((index) =>
        /^\d+$/.test(index) ? question.options[Number(index)]?.value : undefined,
      );
      if (values.some((value) => value === undefined)) break;
      // The typed answer is one extra entry, unless it repeats a checked option.
      answer = trimmed && !values.includes(trimmed) ? [...values, trimmed] : values;
      break;
    }
    case "text":
      if (choice === "t" && trimmed) answer = trimmed;
      break;
  }
  return answer === undefined ? null : { [question.id]: answer };
}
