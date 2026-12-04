/**
 * Swarm Wrapped data contract. The data layer (`./data`) fills these shapes
 * from routes that exist today, and the slides read them.
 *
 * Null rule: a chapter, or a field typed `| null`, is null when its source is
 * missing on this install or API version, when the query fails, or when the
 * swarm has too little data. A slide with a null headline is skipped.
 */

import type { MediaIcon } from "@/api/types";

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

/**
 * One kind of output. The swarm decides which kinds exist: a swarm that
 * writes no code has no "pr-links", and still has a ship log.
 */
export type ShipItemId =
  | "pr-links"
  | "repos"
  | "files"
  | "pages"
  | "slack-threads"
  | "emails"
  | "issues"
  | "scheduled-runs"
  | "workflow-tasks"
  | "reports"
  | "research"
  | "reviews"
  | "bugs"
  | "features";

export interface ShipItem {
  id: ShipItemId;
  count: number;
}

/** Chapter 4: Ship log. Null when `delivered` is null and `items` is empty. */
export interface ShipLogChapter {
  /** Every result attached to a task: links, files and pages. */
  delivered: number | null;
  /** Kinds with a count above zero: results first, largest first, then automation runs. A failed kind is left out. */
  items: ShipItem[];
}

/**
 * Where a title came from. `title`: the task's own title. `session`: the first
 * titled task of the same session. `message`: the first line of the ask, with
 * Slack markup, ids and emails removed.
 */
export type TitleSource = "title" | "session" | "message";

/** One session (a root task and every task that followed it). */
export interface SessionLine {
  /**
   * The best title found, at most 80 characters: see `titleSource`. Null when
   * none of the three has text. Never on the receipt: it is free text.
   */
  title: string | null;
  /** Where `title` came from. Null when `title` is null. */
  titleSource: TitleSource | null;
  /** The root task's source (`AgentTaskSourceSchema`, for example "slack"): the brand mark. */
  source: string | null;
  /** Tasks in the session. */
  tasks: number;
  /** Hours from the first task to the last activity. */
  hours: number | null;
}

/** Chapter 5: Rhythm. */
export interface RhythmChapter {
  /** 24 values, hour 0 first, in the viewer's time zone. */
  tasksByHour: number[];
  /** 7 rows, Monday first, each with 24 values (hour 0 first). */
  tasksByWeekdayHour: number[][];
  peakHour: number;
  /** 0 = Monday. */
  busiestWeekday: number | null;
  /** Share of tasks with no human behind them, 0 to 100. */
  humanFreePct: number | null;
  /** The sessions with the most tasks, most first, at most 3. Empty when the source is missing. */
  longestSessions: SessionLine[];
}

/** One model, after its aliases and spellings are merged ("anthropic/claude-sonnet-4.6" is "claude-sonnet-4-6"). */
export interface ModelLine {
  /** Canonical id, lower case, no route prefix or date suffix. Show it with `modelDisplayName`. */
  model: string;
  /** The maker, for the brand mark (`modelVendor`). Null when unknown. */
  vendor: string | null;
  /** All tokens of its sessions in the window: input, output, cache read and cache write. */
  tokens: number;
  /** Sessions in the window. */
  sessions: number;
  /** Share of all tokens of the year, 0 to 100. */
  sharePct: number;
}

/** The top model of one quarter: a step of the model journey. */
export interface ModelStep {
  /** 1 to 4, in the viewer's time zone. */
  quarter: number;
  model: string;
  vendor: string | null;
  /** Share of that quarter's tokens, 0 to 100. */
  sharePct: number;
}

/** One harness (Claude Code, Codex, pi, ...) and its share of the tasks. */
export interface HarnessLine {
  /** `agent_tasks.provider`, for example "claude" or "codex". */
  harness: string;
  tasks: number;
  /** 0 to 100. */
  sharePct: number;
}

/**
 * Chapter: The models. Null below 2 distinct models with tokens in the year,
 * or when `session_costs` cannot be read.
 */
export interface ModelsChapter {
  /** Headline: distinct models (after the merge) with tokens in the year. At least 2. */
  distinctModels: number;
  /** At most 5 models, most tokens first. */
  top: ModelLine[];
  /**
   * The top model of each quarter that has data, first quarter first. Null when
   * the top model never changes (fewer than 2 distinct steps).
   */
  journey: ModelStep[] | null;
  /** Harnesses with 1% of the tasks or more, most first. Empty when unknown. */
  harnesses: HarnessLine[];
  /** Parent and child tasks that ran on different harnesses. Null below 1 or when unknown. */
  handoffs: number | null;
}

