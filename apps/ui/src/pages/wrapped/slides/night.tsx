import { Clock3, Moon } from "lucide-react";
import { motion } from "motion/react";
import { cn } from "@/lib/utils";
import { fmtHour, zonePlace } from "../format";
import { BigNumber, Caption, CountUp, Kicker, Reveal, SWIFT } from "../parts";
import type { RhythmChapter } from "../types";
import { NightSky } from "./dreaming";
import { FactChips, useEnter, useFillHeight } from "./slide-parts";
import { NIGHT_HOURS, nightShare, nightTasks } from "./swarm-type";

/** The night hours as bars that grow from the floor; the busiest one amber. */
function NightBars({ hours, height }: { hours: number[]; height: number }) {
  const enter = useEnter();
  const max = Math.max(1, ...hours);
  const peak = hours.indexOf(Math.max(...hours));
  return (
    <div aria-hidden="true">
      <div className="flex items-end gap-2" style={{ height }}>
        {hours.map((v, h) => (
          <div key={h} className="relative flex h-full flex-1 flex-col justify-end">
            {h === peak ? (
              <span
                className="absolute left-1/2 -translate-x-1/2 whitespace-nowrap font-mono text-meta font-bold text-primary"
                style={{ bottom: `calc(${(v / max) * 100}% + 6px)` }}
              >
                {v.toLocaleString("en-US")}
              </span>
            ) : null}
            <motion.div
              className={cn(
                "origin-bottom rounded-t-[5px] rounded-b-[2px]",
                h === peak ? "bg-primary" : "bg-foreground/15",
              )}
              style={{ height: `${Math.max(2, (v / max) * 100)}%` }}
              initial={enter({ scaleY: 0 })}
              animate={{ scaleY: 1, opacity: 1 }}
              transition={{ duration: 0.9, delay: (480 + h * 70) / 1000, ease: SWIFT }}
            />
          </div>
        ))}
      </div>
      <div className="mt-2 flex gap-2">
        {hours.map((_, h) => (
          <span
            key={h}
            className={cn(
              "flex-1 text-center font-mono text-meta",
              h === peak ? "font-bold text-primary" : "text-muted-foreground",
            )}
          >
            {String(h).padStart(2, "0")}
          </span>
        ))}
      </div>
    </div>
  );
}

/** True when the rhythm has night hours to show. */
export function hasNight(rhythm: RhythmChapter): boolean {
  return (nightTasks(rhythm.tasksByHour) ?? 0) > 0;
}

/**
 * While you slept: tasks started between 00:00 and 07:00. The hour histogram
 * counts task starts in the viewer's own time zone, named in the kicker.
 */
export function NightSlide({
  rhythm,
  index,
  onTick,
}: {
  rhythm: RhythmChapter;
  index: string;
  onTick: () => void;
}) {
  const [fillRef, fill] = useFillHeight<HTMLDivElement>(200);
  const hours = rhythm.tasksByHour.slice(0, NIGHT_HOURS);
  const count = nightTasks(rhythm.tasksByHour) ?? 0;
  const share = nightShare(rhythm.tasksByHour);
  const peak = hours.indexOf(Math.max(...hours));
  return (
    <>
      {/* The hours are local to the viewer: name the zone they were counted in. */}
      <Kicker
        index={index}
        title="While you slept"
        aside={rhythm.zone ? zonePlace(rhythm.zone) : "00:00 to 07:00"}
      />
      <Reveal delay={160} className="mt-[22px]">
        <BigNumber size={count >= 100_000 ? 84 : count >= 10_000 ? 100 : 124}>
          <CountUp value={count} onStart={onTick} />
        </BigNumber>
      </Reveal>
      <Reveal delay={320}>
        <Caption className="mt-3">tasks started while you slept.</Caption>
      </Reveal>
      {/* The sky over the night hours. */}
      <div className="mt-4 flex justify-end">
        <NightSky />
      </div>
      <div ref={fillRef} className="mt-2 flex min-h-[110px] flex-1 flex-col justify-end">
        <NightBars hours={hours} height={Math.max(90, Math.min(240, fill - 40))} />
      </div>
      <FactChips
        delay={1100}
        items={[
          share != null
            ? {
                key: "share",
                icon: <Moon className="size-4" />,
                value: `${Math.round(share)}%`,
                label: "of all tasks",
              }
            : null,
          {
            key: "peak",
            icon: <Clock3 className="size-4" />,
            value: fmtHour(peak),
            label: "busiest night hour",
          },
        ].filter((chip) => chip !== null)}
      />
    </>
  );
}
