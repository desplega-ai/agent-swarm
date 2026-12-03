import { motion, useReducedMotion } from "motion/react";
import { useEffect, useRef } from "react";
import { fmtDay, fmtHour, fmtInt } from "../format";
import { Reveal, SNAPPY, SWIFT } from "../parts";
import type { Persona, PersonWrapped } from "../types";

const FAN_W = 364;
const FAN_H = 120;

/** One ask fans out into many tasks: curves from one node to `lines` nodes. */
function Fan({ lines }: { lines: number }) {
  const reduced = useReducedMotion();
  const ox = 14;
  const oy = 60;
  const tx = 350;
  return (
    <svg viewBox={`0 0 ${FAN_W} ${FAN_H}`} className="block h-auto w-full" aria-hidden="true">
      {Array.from({ length: lines }, (_, i) => {
        const ty = lines === 1 ? oy : 6 + i * (108 / (lines - 1));
        return (
          <g key={i}>
            <motion.path
              d={`M${ox} ${oy} C ${ox + 150} ${oy}, ${tx - 170} ${ty.toFixed(1)}, ${tx - 8} ${ty.toFixed(1)}`}
              fill="none"
              strokeWidth={1.25}
              className="stroke-primary-foreground/55"
              initial={{ pathLength: reduced ? 1 : 0 }}
              animate={{ pathLength: 1 }}
              transition={{ duration: 0.9, delay: (620 + i * 25) / 1000, ease: SWIFT }}
            />
            <motion.rect
              x={tx - 6}
              y={ty - 3.5}
              width={7}
              height={7}
              rx={1.5}
              className="fill-primary-foreground"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              transition={{ duration: 0.3, delay: (1000 + i * 25) / 1000, ease: SNAPPY }}
            />
          </g>
        );
      })}
      <circle cx={ox} cy={oy} r={9} className="fill-primary-foreground" />
      <circle cx={ox} cy={oy} r={13.5} fill="none" className="stroke-primary-foreground/35" />
    </svg>
  );
}

/** The title on as few lines as fit: long words get a smaller size. */
function titleSize(title: string): number {
  const longest = Math.max(...title.split(/\s+/).map((word) => word.length));
  return Math.min(76, Math.floor(364 / (longest * 0.6)));
}

/** The amber slide: the persona reveal. */
export function PersonaSlide({
  person,
  persona,
  onReveal,
}: {
  person: PersonWrapped;
  persona: Persona;
  onReveal: () => void;
}) {
  const onRevealRef = useRef(onReveal);
  onRevealRef.current = onReveal;
  useEffect(() => {
    // In time with the title rising in.
    const timer = window.setTimeout(() => onRevealRef.current(), 300);
    return () => window.clearTimeout(timer);
  }, []);

  const facts = [
    person.peakHour != null ? { label: "Peak hour", value: fmtHour(person.peakHour) } : null,
    person.nightPct != null
      ? { label: "Asks between midnight and 06:00", value: `${Math.round(person.nightPct)}%` }
      : null,
    person.weekendPct != null
      ? { label: "Asks on a weekend", value: `${Math.round(person.weekendPct)}%` }
      : null,
    person.biggestDay
      ? {
          label: `Biggest day, ${fmtDay(person.biggestDay.date)}`,
          value: `${fmtInt(person.biggestDay.tasks)} asks`,
        }
      : null,
  ]
    .filter((fact) => fact !== null)
    .slice(0, 3);
  const lines =
    person.fanOut != null ? Math.max(2, Math.min(18, Math.round(person.fanOut * 10))) : 0;

  return (
    <div className="flex flex-1 flex-col text-primary-foreground">
      <Reveal
        delay={80}
        className="flex items-center gap-2.5 font-mono text-meta uppercase tracking-[0.14em]"
      >
        <span>{person.name}'s persona</span>
        <span className="h-px flex-1 bg-primary-foreground/20" />
        <span>{person.window.year}</span>
      </Reveal>
      <Reveal delay={200}>
        <div className="mt-6 text-[30px] font-medium tracking-[-0.02em]">{person.name} is</div>
      </Reveal>
      <Reveal delay={300}>
        <h2
          className="mt-0.5 text-balance font-bold leading-[0.88] tracking-[-0.06em]"
          style={{ fontSize: titleSize(persona.title) }}
        >
          {persona.title}
        </h2>
      </Reveal>
      <Reveal delay={480}>
        <p className="mt-[18px] max-w-[330px] text-[19px] font-medium leading-[1.3]">
          {persona.reason}
        </p>
      </Reveal>
      {lines > 0 ? (
        <Reveal delay={540} className="mt-5">
          <Fan lines={lines} />
          <div className="mt-1.5 flex justify-between font-mono text-meta">
            <span>{fmtInt(person.directAsks)} asks</span>
            <span>{fmtInt(person.totalTasks)} tasks</span>
          </div>
        </Reveal>
      ) : null}
      <div className="mt-auto">
        {facts.map((fact, i) => (
          <Reveal
            key={fact.label}
            delay={900 + i * 60}
            className="flex items-baseline justify-between border-t border-primary-foreground/20 py-[11px]"
          >
            <span className="text-sm">{fact.label}</span>
            <b className="font-mono text-lg tracking-[-0.03em] tabular-nums">{fact.value}</b>
          </Reveal>
        ))}
      </div>
    </div>
  );
}
