import { motion } from "motion/react";
import { cn } from "@/lib/utils";
import { fmtInt } from "../format";
import { Award, BigNumber, Caption, CountUp, Kicker, Reveal, Stat, SWIFT } from "../parts";
import type { CastAward, CastChapter } from "../types";

const AWARD_LABEL: Record<CastAward, string> = {
  workhorse: "Workhorse",
  frugal: "Most frugal",
  "deep-thinker": "Deep thinker",
};

/** Chapter 3: the agents that did the work, with awards. */
export function CastSlide({
  cast,
  index,
  onTick,
}: {
  cast: CastChapter;
  index: string;
  onTick: () => void;
}) {
  const top = cast.members[0];
  const max = Math.max(1, ...cast.members.map((m) => m.tasks));
  const minis = [
    cast.longestTaskHours != null ? (
      <Reveal key="marathon" delay={900} className="rounded-xl border bg-surface px-3 py-2.5">
        <Award>Marathon</Award>
        <Stat
          className="mt-2"
          value={`${cast.longestTaskHours.toFixed(1)} h`}
          valueClassName="text-lg"
          label={
            cast.longestTaskHours >= 48
              ? `one task, about ${Math.round(cast.longestTaskHours / 24)} days`
              : "one task, start to finish"
          }
        />
      </Reveal>
    ) : null,
    cast.biggestCrew != null ? (
      <Reveal key="crew" delay={980} className="rounded-xl border bg-surface px-3 py-2.5">
        <Award>Biggest crew</Award>
        <Stat
          className="mt-2"
          value={fmtInt(cast.biggestCrew)}
          valueClassName="text-lg"
          label="child tasks from one ask"
        />
      </Reveal>
    ) : null,
  ].filter(Boolean);

  return (
    <>
      <div className="wrapped-glow pointer-events-none absolute top-10 -left-44 size-[360px]" />
      <Kicker index={index} title="The cast" />
      <div className="mt-3.5 flex items-end gap-4">
        <Reveal delay={160}>
          <BigNumber size={cast.totalAgents >= 100 ? 104 : 132}>
            <CountUp value={cast.totalAgents} onStart={onTick} />
          </BigNumber>
        </Reveal>
        <Reveal delay={320} className="pb-3">
          <Caption className="text-xl">
            agents on the crew.
            {top ? (
              <>
                {" "}
                <span className="text-primary">{top.name}</span> carried {Math.round(top.sharePct)}%
                of the load.
              </>
            ) : null}
          </Caption>
        </Reveal>
      </div>
      <ol className="mt-3.5 flex flex-col">
        {cast.members.map((m, i) => (
          <Reveal
            key={m.agentId}
            delay={420 + i * 70}
            className={cn(
              "relative grid grid-cols-[26px_1fr_auto] items-center gap-2 pt-2 pb-[9px]",
              i > 0 && "border-t border-border-subtle",
            )}
          >
            <span className="font-mono text-meta text-muted-foreground">
              {String(i + 1).padStart(2, "0")}
            </span>
            <div className="min-w-0">
              <div className="flex items-center gap-2 text-base font-semibold tracking-[-0.01em]">
                <span className="truncate">{m.name}</span>
                {m.award ? <Award>{AWARD_LABEL[m.award]}</Award> : null}
              </div>
              <div className="mt-0.5 truncate font-mono text-meta text-muted-foreground">
                {[
                  m.harness,
                  m.costPerTaskUsd != null
                    ? `$${m.costPerTaskUsd.toFixed(2)} per task, list price`
                    : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </div>
            </div>
            <div className="text-right font-mono text-sm font-bold tabular-nums">
              {fmtInt(m.tasks)}
              <small className="block text-[10px] font-normal text-muted-foreground">tasks</small>
            </div>
            <span className="absolute right-0 -bottom-px left-[34px] h-0.5" aria-hidden="true">
              <motion.b
                initial={{ scaleX: 0 }}
                animate={{ scaleX: 1 }}
                transition={{ duration: 0.9, delay: (520 + i * 70) / 1000, ease: SWIFT }}
                className={cn(
                  "block h-full origin-left rounded-full",
                  i === 0 ? "bg-primary" : "bg-foreground/30",
                )}
                style={{ width: `${(m.tasks / max) * 100}%` }}
              />
            </span>
          </Reveal>
        ))}
      </ol>
      {minis.length > 0 ? (
        <div className="mt-auto grid grid-cols-2 gap-2.5 pt-3.5">{minis}</div>
      ) : null}
    </>
  );
}
