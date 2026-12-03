import { Zap } from "lucide-react";
import { motion } from "motion/react";
import type { CSSProperties } from "react";
import { cn } from "@/lib/utils";
import { compactParts, fmtCompact, fmtInt, fmtMultiple, fmtUsdCompact } from "../format";
import { BigNumber, Caption, CountUp, Kicker, Reveal, SNAPPY, SWIFT } from "../parts";
import type { SavingsChapter } from "../types";
import { MiniStat, useEnter } from "./slide-parts";
import "./slides.css";

type Headline = "subscriptions" | "automation" | "tokens";

/** The block that leads the slide: subscriptions, else automation, else tokens. Null skips it. */
export function savingsHeadline(savings: SavingsChapter): Headline | null {
  if (savings.subscriptions) return "subscriptions";
  if (savings.automation) return "automation";
  if (savings.tokens) return "tokens";
  return null;
}

/** The stack never draws more segments than this: past it they turn to lines. */
const MAX_SEGMENTS = 30;

/**
 * The list-price value of the work as a stack of segments, each one the size
 * of the plan fees: the grey floor is what the plans cost, every amber
 * segment above it is saved. The stack builds from the floor up and fills the
 * height the slide leaves it. The multiple and the two prices sit beside it.
 */
function ValueStack({
  apiValueUsd,
  plansCostUsd,
  multiple,
}: {
  apiValueUsd: number;
  plansCostUsd: number;
  multiple: number | null;
}) {
  const enter = useEnter();
  const ratio = plansCostUsd > 0 ? apiValueUsd / plansCostUsd : MAX_SEGMENTS;
  const count = Math.round(Math.min(MAX_SEGMENTS, Math.max(2, ratio)));
  const step = 900 / count;
  return (
    <div
      className="flex h-full gap-4"
      role="img"
      aria-label={`Plan fees ${fmtUsdCompact(plansCostUsd)} against ${fmtUsdCompact(apiValueUsd)} of work at list prices.`}
    >
      <div className="flex w-[58%] flex-col-reverse gap-[3px]">
        {Array.from({ length: count }, (_, i) => (
          <motion.span
            key={i}
            className={cn(
              "min-h-[2px] flex-1 origin-bottom rounded-[4px]",
              i === 0 ? "bg-foreground/35" : "bg-primary",
            )}
            initial={enter({ opacity: 0, scaleY: 0.2 })}
            animate={{ opacity: 1, scaleY: 1 }}
            transition={{
              opacity: { duration: 0.25, delay: (500 + i * step) / 1000, ease: SNAPPY },
              scaleY: { duration: 0.5, delay: (500 + i * step) / 1000, ease: SWIFT },
            }}
          />
        ))}
      </div>
      <div className="flex min-w-0 flex-1 flex-col justify-between font-mono text-[11px] text-muted-foreground">
        <Reveal delay={1500}>
          {multiple != null ? (
            <div className="mb-2 text-[34px] font-bold leading-none tracking-[-0.04em] text-primary tabular-nums">
              {fmtMultiple(multiple)}
            </div>
          ) : null}
          list price <b className="text-foreground">{fmtUsdCompact(apiValueUsd)}</b>
        </Reveal>
        <Reveal delay={1500}>
          plans <b className="text-foreground">{fmtUsdCompact(plansCostUsd)}</b>
        </Reveal>
      </div>
    </div>
  );
}

/**
 * The share of tokens read from cache as 100 cells, lit in reading order.
 * The grid stretches to the height the slide leaves it.
 */
function CacheCells({ pct }: { pct: number }) {
  const lit = Math.round(pct);
  return (
    <div className="flex h-full flex-col">
      <div
        className="grid min-h-0 flex-1 grid-cols-10 grid-rows-10 gap-1"
        role="img"
        aria-label={`${lit}% of input tokens came from cache.`}
      >
        {Array.from({ length: 100 }, (_, i) => (
          <span
            key={i}
            className={cn(
              "wrapped-cell rounded-[4px]",
              i < lit ? "bg-primary" : "bg-foreground/[0.07]",
            )}
            style={{ "--d": `${480 + i * 9}ms` } as CSSProperties}
          />
        ))}
      </div>
      <p className="mt-2.5 font-mono text-[11px] text-muted-foreground">
        <b className="text-foreground">{lit}%</b> from cache
      </p>
    </div>
  );
}

/** The automation saving as one card. "Last 90 days" always shows. */
function AutomationCard({
  savedUsd,
  hours,
  windowDays,
  delay,
}: {
  savedUsd: number;
  hours: number | null;
  windowDays: number;
  delay: number;
}) {
  return (
    <Reveal
      delay={delay}
      className="flex items-center gap-3 rounded-2xl border bg-surface px-3.5 py-3"
    >
      <span
        className="grid size-10 shrink-0 place-items-center rounded-[11px] bg-primary/15 text-primary"
        aria-hidden="true"
      >
        <Zap className="size-5" />
      </span>
      <MiniStat
        className="flex-1"
        value={<CountUp value={savedUsd} prefix="$" delay={delay + 80} />}
        label={`saved by automation, last ${windowDays} days`}
      />
      {hours != null ? (
        <span className="shrink-0 text-right font-mono text-sm font-bold tabular-nums">
          {fmtInt(hours)} h
          <span className="block text-[10px] font-normal text-muted-foreground">saved</span>
        </span>
      ) : null}
    </Reveal>
  );
}

