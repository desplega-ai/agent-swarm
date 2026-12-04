// Awards: a pool of rules, each one number against a bar. The earned ones are
// ranked by how far past the bar they are. No rule reads prompt text.
//
// The bar plus "extreme value" ranking, linear or logarithmic, follows the
// awards card of llm-wrapped (src/awards.mjs, MIT license). Names, bars and
// rules here are our own.

import { PERSON_AWARD_LABELS } from "../ship-labels";
import type {
  PersonAward,
  PersonAwardId,
  PersonaId,
  PersonExtra,
  SwarmAward,
  SwarmAwardId,
  SwarmWrapped,
  WrappedAward,
} from "../types";

type Scale = "lin" | "log";

interface Rule<Id extends string, In> {
  id: Id;
  /** The one number. Null or undefined when unknown: the award is not earned. */
  value: (input: In) => number | null | undefined;
  /** Earned at or above this value. */
  bar: number;
  /** The value that scores 1. */
  extreme: number;
  /** `log` for open-ended counts, `lin` for shares. */
  scale: Scale;
  /** The local day the number belongs to, for a one-day number. */
  date?: (input: In) => string | null | undefined;
  /**
   * True when the number is already the headline of a chapter that shows. Such
   * an award ranks at half its score, so the awards say something new.
   */
  repeats?: (input: In) => boolean;
}

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));

/** 0 at the bar, 1 at the extreme value. */
export function awardScore(value: number, bar: number, extreme: number, scale: Scale): number {
  if (scale === "lin") return clamp01((value - bar) / (extreme - bar));
  return value > 0 ? clamp01(Math.log(value / bar) / Math.log(extreme / bar)) : 0;
}

/** Every earned award, best first. Ties keep the pool order. */
function earned<Id extends string, In>(
  rules: readonly Rule<Id, In>[],
  input: In,
): WrappedAward<Id>[] {
  const out: { award: WrappedAward<Id>; rank: number }[] = [];
  for (const rule of rules) {
    const value = rule.value(input);
    if (value === null || value === undefined || !Number.isFinite(value) || value < rule.bar) {
      continue;
    }
    const score = awardScore(value, rule.bar, rule.extreme, rule.scale);
    out.push({
      award: {
        id: rule.id,
        value,
        threshold: rule.bar,
        score,
        ...(rule.date ? { date: rule.date(input) ?? null } : {}),
      },
      rank: rule.repeats?.(input) ? score / 2 : score,
    });
  }
  return out.sort((a, b) => b.rank - a.rank).map((entry) => entry.award);
}

// ---- Swarm ----

export const SWARM_AWARDS_SHOWN = 4;
/** Below this many earned awards, the awards slide is skipped. */
export const MIN_SWARM_AWARDS = 2;

/** The built chapters plus the tallies that have no chapter of their own. */
export type SwarmAwardInput = Omit<SwarmWrapped, "window" | "awards"> & {
  /** Steering messages people sent. Null when unknown. */
  steering: number | null;
  /** Approvals people answered. Null when unknown. */
  approvals: number | null;
};

const sum = (values: readonly number[]) => values.reduce((total, n) => total + n, 0);

/** Share of the tasks in the local hours 00:00 to 05:59, 0 to 100. */
function nightShare(w: SwarmAwardInput): number | null {
  const hours = w.rhythm?.tasksByHour;
  const total = hours ? sum(hours) : 0;
  return hours && total > 0 ? (sum(hours.slice(0, 6)) / total) * 100 : null;
}

/** Share of the tasks on Saturday or Sunday, 0 to 100. Rows are Monday first. */
function weekendShare(w: SwarmAwardInput): number | null {
  const rows = w.rhythm?.tasksByWeekdayHour;
  const total = rows ? sum(rows.map(sum)) : 0;
  return rows && total > 0 ? (sum(rows.slice(5).map(sum)) / total) * 100 : null;
}

