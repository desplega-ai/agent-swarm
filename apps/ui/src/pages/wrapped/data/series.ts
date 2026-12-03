// Pure math over the query rows: the window, the daily and hourly series, the cast awards.

import type { CastAward, WrappedDay, WrappedWindow } from "../types";

const DAY_MS = 24 * 60 * 60 * 1000;
/** A growth multiple needs at least this many months with tasks. */
export const MIN_GROWTH_MONTHS = 2;
/** frugal and deep-thinker need at least this share of the top agent's tasks. */
export const AWARD_MIN_SHARE_OF_TOP = 0.05;
/** Hours 0 to 5 count as night. */
const NIGHT_END_HOUR = 6;

/**
 * The calendar year in the viewer's current UTC offset. `to` is the earlier
 * of now and the next January 1, and never before `from`.
 */
export function wrappedWindow(year: number, offsetMinutes: number, nowMs: number): WrappedWindow {
  const shift = offsetMinutes * 60_000;
  const from = Date.UTC(year, 0, 1) - shift;
  const next = Date.UTC(year + 1, 0, 1) - shift;
  const to = Math.max(from, Math.min(nowMs, next));
  return { year, from: new Date(from).toISOString(), to: new Date(to).toISOString() };
}

function dayNumber(date: string): number {
  return Math.round(Date.parse(`${date}T00:00:00Z`) / DAY_MS);
}

/** 12 totals, January first, from `YYYY-MM-DD` days. */
export function monthTotals(days: readonly WrappedDay[]): number[] {
  const months = new Array<number>(12).fill(0);
  for (const day of days) {
    const month = Number(day.date.slice(5, 7)) - 1;
    if (month >= 0 && month < 12) months[month] += day.tasks;
  }
  return months;
}

/** The day with the most tasks; the earliest one on a tie. Null without tasks. */
export function busiestDay(days: readonly WrappedDay[]): WrappedDay | null {
  let best: WrappedDay | null = null;
  for (const day of days) {
    if (day.tasks <= 0) continue;
    if (!best || day.tasks > best.tasks || (day.tasks === best.tasks && day.date < best.date)) {
      best = day;
    }
  }
  return best;
}

/** Longest run of consecutive calendar days in `dates` (`YYYY-MM-DD`, any order). */
export function longestStreak(dates: readonly string[]): number {
  const sorted = [...new Set(dates.map(dayNumber))].sort((a, b) => a - b);
  let best = 0;
  let run = 0;
  for (let i = 0; i < sorted.length; i++) {
    run = i > 0 && sorted[i] - sorted[i - 1] === 1 ? run + 1 : 1;
    best = Math.max(best, run);
  }
  return best;
}

/** Busiest month divided by the first month with tasks. Null below `MIN_GROWTH_MONTHS`. */
export function growthMultiple(byMonth: readonly number[]): number | null {
  const withTasks = byMonth.filter((n) => n > 0);
  if (withTasks.length < MIN_GROWTH_MONTHS) return null;
  return Math.max(...withTasks) / withTasks[0];
}

/** One cell of the weekday by hour grid. `weekday` is 0 = Sunday, as SQL returns it. */
export interface HourCell {
  weekday: number;
  hour: number;
  tasks: number;
}

export interface HourSummary {
  /** 24 values, hour 0 first. */
  byHour: number[];
  /** Null without tasks. */
  peakHour: number | null;
  /** 0 = Monday. Null without tasks. */
  busiestWeekday: number | null;
  /** 0 to 100. Null without tasks. */
  nightPct: number | null;
  /** 0 to 100. Null without tasks. */
  weekendPct: number | null;
  total: number;
}

function argMax(values: readonly number[]): number | null {
  let best: number | null = null;
  for (let i = 0; i < values.length; i++) {
    if (values[i] > 0 && (best === null || values[i] > values[best])) best = i;
  }
  return best;
}

export function summarizeHours(cells: readonly HourCell[]): HourSummary {
  const byHour = new Array<number>(24).fill(0);
  // Monday first: SQL weekday 1 (Monday) becomes 0, 0 (Sunday) becomes 6.
  const byWeekday = new Array<number>(7).fill(0);
  let total = 0;
  let night = 0;
  let weekend = 0;
  for (const cell of cells) {
    if (cell.hour < 0 || cell.hour > 23 || cell.weekday < 0 || cell.weekday > 6) continue;
    byHour[cell.hour] += cell.tasks;
    byWeekday[(cell.weekday + 6) % 7] += cell.tasks;
    total += cell.tasks;
    if (cell.hour < NIGHT_END_HOUR) night += cell.tasks;
    if (cell.weekday === 0 || cell.weekday === 6) weekend += cell.tasks;
  }
  const pct = (n: number) => (total > 0 ? (n / total) * 100 : null);
  return {
    byHour,
    peakHour: argMax(byHour),
    busiestWeekday: argMax(byWeekday),
    nightPct: pct(night),
    weekendPct: pct(weekend),
    total,
  };
}

/**
 * Awards for a cast sorted by tasks, most first. workhorse: the first agent.
 * frugal: the lowest cost per task, deep-thinker: the highest, both among the
 * agents with a known cost and at least `AWARD_MIN_SHARE_OF_TOP` of the top
 * agent's tasks. One award per agent at most.
 */
export function castAwards(
  members: readonly { tasks: number; costPerTaskUsd: number | null }[],
): (CastAward | null)[] {
  const awards: (CastAward | null)[] = members.map(() => null);
  if (members.length === 0 || members[0].tasks <= 0) return awards;
  awards[0] = "workhorse";
  const floor = members[0].tasks * AWARD_MIN_SHARE_OF_TOP;
  const pick = (better: (a: number, b: number) => boolean): number | null => {
    let best: number | null = null;
    members.forEach((m, i) => {
      if (awards[i] !== null || m.costPerTaskUsd === null || m.tasks < floor) return;
      const bestCost = best === null ? null : members[best].costPerTaskUsd;
      if (bestCost === null || better(m.costPerTaskUsd, bestCost)) best = i;
    });
    return best;
  };
  const frugal = pick((a, b) => a < b);
  if (frugal !== null) awards[frugal] = "frugal";
  const deep = pick((a, b) => a > b);
  if (deep !== null) awards[deep] = "deep-thinker";
  return awards;
}