/** A person in a thread or a pair: display name only, never an id, email or Slack id. */
export interface TogetherPerson {
  userId: string;
  name: string;
}

/** Two people who worked with the swarm in the same Slack threads. */
export interface BuddyPair {
  a: TogetherPerson;
  b: TogetherPerson;
  /** Slack threads where both asked the swarm. At least `MIN_BUDDY_THREADS` (5). */
  threads: number;
}

/** The Slack thread with the most people. */
export interface CrowdedThread {
  /** People who asked the swarm in it. At least 2. */
  people: number;
  /** Tasks in the thread. */
  tasks: number;
  /** Their display names, most tasks first. */
  names: string[];
  /** First task title of the thread, else its first message (see `TitleSource`). At most 80 characters. Slide only. */
  title: string | null;
  titleSource: TitleSource | null;
  /** Always "slack" today: the brand mark. */
  source: string;
}

/**
 * Chapter: Together. People counted are the humans behind the tasks of a
 * Slack thread. Null below `MIN_SHARED_THREADS` (5) threads with 2 or more
 * people, and on swarms without Slack.
 */
export interface TogetherChapter {
  /** Headline: Slack threads with 2 or more people. */
  sharedThreads: number;
  /** All Slack threads with a person behind them. */
  threads: number;
  /** Share of those threads with one person only, 0 to 100. */
  soloPct: number;
  crowdedThread: CrowdedThread | null;
  /** Pairs with 5 or more shared threads, most first, at most 3. */
  buddies: BuddyPair[];
}

/** One named memory and a number. */
export interface MemoryPick {
  /** The memory's name, at most 80 characters. Slide only: free text. */
  title: string;
  /** See the field that holds it for the unit. */
  value: number;
}

/** Facts of the nightly dreaming workflow, read from its ledger. */
export interface DreamingFacts {
  /** Headline: nights with a ledger in the window. At least 3. */
  nights: number;
  /** Changes applied and verified, all kinds. */
  changes: number;
  /** Memories written on purpose. */
  memoriesCreated: number;
  /** Memories fixed, merged or moved (edit and rename). */
  memoriesEdited: number;
  /** Memories deleted: superseded, duplicate, or moved into a skill. */
  memoriesForgotten: number;
  /** Skill fixes and new skills. */
  skillChanges: number;
  /** Instruction edits (agent profile files). */
  instructionEdits: number;
  /** Characters of instructions removed, net of the ones added. 0 when the nights added more. */
  instructionCharsCut: number;
}

/**
 * Chapter: Memory. Null below 20 live memories, or when `agent_memory`
 * cannot be read. Each field below is null when its own source is missing
 * or below its gate.
 */
export interface MemoryChapter {
  /** Headline: memories alive at the end of the window. */
  memories: number;
  /** Of those, memories created in the window. */
  learnedThisYear: number;
  /** Memories in the curated `/longterm` tree. Null when 0. */
  curated: number | null;
  /** Rating events in the window, all raters. Null below 100. */
  ratings: number | null;
  /** Implicit citation: share of shown memories the agent then cited, 0 to 100. Null below 100 events. */
  citedPct: number | null;
  /** Self-rating: share the agents called useful, 0 to 100. Null below 20 events. Next to `citedPct` it is the "ask vs watch" twist. */
  selfUsefulPct: number | null;
  /** The live memory recalled the most times (all time). `value`: recalls. Null below 10, or when it is also `mostUseful`. */
  mostRecalled: MemoryPick | null;
  /** The live memory with the highest alpha (Beta posterior). `value`: rating events that called it helpful. Null below 5. */
  mostUseful: MemoryPick | null;
  /** The live memory with the lowest Beta mean, 12 or more rating weight. `value`: rating events against it. Null below 5. */
  leastUseful: MemoryPick | null;
  /** Null when dreaming is off or ran fewer than 3 nights in the window. */
  dreaming: DreamingFacts | null;
}

/** One record of the reel. Each has its label and unit in `RECORD_LABELS` (ship-labels.ts). */
export type RecordId =
  | "most-viewed-page"
  | "complex-app"
  | "fast-skill"
  | "forgotten-skill"
  | "top-schedule"
  | "longest-task"
  | "fastest-task"
  | "costliest-task"
  | "agent-fs-comments"
  | "versions";

