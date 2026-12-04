import { motion, useReducedMotion } from "motion/react";
import { useEffect, useRef } from "react";
import { cn } from "@/lib/utils";
import { Caption, Kicker, Reveal, SNAPPY, SWIFT } from "../parts";
import { MarkTile, useEnter } from "./slide-parts";
import type { SwarmType, TypeAxis } from "./swarm-type";

/** One axis as a two-sided meter: the dot leaves the middle toward the side the swarm leans. */
function Meter({ axis, delay }: { axis: TypeAxis; delay: number }) {
  const enter = useEnter();
  const [a, b] = axis.poles;
  const p = axis.position;
  const toLeft = p < 0.5;
  return (
    <Reveal delay={delay} className="grid grid-cols-[30px_58px_1fr_58px] items-center gap-x-3">
      <MarkTile lit size={30}>
        <span className="font-mono text-sm font-bold">{axis.isA ? a[0] : b[0]}</span>
      </MarkTile>
      <span
        className={cn(
          "truncate text-[13px] leading-none",
          axis.isA ? "font-semibold text-foreground" : "text-muted-foreground",
        )}
      >
        {a[1]}
      </span>
      <div className="relative h-4" aria-hidden="true">
        <div className="absolute inset-x-0 top-1/2 h-1.5 -translate-y-1/2 rounded-full bg-foreground/10" />
        <div className="absolute top-0 left-1/2 h-full w-px bg-foreground/30" />
        <motion.div
          className={cn(
            "absolute top-1/2 h-1.5 -translate-y-1/2 rounded-full bg-primary",
            toLeft ? "origin-right" : "origin-left",
          )}
          style={{ left: `${Math.min(p, 0.5) * 100}%`, width: `${Math.abs(p - 0.5) * 100}%` }}
          initial={enter({ scaleX: 0 })}
          animate={{ scaleX: 1, opacity: 1 }}
          transition={{ duration: 0.9, delay: (delay + 200) / 1000, ease: SWIFT }}
        />
        {/* A track-wide layer moves the dot: transform only, in track widths. */}
        <motion.div
          className="absolute inset-0"
          initial={enter({ x: "0%" })}
          animate={{ x: `${(p - 0.5) * 100}%`, opacity: 1 }}
          transition={{ duration: 0.9, delay: (delay + 200) / 1000, ease: SWIFT }}
        >
          <span className="absolute top-1/2 left-1/2 size-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-card bg-primary" />
        </motion.div>
      </div>
      <span
        className={cn(
          "truncate text-right text-[13px] leading-none",
          axis.isA ? "text-muted-foreground" : "font-semibold text-foreground",
        )}
      >
        {b[1]}
      </span>
    </Reveal>
  );
}

/** The swarm type: four letters, a name, and the four meters that chose them. */
export function TypeSlide({
  type,
  index,
  onTick,
}: {
  type: SwarmType;
  index: string;
  onTick: () => void;
}) {
  const enter = useEnter();
  const reduced = useReducedMotion();
  const tickRef = useRef(onTick);
  tickRef.current = onTick;
  // The tick sounds as the letters start, like a count-up.
  useEffect(() => {
    if (reduced) return;
    const t = window.setTimeout(() => tickRef.current(), 160);
    return () => window.clearTimeout(t);
  }, [reduced]);
  return (
    <>
      <div className="wrapped-glow pointer-events-none absolute top-16 -right-40 size-[420px]" />
      <Kicker index={index} title="Swarm type" />
      <div
        className="mt-[22px] flex font-mono text-[124px] font-bold leading-[0.92] tracking-[-0.05em] text-foreground"
        role="img"
        aria-label={type.code}
      >
        {type.code.split("").map((letter, i) => (
          <motion.span
            key={`${letter}-${i}`}
            aria-hidden="true"
            className={i === 0 ? "text-primary" : undefined}
            initial={enter({ opacity: 0, y: 28, scale: 0.8 })}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            transition={{
              opacity: { duration: 0.35, delay: (160 + i * 120) / 1000, ease: SNAPPY },
              y: { duration: 0.8, delay: (160 + i * 120) / 1000, ease: SWIFT },
              scale: { duration: 0.8, delay: (160 + i * 120) / 1000, ease: SWIFT },
            }}
          >
            {letter}
          </motion.span>
        ))}
      </div>
      <Reveal delay={720}>
        <Caption className="mt-3">{type.name}.</Caption>
      </Reveal>
      <div className="mt-6 flex min-h-0 flex-1 flex-col justify-center gap-7">
        {type.axes.map((axis, i) => (
          <Meter key={axis.key} axis={axis} delay={900 + i * 130} />
        ))}
      </div>
    </>
  );
}
