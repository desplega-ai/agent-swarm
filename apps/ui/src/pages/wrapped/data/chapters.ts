// Pure math for the later chapters (models, together, memory, records) and the
// person extras. Each builder takes the parsed rows (null when the query
// failed) and returns null below its gate.

import { RECORD_LABELS } from "../ship-labels";
import type {
  BuddyPair,
  DreamingFacts,
  HarnessLine,
  MemoryChapter,
  MemoryPick,
  ModelLine,
  ModelStep,
  ModelsChapter,
  PersonExtra,
  RecordId,
  RecordsChapter,
  TogetherChapter,
  WrappedRecord,
} from "../types";
import type { SourceCountRow } from "./queries";
import type {
  AskMixRow,
  CommentsRow,
  DreamingRow,
  EngagementRow,
  HarnessRow,
  MemoryFactRow,
  ModelMonthRow,
  ModelRow,
  PairRow,
  RatingRow,
  RecordRow,
  ThreadsRow,
} from "./queries-extra";
import { canonicalModel, pickTitle, safeTitle, vendorOf } from "./text";
import { buildEras } from "./tokens";

const sum = (values: readonly number[]) => values.reduce((total, n) => total + n, 0);
const share = (part: number, whole: number) => (whole > 0 ? (part / whole) * 100 : 0);

// ---- Models ----

/** The models chapter needs this many distinct models. */
export const MIN_MODELS = 2;
export const TOP_MODELS = 5;
/** A harness below this share of the tasks is left out of the mix. */
export const MIN_HARNESS_PCT = 1;

/** Tokens and sessions per canonical model, most tokens first. */
export function mergeModels(rows: readonly ModelRow[]): ModelLine[] {
  const merged = new Map<string, { tokens: number; sessions: number }>();
  for (const row of rows) {
    const model = canonicalModel(row.model);
    if (!model) continue;
    const entry = merged.get(model) ?? { tokens: 0, sessions: 0 };
    entry.tokens += row.tokens;
    entry.sessions += row.sessions;
    merged.set(model, entry);
  }
  const total = sum([...merged.values()].map((m) => m.tokens));
  return [...merged.entries()]
    .map(([model, m]) => ({
      model,
      vendor: vendorOf(model),
      tokens: m.tokens,
      sessions: m.sessions,
      sharePct: share(m.tokens, total),
    }))
    .sort(
      (a, b) => b.tokens - a.tokens || b.sessions - a.sessions || a.model.localeCompare(b.model),
    );
}

export function buildModels(
  quarters: readonly ModelMonthRow[] | null,
  harnesses: readonly HarnessRow[] | null,
): ModelsChapter | null {
  if (!quarters) return null;
  const all = mergeModels(quarters).filter((m) => m.sessions > 0);
  if (all.length < MIN_MODELS) return null;

  const steps: ModelStep[] = [];
  for (let quarter = 1; quarter <= 4; quarter++) {
    const top = mergeModels(quarters.filter((row) => row.quarter === quarter))[0];
    if (top && top.tokens > 0) {
      steps.push({ quarter, model: top.model, vendor: top.vendor, sharePct: top.sharePct });
    }
  }
  const journey = new Set(steps.map((s) => s.model)).size >= 2 ? steps : null;

  const known = (harnesses ?? []).filter((row) => row.harness && row.tasks > 0);
  const knownTasks = sum(known.map((row) => row.tasks));
  const harnessLines: HarnessLine[] = known
    .map((row) => ({
      harness: row.harness as string,
      tasks: row.tasks,
      sharePct: share(row.tasks, knownTasks),
    }))
    .filter((line) => line.sharePct >= MIN_HARNESS_PCT)
    .sort((a, b) => b.tasks - a.tasks || a.harness.localeCompare(b.harness));
  const handoffs = harnesses?.[0]?.handoffs ?? 0;

  const top = all.slice(0, TOP_MODELS);
  return {
    distinctModels: all.length,
    top,
    journey,
    harnesses: harnessLines,
    handoffs: handoffs > 0 ? handoffs : null,
    eras: buildEras(
      quarters,
      top.map((m) => m.model),
    ),
  };
}

