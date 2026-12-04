import { Cog, type LucideIcon, MessageCircle, Moon, Sun, User, Users } from "lucide-react";
import { motion, useReducedMotion } from "motion/react";
import { type ReactNode, useEffect, useRef } from "react";
import { cn } from "@/lib/utils";
import { Kicker, Reveal, SNAPPY, SWIFT } from "../parts";
import { useEnter } from "./slide-parts";
import type { SwarmType, TypeAxis, TypeAxisKey } from "./swarm-type";

/** One hexagon or three: the brand cell, for One and Many. */
function Cells({ many, className }: { many: boolean; className?: string }) {
  const hex = (cx: number, cy: number, r: number) =>
    Array.from({ length: 6 }, (_, k) => {
      const a = ((-90 + k * 60) * Math.PI) / 180;
      return `${(cx + r * Math.cos(a)).toFixed(2)},${(cy + r * Math.sin(a)).toFixed(2)}`;
    }).join(" ");
  return (
    <svg
      viewBox="0 0 24 24"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {many ? (
        <>
          <polygon points={hex(7, 8, 5)} />
          <polygon points={hex(17, 8, 5)} />
          <polygon points={hex(12, 16.5, 5)} />
        </>
      ) : (
        <polygon points={hex(12, 12, 9)} />
      )}
    </svg>
  );
}

/** The drawn icon of each pole: [pole A, pole B]. */
const POLE_ICONS: Record<TypeAxisKey, [LucideIcon | "one", LucideIcon | "many"]> = {
  night: [Moon, Sun],
  solo: [User, Users],
  talk: [MessageCircle, Cog],
  one: ["one", "many"],
};

function PoleIcon({ axis, a, className }: { axis: TypeAxisKey; a: boolean; className: string }) {
  const Icon = POLE_ICONS[axis][a ? 0 : 1];
  if (Icon === "one" || Icon === "many")
    return <Cells many={Icon === "many"} className={className} />;
  return <Icon className={className} strokeWidth={2} aria-hidden="true" />;
}

const TILE_W = 82;
const TILE_H = 128;

/**
 * Four cut shapes, one per tile, like stickers on a sheet: a rounded card,
 * an octagon, a ticket with side notches and a scalloped stamp.
 */
function tileShape(kind: number, w: number, h: number): string {
  const i = 1; // Half the stroke, so the outline stays inside the box.
  if (kind === 1) {
    const c = 16;
    return `M${c},${i} H${w - c} L${w - i},${c} V${h - c} L${w - c},${h - i} H${c} L${i},${h - c} V${c} Z`;
  }
  if (kind === 2) {
    const r = 14;
    const n = 9;
    return `M${r},${i} H${w - r} A${r - i},${r - i} 0 0 1 ${w - i},${r} V${h / 2 - n} A${n},${n} 0 0 0 ${w - i},${h / 2 + n} V${h - r} A${r - i},${r - i} 0 0 1 ${w - r},${h - i} H${r} A${r - i},${r - i} 0 0 1 ${i},${h - r} V${h / 2 + n} A${n},${n} 0 0 0 ${i},${h / 2 - n} V${r} A${r - i},${r - i} 0 0 1 ${r},${i} Z`;
  }
  if (kind === 3) {
    // Bumps along each edge, a whole number of them so the corners meet. The
    // edge sits a bump inside the box, so the bumps stay inside it too.
    const o = 7;
    const bump = (len: number) => len / Math.max(3, Math.round(len / 14));
    const bx = bump(w - 2 * o);
    const by = bump(h - 2 * o);
    const r = (s: number) => (s / 2).toFixed(2);
    let d = `M${o},${o}`;
    for (let x = o; x < w - o - 0.5; x += bx) d += ` a${r(bx)},${r(bx)} 0 0 1 ${bx.toFixed(2)},0`;
    for (let y = o; y < h - o - 0.5; y += by) d += ` a${r(by)},${r(by)} 0 0 1 0,${by.toFixed(2)}`;
    for (let x = w - o; x > o + 0.5; x -= bx)
      d += ` a${r(bx)},${r(bx)} 0 0 1 ${(-bx).toFixed(2)},0`;
    for (let y = h - o; y > o + 0.5; y -= by)
      d += ` a${r(by)},${r(by)} 0 0 1 0,${(-by).toFixed(2)}`;
    return `${d} Z`;
  }
  const r = 20;
  return `M${r},${i} H${w - r} A${r - i},${r - i} 0 0 1 ${w - i},${r} V${h - r} A${r - i},${r - i} 0 0 1 ${w - r},${h - i} H${r} A${r - i},${r - i} 0 0 1 ${i},${h - r} V${r} A${r - i},${r - i} 0 0 1 ${r},${i} Z`;
}

