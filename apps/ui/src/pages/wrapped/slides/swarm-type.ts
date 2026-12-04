// The swarm type: a 4-letter code from four axes, each decided by numbers the
// Wrapped already loads. Pure, so the thresholds are testable.

import type { SwarmWrapped } from "../types";

/** Hours that count as night: 00:00 up to 07:00, local. */
export const NIGHT_HOURS = 7;

/**
 * The bar of each axis, in the unit of its measure (0 to 100). At or past the
 * bar the swarm gets pole A. `max` is where the meter reaches its end.
 */
export const TYPE_BARS = {
  /** Share of tasks started between 00:00 and 07:00. A steady 24-hour swarm sits near 29%. */
  night: { bar: 20, max: 45 },
  /** Share of Slack threads with one person. */
  solo: { bar: 50, max: 100 },
  /** Share of tasks a person asked for (not a schedule or a workflow). */
  talk: { bar: 67, max: 100 },
  /** The top model's share of all tokens. */
  one: { bar: 50, max: 100 },
} as const;

export type TypeAxisKey = keyof typeof TYPE_BARS;

export interface TypeAxis {
  key: TypeAxisKey;
  /** The two poles: [letter, word]. Pole A first. */
  poles: readonly [readonly [string, string], readonly [string, string]];
  /** The measure, 0 to 100, toward pole A. */
  value: number;
  /** True when the swarm got pole A. */
  isA: boolean;
  /** Where the meter's dot sits: 0 = all pole A, 1 = all pole B, 0.5 = on the bar. */
  position: number;
}

export interface SwarmType {
  /** For example "NSTM". */
  code: string;
  /** For example "The Night Explorer". */
  name: string;
  /** One short line about that kind of swarm. */
  line: string;
  axes: TypeAxis[];
}

const POLES: Record<TypeAxisKey, TypeAxis["poles"]> = {
  night: [
    ["N", "Night"],
    ["D", "Day"],
  ],
  solo: [
    ["S", "Solo"],
    ["C", "Crew"],
  ],
  talk: [
    ["T", "Talk"],
    ["A", "Auto"],
  ],
  one: [
    ["O", "One"],
    ["M", "Many"],
  ],
};

/** Every code has a short, kind name. Order: Night/Day, Solo/Crew, Talk/Auto, One/Many. */
export const TYPE_NAMES: Record<string, string> = {
  NSTO: "The Midnight Duet",
  NSTM: "The Night Explorer",
  NSAO: "The Night Machine",
  NSAM: "The Night Lab",
  NCTO: "The Night Club",
  NCTM: "The Night Market",
  NCAO: "The Night Factory",
  NCAM: "The Night Orchestra",
  DSTO: "The Daylight Duet",
  DSTM: "The Day Explorer",
  DSAO: "The Steady Machine",
  DSAM: "The Bright Lab",
  DCTO: "The Round Table",
  DCTM: "The Town Square",
  DCAO: "The Assembly Line",
  DCAM: "The Grand Orchestra",
};

/** One short, kind line per code: what living in that swarm is like. */
export const TYPE_LINES: Record<string, string> = {
  NSTO: "One person, one model, deep talks after dark.",
  NSTM: "Late nights, solo chats, a new model for every idea.",
  NSAO: "Runs itself all night on one trusty model.",
  NSAM: "Experiments that run while the lights are off.",
  NCTO: "The whole crew, chatting late, all on one model.",
  NCTM: "Busy, social, after hours, something for everyone.",
  NCAO: "A team that leaves the lights on and the line running.",
  NCAM: "Many players, many models, all playing in the dark.",
  DSTO: "One person and one model, talking it through by day.",
  DSTM: "Daytime chats that try every model on the shelf.",
  DSAO: "Quiet, on time, and very good at its job.",
  DSAM: "Daytime runs, many models, always testing something.",
  DCTO: "The team talks it out, one model takes the notes.",
  DCTM: "Everyone talks, and every model listens.",
  DCAO: "A team that built the line and lets it run.",
  DCAM: "Many hands, many models, one big daytime show.",
};

const clamp01 = (n: number) => Math.max(0, Math.min(1, n));

/** The meter position: the bar sits in the middle, each side scales to its own range. */
export function meterPosition(value: number, bar: number, max: number): number {
  if (value >= bar) return 0.5 - 0.5 * clamp01(max > bar ? (value - bar) / (max - bar) : 1);
  return 0.5 + 0.5 * clamp01(bar > 0 ? (bar - value) / bar : 1);
}

function axis(key: TypeAxisKey, value: number): TypeAxis {
  const { bar, max } = TYPE_BARS[key];
  return {
    key,
    poles: POLES[key],
    value,
    isA: value >= bar,
    position: meterPosition(value, bar, max),
  };
}

/** Share of tasks started at night, 0 to 100. Null without an hour histogram. */
export function nightShare(tasksByHour: readonly number[] | null | undefined): number | null {
  if (!tasksByHour || tasksByHour.length !== 24) return null;
  const total = tasksByHour.reduce((a, b) => a + b, 0);
  if (total <= 0) return null;
  const night = tasksByHour.slice(0, NIGHT_HOURS).reduce((a, b) => a + b, 0);
  return (night / total) * 100;
}

/** Tasks started at night: the "While you slept" count. Null without an hour histogram. */
export function nightTasks(tasksByHour: readonly number[] | null | undefined): number | null {
  if (!tasksByHour || tasksByHour.length !== 24) return null;
  return tasksByHour.slice(0, NIGHT_HOURS).reduce((a, b) => a + b, 0);
}

/** Share of tasks a person asked for, 0 to 100: all tasks less schedule runs and workflow tasks. */
function talkShare(w: SwarmWrapped): number | null {
  const total = w.climb?.totalTasks ?? 0;
  const items = w.shipLog?.items;
  if (total > 0 && items) {
    const auto = items
      .filter((item) => item.id === "scheduled-runs" || item.id === "workflow-tasks")
      .reduce((sum, item) => sum + item.count, 0);
    return 100 - Math.min(100, (auto / total) * 100);
  }
  // No ship log: tasks with no human behind them say the same thing.
  return w.rhythm?.humanFreePct != null ? 100 - w.rhythm.humanFreePct : null;
}

/** Share of Slack threads with one person. Without Slack, one person in the year is solo. */
function soloShare(w: SwarmWrapped): number | null {
  if (w.together) return w.together.soloPct;
  if (w.climb?.people != null && w.climb.people > 0) return w.climb.people <= 1 ? 100 : 0;
  return null;
}

/** The swarm's type. Null when an axis has no number to decide it. */
export function swarmType(w: SwarmWrapped): SwarmType | null {
  const night = nightShare(w.rhythm?.tasksByHour);
  const solo = soloShare(w);
  const talk = talkShare(w);
  const one = w.models?.top[0]?.sharePct ?? null;
  if (night === null || solo === null || talk === null || one === null) return null;
  const axes = [axis("night", night), axis("solo", solo), axis("talk", talk), axis("one", one)];
  const code = axes.map((a) => (a.isA ? a.poles[0][0] : a.poles[1][0])).join("");
  return { code, name: TYPE_NAMES[code] ?? "The Swarm", line: TYPE_LINES[code] ?? "", axes };
}
