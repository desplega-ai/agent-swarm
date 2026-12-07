import type { FeedbackInput } from "../api/types";
import type { AcquisitionSource } from "./company-profile";

/** Where the answer was given: the `/setup` step, the Home card or the feedback popup. */
export type AcquisitionSurface = "setup" | "home_card" | "feedback";

/**
 * The feedback submission that tells the team how an install heard about
 * Agent Swarm. It rides the dashboard's feedback path (`/v1/feedback`), so it
 * posts to the feedback Slack channel like the other `[setup_help]`-style
 * submissions. The "Other" text goes on a second message line, and only with
 * "Other". The org name goes only while telemetry is on, as in the feedback
 * popup; `useSubmitFeedback` adds the install ID under the same rule.
 */
export function acquisitionFeedback(answer: {
  submissionId: string;
  userId: string;
  source: AcquisitionSource;
  detail: string;
  surface: AcquisitionSurface;
  orgName: string | null;
  swarmVersion: string;
}): FeedbackInput {
  const detail = answer.source === "other" ? answer.detail.trim() : "";
  return {
    submission_id: answer.submissionId,
    user_id: answer.userId,
    ...(answer.orgName ? { org_name: answer.orgName } : {}),
    swarm_version: answer.swarmVersion,
    newsletter_consent: false,
    acquisition_source: answer.source,
    message: `[acquisition] source=${answer.source} surface=${answer.surface}${detail ? `\n${detail}` : ""}`,
    submitted_at: new Date().toISOString(),
  };
}
