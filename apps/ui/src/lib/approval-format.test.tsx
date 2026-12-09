import { describe, expect, test } from "bun:test";
import type { ApprovalQuestion } from "../api/types";
import { answerProgress, formatApprovalAnswer, hasAnswered } from "./approval-format";

const approve: ApprovalQuestion = { id: "go", type: "approval", label: "Ship it?", required: true };
const single: ApprovalQuestion = {
  id: "env",
  type: "single-select",
  label: "Where?",
  required: true,
  options: [
    { value: "stg", label: "Staging" },
    { value: "prod", label: "Production" },
  ],
};
const text: ApprovalQuestion = { id: "why", type: "text", label: "Why?", multiline: true };

describe("formatApprovalAnswer", () => {
  test("approval renders a decision word with its tone, never JSON", () => {
    expect(formatApprovalAnswer(approve, { approved: true })).toEqual({
      kind: "decision",
      tone: "success",
      text: "Approved",
      note: undefined,
    });
    expect(formatApprovalAnswer(approve, { approved: false, comment: " too risky " })).toEqual({
      kind: "decision",
      tone: "error",
      text: "Rejected",
      note: "too risky",
    });
  });
});

describe("answerHint and answerProgress", () => {
  test("progress counts answers and explains a blocked submit", () => {
    const questions = [approve, single, text];
    expect(answerProgress(questions, {})).toMatchObject({
      answered: 0,
      total: 3,
      blockedReason: "Answer 2 more required questions",
      rejects: false,
    });
    expect(answerProgress(questions, { go: { approved: false }, env: "stg" })).toMatchObject({
      answered: 2,
      blockedReason: null,
      rejects: true,
    });
  });
});

describe("multi-approver progress and refusals", () => {
  test("hasAnswered matches the credential's responder, not a typed name", () => {
    const request = {
      approvals: [
        {
          responder: "operator",
          approved: true,
          responses: {},
          claimedRespondedBy: "alice@example.com",
          respondedAt: "2026-10-04T10:00:00Z",
        },
      ],
    };
    expect(hasAnswered(request, "operator")).toBe(true);
    expect(hasAnswered(request, "alice@example.com")).toBe(false);
    expect(hasAnswered(request, null)).toBe(false);
    expect(hasAnswered({ approvals: null }, "operator")).toBe(false);
  });
});

describe("config questions", () => {
  const secret: ApprovalQuestion = {
    id: "bb",
    type: "config",
    label: "API token",
    required: true,
    config: { key: "BITBUCKET_TOKEN", scope: "global", isSecret: true },
  };

  test("a pending secret answer never renders its value", () => {
    const value = "super-secret-value-123";
    const formatted = formatApprovalAnswer(secret, { action: "set", value });
    expect(formatted.text).toBe("New value entered");
    expect(JSON.stringify(formatted)).not.toContain(value);
  });
});