// ---- Together ----

/** The together chapter needs this many Slack threads with 2 or more people. */
export const MIN_SHARED_THREADS = 5;
export const TOP_BUDDIES = 3;

/** A display name for a user id. Never the id itself. */
export type NameOf = (userId: string) => string;

export function buildTogether(
  threads: ThreadsRow | null,
  pairs: readonly PairRow[] | null,
  nameOf: NameOf,
): TogetherChapter | null {
  if (!threads || threads.threads <= 0 || threads.shared < MIN_SHARED_THREADS) return null;
  const person = (userId: string) => ({ userId, name: nameOf(userId) });
  let crowdedThread: TogetherChapter["crowdedThread"] = null;
  if (threads.people !== null && threads.people >= 2) {
    const users = (threads.users ?? "").split(",").filter(Boolean);
    crowdedThread = {
      people: threads.people,
      tasks: threads.tasks ?? 0,
      names: users.map(nameOf),
      members: users.map(person),
      ...pickTitle(threads.title, null, threads.head),
      source: "slack",
    };
  }
  const buddies: BuddyPair[] = (pairs ?? [])
    .slice(0, TOP_BUDDIES)
    .map((pair) => ({ a: person(pair.userA), b: person(pair.userB), threads: pair.threads }));
  return {
    sharedThreads: threads.shared,
    threads: threads.threads,
    soloPct: share(threads.threads - threads.shared, threads.threads),
    crowdedThread,
    buddies,
  };
}

// ---- Memory ----

export const MIN_MEMORIES = 20;
export const MIN_RATINGS = 100;
export const MIN_CITATION_EVENTS = 100;
export const MIN_SELF_RATINGS = 20;
export const MIN_RECALLS = 10;
/** Rating events a memory needs to be the most or least useful. */
export const MIN_PICK_RATINGS = 5;
export const MIN_DREAM_NIGHTS = 3;

function pick(row: MemoryFactRow | undefined, min: number): MemoryPick | null {
  const title = safeTitle(row?.title ?? null);
  if (!row || !title || row.value === null || row.value < min) return null;
  return { title, value: Math.round(row.value) };
}

export function buildDreaming(rows: readonly DreamingRow[] | null): DreamingFacts | null {
  if (!rows || rows.length === 0) return null;
  const nights = rows[0].nights;
  if (nights < MIN_DREAM_NIGHTS) return null;
  const of = (...kinds: string[]) => rows.filter((row) => row.kind && kinds.includes(row.kind));
  const count = (...kinds: string[]) => sum(of(...kinds).map((row) => row.changes));
  // Instructions are the identity kind: its net change in characters.
  const instructions = of("identity");
  const net = sum(instructions.map((row) => row.charsCut + row.charsAdded));
  return {
    nights,
    changes: sum(rows.map((row) => row.changes)),
    memoriesCreated: count("memory-store"),
    memoriesEdited: count("memory-edit", "memory-rename"),
    memoriesForgotten: count("memory-delete"),
    skillChanges: count("skill"),
    instructionEdits: count("identity"),
    instructionCharsCut: net < 0 ? Math.round(-net) : 0,
  };
}

