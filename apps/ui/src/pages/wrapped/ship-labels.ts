import { type AwardUnit, fmtAwardValue, fmtDay } from "./format";
import type {
  PersonAwardId,
  PersonaId,
  PersonExtraId,
  RecordId,
  ShipItemId,
  SwarmAwardId,
} from "./types";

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

export interface AwardLabel {
  /** The award's name, for example "Night Shift". */
  label: string;
  /** One short line with `{value}` where the number goes. Fill it with `awardReason`. */
  reason: string;
  /** The line when the award knows its day: `{value}` and `{date}` ("Nov 9"). */
  dayReason?: string;
  unit: AwardUnit;
}

/** The words for each swarm award. The bars and scales live in data/awards.ts. */
export const SWARM_AWARD_LABELS: Record<SwarmAwardId, AwardLabel> = {
  "cache-hoarder": {
    label: "Cache Hoarder",
    reason: "{value} of prompt tokens came straight from cache",
    unit: "pct",
  },
  "model-sommelier": {
    label: "Model Sommelier",
    reason: "Tasted {value} different models",
    unit: "count",
  },
  "ride-or-die": {
    label: "Ride or Die",
    reason: "{value} of all tokens went to one model",
    unit: "pct",
  },
  "night-shift": {
    label: "Night Shift",
    reason: "{value} of the work ran between midnight and 6:00",
    unit: "pct",
  },
  "no-days-off": {
    label: "No Days Off",
    reason: "{value} of tasks landed on a weekend",
    unit: "pct",
  },
  "hive-mind": { label: "Hive Mind", reason: "One task spun up a crew of {value}", unit: "count" },
  "unbroken-chain": {
    label: "Unbroken Chain",
    reason: "{value} days in a row, not one day off",
    unit: "days",
  },
  autopilot: {
    label: "Autopilot",
    reason: "{value} of tasks ran with no human in the loop",
    unit: "pct",
  },
  "backseat-drivers": {
    label: "Backseat Drivers",
    reason: "People steered running tasks {value} times",
    unit: "count",
  },
  gatekeepers: {
    label: "Gatekeepers",
    reason: "{value} approvals answered by people",
    unit: "count",
  },
  "elephant-memory": {
    label: "Elephant Memory",
    reason: "{value} memories still alive at year end",
    unit: "count",
  },
  "relay-team": {
    label: "Relay Team",
    reason: "{value} hand-offs between different harnesses",
    unit: "count",
  },
  "token-furnace": {
    label: "Token Furnace",
    reason: "{value} tokens fed to the furnace",
    unit: "tokens",
  },
  chatterbox: {
    label: "Chatterbox",
    reason: "{value} words back for every word typed",
    unit: "ratio",
  },
  "group-chat": {
    label: "Group Chat",
    reason: "{value} Slack threads with 2 or more people",
    unit: "count",
  },
  "lucid-dreamer": {
    label: "Lucid Dreamer",
    reason: "{value} nights of dreaming, memory tidied by morning",
    unit: "count",
  },
  clockwork: { label: "Clockwork", reason: "{value} scheduled runs, right on time", unit: "count" },
};

export interface PersonAwardLabel extends AwardLabel {
  /** The persona that already says this. The award is skipped for that persona. */
  persona: PersonaId | null;
  /** The extra fact that says the same number. It is dropped when the award shows. */
  extra: PersonExtraId | null;
}

