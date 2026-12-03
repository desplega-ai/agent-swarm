import {
  CalendarClock,
  CircleDot,
  GitPullRequest,
  type LucideIcon,
  Mail,
  MessagesSquare,
  Sparkles,
  Workflow,
} from "lucide-react";
import { motion } from "motion/react";
import type { CSSProperties } from "react";
import { cn } from "@/lib/utils";
import { fmtHour, fmtInt, weekdayName } from "../format";
import { BigNumber, Caption, CountUp, Kicker, Reveal, SNAPPY, SWIFT } from "../parts";
import type { RhythmChapter, SessionLine } from "../types";
import { fmtLength, GrowBar, sessionLabel, useEnter } from "./slide-parts";
import "./slides.css";

const DAY_SHORT = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const AXIS = [0, 6, 12, 18];

/** A 7 x 24 grid with numbers in it, or null. The field can be missing on an older data layer. */
function weekGrid(rhythm: RhythmChapter): number[][] | null {
  const grid = rhythm.tasksByWeekdayHour;
  if (!Array.isArray(grid) || grid.length !== 7) return null;
  if (!grid.every((row) => Array.isArray(row) && row.length === 24)) return null;
  return grid.some((row) => row.some((v) => v > 0)) ? grid : null;
}

/**
 * Cell strength by rank, not by raw count: a swarm that runs all day still
 * shows its quiet and its busy hours apart. Zero stays empty.
 */
function strengthScale(grid: number[][]): (v: number) => number {
  const sorted = grid
    .flat()
    .filter((v) => v > 0)
    .sort((a, b) => a - b);
  const n = sorted.length;
  return (v) => {
    if (v <= 0 || n === 0) return 0;
    let lo = 0;
    let hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((sorted[mid] ?? 0) < v) lo = mid + 1;
      else hi = mid;
    }
    const rank = n === 1 ? 1 : lo / (n - 1);
    return 0.06 + 0.94 * rank ** 2.2;
  };
}

/**
 * The week as a heat map: 7 days down, 24 hours across. Cells pop in on a
 * diagonal sweep, the rush-hour column gets an outline, the hottest cell pings.
 */
function WeekHeat({
  grid,
  peakHour,
  busiestDay,
}: {
  grid: number[][];
  peakHour: number;
  busiestDay: number | null;
}) {
  const strength = strengthScale(grid);
  const enter = useEnter();
  let hot = { d: 0, h: 0, v: -1 };
  grid.forEach((row, d) => {
    row.forEach((v, h) => {
      if (v > hot.v) hot = { d, h, v };
    });
  });
  const cellDelay = (d: number, h: number) => 380 + h * 22 + d * 38;
  const last = cellDelay(6, 23);
  return (
    <div
      className="flex h-full max-h-[248px] min-h-[150px] flex-col"
      role="img"
      aria-label={`Tasks by weekday and hour. Rush hour is ${fmtHour(peakHour)}${busiestDay != null ? `, the busiest day is ${weekdayName(busiestDay)}` : ""}.`}
    >
      {/* The rows stretch to the height the slide leaves the map. */}
      <div className="grid min-h-0 flex-1 grid-cols-[30px_1fr] gap-x-1.5" aria-hidden="true">
        <div className="grid grid-rows-7 gap-[3px]">
          {DAY_SHORT.map((day, d) => (
            <span
              key={day}
              className={cn(
                "flex items-center font-mono text-[10px] leading-none",
                d === busiestDay ? "font-bold text-primary" : "text-muted-foreground",
              )}
            >
              {day}
            </span>
          ))}
        </div>
        <div className="relative h-full">
          <div className="grid h-full grid-cols-24 grid-rows-7 gap-[3px]">
            {grid.map((row, d) =>
              row.map((v, h) => {
                const s = strength(v);
                return (
                  <span
                    key={`${d}-${h}`}
                    className="wrapped-cell relative rounded-[3px] bg-foreground/[0.06]"
                    style={{ "--d": `${cellDelay(d, h)}ms` } as CSSProperties}
                  >
                    {s > 0 ? (
                      <span
                        className="absolute inset-0 rounded-[3px] bg-primary"
                        style={{ opacity: s }}
                      />
                    ) : null}
                    {d === hot.d && h === hot.h ? (
                      <span
                        className="wrapped-ping absolute inset-0 rounded-[3px] border border-primary"
                        style={{ "--d": `${last + 300}ms` } as CSSProperties}
                      />
                    ) : null}
                  </span>
                );
              }),
            )}
          </div>
          {/* The rush-hour column. */}
          <motion.span
            className="pointer-events-none absolute -inset-y-[5px] rounded-[6px] border-[1.5px] border-foreground/70"
            style={{
              left: `calc(${(peakHour / 24) * 100}% - 3px)`,
              width: `calc(${100 / 24}% + 3px)`,
            }}
            initial={enter({ opacity: 0, scaleY: 0.6 })}
            animate={{ opacity: 1, scaleY: 1 }}
            transition={{ duration: 0.5, delay: (last + 120) / 1000, ease: SWIFT }}
          />
        </div>
      </div>
      <div className="mt-2 grid shrink-0 grid-cols-[30px_1fr] gap-x-1.5" aria-hidden="true">
        <span />
        <div className="relative h-3 font-mono text-[10px] leading-none text-muted-foreground">
          {AXIS.map((h) =>
            Math.abs(h - peakHour) < 3 ? null : (
              <span key={h} className="absolute" style={{ left: `${(h / 24) * 100}%` }}>
                {String(h).padStart(2, "0")}
              </span>
            ),
          )}
          <span
            className="absolute -translate-x-1/4 font-bold text-foreground"
            style={{ left: `${(peakHour / 24) * 100}%` }}
          >
            {String(peakHour).padStart(2, "0")}
          </span>
        </div>
      </div>
    </div>
  );
}

