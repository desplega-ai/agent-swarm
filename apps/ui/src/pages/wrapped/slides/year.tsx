import { CalendarDays, Flame } from "lucide-react";
import { motion } from "motion/react";
import type { CSSProperties } from "react";
import { cn } from "@/lib/utils";
import { fmtInt, monthName } from "../format";
import { BigNumber, Caption, CountUp, Kicker, Reveal, SWIFT } from "../parts";
import type { HeatStrip } from "../types";
import { FactChips, useEnter } from "./slide-parts";
import "./slides.css";

/** Weeks per half-year row: two rows of 27 hold the 53 or 54 weeks of a year. */
const HALF = 27;

/** Five steps: empty, then four amber strengths. */
const LEVEL_OPACITY = [0, 0.22, 0.45, 0.7, 1];

/** `Jan 16`, for day `index` of `year` (0 = January 1). */
function dayLabel(year: number, index: number): string {
  const d = new Date(year, 0, 1 + index);
  return `${monthName(d.getMonth()).slice(0, 3)} ${d.getDate()}`;
}

interface Cell {
  index: number;
  level: number;
  week: number;
  /** 0 = Monday. */
  day: number;
}

/** One half of the year: 7 days down, 27 weeks across, months above, the streak under. */
function HalfGrid({
  cells,
  firstWeek,
  months,
  peakIndex,
  lastIndex,
  streak,
  baseDelay,
}: {
  cells: Cell[];
  firstWeek: number;
  months: { week: number; label: string }[];
  peakIndex: number;
  lastIndex: number;
  streak: { from: number; to: number } | null;
  baseDelay: number;
}) {
  const enter = useEnter();
  return (
    <div>
      <div className="relative mb-1.5 h-3 font-mono text-[10px] leading-none text-muted-foreground">
        {months.map((m) => (
          <span
            key={m.label}
            className="absolute"
            style={{ left: `${((m.week - firstWeek) / HALF) * 100}%` }}
          >
            {m.label}
          </span>
        ))}
      </div>
      <div
        className="grid gap-[3px]"
        style={{ gridTemplateColumns: `repeat(${HALF}, 1fr)`, gridTemplateRows: "repeat(7, 1fr)" }}
      >
        {cells.map((cell) => {
          const future = cell.index > lastIndex;
          return (
            <span
              key={cell.index}
              className={cn(
                "wrapped-cell relative aspect-square rounded-[2px]",
                future ? "bg-foreground/[0.025]" : "bg-foreground/[0.07]",
              )}
              style={
                {
                  gridColumn: cell.week - firstWeek + 1,
                  gridRow: cell.day + 1,
                  "--d": `${baseDelay + (cell.week - firstWeek) * 20 + cell.day * 14}ms`,
                } as CSSProperties
              }
            >
              {cell.level > 0 ? (
                <span
                  className="absolute inset-0 rounded-[2px] bg-primary"
                  style={{ opacity: LEVEL_OPACITY[cell.level] }}
                />
              ) : null}
              {cell.index === peakIndex ? (
                <>
                  <span className="absolute -inset-[2px] rounded-[3px] border-[1.5px] border-foreground" />
                  <span
                    className="wrapped-ping absolute inset-0 rounded-[2px] border border-primary"
                    style={{ "--d": "1900ms" } as CSSProperties}
                  />
                </>
              ) : null}
            </span>
          );
        })}
      </div>
      {/* The longest streak: an amber line under the weeks it covers. */}
      <div className="relative mt-1.5 h-1">
        {streak ? (
          <motion.span
            className="absolute inset-y-0 origin-left rounded-full bg-primary"
            style={{
              left: `${((streak.from - firstWeek) / HALF) * 100}%`,
              width: `${((streak.to - streak.from + 1) / HALF) * 100}%`,
            }}
            initial={enter({ scaleX: 0 })}
            animate={{ scaleX: 1, opacity: 1 }}
            transition={{ duration: 1.2, delay: (baseDelay + 700) / 1000, ease: SWIFT }}
          />
        ) : null}
      </div>
    </div>
  );
}

