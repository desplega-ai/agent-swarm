import { Play } from "lucide-react";
import { motion, useReducedMotion } from "motion/react";
import type { CSSProperties } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { fmtInt } from "../format";
import { Reveal, SNAPPY } from "../parts";

/** Hex cells lit on the cover, as `col,row` to opacity. A fixed pattern, not data. */
const LIT: Record<string, number> = {
  "3,4": 1,
  "4,5": 0.55,
  "6,3": 0.35,
  "2,7": 0.25,
  "7,6": 0.8,
  "5,7": 0.3,
  "8,4": 0.2,
  "1,5": 0.4,
  "9,3": 0.18,
  "3,6": 0.45,
  "9,6": 0.22,
  "2,3": 0.15,
};

const R = 22;
const HEX_W = Math.sqrt(3) * R;
const HEX_H = 1.5 * R;

function hexPoints(cx: number, cy: number): string {
  return Array.from({ length: 6 }, (_, a) => {
    const t = (Math.PI / 180) * (60 * a - 90);
    return `${(cx + (R - 2.5) * Math.cos(t)).toFixed(1)},${(cy + (R - 2.5) * Math.sin(t)).toFixed(1)}`;
  }).join(" ");
}

const CELLS = Array.from({ length: 16 }, (_, r) => r - 1).flatMap((row) =>
  Array.from({ length: 13 }, (_, c) => c - 1).map((col) => ({
    key: `${col},${row}`,
    points: hexPoints(col * HEX_W + (row % 2 ? HEX_W / 2 : 0), row * HEX_H),
  })),
);

/** A honeycomb that lights up behind the title, then breathes. Decorative. */
function Hive() {
  const reduced = useReducedMotion() ?? false;
  return (
    <div
      aria-hidden="true"
      className="absolute inset-x-0 top-0 h-[470px] [mask-image:linear-gradient(180deg,transparent_0,black_22%,black_55%,transparent_100%)]"
    >
      <svg
        aria-hidden="true"
        viewBox="0 0 420 470"
        preserveAspectRatio="xMidYMin slice"
        className="block size-full"
      >
        {CELLS.map((cell) => (
          <polygon
            key={cell.key}
            points={cell.points}
            className="fill-none stroke-foreground/10"
            strokeWidth={1}
          />
        ))}
        {CELLS.filter((cell) => LIT[cell.key]).map((cell, i) => (
          <motion.g
            key={cell.key}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            transition={{ duration: 0.7, delay: (150 + i * 90) / 1000, ease: SNAPPY }}
          >
            {/* After it lights, each cell breathes on its own period. */}
            <polygon
              points={cell.points}
              className={cn("fill-primary", !reduced && "wrapped-breathe")}
              style={
                {
                  opacity: LIT[cell.key],
                  "--wrapped-lit-hi": LIT[cell.key],
                  "--wrapped-lit-lo": LIT[cell.key] * 0.25,
                  "--wrapped-breathe-s": `${2.4 + ((i * 7) % 5) * 0.55}s`,
                  animationDelay: `${(150 + i * 90) / 1000 + 0.7}s`,
                } as CSSProperties
              }
            />
          </motion.g>
        ))}
      </svg>
    </div>
  );
}

/**
 * Slide 1. Start runs `onStart` from the click (the audio needs a user
 * gesture), then moves on.
 */
export function CoverSlide({
  year,
  swarmName,
  windowLabel,
  agents,
  people,
  loading,
  failed,
  quiet,
  onStart,
}: {
  year: number;
  /** The organization name, when one is set. */
  swarmName: string | null;
  windowLabel: string | null;
  agents: number | null;
  people: number | null;
  loading: boolean;
  /** The year could not be read: no Start. */
  failed: boolean;
  /** Too little work in the year for any chapter: no Start. */
  quiet: boolean;
  onStart: () => void;
}) {
  const crew = [
    agents != null ? `${fmtInt(agents)} agents` : null,
    people != null ? `${fmtInt(people)} people` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const line = failed
    ? "Could not read this year."
    : quiet
      ? "Too quiet a year. Come back later."
      : crew;
  return (
    <>
      <Hive />
      <div className="relative flex flex-1 flex-col justify-end">
        {swarmName || windowLabel ? (
          <Reveal delay={250}>
            <p className="flex items-center gap-2 font-mono text-meta uppercase tracking-[0.14em] text-muted-foreground">
              {swarmName ? <span className="truncate text-primary">{swarmName}</span> : null}
              {swarmName && windowLabel ? <span aria-hidden="true">·</span> : null}
              {windowLabel ? <span className="shrink-0">{windowLabel}</span> : null}
            </p>
          </Reveal>
        ) : null}
        <Reveal delay={350}>
          <h1 className="mt-3 text-[76px] font-bold leading-[0.88] tracking-[-0.055em]">
            Swarm
            <br />
            Wrapped
          </h1>
        </Reveal>
        <Reveal delay={450}>
          <div className="mt-1 font-mono text-[76px] font-bold leading-none tracking-[-0.06em] text-primary">
            {year}
          </div>
        </Reveal>
        {line ? (
          <Reveal delay={560}>
            <p className="mt-5 font-mono text-[15px] tracking-[0.02em] text-muted-foreground">
              {line}
            </p>
          </Reveal>
        ) : null}
        <Reveal delay={680}>
          <Button
            onClick={onStart}
            disabled={loading || failed || quiet}
            status={loading ? "loading" : "idle"}
            className="mt-7 h-[54px] w-full rounded-[14px] text-[17px] font-semibold"
          >
            {loading ? null : <Play />}
            {loading ? "Counting…" : "Start"}
          </Button>
        </Reveal>
      </div>
    </>
  );
}