/** Older data layer: one row of 24 hour bars that grow. */
function HourBars({ hours, peakHour }: { hours: number[]; peakHour: number }) {
  const max = Math.max(1, ...hours);
  const enter = useEnter();
  return (
    <div
      className="flex h-full max-h-[200px] min-h-[120px] flex-col"
      role="img"
      aria-label={`Tasks by hour of day. Rush hour is ${fmtHour(peakHour)}.`}
    >
      <div className="flex min-h-0 flex-1 items-end gap-[3px]" aria-hidden="true">
        {hours.map((v, h) => (
          <motion.span
            key={h}
            className={cn(
              "flex-1 origin-bottom rounded-t-[3px]",
              h === peakHour ? "bg-primary" : "bg-foreground/20",
            )}
            style={{ height: `${Math.max(3, (v / max) * 100)}%` }}
            initial={enter({ scaleY: 0 })}
            animate={{ scaleY: 1, opacity: 1 }}
            transition={{ duration: 0.8, delay: (380 + h * 30) / 1000, ease: SWIFT }}
          />
        ))}
      </div>
    </div>
  );
}

/**
 * The share of tasks with no human behind them, as 24 ticks around a dial
 * that light up one by one.
 */
function NoHumanDial({ pct }: { pct: number }) {
  const lit = Math.round((pct / 100) * 24);
  return (
    <div className="flex flex-col items-center">
      <div className="relative size-[76px]">
        <svg viewBox="0 0 76 76" className="block size-full" aria-hidden="true">
          {Array.from({ length: 24 }, (_, i) => {
            const a = (i / 24) * 360;
            return (
              <motion.rect
                key={i}
                x={36.5}
                y={2}
                width={3}
                height={9}
                rx={1.5}
                transform={`rotate(${a} 38 38)`}
                className={i < lit ? "fill-primary" : "fill-foreground/15"}
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                transition={{ duration: 0.25, delay: (520 + i * 35) / 1000, ease: SNAPPY }}
              />
            );
          })}
        </svg>
        <div className="absolute inset-0 grid place-items-center font-mono text-[17px] font-bold tracking-[-0.04em] tabular-nums">
          <span>
            <CountUp value={Math.round(pct)} suffix="%" delay={520} />
          </span>
        </div>
      </div>
      <span className="mt-1.5 text-[11px] leading-none text-muted-foreground">no human</span>
    </div>
  );
}

const SOURCE_ICON: Record<string, LucideIcon> = {
  slack: MessagesSquare,
  chat: MessagesSquare,
  github: GitPullRequest,
  gitlab: GitPullRequest,
  bitbucket: GitPullRequest,
  "azure-devops": GitPullRequest,
  agentmail: Mail,
  schedule: CalendarClock,
  workflow: Workflow,
  linear: CircleDot,
  jira: CircleDot,
};

