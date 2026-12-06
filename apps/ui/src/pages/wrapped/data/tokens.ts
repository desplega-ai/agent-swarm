// Pure math for the token chapters: tokens, model eras, words and the year
// heat strip. Each builder takes parsed rows (null when the query failed) and
// returns null below its gate.

import type {
  EraMonth,
  HeatStrip,
  ModelEra,
  ModelEras,
  TokenDay,
  TokensChapter,
  WordsChapter,
} from "../types";
import type { CostMonthRow } from "./queries";
import type { ModelMonthRow, TalliesRow, TokenDayRow } from "./queries-extra";
import { canonicalModel, vendorOf } from "./text";

const sum = (values: readonly number[]) => values.reduce((total, n) => total + n, 0);
const share = (part: number, whole: number) => (whole > 0 ? (part / whole) * 100 : 0);

// ---- Real-world units ----
// Constants from llm-wrapped (src/economy.mjs, MIT license,
// https://github.com/afloresep/llm-wrapped). They are rough on purpose.

/** One long novel, in tokens: their "War and Peace" figure (about 587,000 words). */
export const TOKENS_PER_NOVEL = 750_000;
/** English words per output token. */
export const WORDS_PER_TOKEN = 0.75;
/** Words per minute of a steady adult reader. */
export const READING_WPM = 250;

// ---- Tokens ----

/** The tokens chapter needs this many tokens in the year. */
export const MIN_TOKENS = 1_000_000;
/** The median tokens per task needs this many completed tasks with sessions. */
export const MIN_FINISHED_TASKS = 20;

