import { fmtDay, fmtMultiple, monthName } from "../format";
import { BigNumber, Caption, CountUp, Kicker, MonthBars, Reveal, Stat } from "../parts";
import type { ClimbChapter } from "../types";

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
  const months = climb.tasksByMonth;
  const peak = months.indexOf(Math.max(...months));
  const first = months.findIndex((v) => v > 0);
  const trio = [
    climb.completedPct != null ? (
      <Stat
        key="done"
        value={<CountUp value={climb.completedPct} decimals={1} suffix="%" delay={460} />}
        label="completed"
        valueClassName="text-[19px]"
      />
    ) : null,
    climb.busiestDay ? (
      <Stat
        key="day"
        value={<CountUp value={climb.busiestDay.tasks} delay={460} />}
        label={`on ${fmtDay(climb.busiestDay.date)}, the busiest day`}
        valueClassName="text-[19px]"
      />
    ) : null,
    climb.streakDays != null ? (
      <Stat
        key="streak"
        value={<CountUp value={climb.streakDays} delay={460} />}
        label="days in a row with a win"
        valueClassName="text-[19px]"
      />
    ) : null,
  ].filter(Boolean);

  return (
    <>
      <div className="wrapped-glow pointer-events-none absolute -right-44 -bottom-16 size-[380px]" />
      <Kicker index={index} title="The climb" />
      <Reveal delay={160} className="mt-[22px]">
        <BigNumber size={86}>
          <CountUp value={climb.totalTasks} onStart={onTick} />
        </BigNumber>
      </Reveal>
      <Reveal delay={320}>
        <Caption className="mt-3.5">
          tasks this year.
          {climb.growthMultiple != null && peak > first && first >= 0 ? (
            <>
              {" "}
              {monthName(peak)} alone ran{" "}
              <span className="text-primary">{fmtMultiple(climb.growthMultiple)}</span>{" "}
              {monthName(first)}.
            </>
          ) : null}
        </Caption>
      </Reveal>
      {trio.length > 0 ? (
        <Reveal delay={460} className="mt-[26px]">
          <div
            className="grid divide-x divide-border-subtle border-t border-border-subtle [&>*]:pt-3 [&>*]:pr-2.5 [&>*:not(:first-child)]:pl-3"
            style={{ gridTemplateColumns: `repeat(${trio.length}, minmax(0, 1fr))` }}
          >
            {trio}
          </div>
        </Reveal>
      ) : null}
      <Reveal delay={200} className="relative mt-auto">
        <MonthBars
          values={months}
          lastMonth={lastMonth}
          height={trio.length ? 250 : 300}
          labelEnds
        />
      </Reveal>
    </>
  );
}
