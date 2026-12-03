import { Play } from "lucide-react";
import { motion } from "motion/react";
import { Button } from "@/components/ui/button";
import { fmtInt } from "../format";
import { Kicker, Reveal, SNAPPY } from "../parts";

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

/** A honeycomb that lights up behind the title. Decorative. */
function Hive() {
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
          <motion.polygon
            key={cell.key}
            points={cell.points}
            className="fill-primary"
            initial={{ opacity: 0 }}
            animate={{ opacity: LIT[cell.key] }}
            transition={{ duration: 0.7, delay: (150 + i * 90) / 1000, ease: SNAPPY }}
          />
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
  windowLabel,
  agents,
  people,
  loading,
  failed,
  quiet,
  onStart,
}: {
  year: number;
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
    agents != null ? `${fmtInt(agents)} agents.` : null,
    people != null ? `${fmtInt(people)} people.` : null,
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <>
      <Hive />
      <div className="wrapped-glow pointer-events-none absolute -bottom-36 -left-16 h-[300px] w-[420px]" />
      <div className="relative flex flex-1 flex-col justify-end">
        <Kicker index="Your swarm" aside={windowLabel ?? String(year)} delay={250} />
        <Reveal delay={350}>
          <h1 className="mt-3.5 text-[68px] font-bold leading-[0.9] tracking-[-0.05em]">
            Swarm
            <br />
            Wrapped
          </h1>
        </Reveal>
        <Reveal delay={450}>
          <div className="mt-1.5 font-mono text-[68px] font-bold leading-none tracking-[-0.06em] text-primary">
            {year}
          </div>
        </Reveal>
        <Reveal delay={560}>
          <p className="mt-[18px] text-[17px] leading-[1.35] text-muted-foreground">
            {failed ? (
              "Could not read this year. Reload the page to try again."
            ) : quiet ? (
              "This swarm is still warming up. Come back when it has done more work."
            ) : (
              <>
                {crew ? <b className="font-medium text-foreground">{crew}</b> : null} One busy year.
                Here is how it went.
              </>
            )}
          </p>
        </Reveal>
        <Reveal delay={680}>
          <Button
            onClick={onStart}
            disabled={loading || failed || quiet}
            status={loading ? "loading" : "idle"}
            className="mt-7 h-[54px] w-full rounded-[14px] text-[17px] font-semibold"
          >
            {loading ? null : <Play />}
            {loading ? "Counting your year…" : "Start"}
          </Button>
        </Reveal>
        <Reveal delay={760}>
          <p className="mt-3.5 text-center font-mono text-meta tracking-[0.06em] text-muted-foreground">
            Tap right to move on. Tap left to go back.
          </p>
        </Reveal>
      </div>
    </>
  );
}
