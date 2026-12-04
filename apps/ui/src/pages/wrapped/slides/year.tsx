import { CalendarDays } from "lucide-react";
import { motion } from "motion/react";
import { type CSSProperties, type RefObject, useLayoutEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { fmtInt, monthName } from "../format";
import { BigNumber, Caption, CountUp, Kicker, Reveal, SWIFT } from "../parts";
import type { HeatStrip } from "../types";
import { FactChips, useEnter } from "./slide-parts";
import "./slides.css";

/** Five steps: empty, then four amber strengths. */
const LEVEL_OPACITY = [0, 0.22, 0.45, 0.7, 1];

/** `Jan 16`, for day `index` of `year` (0 = January 1). */
function dayLabel(year: number, index: number): string {
  const d = new Date(year, 0, 1 + index);
  return `${monthName(d.getMonth()).slice(0, 3)} ${d.getDate()}`;
}

/** Day index of the first of each month, 13 values (the last is the year's length). */
function monthStarts(year: number): number[] {
  return Array.from({ length: 13 }, (_, m) =>
    Math.round((new Date(year, m, 1).getTime() - new Date(year, 0, 1).getTime()) / 864e5),
  );
}

interface YearModel {
  levels: number[];
  lastIndex: number;
  peakIndex: number;
  streakFrom: number;
  streakTo: number;
}

/** Room between the calendar and the callout label, in px. */
const CALLOUT_GAP = 14;

/** One day: its amber step, dim when it has not happened, a ring on the peak. */
function DayCell({
  model,
  index,
  delay,
  style,
  peakRef,
}: {
  model: YearModel;
  index: number;
  delay: number;
  style?: CSSProperties;
  peakRef?: RefObject<HTMLSpanElement | null>;
}) {
  const level = Math.max(0, Math.min(4, Math.round(model.levels[index] ?? 0)));
  const future = index > model.lastIndex;
  const peak = index === model.peakIndex;
  return (
    <span
      ref={peak ? peakRef : undefined}
      className={cn(
        "wrapped-cell relative aspect-square rounded-[3px]",
        future ? "bg-foreground/[0.03]" : "bg-foreground/[0.08]",
      )}
      style={{ ...style, "--d": `${delay}ms` } as CSSProperties}
    >
      {level > 0 ? (
        <span
          className="absolute inset-0 rounded-[3px] bg-primary"
          style={{ opacity: LEVEL_OPACITY[level] }}
        />
      ) : null}
      {peak ? (
        <>
          <span className="absolute -inset-[3px] rounded-[5px] border-[1.5px] border-foreground" />
          <span
            className="wrapped-ping absolute inset-0 rounded-[3px] border border-primary"
            style={{ "--d": "1900ms" } as CSSProperties}
          />
        </>
      ) : null}
    </span>
  );
}

/** A lit band behind a run of streak days in one grid row. */
function StreakBand({
  row,
  fromCol,
  toCol,
  delay,
}: {
  row: number;
  fromCol: number;
  toCol: number;
  delay: number;
}) {
  const enter = useEnter();
  return (
    <motion.span
      aria-hidden="true"
      className="-m-[2px] origin-left rounded-[5px] bg-primary/20 ring-1 ring-primary/35"
      style={{ gridRow: row, gridColumn: `${fromCol} / ${toCol + 1}` }}
      initial={enter({ scaleX: 0, opacity: 0 })}
      animate={{ scaleX: 1, opacity: 1 }}
      transition={{ duration: 0.9, delay: delay / 1000, ease: SWIFT }}
    />
  );
}

/** Twelve rows, one per month, one column per day of the month. */
function MonthRows({
  model,
  year,
  peakRef,
}: {
  model: YearModel;
  year: number;
  peakRef: RefObject<HTMLSpanElement | null>;
}) {
  const starts = monthStarts(year);
  return (
    <div
      className="grid items-center gap-x-[2px] gap-y-[11px]"
      style={{ gridTemplateColumns: "26px repeat(31, minmax(0, 1fr))" }}
    >
      {Array.from({ length: 12 }, (_, m) => {
        const first = starts[m] ?? 0;
        const length = (starts[m + 1] ?? first) - first;
        const base = 380 + m * 70;
        const hasPeak = model.peakIndex >= first && model.peakIndex < first + length;
        const from = Math.max(first, model.streakFrom);
        const to = Math.min(first + length - 1, model.streakTo);
        return [
          <span
            key={`l${m}`}
            className={cn(
              "font-mono text-[10px] leading-none",
              hasPeak ? "font-bold text-primary" : "text-muted-foreground",
            )}
            style={{ gridRow: m + 1, gridColumn: 1 }}
          >
            {monthName(m).slice(0, 3)}
          </span>,
          from <= to ? (
            <StreakBand
              key={`b${m}`}
              row={m + 1}
              fromCol={from - first + 2}
              toCol={to - first + 2}
              delay={base + 200}
            />
          ) : null,
          ...Array.from({ length }, (_, d) => (
            <DayCell
              key={`${m}-${d}`}
              model={model}
              index={first + d}
              delay={base + d * 8}
              peakRef={peakRef}
              style={{ gridRow: m + 1, gridColumn: d + 2 }}
            />
          )),
        ];
      })}
    </div>
  );
}

/** "less" and "more" around the five amber steps. */
function Legend() {
  return (
    <span className="flex items-center gap-1.5 font-mono text-[10px] leading-none text-muted-foreground">
      less
      {LEVEL_OPACITY.map((opacity, level) => (
        <span key={level} className="relative size-[9px] rounded-[2px] bg-foreground/[0.08]">
          {level > 0 ? (
            <span className="absolute inset-0 rounded-[2px] bg-primary" style={{ opacity }} />
          ) : null}
        </span>
      ))}
      more
    </span>
  );
}

/**
 * A thin line from the peak day to its fact, under or over the calendar.
 * Measured in layout pixels, so the stage scale does not matter.
 */
function PeakCallout({
  peakRef,
  below,
  alignRight,
  label,
  fact,
}: {
  peakRef: RefObject<HTMLSpanElement | null>;
  /** The label sits under the calendar (else over it). */
  below: boolean;
  /** The label ends at the line (else starts at it). */
  alignRight: boolean;
  label: string;
  fact: string;
}) {
  const [at, setAt] = useState<{ x: number; top: number; bottom: number; height: number } | null>(
    null,
  );
  useLayoutEffect(() => {
    // The box ref is not set yet when a child effect runs: the peak cell's
    // positioned ancestor is that box.
    const peak = peakRef.current;
    const box = peak?.offsetParent;
    if (!peak || !(box instanceof HTMLElement)) return;
    const read = () => {
      setAt({
        x: peak.offsetLeft + peak.offsetWidth / 2,
        top: peak.offsetTop,
        bottom: peak.offsetTop + peak.offsetHeight,
        height: box.offsetHeight,
      });
    };
    read();
    const observer = new ResizeObserver(read);
    observer.observe(box);
    return () => observer.disconnect();
  }, [peakRef]);
  if (!at) return null;
  // The line starts 5 px off the cell (clear of its ring) and ends at the label row.
  const line = below
    ? { top: at.bottom + 5, height: at.height - at.bottom + CALLOUT_GAP - 7 }
    : { top: -CALLOUT_GAP + 2, height: at.top - 5 + CALLOUT_GAP - 2 };
  return (
    <Reveal delay={1500} className="pointer-events-none absolute inset-0">
      <span
        className="absolute w-px bg-foreground/60"
        style={{ left: at.x, top: line.top, height: Math.max(0, line.height) }}
      />
      <span
        className="absolute flex items-baseline gap-1.5 whitespace-nowrap text-[11px] leading-none"
        style={{
          ...(alignRight ? { right: `calc(100% - ${at.x + 6}px)` } : { left: at.x - 6 }),
          ...(below ? { top: at.height + CALLOUT_GAP } : { bottom: at.height + CALLOUT_GAP }),
        }}
      >
        <span className="font-mono font-bold text-foreground">{label}</span>
        <span className="text-muted-foreground">{fact}</span>
      </span>
    </Reveal>
  );
}

/** The year as a calendar of days, the longest streak lit in front. */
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
  const peakRef = useRef<HTMLSpanElement>(null);
  const streakEnd = heat.streak.start + heat.streak.days - 1;
  const model: YearModel = {
    levels: heat.levels,
    lastIndex,
    peakIndex: heat.peakIndex,
    streakFrom: heat.streak.start,
    streakTo: streakEnd,
  };
  const activeDays = heat.levels.filter((l) => l > 0).length;
  // Where the callout goes: under the calendar for a peak in the second half
  // of the year, and to the left of its line for a peak late in a month.
  const peakDate = new Date(year, 0, 1 + heat.peakIndex);
  const below = peakDate.getMonth() >= 6;
  const alignRight = peakDate.getDate() > 18;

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
        className="mt-8 flex min-h-0 flex-1 flex-col justify-center"
        role="img"
        aria-label={`Activity on each day of ${year}. The longest streak is ${heat.streak.days} days. The busiest day is ${dayLabel(year, heat.peakIndex)}.`}
      >
        <div className="relative">
          <MonthRows model={model} year={year} peakRef={peakRef} />
          <PeakCallout
            peakRef={peakRef}
            below={below}
            alignRight={alignRight}
            label={dayLabel(year, heat.peakIndex)}
            fact={heat.basis === "tokens" ? "most tokens" : "busiest day"}
          />
        </div>
        {/* The legend shares the row under the calendar with a low callout: it takes the other side. */}
        <Reveal
          delay={1300}
          className={cn("mt-3.5 flex", below && alignRight ? "justify-start" : "justify-end")}
        >
          <Legend />
        </Reveal>
      </div>
      <FactChips
        delay={1500}
        items={
          // When the streak holds every active day, the count says nothing new.
          activeDays > heat.streak.days
            ? [
                {
                  key: "active",
                  icon: <CalendarDays className="size-4" />,
                  value: fmtInt(activeDays),
                  label: "days with work",
                },
              ]
            : []
        }
      />
    </>
  );
}
