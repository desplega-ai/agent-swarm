import { ArrowLeftRight } from "lucide-react";
import { useModelsCatalog } from "@/api/hooks/use-models-catalog";
import { harnessLabel } from "@/components/shared/harness-cell";
import { HarnessIcon } from "@/components/shared/harness-icon";
import { ModelLogo } from "@/components/shared/model-logo";
import { cn } from "@/lib/utils";
import { fmtInt } from "../format";
import { BigNumber, Caption, CountUp, Kicker, Reveal } from "../parts";
import type { ModelStep, ModelsChapter } from "../types";
import {
  type FactChipItem,
  FactChips,
  GrowBar,
  MarkTile,
  RowsHeading,
  slideModelName,
} from "./slide-parts";

/** `28%`, and `<1%` for a sliver. */
function pct(share: number): string {
  return share < 1 ? "<1%" : `${Math.round(share)}%`;
}

/** The top model of each quarter, as four steps on a line. */
function Journey({ steps, name }: { steps: ModelStep[]; name: (model: string) => string }) {
  return (
    <div className="relative grid" style={{ gridTemplateColumns: `repeat(${steps.length}, 1fr)` }}>
      {/* The line the steps sit on, from the first tile's center to the last. */}
      <Reveal delay={1000} className="absolute inset-x-0 top-[35px]">
        <div
          aria-hidden="true"
          className="h-px bg-border"
          style={{ marginLeft: `${50 / steps.length}%`, marginRight: `${50 / steps.length}%` }}
        />
      </Reveal>
      {steps.map((step, i) => {
        const last = i === steps.length - 1;
        const same = i > 0 && steps[i - 1]?.model === step.model;
        return (
          <Reveal
            key={step.quarter}
            delay={1040 + i * 110}
            className="relative flex min-w-0 flex-col items-center px-1 text-center"
          >
            <span
              className={cn(
                "font-mono text-meta leading-none",
                last ? "font-bold text-primary" : "text-muted-foreground",
              )}
            >
              Q{step.quarter}
            </span>
            <MarkTile lit={last} size={32} className="mt-2 ring-4 ring-card">
              <ModelLogo model={step.model} className="size-4" />
            </MarkTile>
            <span
              className={cn(
                "mt-2 line-clamp-2 text-[11px] leading-tight",
                same ? "text-muted-foreground" : "font-medium text-foreground",
              )}
            >
              {name(step.model)}
            </span>
          </Reveal>
        );
      })}
    </div>
  );
}

/** The models chapter: how many models did the thinking, which ones, and how that changed. */
export function ModelsSlide({
  models,
  index,
  onTick,
}: {
  models: ModelsChapter;
  index: string;
  onTick: () => void;
}) {
  const { data: catalog } = useModelsCatalog();
  const name = (model: string) => slideModelName(model, catalog?.providers);
  const top = models.top.slice(0, 5);
  const max = Math.max(1, ...top.map((m) => m.sharePct));
  // The eras slide tells the same story month by month: the quarter steps show only without it.
  const journey =
    !models.eras && models.journey && models.journey.length >= 2 ? models.journey : null;
  const harness = models.harnesses[0] ?? null;
  const chips: FactChipItem[] = [
    harness
      ? {
          key: "harness",
          icon: <HarnessIcon harness={harness.harness} className="size-4 opacity-100" />,
          value: pct(harness.sharePct),
          label: `of tasks on ${harnessLabel(harness.harness)}`,
        }
      : null,
    models.handoffs != null
      ? {
          key: "handoffs",
          icon: <ArrowLeftRight className="size-4" />,
          value: fmtInt(models.handoffs),
          label: "harness handoffs",
        }
      : null,
  ].filter((chip) => chip !== null);

  return (
    <>
      <div className="wrapped-glow pointer-events-none absolute top-24 -left-44 size-[380px]" />
      <Kicker index={index} title="The models" />
      <div className="mt-3.5 flex items-end gap-4">
        <Reveal delay={160}>
          <BigNumber size={models.distinctModels >= 100 ? 104 : 124}>
            <CountUp value={models.distinctModels} onStart={onTick} />
          </BigNumber>
        </Reveal>
        <Reveal delay={320} className="pb-2.5">
          <Caption className="text-xl">models did the thinking.</Caption>
        </Reveal>
      </div>
      {/* Rows grow into the room the slide leaves, up to a cap. */}
      <ol className="mt-4 flex min-h-0 flex-1 flex-col justify-center gap-1">
        {top.map((m, i) => {
          const delay = 420 + i * 90;
          return (
            <Reveal
              key={m.model}
              delay={delay}
              className="grid max-h-[54px] flex-1 grid-cols-[30px_1fr_auto] content-center items-center gap-x-3"
            >
              <MarkTile lit={i === 0} className="row-span-2">
                <ModelLogo model={m.model} className="size-4 opacity-100" />
              </MarkTile>
              <span className="truncate text-[15px] font-semibold leading-tight tracking-[-0.01em]">
                {name(m.model)}
              </span>
              <span className="text-right font-mono text-sm font-bold leading-tight tabular-nums">
                {pct(m.sharePct)}
              </span>
              <GrowBar
                share={m.sharePct / max}
                delay={delay + 100}
                className={i === 0 ? "bg-primary" : "bg-foreground/30"}
                trackClassName="col-span-2 mt-1.5 h-[3px]"
              />
            </Reveal>
          );
        })}
      </ol>
      {journey ? (
        <div className="mt-4">
          <RowsHeading delay={960}>Top model, quarter by quarter</RowsHeading>
          <Journey steps={journey} name={name} />
        </div>
      ) : null}
      <FactChips items={chips} delay={1400} />
    </>
  );
}
