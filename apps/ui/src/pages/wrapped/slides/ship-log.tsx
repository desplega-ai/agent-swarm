import {
  Bug,
  CalendarClock,
  CircleDot,
  FileChartColumn,
  FileText,
  FolderGit2,
  GitPullRequest,
  Globe,
  type LucideIcon,
  Mail,
  MessagesSquare,
  Microscope,
  Rocket,
  ScanEye,
  Workflow,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { BigNumber, Caption, CountUp, Kicker, Reveal } from "../parts";
import { SHIP_LABELS } from "../ship-labels";
import type { ShipItem, ShipItemId, ShipLogChapter } from "../types";
import { GrowBar } from "./slide-parts";

const SHIP_ICON: Record<ShipItemId, LucideIcon> = {
  "pr-links": GitPullRequest,
  repos: FolderGit2,
  files: FileText,
  pages: Globe,
  "slack-threads": MessagesSquare,
  emails: Mail,
  issues: CircleDot,
  "scheduled-runs": CalendarClock,
  "workflow-tasks": Workflow,
  reports: FileChartColumn,
  research: Microscope,
  reviews: ScanEye,
  bugs: Bug,
  features: Rocket,
};

/** The kinds with a count, largest first. The field can be missing on an older data layer. */
function shipItems(ship: ShipLogChapter): ShipItem[] {
  const items = Array.isArray(ship.items) ? ship.items : [];
  // The data layer sets the order: results first, then automation runs.
  return items.filter((item) => item.count > 0 && item.id in SHIP_LABELS);
}

/** True when the chapter has a number to lead with. A zero is not worth a slide. */
export function hasShipLog(ship: ShipLogChapter): boolean {
  return (ship.delivered ?? 0) > 0 || shipItems(ship).length > 0;
}

/**
 * Chapter 4: what left the swarm. The total delivered leads, then the kinds
 * of output this swarm really has, as a ranking. No kind is assumed: a swarm
 * that writes no code gets no code words.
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
  const items = shipItems(ship);
  const delivered = ship.delivered != null && ship.delivered > 0 ? ship.delivered : null;
  // Without a total, the biggest kind leads and the ranking starts after it.
  const lead = delivered == null ? (items[0] ?? null) : null;
  const ranked = (lead ? items.slice(1) : items).slice(0, 6);
  const headline = delivered ?? lead?.count ?? 0;
  const max = Math.max(1, ...ranked.map((item) => item.count));

  return (
    <>
      <div className="wrapped-glow pointer-events-none absolute -top-10 -right-40 size-[400px]" />
      <Kicker index={index} title="Ship log" />
      {/* With no ranking under it, the number alone holds the middle. */}
      <div className={cn("flex flex-col", ranked.length ? "mt-[22px]" : "flex-1 justify-center")}>
        <Reveal delay={160}>
          <BigNumber size={headline >= 100_000 ? 84 : 104}>
            <CountUp value={headline} onStart={onTick} />
          </BigNumber>
        </Reveal>
        <Reveal delay={320}>
          <Caption className="mt-3">
            {lead ? `${SHIP_LABELS[lead.id].noun}.` : "things delivered."}
          </Caption>
        </Reveal>
      </div>
      {ranked.length > 0 ? (
        // Each row grows into the room the slide leaves, up to a cap: a short
        // ranking sits centered under the headline, never pinned to the floor.
        <ol className="mt-6 flex min-h-0 flex-1 flex-col justify-center gap-1">
          {ranked.map((item, i) => {
            const Icon = SHIP_ICON[item.id];
            const top = i === 0;
            const delay = 460 + i * 110;
            return (
              <Reveal
                key={item.id}
                delay={delay}
                className="grid max-h-[76px] flex-1 grid-cols-[42px_1fr] content-center items-center gap-x-3.5"
              >
                <span
                  className={cn(
                    "row-span-2 grid size-[42px] place-items-center rounded-[12px]",
                    top ? "bg-primary text-primary-foreground" : "bg-foreground/[0.07]",
                  )}
                  aria-hidden="true"
                >
                  <Icon className="size-5" />
                </span>
                <div className="flex min-w-0 items-baseline gap-2">
                  <span className="font-mono text-[22px] font-bold leading-none tracking-[-0.04em] tabular-nums">
                    <CountUp value={item.count} delay={delay + 60} />
                  </span>
                  <span className="truncate text-sm text-muted-foreground">
                    {SHIP_LABELS[item.id].noun}
                  </span>
                </div>
                <GrowBar
                  share={item.count / max}
                  delay={delay + 120}
                  className={top ? "bg-primary" : "bg-foreground/30"}
                  trackClassName="mt-2 h-1.5"
                />
              </Reveal>
            );
          })}
        </ol>
      ) : null}
    </>
  );
}