// Bars fit a small team's first year; extremes fit a large swarm's, so a
// busy swarm still ranks its awards instead of scoring them all 1.
export const SWARM_AWARD_RULES: readonly Rule<SwarmAwardId, SwarmAwardInput>[] = [
  { id: "cache-hoarder", value: (w) => w.tokens?.cacheHitPct, bar: 80, extreme: 98, scale: "lin" },
  {
    id: "model-sommelier",
    value: (w) => w.models?.distinctModels,
    bar: 8,
    extreme: 80,
    scale: "log",
    repeats: (w) => w.models !== null,
  },
  {
    id: "ride-or-die",
    value: (w) => w.models?.top[0]?.sharePct,
    bar: 70,
    extreme: 100,
    scale: "lin",
  },
  { id: "night-shift", value: nightShare, bar: 15, extreme: 40, scale: "lin" },
  // Even spread is 2 of 7 days (29%): the bar sits near it, the score grows past it.
  { id: "no-days-off", value: weekendShare, bar: 25, extreme: 45, scale: "lin" },
  { id: "hive-mind", value: (w) => w.cast?.biggestCrew, bar: 10, extreme: 200, scale: "log" },
  { id: "unbroken-chain", value: (w) => w.heat?.streak.days, bar: 30, extreme: 365, scale: "log" },
  { id: "autopilot", value: (w) => w.rhythm?.humanFreePct, bar: 30, extreme: 90, scale: "lin" },
  { id: "backseat-drivers", value: (w) => w.steering, bar: 50, extreme: 5000, scale: "log" },
  { id: "gatekeepers", value: (w) => w.approvals, bar: 20, extreme: 1000, scale: "log" },
  {
    id: "elephant-memory",
    value: (w) => w.memory?.memories,
    bar: 500,
    extreme: 100_000,
    scale: "log",
    repeats: (w) => w.memory !== null,
  },
  { id: "relay-team", value: (w) => w.models?.handoffs, bar: 20, extreme: 50_000, scale: "log" },
  {
    id: "token-furnace",
    value: (w) => w.tokens?.total,
    bar: 1e9,
    extreme: 1e12,
    scale: "log",
    repeats: (w) => w.tokens !== null,
  },
  {
    id: "chatterbox",
    value: (w) => w.words?.ratio,
    bar: 20,
    extreme: 2000,
    scale: "log",
    repeats: (w) => w.words !== null,
  },
  {
    id: "group-chat",
    value: (w) => w.together?.sharedThreads,
    bar: 20,
    extreme: 1000,
    scale: "log",
    repeats: (w) => w.together !== null,
  },
  {
    id: "lucid-dreamer",
    value: (w) => w.memory?.dreaming?.nights,
    bar: 30,
    extreme: 365,
    scale: "log",
    repeats: (w) => !!w.memory?.dreaming,
  },
  {
    id: "clockwork",
    value: (w) => w.shipLog?.items.find((item) => item.id === "scheduled-runs")?.count,
    bar: 500,
    extreme: 100_000,
    scale: "log",
  },
];

/** The top 4 earned swarm awards. Null below 2 earned. */
export function pickSwarmAwards(input: SwarmAwardInput): SwarmAward[] | null {
  const all = earned(SWARM_AWARD_RULES, input);
  return all.length >= MIN_SWARM_AWARDS ? all.slice(0, SWARM_AWARDS_SHOWN) : null;
}

// ---- Person ----

export const PERSON_AWARDS_SHOWN = 3;
/** Shares of a handful of asks are noise: a person needs this many direct asks for any award. */
export const MIN_AWARD_ASKS = 10;

export interface PersonAwardInput {
  directAsks: number;
  nightPct: number | null;
  earlyPct: number | null;
  weekendPct: number | null;
  fanOut: number | null;
  agentsReached: number | null;
  prLinks: number | null;
  /** Longest run of local days with a direct ask. */
  streakDays: number | null;
  steering: number | null;
  approvals: number | null;
  /** Direct asks on the person's busiest local day. */
  biggestDay: number | null;
  /** That day, local `YYYY-MM-DD`. */
  biggestDate?: string | null;
  /** Words typed in dashboard and chat asks. */
  words: number | null;
  listValueUsd: number | null;
}

export const PERSON_AWARD_RULES: readonly Rule<PersonAwardId, PersonAwardInput>[] = [
  { id: "night-shift", value: (p) => p.nightPct, bar: 15, extreme: 40, scale: "lin" },
  { id: "dawn-patrol", value: (p) => p.earlyPct, bar: 20, extreme: 50, scale: "lin" },
  { id: "no-days-off", value: (p) => p.weekendPct, bar: 25, extreme: 50, scale: "lin" },
  { id: "crew-boss", value: (p) => p.fanOut, bar: 3, extreme: 30, scale: "log" },
  { id: "agent-collector", value: (p) => p.agentsReached, bar: 10, extreme: 100, scale: "log" },
  { id: "merge-magnet", value: (p) => p.prLinks, bar: 50, extreme: 10_000, scale: "log" },
  { id: "unbroken-chain", value: (p) => p.streakDays, bar: 10, extreme: 365, scale: "log" },
  { id: "backseat-driver", value: (p) => p.steering, bar: 20, extreme: 2000, scale: "log" },
  { id: "gatekeeper", value: (p) => p.approvals, bar: 10, extreme: 500, scale: "log" },
  {
    id: "rush-hour",
    value: (p) => p.biggestDay,
    date: (p) => p.biggestDate,
    bar: 30,
    extreme: 1000,
    scale: "log",
  },
  { id: "wordsmith", value: (p) => p.words, bar: 5000, extreme: 200_000, scale: "log" },
  { id: "big-ticket", value: (p) => p.listValueUsd, bar: 1000, extreme: 250_000, scale: "log" },
];

/**
 * The top 3 earned person awards. An award that restates the persona is
 * skipped. Empty below `MIN_AWARD_ASKS` direct asks.
 */
export function pickPersonAwards(
  input: PersonAwardInput,
  persona: PersonaId | null,
): PersonAward[] {
  if (input.directAsks < MIN_AWARD_ASKS) return [];
  return earned(PERSON_AWARD_RULES, input)
    .filter((award) => !persona || PERSON_AWARD_LABELS[award.id].persona !== persona)
    .slice(0, PERSON_AWARDS_SHOWN);
}

/** The extras without the facts an award already states. */
export function withoutAwarded(
  extras: PersonExtra[],
  awards: readonly PersonAward[],
): PersonExtra[] {
  const said = new Set(awards.map((award) => PERSON_AWARD_LABELS[award.id].extra));
  return extras.filter((extra) => !said.has(extra.id));
}