/** The year as a grid of days, the longest streak in front. */
export function YearSlide({
  heat,
  year,
  lastIndex,
  index,
  onTick,
}: {
  heat: HeatStrip;
  year: number;
  /** The last day of the window (0 = January 1). Later days have not happened. */
  lastIndex: number;
  index: string;
  onTick: () => void;
}) {
  // Monday-first rows, like the rhythm map.
  const offset = (new Date(year, 0, 1).getDay() + 6) % 7;
  const cells: Cell[] = heat.levels.map((level, i) => ({
    index: i,
    level: Math.max(0, Math.min(4, Math.round(level))),
    week: Math.floor((i + offset) / 7),
    day: (i + offset) % 7,
  }));
  const months = Array.from({ length: 12 }, (_, m) => {
    const first = Math.round(
      (new Date(year, m, 1).getTime() - new Date(year, 0, 1).getTime()) / 864e5,
    );
    return { week: Math.floor((first + offset) / 7), label: monthName(m).slice(0, 3) };
  });
  const streakEnd = heat.streak.start + heat.streak.days - 1;
  const streakWeeks = {
    from: Math.floor((heat.streak.start + offset) / 7),
    to: Math.floor((streakEnd + offset) / 7),
  };
  const clip = (lo: number, hi: number) =>
    streakWeeks.to < lo || streakWeeks.from > hi
      ? null
      : { from: Math.max(lo, streakWeeks.from), to: Math.min(hi, streakWeeks.to) };
  const activeDays = heat.levels.filter((l) => l > 0).length;
  const halves = [
    { first: 0, last: HALF - 1 },
    { first: HALF, last: HALF * 2 - 1 },
  ];

  return (
    <>
      <div className="wrapped-glow pointer-events-none absolute top-10 -left-40 size-[400px]" />
      <Kicker index={index} title="The year" />
      <Reveal delay={160} className="mt-[22px]">
        <BigNumber size={124}>
          <CountUp value={heat.streak.days} onStart={onTick} />
        </BigNumber>
      </Reveal>
      <Reveal delay={320}>
        <Caption className="mt-3">
          days in a row
          <span className="text-muted-foreground">
            , {dayLabel(year, heat.streak.start)} to {dayLabel(year, streakEnd)}.
          </span>
        </Caption>
      </Reveal>
      <div
        className="mt-6 flex min-h-0 flex-1 flex-col justify-center gap-5"
        role="img"
        aria-label={`Activity on each day of ${year}. The longest streak is ${heat.streak.days} days. The busiest day is ${dayLabel(year, heat.peakIndex)}.`}
      >
        {halves.map((half, h) => (
          <HalfGrid
            key={half.first}
            cells={cells.filter((c) => c.week >= half.first && c.week <= half.last)}
            firstWeek={half.first}
            // A month that starts in the last column has no room for its label.
            months={months.filter((m) => m.week >= half.first && m.week < half.last)}
            peakIndex={heat.peakIndex}
            lastIndex={lastIndex}
            streak={clip(half.first, half.last)}
            baseDelay={380 + h * 420}
          />
        ))}
      </div>
      <FactChips
        delay={1500}
        items={[
          {
            key: "peak",
            icon: <Flame className="size-4" />,
            value: dayLabel(year, heat.peakIndex),
            label: heat.basis === "tokens" ? "most tokens" : "busiest day",
          },
          // When the streak holds every active day, the count says nothing new.
          activeDays > heat.streak.days
            ? {
                key: "active",
                icon: <CalendarDays className="size-4" />,
                value: fmtInt(activeDays),
                label: "days with work",
              }
            : null,
        ].filter((chip) => chip !== null)}
      />
    </>
  );
}