/** One letter of the code on its own shaped tile. It flips in like a card turned over. */
function LetterTile({ axis, index }: { axis: TypeAxis; index: number }) {
  const enter = useEnter();
  const pole = axis.isA ? axis.poles[0] : axis.poles[1];
  // Solid and outlined tiles take turns, so the four read as one set.
  const solid = index % 2 === 0;
  const delay = (220 + index * 150) / 1000;
  return (
    <motion.div
      className="relative"
      style={{ width: TILE_W, height: TILE_H, transformPerspective: 600 }}
      initial={enter({ opacity: 0, rotateY: -100, y: 10 })}
      animate={{ opacity: 1, rotateY: 0, y: 0 }}
      transition={{
        opacity: { duration: 0.2, delay, ease: SNAPPY },
        rotateY: { duration: 0.85, delay, ease: SWIFT },
        y: { duration: 0.85, delay, ease: SWIFT },
      }}
    >
      <svg
        viewBox={`0 0 ${TILE_W} ${TILE_H}`}
        className="absolute inset-0 size-full overflow-visible"
        aria-hidden="true"
      >
        <path
          d={tileShape(index, TILE_W, TILE_H)}
          className={solid ? "fill-primary" : "fill-primary/10 stroke-primary/70"}
          strokeWidth={solid ? 0 : 1.5}
          strokeLinejoin="round"
        />
      </svg>
      <div
        className={cn(
          "relative flex h-full flex-col items-center justify-center pb-1",
          solid ? "text-primary-foreground" : "text-primary",
        )}
      >
        <span className="font-mono text-[64px] font-bold leading-[0.95] tracking-[-0.04em]">
          {pole[0]}
        </span>
        <PoleIcon axis={axis.key} a={axis.isA} className="mt-1.5 size-4" />
        <span
          className={cn(
            "mt-1.5 font-mono text-[10px] font-bold uppercase tracking-[0.14em]",
            !solid && "text-foreground",
          )}
        >
          {pole[1]}
        </span>
      </div>
    </motion.div>
  );
}

/** The dial's geometry, in its own 132 x 78 box. */
const DIAL = { w: 132, h: 78, cx: 66, cy: 70, r: 54 } as const;

/** A point on the dial at `deg` from the top, clockwise. */
function onDial(deg: number, r: number = DIAL.r): [number, number] {
  const a = ((deg - 90) * Math.PI) / 180;
  return [DIAL.cx + r * Math.cos(a), DIAL.cy + r * Math.sin(a)];
}

/** An arc of the dial from `from` to `to` degrees (clockwise, top = 0). */
function arc(from: number, to: number): string {
  const [x1, y1] = onDial(from);
  const [x2, y2] = onDial(to);
  return `M${x1.toFixed(2)},${y1.toFixed(2)} A${DIAL.r},${DIAL.r} 0 0 1 ${x2.toFixed(2)},${y2.toFixed(2)}`;
}

/**
 * One axis as a two-pole dial: pole A on the left, pole B on the right, the
 * bar at the top. The needle swings to where the swarm sits.
 */
