import { ArrowRight } from "lucide-react";
import { fmtCompact, fmtInt, fmtUsdCompact } from "../format";
import { BigNumber, Caption, CountUp, Kicker, MonthBars, Reveal } from "../parts";
import type { PersonWrapped } from "../types";
import { MiniStat, useFillHeight } from "./slide-parts";

/** The month letters under the bars, with their gap. */
const LETTERS_H = 26;

/** A person slide while their year loads, or when it could not be read. */
export function PersonPending({ name, loading }: { name: string; loading: boolean }) {
  return (
    <div className="flex flex-1 items-center justify-center text-center">
      <p className={loading ? "shimmer-text text-lg" : "text-lg text-muted-foreground"}>
        {loading ? `Reading ${name}'s year…` : `Could not read ${name}'s year.`}
      </p>
    </div>
  );
}

/** A count worth a tile: not null, not zero. */
const shown = (n: number | null | undefined): n is number => n != null && n > 0;

/** The person's year in numbers: direct asks, the fan-out, and up to six tiles. */
export function PersonNumbersSlide({
  person,
  lastMonth,
  onTick,
}: {
  person: PersonWrapped;
  lastMonth: number;
  onTick: () => void;
}) {
  const tiles = [
    shown(person.delivered)
      ? { key: "delivered", value: person.delivered, label: "delivered" }
      : null,
    shown(person.activeDays)
      ? { key: "days", value: person.activeDays, label: "active days" }
      : null,
    shown(person.agentsReached)
      ? { key: "agents", value: person.agentsReached, label: "agents" }
      : null,
    shown(person.prLinks) ? { key: "prs", value: person.prLinks, label: "PR links" } : null,
    shown(person.slackThreads)
      ? { key: "slack", value: person.slackThreads, label: "Slack threads" }
      : null,
    shown(person.reposReached)
      ? { key: "repos", value: person.reposReached, label: "repos" }
      : null,
    person.biggestDay && shown(person.biggestDay.tasks)
      ? { key: "day", value: person.biggestDay.tasks, label: "best day" }
      : null,
  ]
    .filter((tile) => tile !== null)
    .slice(0, 6);
  const listValue = shown(person.listValueUsd) ? person.listValueUsd : null;
  const fanned = person.totalTasks > person.directAsks;
  const [chartRef, chartH] = useFillHeight<HTMLDivElement>(230 + LETTERS_H);

  return (
    <>
      <div className="wrapped-glow pointer-events-none absolute top-14 -right-40 size-[380px]" />
      <Kicker index={person.name} title="The year in numbers" />
      <Reveal delay={160} className="mt-[22px]">
        <BigNumber size={person.directAsks >= 100_000 ? 76 : 92}>
          <CountUp value={person.directAsks} onStart={onTick} />
        </BigNumber>
      </Reveal>
      <Reveal delay={320}>
        <Caption className="mt-3 flex flex-wrap items-center gap-x-2">
          <span>asks.</span>
          {fanned ? (
            <span className="flex items-center gap-2 text-primary">
              <ArrowRight className="size-5" aria-hidden="true" />
              <span>
                {fmtInt(person.totalTasks)} <span className="text-muted-foreground">tasks</span>
              </span>
            </span>
          ) : null}
        </Caption>
      </Reveal>
      {/* The chart takes the room the headline and the tiles leave. */}
      <Reveal delay={440} className="mt-6 flex min-h-[180px] flex-1 flex-col">
        <div ref={chartRef} className="min-h-0 flex-1">
          <MonthBars
            values={person.asksByMonth}
            lastMonth={lastMonth}
            height={Math.max(80, chartH - LETTERS_H)}
            delay={500}
          />
        </div>
      </Reveal>
      {tiles.length > 0 || listValue != null ? (
        <Reveal
          delay={1100}
          className="mt-5 grid grid-cols-3 gap-x-3 gap-y-4 border-t border-border-subtle pt-4"
        >
          {tiles.map((tile, i) => (
            <MiniStat
              key={tile.key}
              value={
                tile.value >= 100_000 ? (
                  fmtCompact(tile.value)
                ) : (
                  <CountUp value={tile.value} delay={1160 + i * 60} />
                )
              }
              label={tile.label}
            />
          ))}
          {listValue != null && tiles.length < 6 ? (
            <MiniStat value={fmtUsdCompact(listValue)} label="list value" />
          ) : null}
        </Reveal>
      ) : null}
    </>
  );
}
