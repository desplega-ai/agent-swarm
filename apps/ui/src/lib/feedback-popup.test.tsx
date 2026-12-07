import {
  EMPTY_FEEDBACK_POPUP_STATE,
  FEEDBACK_SUBMISSION_COOLDOWN_MS,
  feedbackPopupTrigger,
  parseFeedbackPopupState,
} from "./feedback-popup";

const NOW = Date.parse("2026-09-03T12:00:00.000Z");
const daysAgo = (days: number) => new Date(NOW - days * 24 * 60 * 60 * 1000).toISOString();

/** Eligible in every respect, but no trigger holds yet. */
const base = {
  isCloud: false,
  currentUserState: "ready" as const,
  isAdmin: true,
  state: EMPTY_FEEDBACK_POPUP_STATE,
  installedAt: daysAgo(8),
  tasksCompleted: 0,
  tasksFailed: 0,
  workflowRunsCompleted: 0,
  sessionId: "session-2",
  otherDialogOpen: false,
  nowMs: NOW,
};

describe("feedbackPopupTrigger", () => {
  test("never prompts twice inside the submission cooldown", () => {
    const at = (ms: number) => ({
      ...EMPTY_FEEDBACK_POPUP_STATE,
      lastSubmittedAt: new Date(NOW - ms).toISOString(),
      submissionCount: 1,
    });
    const old = { ...base, installedAt: daysAgo(400) };
    expect(
      feedbackPopupTrigger({ ...old, state: at(FEEDBACK_SUBMISSION_COOLDOWN_MS - 1) }),
    ).toBeNull();
    expect(feedbackPopupTrigger({ ...old, state: at(FEEDBACK_SUBMISSION_COOLDOWN_MS) })).toBe(
      "quarterly",
    );
  });
});

describe("feedback popup storage", () => {
  test("parses valid state and safely resets malformed state", () => {
    expect(
      parseFeedbackPopupState(
        JSON.stringify({
          version: 1,
          lastSubmittedAt: "2026-09-01T00:00:00.000Z",
          lastDismissedAt: null,
          submissionCount: 2,
        }),
      ),
    ).toEqual({
      ...EMPTY_FEEDBACK_POPUP_STATE,
      lastSubmittedAt: "2026-09-01T00:00:00.000Z",
      submissionCount: 2,
    });
    expect(parseFeedbackPopupState("not-json")).toEqual(EMPTY_FEEDBACK_POPUP_STATE);
    expect(parseFeedbackPopupState(JSON.stringify({ version: 2 }))).toEqual(
      EMPTY_FEEDBACK_POPUP_STATE,
    );
  });
});
