import type { ApprovalQuestion } from "../api/types";

function isOption(question: ApprovalQuestion, value: unknown): boolean {
  return !question.options || question.options.some((option) => option.value === value);
}

/** A free-text "Other" answer: offered by the question and not blank. Mirrors the server. */
export function isOtherAnswer(question: ApprovalQuestion, value: unknown): boolean {
  return question.allowOther === true && typeof value === "string" && value.trim() !== "";
}

export function hasRequiredResponse(question: ApprovalQuestion, response: unknown): boolean {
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
      // Mirrors the server's shape check; `skip` never satisfies a required question.
      if (typeof response !== "object" || response === null) return false;
      const answer = response as { action?: unknown; value?: unknown };
      if (answer.action === "keep") return true;
      return (
        answer.action === "set" && typeof answer.value === "string" && answer.value.trim() !== ""
      );
    }
  }
}

export function missingRequiredResponseIds(
  questions: ApprovalQuestion[],
  responses: Record<string, unknown>,
): string[] {
  return questions
    .filter(
      (question) => question.required && !hasRequiredResponse(question, responses[question.id]),
    )
    .map((question) => question.id);
}
