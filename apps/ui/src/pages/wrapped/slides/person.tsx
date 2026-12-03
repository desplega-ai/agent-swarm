import { fmtHour, fmtInt, fmtUsdCompact } from "../format";
import { BigNumber, Caption, CountUp, Kicker, MonthBars, Reveal, Stat } from "../parts";
import type { PersonWrapped } from "../types";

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

/** The person's year in numbers: direct asks, the fan-out, and six facts. */
export function PersonNumbersSlide({
  person,
  lastMonth,
  onTick,
}: {
  person: PersonWrapped;
  lastMonth: number;
  onTick: () => void;
}) {
  const facts = [
    { key: "days", value: person.activeDays, label: "active days" },
    person.agentsReached != null
      ? { key: "agents", value: person.agentsReached, label: "agents reached" }
      : null,
    person.reposReached != null
      ? { key: "repos", value: person.reposReached, label: "repos touched" }
      : null,
    person.prLinks != null ? { key: "prs", value: person.prLinks, label: "PR links" } : null,
    person.slackThreads != null
      ? { key: "slack", value: person.slackThreads, label: "Slack threads" }
      : null,
    person.biggestDay
      ? { key: "day", value: person.biggestDay.tasks, label: "asks on the biggest day" }
      : null,
  ]
    .filter((fact) => fact !== null)
    .slice(0, 6);

  return (
    <>
      <div className="wrapped-glow pointer-events-none absolute top-14 -right-40 size-[380px]" />
      <Kicker index={person.name} title="The year in numbers" />
      <Reveal delay={160} className="mt-[22px]">
        <BigNumber size={86}>
          <CountUp value={person.directAsks} onStart={onTick} />
        </BigNumber>
      </Reveal>
      <Reveal delay={320}>
        <Caption className="mt-3.5">
          asks from {person.name}.
          {person.totalTasks > person.directAsks ? (
            <>
              {" "}
              They fanned out into <span className="text-primary">{fmtInt(person.totalTasks)}</span>{" "}
              tasks.
            </>
          ) : null}
        </Caption>
      </Reveal>
      <Reveal delay={440} className="mt-auto">
        <MonthBars values={person.asksByMonth} lastMonth={lastMonth} height={110} delay={500} />
        <p className="mt-2 flex justify-between text-xs text-muted-foreground">
          <span>Direct asks by month</span>
          {person.peakHour != null ? <span>Peak hour {fmtHour(person.peakHour)}</span> : null}
        </p>
      </Reveal>
      <Reveal
        delay={600}
        className="mt-4 grid grid-cols-3 border-t border-border-subtle [&>*]:py-3.5 [&>*]:pr-2 [&>*:not(:nth-child(3n+1))]:border-l [&>*:not(:nth-child(3n+1))]:border-border-subtle [&>*:not(:nth-child(3n+1))]:pl-3 [&>*:nth-child(n+4)]:border-t [&>*:nth-child(n+4)]:border-border-subtle"
      >
        {facts.map((fact) => (
          <Stat
            key={fact.key}
            value={fmtInt(fact.value)}
            label={fact.label}
            valueClassName="text-2xl"
          />
        ))}
      </Reveal>
      {person.listValueUsd != null ? (
        <Reveal delay={700}>
          <p className="pt-1 text-xs text-muted-foreground">
            The work {person.name} started:{" "}
            <span className="font-mono text-foreground">{fmtUsdCompact(person.listValueUsd)}</span>{" "}
            at list prices.
          </p>
        </Reveal>
      ) : null}
    </>
  );
}
