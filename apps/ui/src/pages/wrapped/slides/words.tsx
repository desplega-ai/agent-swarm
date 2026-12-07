import type { CSSProperties } from "react";
import { cn } from "@/lib/utils";
import { fmtCompact, fmtInt } from "../format";
import { BigNumber, Caption, CountUp, Kicker, Reveal } from "../parts";
import type { WordsChapter } from "../types";
import { MiniStat } from "./slide-parts";
import "./slides.css";

/** Most dots the grid draws. Past it, one dot stands for more than one word. */
const MAX_DOTS = 520;
const COLS = 26;

/**
 * The ratio as dots: one word typed, then every word that came back. Dots pop
 * in row by row (transform and opacity, see slides.css).
 */
function WordDots({ ratio }: { ratio: number }) {
  const per = Math.max(1, Math.ceil(ratio / MAX_DOTS));
  const back = Math.max(1, Math.round(ratio / per));
  const dots = back + 1;
  return (
    <div aria-hidden="true">
      <div className="grid gap-[5px]" style={{ gridTemplateColumns: `repeat(${COLS}, 1fr)` }}>
        {Array.from({ length: dots }, (_, i) => {
          const row = Math.floor(i / COLS);
          const col = i % COLS;
          return (
            <span
              key={i}
              className={cn(
                "wrapped-cell aspect-square rounded-full",
                i === 0 ? "bg-foreground" : "bg-primary/80",
              )}
              style={
                {
                  "--d": `${i === 0 ? 420 : 620 + row * 45 + col * 6}ms`,
                } as CSSProperties
              }
            />
          );
        })}
      </div>
      <div className="mt-3 flex items-center gap-4 font-mono text-meta text-muted-foreground">
        <span className="flex items-center gap-1.5">
          <span className="size-2 rounded-full bg-foreground" />
          you
        </span>
        <span className="flex items-center gap-1.5">
          <span className="size-2 rounded-full bg-primary" />
          the swarm
        </span>
        {per > 1 ? <span className="ml-auto">1 dot = {fmtInt(per)} words</span> : null}
      </div>
    </div>
  );
}

/** Who talked more: words the swarm wrote for every word people typed. */
export function WordsSlide({
  words,
  index,
  onTick,
}: {
  words: WordsChapter;
  index: string;
  onTick: () => void;
}) {
  const ratio = Math.round(words.ratio);
  return (
    <>
      <div className="wrapped-glow pointer-events-none absolute top-40 -right-44 size-[400px]" />
      <Kicker index={index} title="Who talked more" aside={`${fmtInt(words.typedAsks)} asks`} />
      <Reveal delay={160} className="mt-[22px]">
        <BigNumber size={ratio >= 10_000 ? 104 : 124}>
          <CountUp value={ratio} suffix="x" onStart={onTick} />
        </BigNumber>
      </Reveal>
      <Reveal delay={320}>
        <Caption className="mt-3">words back for every word you typed.</Caption>
      </Reveal>
      <div className="mt-6 flex min-h-0 flex-1 flex-col justify-center">
        <WordDots ratio={words.ratio} />
      </div>
      <Reveal delay={1100} className="mt-5 grid grid-cols-2 gap-4">
        <MiniStat value={fmtInt(words.typedWords)} label="words typed" />
        <MiniStat value={fmtCompact(words.writtenWords)} label="words written back" />
      </Reveal>
    </>
  );
}
