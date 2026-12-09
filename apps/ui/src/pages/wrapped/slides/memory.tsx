import { Archive, History, type LucideIcon, Star, ThumbsDown, ThumbsUp } from "lucide-react";
import { fmtCompact, fmtInt } from "../format";
import { BigNumber, Caption, CountUp, Kicker, Reveal } from "../parts";
import type { MemoryChapter, MemoryPick } from "../types";
import { type FactChipItem, FactChips, MarkTile, RowsHeading } from "./slide-parts";

interface PickRow {
  key: string;
  Icon: LucideIcon;
  label: string;
  pick: MemoryPick;
  unit: string;
}

/** One side of the twist: a big percentage over a short label. */
function TwistSide({ value, label, delay }: { value: number; label: string; delay: number }) {
  return (
    <div className="min-w-0 flex-1">
      <div className="font-mono text-[40px] font-bold leading-none tracking-[-0.05em] tabular-nums">
        <CountUp value={Math.round(value)} suffix="%" delay={delay} />
      </div>
      <div className="mt-1.5 truncate text-xs leading-none text-muted-foreground">{label}</div>
    </div>
  );
}

/** The memory chapter: what the swarm learned, and how much of it really helped. */
export function MemorySlide({
  memory,
  index,
  onTick,
}: {
  memory: MemoryChapter;
  index: string;
  onTick: () => void;
}) {
  // A swarm that learned everything this year says "learned"; else the live total leads.
  const learned = memory.learnedThisYear > 0;
  const headline = learned ? memory.learnedThisYear : memory.memories;
  const twist = memory.citedPct != null && memory.selfUsefulPct != null;
  const picks: PickRow[] = [
    memory.mostUseful
      ? {
          key: "useful",
          Icon: ThumbsUp,
          label: "Most helpful",
          pick: memory.mostUseful,
          unit: "votes",
        }
      : null,
    memory.mostRecalled
      ? {
          key: "recalled",
          Icon: History,
          label: "Most recalled",
          pick: memory.mostRecalled,
          unit: "recalls",
        }
      : null,
    memory.leastUseful
      ? {
          key: "least",
          Icon: ThumbsDown,
          label: "Least helpful",
          pick: memory.leastUseful,
          unit: "votes against",
        }
      : null,
  ].filter((row) => row !== null);
  const chips: FactChipItem[] = [
    memory.ratings != null
      ? {
          key: "ratings",
          icon: <Star className="size-4" />,
          value: fmtCompact(memory.ratings),
          label: "ratings given",
        }
      : null,
    memory.curated != null
      ? {
          key: "curated",
          icon: <Archive className="size-4" />,
          value: fmtInt(memory.curated),
          label: "kept long term",
        }
      : null,
  ].filter((chip) => chip !== null);

  return (
    <>
      <div className="wrapped-glow pointer-events-none absolute top-32 -right-44 size-[400px]" />
      <Kicker index={index} title="Memory" />
      <Reveal delay={160} className="mt-[22px]">
        <BigNumber size={headline >= 100_000 ? 80 : headline >= 10_000 ? 92 : 104}>
          <CountUp value={headline} onStart={onTick} />
        </BigNumber>
      </Reveal>
      <Reveal delay={320}>
        <Caption className="mt-3">{learned ? "memories learned." : "memories kept."}</Caption>
      </Reveal>
      <div className="mt-5 flex min-h-0 flex-1 flex-col justify-center gap-6">
        {twist ? (
          <Reveal
            delay={440}
            className="flex items-center gap-4 rounded-2xl border bg-surface px-4 py-3.5"
          >
            <TwistSide
              value={memory.selfUsefulPct ?? 0}
              label="agents said it helped"
              delay={520}
            />
            <span className="font-mono text-meta uppercase tracking-[0.14em] text-muted-foreground">
              vs
            </span>
            <TwistSide value={memory.citedPct ?? 0} label="really used it" delay={640} />
          </Reveal>
        ) : null}
        {picks.length > 0 ? (
          <div>
            <RowsHeading delay={700}>Standouts</RowsHeading>
            <ol className="flex flex-col gap-3">
              {picks.map((row, i) => (
                <Reveal
                  key={row.key}
                  delay={760 + i * 110}
                  className="grid grid-cols-[30px_1fr_auto] items-center gap-x-3"
                >
                  <MarkTile lit={i === 0}>
                    <row.Icon className="size-4" />
                  </MarkTile>
                  <span className="min-w-0">
                    <span className="block text-[11px] leading-none text-muted-foreground">
                      {row.label}
                    </span>
                    <span
                      className="mt-1 block truncate text-sm font-medium leading-tight"
                      title={row.pick.title}
                    >
                      {row.pick.title}
                    </span>
                  </span>
                  <span className="text-right font-mono text-sm font-bold leading-none tabular-nums">
                    {fmtInt(row.pick.value)}
                    <span className="mt-1 block text-[10px] font-normal text-muted-foreground">
                      {row.unit}
                    </span>
                  </span>
                </Reveal>
              ))}
            </ol>
          </div>
        ) : null}
      </div>
      <FactChips items={chips} delay={1150} />
    </>
  );
}
