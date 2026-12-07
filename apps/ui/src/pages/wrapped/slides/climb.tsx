import { motion } from "motion/react";
import { cn } from "@/lib/utils";
import { fmtDay, fmtMultiple } from "../format";
import { BigNumber, Caption, CountUp, Kicker, Reveal, SWIFT } from "../parts";
import type { ClimbChapter } from "../types";
import { MiniStat, useEnter } from "./slide-parts";

const MONTH_LETTERS = ["J", "F", "M", "A", "M", "J", "J", "A", "S", "O", "N", "D"];

/**
 * Twelve month bars that grow one after another. The first busy month and
 * the peak get a bracket with the growth multiple between them, drawn last.
 */
function ClimbChart({
  values,
  lastMonth,
  growth,
}: {
  values: number[];
  lastMonth: number;
  growth: number | null;
}) {
  const enter = useEnter();
  const max = Math.max(1, ...values);
  const peak = values.indexOf(Math.max(...values));
  const first = values.findIndex((v) => v > 0);
  const showGrowth = growth != null && first >= 0 && peak > first;
  const barsDone = 280 + 11 * 60 + 700;
  const center = (i: number) => `${((i + 0.5) / 12) * 100}%`;
  return (
    <div aria-hidden="true" className="flex h-full flex-col">
      <div className="relative min-h-0 flex-1">
        <div className="absolute inset-x-0 top-11 bottom-0 flex items-end gap-[7px]">
          {values.map((v, i) => {
            const pct = Math.max(1.6, (v / max) * 100);
            return (
              <div key={i} className="relative flex h-full flex-1 flex-col justify-end">
                <motion.div
                  initial={enter({ scaleY: 0 })}
                  animate={{ scaleY: 1, opacity: 1 }}
                  transition={{ duration: 0.9, delay: (280 + i * 60) / 1000, ease: SWIFT }}
                  className={cn(
                    "min-h-[3px] origin-bottom rounded-t-[4px] rounded-b-[2px]",
                    i === peak ? "bg-primary" : "bg-foreground/15",
                    i > lastMonth && "bg-foreground/5",
                  )}
                  style={{ height: `${pct}%` }}
                />
              </div>
            );
          })}
        </div>
        {showGrowth ? (
          <motion.div
            className="absolute top-0 flex flex-col items-center"
            style={{ left: center(first), right: `calc(100% - ${center(peak)})` }}
            initial={enter({ opacity: 0, scaleX: 0.2 })}
            animate={{ opacity: 1, scaleX: 1 }}
            transition={{ duration: 0.6, delay: (barsDone + 120) / 1000, ease: SWIFT }}
          >
            <span className="rounded-full bg-primary px-2.5 py-1 font-mono text-sm font-bold leading-none text-primary-foreground tabular-nums">
              {fmtMultiple(growth)}
            </span>
            <span className="mt-1.5 h-2 w-full rounded-t-[4px] border-x-[1.5px] border-t-[1.5px] border-primary/70" />
          </motion.div>
        ) : null}
      </div>
      <div className="mt-2 flex gap-[7px]">
        {MONTH_LETTERS.map((m, i) => (
          <span
            key={i}
            className={cn(
              "flex-1 text-center font-mono text-meta",
              i === peak ? "text-primary" : "text-muted-foreground",
            )}
          >
            {m}
          </span>
        ))}
      </div>
    </div>
  );
}

/** Chapter 1: tasks by month, the busiest day, the streak. */
export function ClimbSlide({
  climb,
  lastMonth,
  index,
  onTick,
}: {
  climb: ClimbChapter;
  /** The month the window ends in: later months have not happened yet. */
  lastMonth: number;
  index: string;
  onTick: () => void;
}) {
  const stats = [
    climb.completedPct != null
      ? {
          key: "done",
          value: <CountUp value={climb.completedPct} decimals={1} suffix="%" delay={1500} />,
          label: "completed",
        }
      : null,
    climb.busiestDay
      ? {
          key: "day",
          value: <CountUp value={climb.busiestDay.tasks} delay={1580} />,
          label: `best day, ${fmtDay(climb.busiestDay.date)}`,
        }
      : null,
    climb.streakDays != null
      ? {
          key: "streak",
          value: <CountUp value={climb.streakDays} suffix="d" delay={1660} />,
          label: "win streak",
        }
      : null,
  ].filter((stat) => stat !== null);

  return (
    <>
      <div className="wrapped-glow pointer-events-none absolute -right-44 -bottom-16 size-[380px]" />
      <Kicker index={index} title="The climb" />
      <Reveal delay={160} className="mt-[22px]">
        <BigNumber size={climb.totalTasks >= 1_000_000 ? 76 : 92}>
          <CountUp value={climb.totalTasks} onStart={onTick} />
        </BigNumber>
      </Reveal>
      <Reveal delay={320}>
        <Caption className="mt-3">tasks this year.</Caption>
      </Reveal>
      {/* The chart takes the room the headline and the stats leave. */}
      <Reveal delay={200} className="mt-6 flex min-h-[200px] flex-1 flex-col">
        <ClimbChart
          values={climb.tasksByMonth}
          lastMonth={lastMonth}
          growth={climb.growthMultiple}
        />
      </Reveal>
      {stats.length > 0 ? (
        <Reveal delay={1460} className="mt-5 border-t border-border-subtle pt-4">
          <div
            className="grid gap-3"
            style={{ gridTemplateColumns: `repeat(${stats.length}, minmax(0, 1fr))` }}
          >
            {stats.map((stat) => (
              <MiniStat key={stat.key} value={stat.value} label={stat.label} />
            ))}
          </div>
        </Reveal>
      ) : null}
    </>
  );
}
