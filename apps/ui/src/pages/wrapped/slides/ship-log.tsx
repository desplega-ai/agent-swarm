import type { ReactNode } from "react";
import { fmtCompact, fmtInt } from "../format";
import { BigNumber, Caption, CountUp, Kicker, Reveal, Stat } from "../parts";
import type { ShipLogChapter } from "../types";

/** True when the chapter has a line to lead with. A zero is not worth a slide. */
export function hasShipLog(ship: ShipLogChapter): boolean {
  return Boolean(ship.prLinks || ship.slackThreads || ship.pages?.count);
}

/**
 * Chapter 4: what left the swarm. PR links lead, else Slack threads, else
 * pages. The API stores links, not merge state, so the copy says "PR links".
 */
export function ShipLogSlide({
  ship,
  index,
  onTick,
}: {
  ship: ShipLogChapter;
  index: string;
  onTick: () => void;
}) {
  const lead = ship.prLinks ? "pr" : ship.slackThreads ? "slack" : "pages";
  const headline = (value: number, caption: ReactNode) => (
    <>
      <Reveal delay={160}>
        <BigNumber size={value >= 100_000 ? 76 : 96}>
          <CountUp value={value} onStart={onTick} />
        </BigNumber>
      </Reveal>
      <Reveal delay={320}>
        <Caption className="mt-3">{caption}</Caption>
      </Reveal>
    </>
  );

  const rows: Array<{ key: string; value: number; label: string }> = [];
  // Zeros drop out: "0 pages published" is not a highlight.
  if (lead !== "slack" && ship.slackThreads)
    rows.push({
      key: "slack",
      value: ship.slackThreads,
      label: "Slack threads the swarm worked in",
    });
  if (lead !== "pages" && ship.pages?.count)
    rows.push({
      key: "pages",
      value: ship.pages.count,
      label: `pages published, ${fmtCompact(ship.pages.views)} views`,
    });
  if (lead !== "pr" && ship.repos)
    rows.push({ key: "repos", value: ship.repos, label: "repos touched" });

  return (
    <>
      <div className="wrapped-glow pointer-events-none -right-36 top-48 absolute size-[380px]" />
      <Kicker index={index} title="Ship log" />
      <div className="flex flex-1 flex-col justify-center pb-6">
        {lead === "pr" && ship.prLinks
          ? headline(
              ship.prLinks,
              <>
                PR links touched
                {ship.repos ? (
                  <>
                    {" "}
                    across <span className="text-primary">{fmtInt(ship.repos)}</span>{" "}
                    {ship.repos === 1 ? "repo" : "repos"}.
                  </>
                ) : (
                  "."
                )}
              </>,
            )
          : null}
        {lead === "slack" && ship.slackThreads
          ? headline(ship.slackThreads, "Slack threads the swarm worked in.")
          : null}
        {lead === "pages" && ship.pages
          ? headline(
              ship.pages.count,
              <>
                pages published, with{" "}
                <span className="text-primary">{fmtCompact(ship.pages.views)}</span> views.
              </>,
            )
          : null}
      </div>
      <div className="flex flex-col">
        {rows.map((row, i) => (
          <Reveal
            key={row.key}
            delay={520 + i * 100}
            className="border-t border-border-subtle py-3.5"
          >
            <Stat value={fmtInt(row.value)} label={row.label} valueClassName="text-[26px]" />
          </Reveal>
        ))}
        {lead === "pr" ? (
          <Reveal delay={800}>
            <p className="pt-1 text-xs text-muted-foreground">
              Links, not merges: the swarm does not store merge state.
            </p>
          </Reveal>
        ) : null}
      </div>
    </>
  );
}
