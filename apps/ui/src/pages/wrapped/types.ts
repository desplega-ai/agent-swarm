/**
 * Swarm Wrapped data contract. The data layer (`./data`) fills these shapes
 * from routes that exist today, and the slides read them.
 *
 * Null rule: a chapter, or a field typed `| null`, is null when its source is
 * missing on this install or API version, when the query fails, or when the
 * swarm has too little data. A slide with a null headline is skipped.
 */

/** Calendar year in review. `to` is the earlier of now and the next January 1. */
export interface WrappedWindow {
  year: number;
  /** ISO timestamp, inclusive. */
  from: string;
  /** ISO timestamp, exclusive. */
  to: string;
}

export interface WrappedDay {
  /** `YYYY-MM-DD` in the viewer's time zone. */
  date: string;
  tasks: number;
}

/** Chapter 1: The climb. */
export interface ClimbChapter {
  totalTasks: number;
  /** 0 to 100. */
  completedPct: number | null;
  /** 12 values, January first. Months after `to` are 0. */
  tasksByMonth: number[];
  /** Busiest month divided by the first month that has tasks. Null below 2 months of data. */
  growthMultiple: number | null;
  busiestDay: WrappedDay | null;
  /** Longest run of consecutive days with at least one completed task. */
  streakDays: number | null;
  activeDays: number;
  agents: number | null;
  people: number | null;
  /** Median minutes from task creation to finish. */
  medianTaskMinutes: number | null;
}

/** Chapter 2: The savings. */
export interface SavingsChapter {
  /** Work that ran on subscription plans, priced at API list prices, against the plan fees. */
  subscriptions: {
    apiValueUsd: number;
    plansCostUsd: number;
    savedUsd: number;
    /** `apiValueUsd / plansCostUsd`. */
    multiple: number | null;
    credentials: number;
  } | null;
  /** Deterministic automation (scripts and workflows), from the savings rollup. */
  automation: {
    /** p50 of the saving band. */
    savedUsd: number;
    hoursSaved: number | null;
    runs: number;
    /** The rollup window, in days (90). */
    windowDays: number;
  } | null;
  tokens: {
    total: number;
    output: number;
    /** Share of all tokens read from cache, 0 to 100. */
    cachePct: number | null;
    turns: number | null;
  } | null;
  /** List-price value of all sessions per month, 12 values. Feeds the tune's bass line. */
  listValueByMonth: number[] | null;
}

export type CastAward = "workhorse" | "frugal" | "deep-thinker";

export interface CastMember {
  agentId: string;
  name: string;
  harness: string | null;
  tasks: number;
  /** 0 to 100. */
  sharePct: number;
  /** List-price cost per task. */
  costPerTaskUsd: number | null;
  award: CastAward | null;
}

/** Chapter 3: The cast. */
export interface CastChapter {
  /** At most 6 agents, most tasks first. */
  members: CastMember[];
  totalAgents: number;
  longestTaskHours: number | null;
  /** Most child tasks under one parent task. */
  biggestCrew: number | null;
}

/** Chapter 4: Ship log. */
export interface ShipLogChapter {
  prLinks: number | null;
  repos: number | null;
  slackThreads: number | null;
  pages: { count: number; views: number } | null;
}

export interface OopsLine {
  label: string;
  count: number;
}

/** Chapter 5: Rhythm. */
export interface RhythmChapter {
  /** 24 values, hour 0 first, in the viewer's time zone. */
  tasksByHour: number[];
  peakHour: number;
  /** 0 = Monday. */
  busiestWeekday: number | null;
  /** Share of tasks with no human behind them, 0 to 100. */
  humanFreePct: number | null;
  failedTasks: number | null;
  /** Top failure reasons, most frequent first, at most 3. */
  oops: OopsLine[];
}

export interface SwarmWrapped {
  window: WrappedWindow;
  climb: ClimbChapter | null;
  savings: SavingsChapter | null;
  cast: CastChapter | null;
  shipLog: ShipLogChapter | null;
  rhythm: RhythmChapter | null;
}

export type PersonaId =
  | "delegator"
  | "night-owl"
  | "weekend-warrior"
  | "pr-machine"
  | "slack-whisperer"
  | "steady-hand";

export interface Persona {
  id: PersonaId;
  /** For example "The Delegator". */
  title: string;
  /** One line that states the rule behind it, with the person's own number. */
  reason: string;
}

/** A person in the picker. */
export interface WrappedPerson {
  userId: string;
  name: string;
  /** Tasks this person started directly in the window. */
  directAsks: number;
}

export interface PersonWrapped {
  window: WrappedWindow;
  userId: string;
  name: string;
  /** Tasks this person asked for directly. */
  directAsks: number;
  /** Direct asks plus the tasks they fanned into. */
  totalTasks: number;
  /** `totalTasks / directAsks`. */
  fanOut: number | null;
  /** 12 values of direct asks, January first. */
  asksByMonth: number[];
  activeDays: number;
  biggestDay: WrappedDay | null;
  peakHour: number | null;
  /** Share of direct asks between 00:00 and 06:00, 0 to 100. */
  nightPct: number | null;
  /** Share of direct asks on Saturday or Sunday, 0 to 100. */
  weekendPct: number | null;
  /** Most frequent task source of the direct asks (for example "slack"). */
  topSource: string | null;
  agentsReached: number | null;
  reposReached: number | null;
  prLinks: number | null;
  slackThreads: number | null;
  /** List-price value of the work this person started. */
  listValueUsd: number | null;
  persona: Persona | null;
}

/** Why the Wrapped is or is not reachable for the current caller. */
export type WrappedAccess =
  /** Grants or the db-query probe are not known yet. Show nothing. */
  | "loading"
  | "allowed"
  /** The caller's role may not run db-query. */
  | "denied"
  /** db-query is off on this install (PostgreSQL without a query role) or the API is too old. */
  | "unavailable";

export interface WrappedQuery<T> {
  data: T | undefined;
  isLoading: boolean;
}