/**
 * Chapter 2: money saved, not money spent. The subscription saving leads,
 * as one bar of list-price value with the plan fees inside it. The
 * automation saving of the last 90 days follows. A missing block drops out.
 */
export function SavingsSlide({
  savings,
  index,
  onTick,
}: {
  savings: SavingsChapter;
  index: string;
  onTick: () => void;
}) {
  const headline = savingsHeadline(savings);
  const { subscriptions: subs, automation: auto, tokens } = savings;
  const tokenParts = tokens ? compactParts(tokens.total) : null;
  const enter = useEnter();

  return (
    <>
      <div className="wrapped-glow pointer-events-none absolute -right-32 -bottom-20 h-[420px] w-[300px]" />
      <Kicker
        index={index}
        title="The savings"
        aside={headline === "tokens" ? undefined : "at list prices"}
      />

      {headline === "subscriptions" && subs ? (
        <>
          <Reveal delay={160} className="mt-[22px]">
            <BigNumber size={subs.savedUsd >= 1e6 ? 68 : 80}>
              <CountUp value={subs.savedUsd} prefix="$" onStart={onTick} />
            </BigNumber>
          </Reveal>
          <Reveal delay={320}>
            <Caption className="mt-3">saved by subscriptions.</Caption>
          </Reveal>
          {/* The stack takes the room the headline and the card leave. */}
          <Reveal delay={420} className="mt-7 flex min-h-[160px] flex-1 flex-col">
            <ValueStack
              apiValueUsd={subs.apiValueUsd}
              plansCostUsd={subs.plansCostUsd}
              multiple={subs.multiple}
            />
          </Reveal>
          {auto ? (
            <div className="mt-5">
              <AutomationCard
                savedUsd={auto.savedUsd}
                hours={auto.hoursSaved}
                windowDays={auto.windowDays}
                delay={1700}
              />
            </div>
          ) : null}
        </>
      ) : null}

      {headline === "automation" && auto ? (
        <>
          <Reveal delay={160} className="mt-[22px]">
            <BigNumber size={80}>
              <CountUp value={auto.savedUsd} prefix="$" onStart={onTick} />
            </BigNumber>
          </Reveal>
          <Reveal delay={320}>
            <Caption className="mt-3">
              saved by automation,{" "}
              <span className="text-muted-foreground">last {auto.windowDays} days.</span>
            </Caption>
          </Reveal>
          {/* No chart to draw here: the bolt holds the middle of the slide. */}
          <div className="flex min-h-0 flex-1 items-center justify-center" aria-hidden="true">
            <motion.span
              className="grid size-[132px] place-items-center rounded-[36px] bg-primary/15 text-primary"
              initial={enter({ opacity: 0, scale: 0.6 })}
              animate={{ opacity: 1, scale: 1 }}
              transition={{ duration: 0.7, delay: 0.5, ease: SWIFT }}
            >
              <Zap className="size-16" />
            </motion.span>
          </div>
          <Reveal delay={520} className="grid grid-cols-2 gap-3 border-t border-border-subtle pt-4">
            {auto.hoursSaved != null ? (
              <MiniStat
                value={<CountUp value={auto.hoursSaved} suffix=" h" delay={600} />}
                label="hours saved"
              />
            ) : null}
            <MiniStat value={<CountUp value={auto.runs} delay={680} />} label="automated runs" />
          </Reveal>
        </>
      ) : null}

      {headline === "tokens" && tokens && tokenParts ? (
        <>
          <Reveal delay={160} className="mt-[22px]">
            <BigNumber size={128}>
              <CountUp value={tokenParts.value} decimals={tokenParts.decimals} onStart={onTick} />
              <span className="text-primary">{tokenParts.unit}</span>
            </BigNumber>
          </Reveal>
          <Reveal delay={320}>
            <Caption className="mt-3">tokens went in.</Caption>
          </Reveal>
          {tokens.cachePct != null ? (
            <Reveal delay={420} className="mt-7 flex min-h-[140px] flex-1 flex-col">
              <CacheCells pct={tokens.cachePct} />
            </Reveal>
          ) : null}
          <Reveal
            delay={640}
            className={cn(
              "grid grid-cols-2 gap-3 border-t border-border-subtle pt-4",
              tokens.cachePct != null ? "mt-5" : "mt-auto",
            )}
          >
            <MiniStat value={fmtCompact(tokens.output)} label="output tokens" />
            {tokens.turns != null ? (
              <MiniStat value={fmtCompact(tokens.turns)} label="turns" />
            ) : null}
          </Reveal>
        </>
      ) : null}
    </>
  );
}
