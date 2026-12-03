import { motion } from "motion/react";
import { compactParts, fmtCompact, fmtInt, fmtMultiple, fmtUsd } from "../format";
import { BigNumber, Caption, CountUp, Kicker, Reveal, Stat, SWIFT } from "../parts";
import type { SavingsChapter } from "../types";

type Headline = "subscriptions" | "automation" | "tokens";

/** The block that leads the slide: subscriptions, else automation, else tokens. Null skips it. */
export function savingsHeadline(savings: SavingsChapter): Headline | null {
  if (savings.subscriptions) return "subscriptions";
  if (savings.automation) return "automation";
  if (savings.tokens) return "tokens";
  return null;
}

/** One bar of the value-against-fees comparison. Scales on X only. */
function CompareBar({
  label,
  value,
  share,
  hot,
  delay,
}: {
  label: string;
  value: string;
  /** 0 to 1 of the track. */
  share: number;
  hot?: boolean;
  delay: number;
}) {
  return (
    <div>
      <div className="flex items-baseline justify-between text-xs text-muted-foreground">
        <span>{label}</span>
        <span className="font-mono font-bold tabular-nums text-foreground">{value}</span>
      </div>
      <div className="mt-1.5 h-2.5 overflow-hidden rounded-full bg-foreground/5">
        <motion.div
          initial={{ scaleX: 0 }}
          animate={{ scaleX: 1 }}
          transition={{ duration: 0.9, delay: delay / 1000, ease: SWIFT }}
          className={
            hot
              ? "h-full origin-left rounded-full bg-primary"
              : "h-full origin-left rounded-full bg-foreground/30"
          }
          style={{ width: `${Math.max(1.5, share * 100)}%` }}
        />
      </div>
    </div>
  );
}

/**
 * Chapter 2: money saved, not money spent. The subscription saving leads,
 * with list-price value against plan fees. Then the automation saving of the
 * last 90 days, then tokens. A missing block drops out and the next one leads.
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

  return (
    <>
      <div className="wrapped-glow pointer-events-none absolute -right-32 -bottom-20 h-[420px] w-[300px]" />
      <Kicker index={index} title="The savings" />
      {/* The lead block sits in the free space: centered when the slide is sparse. */}
      <div className="flex flex-1 flex-col justify-center pb-6">
        {headline === "subscriptions" && subs ? (
          <>
            <Reveal delay={160}>
              <BigNumber size={subs.savedUsd >= 1e6 ? 64 : 76}>
                <CountUp value={subs.savedUsd} prefix="$" onStart={onTick} />
              </BigNumber>
            </Reveal>
            <Reveal delay={320}>
              <Caption className="mt-3">
                saved by subscriptions, at list prices.
                {subs.multiple != null ? (
                  <>
                    {" "}
                    The plans paid back{" "}
                    <span className="text-primary">{fmtMultiple(subs.multiple)}</span>.
                  </>
                ) : null}
              </Caption>
            </Reveal>
            <Reveal delay={460} className="mt-6 flex flex-col gap-3">
              <CompareBar
                label="Work done, at list prices"
                value={fmtUsd(subs.apiValueUsd)}
                share={1}
                delay={520}
              />
              <CompareBar
                label="Plan fees paid"
                value={fmtUsd(subs.plansCostUsd)}
                share={subs.apiValueUsd > 0 ? subs.plansCostUsd / subs.apiValueUsd : 0}
                hot
                delay={620}
              />
              <p className="text-xs text-muted-foreground">
                Across {fmtInt(subs.credentials)} subscription{" "}
                {subs.credentials === 1 ? "login" : "logins"}.
              </p>
            </Reveal>
          </>
        ) : null}

        {headline === "automation" && auto ? (
          <>
            <Reveal delay={160}>
              <BigNumber size={76}>
                <CountUp value={auto.savedUsd} prefix="$" onStart={onTick} />
              </BigNumber>
            </Reveal>
            <Reveal delay={320}>
              <Caption className="mt-3">
                saved by automation in the last {auto.windowDays} days, at list prices.
              </Caption>
            </Reveal>
          </>
        ) : null}

        {headline === "tokens" && tokens && tokenParts ? (
          <>
            <Reveal delay={160}>
              <BigNumber size={128}>
                <CountUp value={tokenParts.value} decimals={tokenParts.decimals} onStart={onTick} />
                <span className="text-primary">{tokenParts.unit}</span>
              </BigNumber>
            </Reveal>
            <Reveal delay={320}>
              <Caption className="mt-3">
                tokens went in.
                {tokens.cachePct != null ? (
                  <>
                    {" "}
                    <span className="text-primary">{Math.round(tokens.cachePct)}%</span> came
                    straight from cache.
                  </>
                ) : null}
              </Caption>
            </Reveal>
          </>
        ) : null}
      </div>

      <div className="flex flex-col">
        {auto && headline !== "automation" ? (
          <Reveal delay={720} className="rounded-xl border bg-surface px-4 py-3.5">
            <Stat
              value={`${fmtUsd(auto.savedUsd)}`}
              valueClassName="text-[26px]"
              label={`saved by automation in the last ${auto.windowDays} days, at list prices`}
            />
            <AutomationFacts hours={auto.hoursSaved} runs={auto.runs} />
          </Reveal>
        ) : null}
        {auto && headline === "automation" ? (
          <Reveal delay={520} className="border-t border-border-subtle pt-3.5">
            <AutomationFacts hours={auto.hoursSaved} runs={auto.runs} />
          </Reveal>
        ) : null}
        {tokens && headline !== "tokens" ? (
          <Reveal delay={820} className="mt-3.5 border-t border-border-subtle pt-3.5">
            <Stat
              value={fmtCompact(tokens.total)}
              valueClassName="text-[22px]"
              label={
                tokens.cachePct != null
                  ? `tokens, ${Math.round(tokens.cachePct)}% read straight from cache`
                  : "tokens went through the swarm"
              }
            />
          </Reveal>
        ) : null}
        {tokens && headline === "tokens" ? (
          <Reveal
            delay={520}
            className="grid grid-cols-2 gap-3 border-t border-border-subtle pt-3.5"
          >
            <Stat
              value={fmtCompact(tokens.output)}
              label="output tokens"
              valueClassName="text-[22px]"
            />
            {tokens.turns != null ? (
              <Stat
                value={fmtInt(tokens.turns)}
                label="turns, back and forth"
                valueClassName="text-[22px]"
              />
            ) : null}
          </Reveal>
        ) : null}
      </div>
    </>
  );
}

function AutomationFacts({ hours, runs }: { hours: number | null; runs: number }) {
  return (
    <div className="mt-2 flex gap-5 font-mono text-xs tabular-nums text-muted-foreground">
      {hours != null ? (
        <span>
          <b className="text-foreground">{fmtInt(hours)}</b> hours
        </span>
      ) : null}
      <span>
        <b className="text-foreground">{fmtInt(runs)}</b> automated runs
      </span>
    </div>
  );
}
