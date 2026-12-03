import type { ShipItemId } from "./types";

/** The words for one kind of output: on a slide ("1,204 pull requests") and on the receipt. */
export const SHIP_LABELS: Record<ShipItemId, { noun: string; receipt: string }> = {
  "pr-links": { noun: "pull requests", receipt: "PULL REQUESTS" },
  repos: { noun: "repos touched", receipt: "REPOS" },
  files: { noun: "files delivered", receipt: "FILES" },
  pages: { noun: "pages published", receipt: "PAGES" },
  "slack-threads": { noun: "Slack threads answered", receipt: "SLACK THREADS" },
  emails: { noun: "email threads handled", receipt: "EMAIL THREADS" },
  issues: { noun: "tracker issues worked", receipt: "ISSUES" },
  "scheduled-runs": { noun: "scheduled runs", receipt: "SCHEDULED RUNS" },
  "workflow-tasks": { noun: "workflow tasks", receipt: "WORKFLOW TASKS" },
  reports: { noun: "reports written", receipt: "REPORTS" },
  research: { noun: "research tasks", receipt: "RESEARCH" },
  reviews: { noun: "reviews done", receipt: "REVIEWS" },
  bugs: { noun: "bugs fixed", receipt: "BUGS FIXED" },
  features: { noun: "features built", receipt: "FEATURES" },
};
