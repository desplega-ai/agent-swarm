import { ListChecks, Recycle } from "lucide-react";
import { motion } from "motion/react";
import { useModelsCatalog } from "@/api/hooks/use-models-catalog";
import { ModelLogo } from "@/components/shared/model-logo";
import { cn } from "@/lib/utils";
import { compactParts, fmtCompact, fmtDay, fmtInt } from "../format";
import { BigNumber, Caption, CountUp, Kicker, Reveal, SWIFT } from "../parts";
import type { TokensChapter } from "../types";
import { type FactChipItem, FactChips, MarkTile, slideModelName, useEnter } from "./slide-parts";

/** `250,000`: two significant digits, so a rough unit does not look exact. */
function roughly(n: number): string {
  if (n < 100) return fmtInt(n);
  const step = 10 ** (Math.floor(Math.log10(n)) - 1);
  return fmtInt(Math.round(n / step) * step);
}

/** The real-world unit that reads best for the total. */
function realWorld(tokens: TokensChapter): string {
  if (tokens.novels >= 2) return `tokens, about ${roughly(tokens.novels)} novels.`;
  return `tokens, about ${roughly(tokens.readingHours)} hours of reading.`;
}

interface Kind {
  key: string;
  label: string;
  value: number;
  className: string;
}

/** `81%`, and `<1%` for a sliver. */
function pct(part: number, whole: number): string {
  const p = whole > 0 ? (part / whole) * 100 : 0;
  return p < 1 ? "<1%" : `${Math.round(p)}%`;
}

/** The four kinds of tokens as one bar that grows from the left. */
function KindsBar({ kinds, total }: { kinds: Kind[]; total: number }) {
  const enter = useEnter();
  return (
    <div>
      <div className="h-3 overflow-hidden rounded-full bg-foreground/[0.06]" aria-hidden="true">
        <motion.div
          className="flex h-full origin-left gap-[2px]"
          initial={enter({ scaleX: 0 })}
          animate={{ scaleX: 1, opacity: 1 }}
          transition={{ duration: 1.1, delay: 0.5, ease: SWIFT }}
        >
          {kinds.map((kind) => (
            <span
              key={kind.key}
              className={cn("h-full shrink-0", kind.className)}
              style={{ width: `max(3px, ${(kind.value / total) * 100}%)` }}
            />
          ))}
        </motion.div>
      </div>
      <ul className="mt-4 grid grid-cols-2 gap-x-4 gap-y-3">
        {kinds.map((kind, i) => (
          <Reveal key={kind.key} delay={700 + i * 80} className="flex min-w-0 items-center gap-2">
            <span
              aria-hidden="true"
              className={cn("size-2.5 shrink-0 rounded-[3px]", kind.className)}
            />
            <span className="min-w-0 flex-1 truncate text-[13px] leading-none">{kind.label}</span>
            <span className="font-mono text-[13px] font-bold leading-none tabular-nums">
              {fmtCompact(kind.value)}
              <span className="ml-1 font-normal text-muted-foreground">
                {pct(kind.value, total)}
              </span>
            </span>
          </Reveal>
        ))}
      </ul>
    </div>
  );
}

/** The tokens chapter: everything the models read and wrote this year. */
export function TokensSlide({
  tokens,
  index,
  onTick,
}: {
  tokens: TokensChapter;
  index: string;
  onTick: () => void;
}) {
  const { data: catalog } = useModelsCatalog();
  const headline = compactParts(tokens.total);
  // Plain words: no "input", "cache read" or "cache write".
  const kinds: Kind[] = [
    { key: "read", label: "reused", value: tokens.cacheRead, className: "bg-primary" },
    { key: "input", label: "read fresh", value: tokens.input, className: "bg-primary/45" },
    {
      key: "write",
      label: "kept for later",
      value: tokens.cacheWrite,
      className: "bg-foreground/35",
    },
    { key: "output", label: "written", value: tokens.output, className: "bg-foreground" },
  ];
  const peak = tokens.peakDay;
  const chips: FactChipItem[] = [
    tokens.cacheHitPct != null
      ? {
          key: "reuse",
          icon: <Recycle className="size-4" />,
          value: `${Math.round(tokens.cacheHitPct)}%`,
          label: "of reading reused",
        }
      : null,
    tokens.medianTaskTokens != null
      ? {
          key: "task",
          icon: <ListChecks className="size-4" />,
          value: fmtCompact(tokens.medianTaskTokens),
          label: "per typical task",
        }
      : null,
  ].filter((chip) => chip !== null);

  return (
    <>
      <div className="wrapped-glow pointer-events-none absolute -top-10 -right-40 size-[400px]" />
      <Kicker index={index} title="Tokens" />
      <Reveal delay={160} className="mt-[22px]">
        <BigNumber size={124}>
          <CountUp
            value={headline.value}
            decimals={headline.decimals}
            suffix={headline.unit}
            onStart={onTick}
          />
        </BigNumber>
      </Reveal>
      <Reveal delay={320}>
        <Caption className="mt-3">{realWorld(tokens)}</Caption>
      </Reveal>
      <div className="mt-6 flex min-h-0 flex-1 flex-col justify-center gap-7">
        <KindsBar kinds={kinds} total={tokens.total} />
        {peak ? (
          <Reveal
            delay={1060}
            className="grid grid-cols-[36px_1fr_auto] items-center gap-x-3 border-t border-border-subtle pt-5"
          >
            <MarkTile lit size={36}>
              {peak.model ? <ModelLogo model={peak.model} className="size-4 opacity-100" /> : null}
            </MarkTile>
            <span className="min-w-0">
              <span className="mb-1 block text-[11px] leading-none text-muted-foreground">
                Biggest day
              </span>
              <span className="block truncate text-[15px] font-semibold leading-tight tracking-[-0.01em]">
                {fmtDay(peak.date)}
                {peak.model ? (
                  <span className="font-normal text-muted-foreground">
                    {" "}
                    · {slideModelName(peak.model, catalog?.providers)}
                  </span>
                ) : null}
              </span>
            </span>
            <span className="text-right font-mono text-[17px] font-bold leading-none tracking-[-0.03em] tabular-nums">
              {fmtCompact(peak.tokens)}
              <span className="mt-1 block text-[10px] font-normal tracking-normal text-muted-foreground">
                tokens
              </span>
            </span>
          </Reveal>
        ) : null}
      </div>
      <FactChips items={chips} delay={1200} />
    </>
  );
}