export function buildMemory(
  facts: readonly MemoryFactRow[] | null,
  ratings: readonly RatingRow[] | null,
  dreaming: readonly DreamingRow[] | null,
): MemoryChapter | null {
  const stats = facts?.find((row) => row.kind === "stats");
  if (!facts || !stats || stats.value === null || stats.value < MIN_MEMORIES) return null;
  const rater = (source: string) => ratings?.find((row) => row.source === source);
  const events = ratings ? sum(ratings.map((row) => row.events)) : 0;
  const cited = rater("implicit-citation");
  const self = rater("explicit-self");
  const mostUseful = pick(
    facts.find((row) => row.kind === "useful"),
    MIN_PICK_RATINGS,
  );
  let mostRecalled = pick(
    facts.find((row) => row.kind === "recalled"),
    MIN_RECALLS,
  );
  // One memory is often both: the "most useful" fact is the stronger line.
  if (mostRecalled && mostUseful && mostRecalled.title === mostUseful.title) mostRecalled = null;
  return {
    memories: stats.value,
    learnedThisYear: stats.extra ?? 0,
    curated: stats.extra2 ? stats.extra2 : null,
    ratings: events >= MIN_RATINGS ? events : null,
    citedPct:
      cited && cited.events >= MIN_CITATION_EVENTS ? share(cited.positive, cited.events) : null,
    selfUsefulPct:
      self && self.events >= MIN_SELF_RATINGS ? share(self.positive, self.events) : null,
    mostRecalled,
    mostUseful,
    leastUseful: pick(
      facts.find((row) => row.kind === "least"),
      MIN_PICK_RATINGS,
    ),
    dreaming: buildDreaming(dreaming),
  };
}

// ---- Records ----

/** The reel order: what Taras asked for first, records the other chapters already hint at last. */
export const RECORD_ORDER: readonly RecordId[] = [
  "fast-skill",
  "forgotten-skill",
  "most-viewed-page",
  "complex-app",
  "top-schedule",
  "costliest-task",
  "agent-fs-comments",
  "fastest-task",
  "longest-task",
  "versions",
];
export const MIN_RECORDS = 3;
export const MAX_RECORDS = 6;

const TASK_RECORDS: ReadonlySet<string> = new Set([
  "longest-task",
  "fastest-task",
  "costliest-task",
]);

function toRecord(row: RecordRow): WrappedRecord | null {
  const id = row.kind as RecordId;
  const labels = RECORD_LABELS[id];
  if (!labels || row.value === null || row.value < labels.min) return null;
  if (id === "fastest-task" && row.value <= 0) return null;
  if (id === "versions") {
    // `title` is the first version of the year, `head` the last.
    const span = row.title && row.head ? `${row.title} to ${row.head}` : null;
    return { id, value: row.value, title: span, titleSource: null, detail: null, source: null };
  }
  if (TASK_RECORDS.has(id)) {
    return {
      id,
      value: row.value,
      ...pickTitle(row.title, null, row.head),
      detail: row.detail,
      source: row.source,
    };
  }
  const title = safeTitle(row.title);
  const detail = row.detail === null ? null : Math.floor(row.detail);
  // A named record without a name says nothing. A schedule run count and the comment total stand alone.
  if (!title && id !== "top-schedule" && id !== "agent-fs-comments") return null;
  return { id, value: row.value, title, titleSource: null, detail, source: row.source };
}

/** The total of comments sent to the swarm, as a record row. */
export function commentsRecord(rows: readonly CommentsRow[] | null): RecordRow | null {
  if (!rows) return null;
  return {
    kind: "agent-fs-comments",
    title: null,
    head: null,
    source: null,
    value: sum(rows.map((row) => row.comments)),
    detail: null,
  };
}

export function buildRecords(rows: readonly (RecordRow | null)[]): RecordsChapter | null {
  const byId = new Map<RecordId, WrappedRecord>();
  for (const row of rows) {
    const record = row ? toRecord(row) : null;
    if (record && !byId.has(record.id)) byId.set(record.id, record);
  }
  const records = RECORD_ORDER.map((id) => byId.get(id))
    .filter((record): record is WrappedRecord => record !== undefined)
    .slice(0, MAX_RECORDS);
  return records.length >= MIN_RECORDS ? { records } : null;
}

// ---- Person extras ----