function Dial({ axis, delay }: { axis: TypeAxis; delay: number }) {
  const enter = useEnter();
  const [a, b] = axis.poles;
  // position 0 is all pole A (left, -90 degrees), 1 is all pole B (right, +90).
  const angle = (axis.position - 0.5) * 180;
  const ticks = Array.from({ length: 9 }, (_, k) => -90 + k * 22.5);
  return (
    <Reveal delay={delay} className="flex flex-col items-center">
      <div
        className="relative w-full max-w-[164px]"
        style={{ aspectRatio: `${DIAL.w} / ${DIAL.h}` }}
      >
        <svg
          viewBox={`0 0 ${DIAL.w} ${DIAL.h}`}
          className="absolute inset-0 size-full overflow-visible"
          aria-hidden="true"
        >
          <path
            d={arc(-90, 90)}
            className="fill-none stroke-foreground/10"
            strokeWidth={8}
            strokeLinecap="round"
          />
          {/* The swarm's side, from the bar to the needle. */}
          <motion.path
            d={angle < 0 ? arc(angle, 0) : arc(0, angle)}
            className="fill-none stroke-primary"
            strokeWidth={8}
            strokeLinecap="round"
            initial={{ opacity: 0 }}
            animate={{ opacity: Math.abs(angle) < 2 ? 0 : 1 }}
            transition={{ duration: 0.5, delay: (delay + 900) / 1000, ease: SNAPPY }}
          />
          {ticks.map((deg) => {
            const [x1, y1] = onDial(deg, DIAL.r - 11);
            const [x2, y2] = onDial(deg, DIAL.r - (deg === 0 ? 19 : 15));
            return (
              <line
                key={deg}
                x1={x1}
                y1={y1}
                x2={x2}
                y2={y2}
                className={deg === 0 ? "stroke-foreground/50" : "stroke-foreground/20"}
                strokeWidth={deg === 0 ? 2 : 1.25}
                strokeLinecap="round"
              />
            );
          })}
        </svg>
        {/* The needle is an HTML bar on the hub: a plain rotate about its foot. */}
        <motion.span
          aria-hidden="true"
          className="absolute w-[3px] -translate-x-1/2 rounded-full bg-foreground"
          style={{
            left: `${(DIAL.cx / DIAL.w) * 100}%`,
            bottom: `${((DIAL.h - DIAL.cy) / DIAL.h) * 100}%`,
            height: `${((DIAL.r - 16) / DIAL.h) * 100}%`,
            originX: 0.5,
            originY: 1,
          }}
          initial={enter({ rotate: 0 })}
          animate={{ rotate: angle, opacity: 1 }}
          transition={{ type: "spring", stiffness: 90, damping: 9, delay: (delay + 250) / 1000 }}
        />
        <span
          aria-hidden="true"
          className="absolute size-3 -translate-x-1/2 translate-y-1/2 rounded-full border-2 border-card bg-primary"
          style={{
            left: `${(DIAL.cx / DIAL.w) * 100}%`,
            bottom: `${((DIAL.h - DIAL.cy) / DIAL.h) * 100}%`,
          }}
        />
      </div>
      <div className="mt-1.5 flex w-full max-w-[164px] justify-between font-mono text-[11px] leading-none">
        <PoleLabel won={axis.isA} letter={a[0]} word={a[1]} />
        <PoleLabel won={!axis.isA} letter={b[0]} word={b[1]} />
      </div>
    </Reveal>
  );
}

function PoleLabel({ won, letter, word }: { won: boolean; letter: string; word: string }) {
  return (
    <span
      className={cn("flex items-baseline gap-1", won ? "text-foreground" : "text-muted-foreground")}
    >
      <span className={cn("font-bold", won && "text-primary")}>{letter}</span>
      <span className={won ? "font-semibold" : undefined}>{word}</span>
    </span>
  );
}

/** The swarm type: four shaped letter tiles, its name and line, and four dials that chose the letters. */
export function TypeSlide({
  type,
  index,
  onTick,
}: {
  type: SwarmType;
  index: string;
  onTick: () => void;
}) {
  const reduced = useReducedMotion();
  const tickRef = useRef(onTick);
  tickRef.current = onTick;
  // The tick sounds as the first tile turns over, like a count-up.
  useEffect(() => {
    if (reduced) return;
    const t = window.setTimeout(() => tickRef.current(), 220);
    return () => window.clearTimeout(t);
  }, [reduced]);
  return (
    <>
      <div className="wrapped-glow pointer-events-none absolute top-16 -right-40 size-[420px]" />
      <Kicker index={index} title="Swarm type" />
      <div className="mt-6 flex justify-between" role="img" aria-label={type.code}>
        {type.axes.map((axis, i) => (
          <LetterTile key={axis.key} axis={axis} index={i} />
        ))}
      </div>
      <Reveal delay={900} className="mt-6">
        <Headline>{type.name}</Headline>
      </Reveal>
      {type.line ? (
        <Reveal delay={1040}>
          <p className="mt-2 text-balance text-base leading-snug text-muted-foreground">
            {type.line}
          </p>
        </Reveal>
      ) : null}
      <div className="flex min-h-0 flex-1 items-center">
        <div className="grid w-full grid-cols-2 gap-x-5 gap-y-5">
          {type.axes.map((axis, i) => (
            <Dial key={axis.key} axis={axis} delay={1180 + i * 120} />
          ))}
        </div>
      </div>
    </>
  );
}

function Headline({ children }: { children: ReactNode }) {
  return (
    <h2 className="text-balance text-[32px] font-semibold leading-[1.05] tracking-[-0.025em] text-foreground">
      {children}
    </h2>
  );
}
