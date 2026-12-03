import { Zap } from "lucide-react";
import { motion } from "motion/react";
import { compactParts, fmtCompact, fmtInt, fmtMultiple, fmtUsdCompact } from "../format";
import { BigNumber, Caption, CountUp, Kicker, Reveal, SNAPPY, SWIFT } from "../parts";
import type { SavingsChapter } from "../types";
import { MiniStat, useEnter } from "./slide-parts";

type Headline = "subscriptions" | "automation" | "tokens";

/** The block that leads the slide: subscriptions, else automation, else tokens. Null skips it. */
export function savingsHeadline(savings: SavingsChapter): Headline | null {
  if (savings.subscriptions) return "subscriptions";
  if (savings.automation) return "automation";
  if (savings.tokens) return "tokens";
  return null;
}

/**
 * One wide bar that is the list-price value of the work. The plan fees fill
 * their small share first, then the saving fills the rest in amber.
 */
function ValueBar({
  apiValueUsd,
  plansCostUsd,
  multiple,
}: {
  apiValueUsd: number;
  plansCostUsd: number;
  multiple: number | null;
}) {
  const enter = useEnter();
  const fees = apiValueUsd > 0 ? Math.min(1, plansCostUsd / apiValueUsd) : 1;
  const feesPct = Math.max(3, fees * 100);
  const wideSaving = 100 - feesPct > 38;
  return (
    <div>
      <div
        className="relative flex h-14 gap-1 overflow-hidden rounded-[14px]"
        role="img"
        aria-label={`Plan fees ${fmtUsdCompact(plansCostUsd)} against ${fmtUsdCompact(apiValueUsd)} of work at list prices.`}
      >
        <motion.span
          className="h-full origin-left rounded-[10px] bg-foreground/35"
          style={{ width: `${feesPct}%` }}
          initial={enter({ scaleX: 0 })}
          animate={{ scaleX: 1, opacity: 1 }}
          transition={{ duration: 0.6, delay: 0.5, ease: SWIFT }}
        />
        <motion.span
          className="relative flex h-full flex-1 origin-left items-center justify-end rounded-[10px] bg-primary px-3.5"
          initial={enter({ scaleX: 0 })}
          animate={{ scaleX: 1, opacity: 1 }}
          transition={{ duration: 1.1, delay: 0.95, ease: SWIFT }}
        >
          {multiple != null && wideSaving ? (
            <motion.span
              className="font-mono text-[22px] font-bold tracking-[-0.04em] text-primary-foreground tabular-nums"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              transition={{ duration: 0.3, delay: 1.9, ease: SNAPPY }}
            >
              {fmtMultiple(multiple)}
            </motion.span>
          ) : null}
        </motion.span>
      </div>
      <Reveal delay={1500} className="mt-2.5 flex justify-between font-mono text-[11px]">
        <span className="text-muted-foreground">
          plans <b className="text-foreground">{fmtUsdCompact(plansCostUsd)}</b>
        </span>
        <span className="text-muted-foreground">
          list price <b className="text-foreground">{fmtUsdCompact(apiValueUsd)}</b>
        </span>
      </Reveal>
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
        <div className="flex flex-1 flex-col justify-center pb-6">
          <Reveal delay={160}>
            <BigNumber size={subs.savedUsd >= 1e6 ? 68 : 80}>
              <CountUp value={subs.savedUsd} prefix="$" onStart={onTick} />
            </BigNumber>
          </Reveal>
          <Reveal delay={320}>
            <Caption className="mt-3">saved by subscriptions.</Caption>
          </Reveal>
          <Reveal delay={420} className="mt-9">
            <ValueBar
              apiValueUsd={subs.apiValueUsd}
              plansCostUsd={subs.plansCostUsd}
              multiple={subs.multiple}
            />
          </Reveal>
          {auto ? (
            <div className="mt-10">
              <AutomationCard
                savedUsd={auto.savedUsd}
                hours={auto.hoursSaved}
                windowDays={auto.windowDays}
                delay={1700}
              />
            </div>
          ) : null}
        </div>
      ) : null}

      {headline === "automation" && auto ? (
        <div className="flex flex-1 flex-col justify-center pb-2">
          <Reveal delay={160}>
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
          <Reveal
            delay={520}
            className="mt-9 grid grid-cols-2 gap-3 border-t border-border-subtle pt-4"
          >
            {auto.hoursSaved != null ? (
              <MiniStat
                value={<CountUp value={auto.hoursSaved} suffix=" h" delay={600} />}
                label="hours saved"
              />
            ) : null}
            <MiniStat value={<CountUp value={auto.runs} delay={680} />} label="automated runs" />
          </Reveal>
        </div>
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
          <div className="mt-auto">
            {tokens.cachePct != null ? (
              <Reveal delay={480}>
                <div className="flex h-12 overflow-hidden rounded-[14px] bg-foreground/[0.07]">
                  <motion.span
                    className="flex h-full origin-left items-center rounded-[14px] bg-primary px-3.5 font-mono text-lg font-bold text-primary-foreground"
                    style={{ width: `${Math.max(8, tokens.cachePct)}%` }}
                    initial={enter({ scaleX: 0 })}
                    animate={{ scaleX: 1, opacity: 1 }}
                    transition={{ duration: 1.1, delay: 0.56, ease: SWIFT }}
                  >
                    {Math.round(tokens.cachePct)}%
                  </motion.span>
                </div>
                <p className="mt-2 font-mono text-[11px] text-muted-foreground">from cache</p>
              </Reveal>
            ) : null}
            <Reveal
              delay={640}
              className="mt-5 grid grid-cols-2 gap-3 border-t border-border-subtle pt-4"
            >
              <MiniStat value={fmtCompact(tokens.output)} label="output tokens" />
              {tokens.turns != null ? (
                <MiniStat value={fmtCompact(tokens.turns)} label="turns" />
              ) : null}
            </Reveal>
          </div>
        </>
      ) : null}
    </>
  );
}
