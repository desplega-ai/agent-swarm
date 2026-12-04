import { motion } from "motion/react";
import { useModelsCatalog } from "@/api/hooks/use-models-catalog";
import { ModelLogo } from "@/components/shared/model-logo";
import { cn } from "@/lib/utils";
import { fmtMonthSpan } from "../format";
import { BigNumber, Caption, CountUp, Kicker, Reveal, SWIFT } from "../parts";
import type { ModelEra, ModelEras } from "../types";
import { slideModelName, useEnter, useFillHeight } from "./slide-parts";

/** Era leaders get amber, the latest the strongest. */
const LEADER_FILL = ["bg-primary", "bg-primary/60", "bg-primary/35", "bg-primary/20"];
/** Models that led no era: foreground shades. */
const OTHER_MODEL_FILL = ["bg-foreground/35", "bg-foreground/22", "bg-foreground/14"];
const OTHER_FILL = "bg-foreground/[0.08]";
/** A mixed era has no leader: a quiet swatch. */
const MIXED_FILL = "bg-foreground/15";

/** The fill of each drawn model, by id. */
function seriesFills(eras: ModelEras): Map<string, string> {
  const fills = new Map<string, string>();
  const leaders = [...new Set(eras.eras.map((e) => e.model).filter((m) => m !== null))].reverse();
  leaders.forEach((model, i) => {
    fills.set(model, LEADER_FILL[i] ?? OTHER_MODEL_FILL[0] ?? MIXED_FILL);
  });
  let rest = 0;
  for (const model of eras.series) {
    if (fills.has(model)) continue;
    fills.set(model, OTHER_MODEL_FILL[rest] ?? OTHER_FILL);
    rest += 1;
  }
  return fills;
}

const MONTH_LETTERS = ["J", "F", "M", "A", "M", "J", "J", "A", "S", "O", "N", "D"];

function eraFill(era: ModelEra, fills: Map<string, string>): string {
  return (era.model && fills.get(era.model)) || MIXED_FILL;
}

/** Twelve stacked columns of tokens per model, then the era bands under them. */
function EraChart({
  eras,
  lastMonth,
  height,
}: {
  eras: ModelEras;
  lastMonth: number;
  height: number;
}) {
  const enter = useEnter();
  const fills = seriesFills(eras);
  const totals = eras.months.map((m) => m.byModel.reduce((a, b) => a + b, 0) + m.other);
  const max = Math.max(1, ...totals);
  return (
    <div aria-hidden="true">
      <div className="grid grid-cols-12 items-end gap-[6px]" style={{ height }}>
        {eras.months.map((month, i) => {
          const total = totals[i] ?? 0;
          return (
            <motion.div
              key={month.month}
              className={cn(
                "flex origin-bottom flex-col-reverse gap-px overflow-hidden rounded-t-[4px] rounded-b-[2px]",
                i > lastMonth && "opacity-30",
              )}
              style={{ height: `${Math.max(1.5, (total / max) * 100)}%` }}
              initial={enter({ scaleY: 0 })}
              animate={{ scaleY: 1, opacity: i > lastMonth ? 0.3 : 1 }}
              transition={{ duration: 0.9, delay: (420 + i * 60) / 1000, ease: SWIFT }}
            >
              {total > 0 ? (
                <>
                  {month.byModel.map((v, s) =>
                    v > 0 ? (
                      <span
                        key={eras.series[s] ?? s}
                        className={cn("shrink-0", fills.get(eras.series[s] ?? "") ?? OTHER_FILL)}
                        style={{ height: `${(v / total) * 100}%` }}
                      />
                    ) : null,
                  )}
                  {month.other > 0 ? (
                    <span
                      className={cn("shrink-0", OTHER_FILL)}
                      style={{ height: `${(month.other / total) * 100}%` }}
                    />
                  ) : null}
                </>
              ) : (
                <span className="h-full bg-foreground/[0.06]" />
              )}
            </motion.div>
          );
        })}
      </div>
      <div className="mt-2 grid grid-cols-12 gap-[6px]">
        {MONTH_LETTERS.map((m, i) => (
          <span key={i} className="text-center font-mono text-meta text-muted-foreground">
            {m}
          </span>
        ))}
      </div>
      {/* Each era as a band under its months. */}
      <div className="mt-2 grid grid-cols-12 gap-[6px]">
        {eras.eras.map((era, i) => (
          <motion.span
            key={era.fromMonth}
            className={cn("block h-1.5 origin-left rounded-full", eraFill(era, fills))}
            style={{ gridColumn: `${era.fromMonth} / ${era.toMonth + 1}` }}
            initial={enter({ scaleX: 0 })}
            animate={{ scaleX: 1, opacity: 1 }}
            transition={{ duration: 0.6, delay: (1100 + i * 90) / 1000, ease: SWIFT }}
          />
        ))}
      </div>
    </div>
  );
}

/** The eras chapter: which model led the work, month by month. */
export function ErasSlide({
  eras,
  lastMonth,
  index,
  onTick,
}: {
  eras: ModelEras;
  lastMonth: number;
  index: string;
  onTick: () => void;
}) {
  const { data: catalog } = useModelsCatalog();
  const [fillRef, fill] = useFillHeight<HTMLDivElement>(180);
  const list = eras.eras.slice(0, 4);
  const fills = seriesFills(eras);
  return (
    <>
      <div className="wrapped-glow pointer-events-none absolute top-24 -left-44 size-[380px]" />
      <Kicker index={index} title="Model eras" />
      <div className="mt-3.5 flex items-end gap-4">
        <Reveal delay={160}>
          <BigNumber size={124}>
            <CountUp value={list.length} onStart={onTick} />
          </BigNumber>
        </Reveal>
        <Reveal delay={320} className="pb-2.5">
          <Caption className="text-xl">model eras.</Caption>
        </Reveal>
      </div>
      <div ref={fillRef} className="mt-6 flex min-h-[120px] flex-1 flex-col justify-end">
        <EraChart
          eras={{ ...eras, eras: list }}
          lastMonth={lastMonth}
          height={Math.max(80, Math.min(250, fill - 44))}
        />
      </div>
      <ol className="mt-5 flex flex-col gap-2.5">
        {list.map((era, i) => (
          <Reveal
            key={era.fromMonth}
            delay={1200 + i * 90}
            className="grid grid-cols-[10px_84px_16px_1fr_auto] items-center gap-x-2.5"
          >
            <span
              aria-hidden="true"
              className={cn("size-2.5 rounded-[3px]", eraFill(era, fills))}
            />
            <span className="font-mono text-[11px] leading-none text-muted-foreground">
              {fmtMonthSpan(era.fromMonth, era.toMonth)}
            </span>
            {era.model ? <ModelLogo model={era.model} className="size-4 opacity-100" /> : <span />}
            <span
              className={cn(
                "truncate text-[15px] leading-tight tracking-[-0.01em]",
                era.model ? "font-semibold" : "text-muted-foreground",
              )}
            >
              {era.model ? slideModelName(era.model, catalog?.providers) : "A mix of models"}
            </span>
            <span className="text-right font-mono text-sm font-bold leading-tight tabular-nums">
              {Math.round(era.yearPct)}%
            </span>
          </Reveal>
        ))}
      </ol>
    </>
  );
}