function SessionRow({
  line,
  max,
  delay,
  first,
}: {
  line: SessionLine;
  max: number;
  delay: number;
  first: boolean;
}) {
  const Icon = (line.source && SOURCE_ICON[line.source]) || Sparkles;
  const title = line.title?.trim() || sessionLabel(line.source);
  return (
    <Reveal delay={delay} className="grid grid-cols-[30px_1fr_auto] items-center gap-x-2.5">
      <span
        className={cn(
          "row-span-2 grid size-[30px] place-items-center rounded-[9px]",
          first ? "bg-primary text-primary-foreground" : "bg-foreground/[0.07] text-foreground",
        )}
        aria-hidden="true"
      >
        <Icon className="size-4" />
      </span>
      <span className="truncate text-sm font-medium leading-tight" title={title}>
        {title}
      </span>
      <span className="text-right font-mono text-sm font-bold leading-tight tabular-nums">
        {fmtInt(line.tasks)}
        <span className="font-normal text-muted-foreground"> tasks</span>
      </span>
      <GrowBar
        share={line.tasks / max}
        delay={delay + 120}
        className={first ? "bg-primary" : "bg-foreground/30"}
        trackClassName="mt-1.5 h-1"
      />
      <span className="mt-1 text-right font-mono text-[11px] leading-none text-muted-foreground tabular-nums">
        {line.hours != null ? fmtLength(line.hours) : ""}
      </span>
    </Reveal>
  );
}

/** Chapter 5: when the swarm works, and its longest sessions. */
export function RhythmSlide({
  rhythm,
  index,
  onTick,
}: {
  rhythm: RhythmChapter;
  index: string;
  onTick: () => void;
}) {
  const grid = weekGrid(rhythm);
  const sessions = (Array.isArray(rhythm.longestSessions) ? rhythm.longestSessions : [])
    .filter((s) => s.tasks > 0)
    .slice(0, 3);
  const maxTasks = Math.max(1, ...sessions.map((s) => s.tasks));
  return (
    <>
      <div className="wrapped-glow pointer-events-none absolute top-40 -right-40 size-[420px]" />
      <Kicker index={index} title="Rhythm" />
      <div className="mt-[22px] flex items-end justify-between gap-3">
        <div>
          <Reveal delay={160}>
            <BigNumber size={92}>
              <CountUp value={rhythm.peakHour} pad={2} onStart={onTick} />
              <span className="text-primary">:00</span>
            </BigNumber>
          </Reveal>
          <Reveal delay={320}>
            <Caption className="mt-2.5">
              is rush hour
              {rhythm.busiestWeekday != null ? (
                <span className="text-muted-foreground">
                  , on {weekdayName(rhythm.busiestWeekday)}s.
                </span>
              ) : (
                "."
              )}
            </Caption>
          </Reveal>
        </div>
        {rhythm.humanFreePct != null ? (
          <Reveal delay={420} className="pb-1">
            <NoHumanDial pct={rhythm.humanFreePct} />
          </Reveal>
        ) : null}
      </div>
      {/* The map takes the room the headline and the sessions leave, up to a
          cap, and sits centered in it. */}
      <Reveal delay={300} className="mt-6 flex min-h-0 flex-1 flex-col justify-center">
        {grid ? (
          <WeekHeat grid={grid} peakHour={rhythm.peakHour} busiestDay={rhythm.busiestWeekday} />
        ) : (
          <HourBars hours={rhythm.tasksByHour} peakHour={rhythm.peakHour} />
        )}
      </Reveal>
      {sessions.length > 0 ? (
        <div className="mt-5">
          <Reveal
            delay={1000}
            className="mb-3 font-mono text-meta uppercase tracking-[0.14em] text-muted-foreground"
          >
            Longest sessions
          </Reveal>
          <div className="flex flex-col gap-3">
            {sessions.map((line, i) => (
              <SessionRow
                key={`${line.title ?? ""}-${i}`}
                line={line}
                max={maxTasks}
                delay={1080 + i * 110}
                first={i === 0}
              />
            ))}
          </div>
        </div>
      ) : null}
    </>
  );
}