/** Tokens per canonical model, most first. */
function mergeTokens(
  rows: readonly { model: string | null; tokens: number }[],
): [string, number][] {
  const merged = new Map<string, number>();
  for (const row of rows) {
    const model = canonicalModel(row.model);
    if (model) merged.set(model, (merged.get(model) ?? 0) + row.tokens);
  }
  return [...merged.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

/** The day with the most tokens and its top model. Null without day rows. */
export function peakTokenDay(rows: readonly TokenDayRow[] | null): TokenDay | null {
  const days = (rows ?? []).filter((row) => row.kind === "day" && row.day && row.tokens > 0);
  if (days.length === 0) return null;
  const top = days.reduce((best, row) =>
    row.tokens > best.tokens || (row.tokens === best.tokens && row.day < best.day) ? row : best,
  );
  const model = mergeTokens((rows ?? []).filter((r) => r.kind === "peak" && r.day === top.day))[0];
  return {
    date: top.day,
    tokens: top.tokens,
    model: model?.[0] ?? null,
    vendor: model ? vendorOf(model[0]) : null,
  };
}

export function buildTokens(
  months: readonly CostMonthRow[] | null,
  days: readonly TokenDayRow[] | null,
  tallies: TalliesRow | null,
): TokensChapter | null {
  if (!months) return null;
  const input = sum(months.map((m) => m.input));
  const output = sum(months.map((m) => m.output));
  const cacheRead = sum(months.map((m) => m.cacheRead));
  const cacheWrite = sum(months.map((m) => m.cacheWrite));
  const total = input + output + cacheRead + cacheWrite;
  if (total < MIN_TOKENS) return null;
  const promptSide = input + cacheRead + cacheWrite;
  const enoughTasks = tallies !== null && tallies.finishedTasks >= MIN_FINISHED_TASKS;
  return {
    total,
    input,
    output,
    cacheRead,
    cacheWrite,
    cacheHitPct: promptSide > 0 ? share(cacheRead, promptSide) : null,
    peakDay: peakTokenDay(days),
    medianTaskTokens: enoughTasks ? tallies.medianTaskTokens : null,
    finishedTasks: tallies ? tallies.finishedTasks : null,
    novels: total / TOKENS_PER_NOVEL,
    readingHours: (output * WORDS_PER_TOKEN) / READING_WPM / 60,
  };
}

// ---- Words ----

export const MIN_TYPED_ASKS = 20;
export const MIN_TYPED_WORDS = 500;

export function buildWords(tallies: TalliesRow | null): WordsChapter | null {
  if (!tallies) return null;
  const { typedAsks, typedWords, writtenTokens } = tallies;
  if (typedAsks < MIN_TYPED_ASKS || typedWords < MIN_TYPED_WORDS || writtenTokens <= 0) return null;
  const writtenWords = Math.round(writtenTokens * WORDS_PER_TOKEN);
  return { typedWords, typedAsks, writtenWords, ratio: writtenWords / typedWords };
}

// ---- Eras ----

/** A month's top model leads it from this share of the month's tokens. Below it, the month is mixed. */
export const ERA_LEADER_SHARE = 0.4;
/** An era under this share of the year's tokens folds into a neighbour. */
export const ERA_MIN_SHARE = 0.05;
export const MAX_ERAS = 4;
export const MIN_ERAS = 2;

interface Run {
  start: number;
  end: number;
  byModel: Map<string, number>;
  total: number;
  /** The leader, or null for a mixed run. */
  key: string | null;
  /** The top model, even when it does not lead. */
  top: string | null;
  topShare: number;
}

function classify(byModel: ReadonlyMap<string, number>) {
  const ranked = [...byModel.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const total = sum(ranked.map(([, t]) => t));
  const [top, topTokens] = ranked[0] ?? [null, 0];
  const topShare = total > 0 ? topTokens / total : 0;
  return { total, top, topShare, key: topShare >= ERA_LEADER_SHARE ? top : null };
}

function merge(into: Run, from: Run): void {
  for (const [model, tokens] of from.byModel) {
    into.byModel.set(model, (into.byModel.get(model) ?? 0) + tokens);
  }
  into.start = Math.min(into.start, from.start);
  into.end = Math.max(into.end, from.end);
  Object.assign(into, classify(into.byModel));
}

/** Neighbouring runs with the same leader become one. */
function coalesce(runs: Run[]): Run[] {
  const out: Run[] = [];
  for (const run of runs) {
    const prev = out[out.length - 1];
    if (prev && prev.key === run.key) merge(prev, run);
    else out.push(run);
  }
  return out;
}

/** Eras from monthly per-model tokens. See `ModelEras` for the rule. */
export function detectEras(byMonth: readonly ReadonlyMap<string, number>[]): ModelEra[] {
  let runs: Run[] = [];
  byMonth.forEach((models, i) => {
    const c = classify(models);
    if (c.total <= 0) return;
    runs.push({ start: i + 1, end: i + 1, byModel: new Map(models), ...c });
  });
  runs = coalesce(runs);
  const year = sum(runs.map((run) => run.total));
  while (runs.length > 1) {
    let smallest = 0;
    for (let i = 1; i < runs.length; i++) if (runs[i].total < runs[smallest].total) smallest = i;
    if (runs.length <= MAX_ERAS && runs[smallest].total >= year * ERA_MIN_SHARE) break;
    const left = runs[smallest - 1];
    const right = runs[smallest + 1];
    // The loop runs with 2 or more runs, so one neighbour exists.
    const target = (!right || (left && left.total >= right.total) ? left : right) as Run;
    merge(target, runs[smallest]);
    runs.splice(smallest, 1);
    runs = coalesce(runs);
  }
  return runs.map((run) => ({
    fromMonth: run.start,
    toMonth: run.end,
    model: run.key,
    vendor: run.key ? vendorOf(run.key) : null,
    sharePct: run.topShare * 100,
    tokens: run.total,
    yearPct: share(run.total, year),
  }));
}

/** Monthly tokens of `series` plus "other", and the eras. Null below 2 eras. */
export function buildEras(
  rows: readonly ModelMonthRow[],
  series: readonly string[],
): ModelEras | null {
  const byMonth = Array.from({ length: 12 }, () => new Map<string, number>());
  for (const row of rows) {
    const model = canonicalModel(row.model);
    const month = byMonth[row.month - 1];
    if (!model || !month || row.tokens <= 0) continue;
    month.set(model, (month.get(model) ?? 0) + row.tokens);
  }
  const eras = detectEras(byMonth);
  if (eras.length < MIN_ERAS) return null;
  const months: EraMonth[] = byMonth.map((models, i) => {
    const byModel = series.map((model) => models.get(model) ?? 0);
    return {
      month: i + 1,
      byModel,
      other: sum([...models.values()]) - sum(byModel),
    };
  });
  return { series: [...series], months, eras };
}

// ---- Heat strip ----

/** The strip needs this many active days. */
export const MIN_HEAT_DAYS = 14;

const DAY_MS = 24 * 60 * 60 * 1000;

function daysInYear(year: number): number {
  return (Date.UTC(year + 1, 0, 1) - Date.UTC(year, 0, 1)) / DAY_MS;
}

/** Index of a local `YYYY-MM-DD` in its year, 0 = January 1. Null for another year or bad text. */
function dayIndex(date: string, year: number): number | null {
  const [y, m, d] = date.split("-").map(Number);
  if (y !== year || !m || !d) return null;
  return Math.round((Date.UTC(y, m - 1, d) - Date.UTC(year, 0, 1)) / DAY_MS);
}

/**
 * One level per day of the year from per-day values: 0 for no activity, else
 * 1 to 4 by the quartile of the value's rank among the active days. Equal
 * values share a level. Null below `MIN_HEAT_DAYS` active days.
 */
export function heatStrip(
  year: number,
  days: readonly { date: string; value: number }[],
  basis: HeatStrip["basis"],
): HeatStrip | null {
  const values = new Array<number>(daysInYear(year)).fill(0);
  for (const day of days) {
    const i = dayIndex(day.date, year);
    if (i !== null && i >= 0 && i < values.length && day.value > 0) values[i] += day.value;
  }
  const active = values.filter((v) => v > 0).sort((a, b) => a - b);
  if (active.length < MIN_HEAT_DAYS) return null;
  const rank = (v: number) => {
    // The first index of `v`: equal values get the same rank.
    let lo = 0;
    let hi = active.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (active[mid] < v) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const levels = values.map((v) =>
    v > 0 ? Math.min(4, 1 + Math.floor((4 * rank(v)) / active.length)) : 0,
  );
  let peakIndex = 0;
  values.forEach((v, i) => {
    if (v > values[peakIndex]) peakIndex = i;
  });
  const streak = { start: 0, days: 0 };
  let runStart = -1;
  values.forEach((v, i) => {
    if (v <= 0) {
      runStart = -1;
      return;
    }
    if (runStart < 0) runStart = i;
    if (i - runStart + 1 > streak.days) {
      streak.start = runStart;
      streak.days = i - runStart + 1;
    }
  });
  return { basis, levels, peakIndex, streak };
}

/** Tokens per day when enough days have them, else tasks per day. */
export function buildHeat(
  year: number,
  tokenRows: readonly TokenDayRow[] | null,
  taskDays: readonly { date: string; tasks: number }[] | null,
): HeatStrip | null {
  const tokenDays = (tokenRows ?? [])
    .filter((row) => row.kind === "day")
    .map((row) => ({ date: row.day, value: row.tokens }));
  return (
    heatStrip(year, tokenDays, "tokens") ??
    heatStrip(
      year,
      (taskDays ?? []).map((d) => ({ date: d.date, value: d.tasks })),
      "tasks",
    )
  );
}
