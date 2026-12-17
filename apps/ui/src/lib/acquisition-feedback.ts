import type { FeedbackInput } from "../api/types";
import type { AcquisitionSource, StoredAiAssistant } from "./company-profile";

/** Where the answer was given: the `/setup` step, the Home card or the feedback popup. */
export type AcquisitionSurface = "setup" | "home_card" | "feedback";

/**
 * The feedback submission that tells the team how an install heard about
 * Agent Swarm. It rides the dashboard's feedback path (`/v1/feedback`), so it
 * posts to the feedback Slack channel like the other `[setup_help]`-style
 * submissions. The free text ("Where?" for "Other", "What did you ask?" for
 * "An AI assistant") goes on a second message line, and only with those two;
 * the assistant goes on the first line as `assistant=`. The org name goes only while telemetry is on, as in the feedback
 * popup; `useSubmitFeedback` adds the install ID under the same rule.
 */
export function acquisitionFeedback(answer: {
  submissionId: string;
  userId: string;
  source: AcquisitionSource;
  detail: string;
  /** "Which one?", sent only with "An AI assistant". */
  assistant?: StoredAiAssistant | null;
  surface: AcquisitionSurface;
  orgName: string | null;
  swarmVersion: string;
}): FeedbackInput {
  const ai = answer.source === "ai_assistant";
  const detail = answer.source === "other" || ai ? answer.detail.trim() : "";
  const assistant = ai && answer.assistant ? ` assistant=${answer.assistant}` : "";
  return {
    submission_id: answer.submissionId,
    user_id: answer.userId,
    ...(answer.orgName ? { org_name: answer.orgName } : {}),
    swarm_version: answer.swarmVersion,
    newsletter_consent: false,
    acquisition_source: answer.source,
    message: `[acquisition] source=${answer.source}${assistant} surface=${answer.surface}${detail ? `\n${detail}` : ""}`,
    submitted_at: new Date().toISOString(),
  };
}