/** The words for each person award. The bars and scales live in data/awards.ts. */
export const PERSON_AWARD_LABELS: Record<PersonAwardId, PersonAwardLabel> = {
  "night-shift": {
    label: "Night Shift",
    reason: "{value} of your asks came between midnight and 6:00",
    unit: "pct",
    persona: "night-owl",
    extra: null,
  },
  "dawn-patrol": {
    label: "Dawn Patrol",
    reason: "{value} of your asks came between 5:00 and 9:00",
    unit: "pct",
    persona: "early-bird",
    extra: null,
  },
  "no-days-off": {
    label: "No Days Off",
    reason: "{value} of your asks came on a weekend",
    unit: "pct",
    persona: "weekend-warrior",
    extra: null,
  },
  "crew-boss": {
    label: "Crew Boss",
    reason: "Each ask grew into {value} tasks",
    unit: "ratio",
    persona: "delegator",
    extra: null,
  },
  "agent-collector": {
    label: "Agent Collector",
    reason: "Worked with {value} different agents",
    unit: "count",
    persona: "conductor",
    extra: null,
  },
  "merge-magnet": {
    label: "Merge Magnet",
    reason: "{value} pull requests came out of your asks",
    unit: "count",
    persona: "pr-machine",
    extra: null,
  },
  "unbroken-chain": {
    label: "Unbroken Chain",
    reason: "{value} days in a row with an ask",
    unit: "days",
    persona: "marathoner",
    extra: null,
  },
  "backseat-driver": {
    label: "Backseat Driver",
    reason: "Steered running tasks {value} times",
    unit: "count",
    persona: "coach",
    extra: "steering",
  },
  gatekeeper: {
    label: "Gatekeeper",
    reason: "Answered {value} approvals",
    unit: "count",
    persona: null,
    extra: "approvals",
  },
  "rush-hour": {
    label: "Rush Hour",
    reason: "{value} asks in a single day",
    dayReason: "{value} asks on {date}",
    unit: "count",
    persona: null,
    extra: null,
  },
  wordsmith: {
    label: "Wordsmith",
    reason: "Typed {value} words to the swarm",
    unit: "count",
    persona: null,
    extra: "words-typed",
  },
  "big-ticket": {
    label: "Big Ticket",
    reason: "Your asks moved {value} of work at list price",
    unit: "usd",
    persona: null,
    extra: null,
  },
};

/**
 * The reason line of an award with its number, for example "31% of the work
 * ran between midnight and 6:00". With `date` (`YYYY-MM-DD`), the day line.
 */
export function awardReason(label: AwardLabel, value: number, date?: string | null): string {
  const line =
    date && label.dayReason ? label.dayReason.replace("{date}", fmtDay(date)) : label.reason;
  return line.replace("{value}", fmtAwardValue(label.unit, value));
}

/**
 * The person awards slide: an "unofficial promotion" named after the top
 * award, and the few words after an award's number on its podium step.
 */
export interface PromotionLabel {
  /** The job title. `{weekday}` becomes the award's day ("Tuesday"). */
  title: string;
  /** Words after the number on the step, for example "days" in "166 days". */
  unit: string;
}

export const PERSON_PROMOTIONS: Record<PersonAwardId, PromotionLabel> = {
  "night-shift": { title: "Director of 3 AM Decisions", unit: "at night" },
  "dawn-patrol": { title: "Chief Sunrise Officer", unit: "before 9" },
  "no-days-off": { title: "Vice President of Weekends", unit: "on weekends" },
  "crew-boss": { title: "Head of Handing Things Off", unit: "tasks per ask" },
  "agent-collector": { title: "Head of Agent Relations", unit: "agents" },
  "merge-magnet": { title: "VP of Merged Pull Requests", unit: "pull requests" },
  "unbroken-chain": { title: "Chief No Days Off Officer", unit: "days in a row" },
  "backseat-driver": { title: "Senior Backseat Driver", unit: "steers" },
  gatekeeper: { title: "Keeper of the Big Green Button", unit: "approvals" },
  "rush-hour": { title: "Head of Doing Everything on One {weekday}", unit: "asks in a day" },
  wordsmith: { title: "Poet Laureate of the Swarm", unit: "words" },
  "big-ticket": { title: "Head of Expensive Taste", unit: "of work" },
};

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** The promotion title of an award. `date` is local `YYYY-MM-DD`; without it a Tuesday stands in. */
export function promotionTitle(id: PersonAwardId, date?: string | null): string {
  const match = date ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(date) : null;
  const weekday = match
    ? WEEKDAYS[new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])).getDay()]
    : "Tuesday";
  return PERSON_PROMOTIONS[id].title.replace("{weekday}", weekday ?? "Tuesday");
}