export interface WrappedRecord {
  id: RecordId;
  /** The number, in the unit of `RECORD_LABELS[id].unit`. */
  value: number;
  /** The page, app, skill, schedule or task name, at most 80 characters. Slide only: free text, never on the receipt. */
  title: string | null;
  /** Where `title` came from, for task records. Null for the others. */
  titleSource: TitleSource | null;
  /**
   * A second number. complex-app: models. fast-skill: all-time uses.
   * forgotten-skill: whole days since its last use. costliest-task: sessions.
   * Null for the other records.
   */
  detail: number | null;
  /** Task source for the brand mark ("slack", "github", ...). Null when not a task record. */
  source: string | null;
}

/**
 * Chapter: Records, a reel of superlatives. Each record passes its own gate
 * (see `RECORD_LABELS`). Null below 3 records. At most 6, in a fixed order.
 */
export interface RecordsChapter {
  records: WrappedRecord[];
}

export interface SwarmWrapped {
  window: WrappedWindow;
  climb: ClimbChapter | null;
  savings: SavingsChapter | null;
  cast: CastChapter | null;
  shipLog: ShipLogChapter | null;
  rhythm: RhythmChapter | null;
  models: ModelsChapter | null;
  together: TogetherChapter | null;
  memory: MemoryChapter | null;
  records: RecordsChapter | null;
}

export type PersonaId =
  | "delegator"
  | "conductor"
  | "night-owl"
  | "early-bird"
  | "weekend-warrior"
  | "marathoner"
  | "sprinter"
  | "pr-machine"
  | "slack-whisperer"
  | "steady-hand"
  | "ticket-master"
  | "inbox-hero"
  | "dashboard-pilot"
  | "terminal-dweller"
  | "strategist"
  | "researcher"
  | "bug-hunter"
  | "coach";

/** One short fact under the persona, chosen for that persona. */
export interface PersonaFact {
  /** At most 3 words, for example "Night asks". */
  label: string;
  /** Already formatted, for example "19%" or "16:00". */
  value: string;
}

export interface Persona {
  id: PersonaId;
  /** For example "The Delegator". */
  title: string;
  /** One short line that states the rule behind it, with the person's own number. */
  reason: string;
  /** 2 or 3 facts that fit this persona. Not the same 3 for every persona. */
  facts: PersonaFact[];
}

/** A person in the picker. */
export interface WrappedPerson {
  userId: string;
  name: string;
  /** Tasks this person started directly in the window. */
  directAsks: number;
  /** The user's stored avatar. Null shows initials. */
  avatar: MediaIcon | null;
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
  /** Share of direct asks between 05:00 and 09:00, 0 to 100. */
  earlyPct: number | null;
  /** Share of direct asks on Saturday or Sunday, 0 to 100. */
  weekendPct: number | null;
  /** Every result attached to the tasks this person started: links, files and pages. */
  delivered: number | null;
  /** Most frequent task source of the direct asks (for example "slack"). */
  topSource: string | null;
  agentsReached: number | null;
  reposReached: number | null;
  prLinks: number | null;
  slackThreads: number | null;
  /** List-price value of the work this person started. */
  listValueUsd: number | null;
  persona: Persona | null;
  /** Extra facts about this person, strongest first, at most 6. Empty when none passes its gate. */
  extras: PersonExtra[];
}

/** One kind of personal fact. Labels live in `EXTRA_LABELS` (ship-labels.ts). */
export type PersonExtraId =
  | "top-model"
  | "favourite-agent"
  | "buddy"
  | "steering"
  | "approvals"
  | "agent-fs-comments"
  | "words-typed";

/**
 * One fact about a person, already gated. Gates: top-model 10+ sessions,
 * favourite-agent 10+ tasks, buddy 5+ shared Slack threads, steering 5+
 * messages, approvals 5+ answered, agent-fs-comments 5+ comments sent to the
 * swarm, words-typed 10+ dashboard or chat asks.
 */
export interface PersonExtra {
  id: PersonExtraId;
  /**
   * The number. top-model: share of the person's tokens, 0 to 100.
   * favourite-agent: tasks. buddy: shared threads. steering: messages.
   * approvals: answered. agent-fs-comments: comments. words-typed: words.
   */
  value: number;
  /** A model id, an agent name or a buddy's display name. Null for pure counts. Slide only. */
  title: string | null;
  /** The model's maker or a task source, for a brand mark. Null otherwise. */
  source: string | null;
  /** How strong the fact is, 0 to 1, for the order. */
  strength: number;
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