/** Asks per source from the ask mix rows: the input of `topSource`. */
export function sourceTotals(rows: readonly AskMixRow[]): SourceCountRow[] {
  const totals = new Map<string | null, number>();
  for (const row of rows) totals.set(row.source, (totals.get(row.source) ?? 0) + row.asks);
  return [...totals.entries()].map(([source, asks]) => ({ source, asks }));
}

export const MAX_EXTRAS = 6;
export const EXTRA_MIN = {
  modelSessions: 10,
  agentTasks: 10,
  buddyThreads: 5,
  steering: 5,
  approvals: 5,
  comments: 5,
  typedAsks: 10,
} as const;
/** The value at which a fact counts as fully strong (strength 1). */
const EXTRA_FULL = {
  buddyThreads: 30,
  steering: 100,
  approvals: 50,
  comments: 50,
  words: 50_000,
} as const;

const strength = (value: number, full: number) => Math.min(1, value / full);

export interface ExtrasInput {
  userId: string;
  models: readonly ModelRow[] | null;
  /** The person's top agent that is not a lead. */
  topAgent: { agentId: string; name: string; tasks: number } | null;
  /** All tasks of the person (direct and inherited), for the agent share. */
  totalTasks: number;
  pairs: readonly PairRow[] | null;
  engagement: EngagementRow | null;
  comments: readonly CommentsRow[] | null;
  mix: readonly AskMixRow[] | null;
  nameOf: NameOf;
}

export function buildExtras(p: ExtrasInput): PersonExtra[] {
  const extras: PersonExtra[] = [];
  const top = p.models ? mergeModels(p.models)[0] : undefined;
  if (top && top.sessions >= EXTRA_MIN.modelSessions) {
    extras.push({
      id: "top-model",
      value: top.sharePct,
      title: top.model,
      source: top.vendor,
      strength: top.sharePct / 100,
    });
  }
  if (p.topAgent && p.topAgent.tasks >= EXTRA_MIN.agentTasks) {
    extras.push({
      id: "favourite-agent",
      value: p.topAgent.tasks,
      title: p.topAgent.name,
      refId: p.topAgent.agentId,
      source: null,
      strength: p.totalTasks > 0 ? Math.min(1, p.topAgent.tasks / p.totalTasks) : 0,
    });
  }
  const pair = p.pairs?.find((row) => row.userA === p.userId || row.userB === p.userId);
  if (pair && pair.threads >= EXTRA_MIN.buddyThreads) {
    const buddy = pair.userA === p.userId ? pair.userB : pair.userA;
    extras.push({
      id: "buddy",
      value: pair.threads,
      title: p.nameOf(buddy),
      refId: buddy,
      source: "slack",
      strength: strength(pair.threads, EXTRA_FULL.buddyThreads),
    });
  }
  const count = (id: PersonExtra["id"], value: number | undefined, min: number, full: number) => {
    if (value !== undefined && value >= min) {
      extras.push({ id, value, title: null, source: null, strength: strength(value, full) });
    }
  };
  count("steering", p.engagement?.steering, EXTRA_MIN.steering, EXTRA_FULL.steering);
  count("approvals", p.engagement?.approvals, EXTRA_MIN.approvals, EXTRA_FULL.approvals);
  const comments = p.comments?.find((row) => row.userId === p.userId)?.comments;
  count("agent-fs-comments", comments, EXTRA_MIN.comments, EXTRA_FULL.comments);
  if (p.mix) {
    const typed = p.mix.filter((row) => row.source === "ui" || row.source === "chat");
    const words = sum(p.mix.map((row) => row.words));
    if (sum(typed.map((row) => row.asks)) >= EXTRA_MIN.typedAsks && words > 0) {
      extras.push({
        id: "words-typed",
        value: words,
        title: null,
        source: "ui",
        strength: strength(words, EXTRA_FULL.words),
      });
    }
  }
  return extras.sort((a, b) => b.strength - a.strength).slice(0, MAX_EXTRAS);
}
