import type { PersonExtraId, RecordId, ShipItemId } from "./types";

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

/** The unit of a record value: how a slide formats it. */
export type RecordUnit =
  | "hours"
  | "seconds"
  | "usd"
  | "runs"
  | "views"
  | "fields"
  | "uses"
  | "comments"
  | "versions";

/**
 * The words for one record of the reel and its gate (the record shows at or
 * above `min`). `receipt` is a count-only line: the record title never goes there.
 */
export const RECORD_LABELS: Record<
  RecordId,
  { label: string; unit: RecordUnit; receipt: string; min: number }
> = {
  "fast-skill": {
    label: "Fastest-adopted skill",
    unit: "uses",
    receipt: "FIRST-WEEK SKILL USES",
    min: 20,
  },
  "forgotten-skill": {
    label: "The skill nobody uses any more",
    unit: "uses",
    receipt: "SKILL USES, THEN SILENCE",
    min: 20,
  },
  "most-viewed-page": { label: "Most viewed page", unit: "views", receipt: "PAGE VIEWS", min: 10 },
  "complex-app": { label: "Biggest app data model", unit: "fields", receipt: "APP FIELDS", min: 5 },
  "top-schedule": {
    label: "Most loyal schedule",
    unit: "runs",
    receipt: "SCHEDULED RUNS (TOP)",
    min: 20,
  },
  "costliest-task": { label: "Most costly task", unit: "usd", receipt: "PRICIEST TASK", min: 1 },
  "agent-fs-comments": {
    label: "agent-fs comments sent to the swarm",
    unit: "comments",
    receipt: "REVIEW COMMENTS",
    min: 5,
  },
  "fastest-task": { label: "Fastest answer", unit: "seconds", receipt: "FASTEST TASK (S)", min: 0 },
  "longest-task": { label: "Longest task", unit: "hours", receipt: "LONGEST TASK (H)", min: 1 },
  versions: { label: "Versions lived through", unit: "versions", receipt: "VERSIONS", min: 2 },
};

/** The words for one personal extra fact. */
export const EXTRA_LABELS: Record<PersonExtraId, { label: string }> = {
  "top-model": { label: "Your model" },
  "favourite-agent": { label: "Favourite agent" },
  buddy: { label: "Swarm buddy" },
  steering: { label: "Steering messages" },
  approvals: { label: "Approvals answered" },
  "agent-fs-comments": { label: "agent-fs comments" },
  "words-typed": { label: "Words typed" },
};
