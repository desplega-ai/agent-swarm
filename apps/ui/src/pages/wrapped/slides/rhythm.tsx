import { motion, useReducedMotion } from "motion/react";
import { fmtHour, fmtInt, weekdayName } from "../format";
import { BigNumber, Caption, CountUp, Kicker, Reveal, SWIFT } from "../parts";
import type { RhythmChapter } from "../types";

const C = 150;
const R0 = 82;
const SPOKE = 50;

/** Tasks by hour as 24 spokes around a clock face, the peak hour amber. */
function HourRing({
  hours,
  peak,
  center,
}: {
  hours: number[];
  peak: number;
  center: { value: number; label: string } | null;
}) {
  const reduced = useReducedMotion();
  const max = Math.max(1, ...hours);
  const at = (h: number, r: number) => {
    const a = (h / 24) * Math.PI * 2 - Math.PI / 2;
    return [C + r * Math.cos(a), C + r * Math.sin(a)] as const;
  };
  return (
    <div className="relative mx-auto mt-4 size-[270px]">
      <svg
        viewBox="0 0 300 300"
        className="block size-full overflow-visible"
        role="img"
        aria-label={`Tasks by hour of day. The busiest hour is ${fmtHour(peak)}.`}
      >
        <circle cx={C} cy={C} r={R0 - 8} fill="none" className="stroke-foreground/10" />
        {hours.map((v, h) => {
          const [x1, y1] = at(h, R0);
          const [x2, y2] = at(h, R0 + 8 + (v / max) * SPOKE);
          return (
            <motion.path
              key={h}
              d={`M${x1.toFixed(1)} ${y1.toFixed(1)}L${x2.toFixed(1)} ${y2.toFixed(1)}`}
              strokeWidth={7}
              strokeLinecap="round"
              className={h === peak ? "stroke-primary" : "stroke-foreground/25"}
              initial={{ pathLength: reduced ? 1 : 0 }}
              animate={{ pathLength: 1 }}
              transition={{ duration: 0.8, delay: (300 + h * 30) / 1000, ease: SWIFT }}
            />
          );
        })}
        {[0, 6, 12, 18].map((h) => {
          const [x, y] = at(h, R0 - 20);
          return (
            <text
              key={h}
              x={x}
              y={y + 3.5}
              textAnchor="middle"
              className="fill-muted-foreground font-mono text-[10px]"
            >
              {String(h).padStart(2, "0")}
            </text>
          );
        })}
      </svg>
      {center ? (
        <div className="pointer-events-none absolute inset-0 grid place-items-center text-center">
          <div>
            <div className="font-mono text-[34px] font-bold leading-none tracking-[-0.03em] tabular-nums">
              <CountUp value={center.value} suffix="%" delay={400} />
            </div>
            <div className="mx-auto mt-1.5 max-w-[120px] text-balance text-xs text-muted-foreground">
              {center.label}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** Chapter 5: when the swarm works, and the oops reel. */
export function RhythmSlide({
  rhythm,
  index,
  onTick,
}: {
  rhythm: RhythmChapter;
  index: string;
  onTick: () => void;
}) {
  const showReel = rhythm.oops.length > 0 || rhythm.failedTasks != null;
  return (
    <>
      <div className="wrapped-glow pointer-events-none absolute top-56 left-0 size-[420px]" />
      <Kicker index={index} title="Rhythm" />
      <Reveal delay={160} className="mt-[22px]">
        <BigNumber size={96}>
          <CountUp value={rhythm.peakHour} pad={2} onStart={onTick} />
          <span className="text-primary">:00</span>
        </BigNumber>
      </Reveal>
      <Reveal delay={320}>
        <Caption className="mt-3">
          is rush hour.
          {rhythm.busiestWeekday != null ? (
            <span className="text-muted-foreground">
              {" "}
              {weekdayName(rhythm.busiestWeekday)} is the busiest day of the week.
            </span>
          ) : null}
        </Caption>
      </Reveal>
      <Reveal delay={260}>
        <HourRing
          hours={rhythm.tasksByHour}
          peak={rhythm.peakHour}
          center={
            rhythm.humanFreePct != null
              ? {
                  value: Math.round(rhythm.humanFreePct),
                  label: "of tasks had no human behind them",
                }
              : null
          }
        />
      </Reveal>
      {showReel ? (
        <Reveal delay={900} className="mt-auto rounded-xl border bg-surface px-3.5 py-3">
          <div className="font-mono text-meta uppercase tracking-[0.14em] text-muted-foreground">
            Oops reel
          </div>
          <ul className="mt-1.5 flex flex-col gap-1 text-[13px]">
            {rhythm.oops.map((line) => (
              <li key={line.label} className="flex items-baseline justify-between gap-3">
                <span className="truncate">"{line.label}"</span>
                <span className="font-mono font-bold tabular-nums">x{fmtInt(line.count)}</span>
              </li>
            ))}
            {rhythm.failedTasks != null ? (
              <li className="text-muted-foreground">
                <span className="font-mono text-foreground">{fmtInt(rhythm.failedTasks)}</span>{" "}
                tasks failed. The swarm moved on.
              </li>
            ) : null}
          </ul>
        </Reveal>
      ) : null}
    </>
  );
}
