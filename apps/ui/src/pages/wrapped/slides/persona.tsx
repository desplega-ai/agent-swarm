import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { fmtHour } from "../format";
import { Reveal } from "../parts";
import type { Persona, PersonaFact, PersonWrapped } from "../types";
import { PersonaMascot } from "./persona-visuals";

const TITLE_MAX = 72;
const TITLE_WIDTH = 364;

/**
 * The title on at most two lines: the split that keeps the longest line
 * shortest. "The Steady Hand" is "The Steady" over "Hand".
 */
function titleLines(title: string): string[] {
  const words = title.trim().split(/\s+/);
  if (words.length < 2) return [title];
  let best = [title];
  let bestLen = Number.POSITIVE_INFINITY;
  for (let i = 1; i < words.length; i++) {
    const lines = [words.slice(0, i).join(" "), words.slice(i).join(" ")];
    const len = Math.max(...lines.map((line) => line.length));
    if (len < bestLen) {
      best = lines;
      bestLen = len;
    }
  }
  return best;
}

/**
 * A title that always fits the stage width: an estimate from the longest
 * line, then a measured shrink when a wide glyph still overflows.
 */
export function PersonaTitle({ title, max = TITLE_MAX }: { title: string; max?: number }) {
  const lines = titleLines(title);
  const longest = Math.max(...lines.map((line) => line.length));
  const estimate = Math.min(max, Math.floor(TITLE_WIDTH / (longest * 0.52)));
  const [size, setSize] = useState(estimate);
  const ref = useRef<HTMLHeadingElement>(null);

  useLayoutEffect(() => {
    setSize(estimate);
  }, [estimate]);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (el.scrollWidth > el.clientWidth + 1) {
      setSize((current) => Math.floor(current * (el.clientWidth / el.scrollWidth)));
    }
  });

  return (
    <h2
      ref={ref}
      // The tight leading puts descenders (the "g") outside the box: the padding
      // keeps them inside the clip, the margin gives the space back.
      className="-mb-[0.18em] mt-0.5 overflow-hidden pb-[0.18em] font-bold leading-[0.9] tracking-[-0.06em]"
      style={{ fontSize: size }}
    >
      {lines.map((line) => (
        <span key={line} className="block whitespace-nowrap">
          {line}
        </span>
      ))}
    </h2>
  );
}

/** The facts under the persona: from the data layer, else three generic ones. */
export function personaFacts(person: PersonWrapped, persona: Persona): PersonaFact[] {
  if (Array.isArray(persona.facts) && persona.facts.length > 0) return persona.facts.slice(0, 3);
  return [
    person.peakHour != null ? { label: "Peak hour", value: fmtHour(person.peakHour) } : null,
    person.nightPct != null
      ? { label: "Night asks", value: `${Math.round(person.nightPct)}%` }
      : null,
    person.weekendPct != null
      ? { label: "Weekend asks", value: `${Math.round(person.weekendPct)}%` }
      : null,
  ].filter((fact) => fact !== null);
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

  const facts = personaFacts(person, persona);

  return (
    <div className="flex min-h-0 flex-1 flex-col text-primary-foreground">
      <Reveal
        delay={80}
        className="flex items-center gap-2.5 font-mono text-meta uppercase tracking-[0.14em]"
      >
        <span className="truncate">{person.name}'s persona</span>
        <span className="h-px min-w-6 flex-1 bg-primary-foreground/20" />
        <span>{person.window.year}</span>
      </Reveal>
      <Reveal delay={200}>
        <div className="mt-5">
          <PersonaTitle title={persona.title} />
        </div>
      </Reveal>
      <Reveal delay={480}>
        <p className="mt-3 line-clamp-2 max-w-[340px] text-[17px] font-medium leading-[1.3]">
          {persona.reason}
        </p>
      </Reveal>
      <div className="flex min-h-0 flex-1 items-center justify-center py-4">
        <PersonaMascot key={persona.id} id={persona.id} />
      </div>
      {facts.length > 0 ? (
        <Reveal delay={1200} className="grid shrink-0 border-t border-primary-foreground/25 pt-3.5">
          <div
            className="grid divide-x divide-primary-foreground/20"
            style={{ gridTemplateColumns: `repeat(${facts.length}, minmax(0, 1fr))` }}
          >
            {facts.map((fact, i) => (
              <div key={fact.label} className={i === 0 ? "min-w-0 pr-3" : "min-w-0 px-3"}>
                <div className="truncate font-mono text-[24px] font-bold leading-none tracking-[-0.04em] tabular-nums">
                  {fact.value}
                </div>
                <div className="mt-1.5 truncate text-xs leading-none text-primary-foreground/75">
                  {fact.label}
                </div>
              </div>
            ))}
          </div>
        </Reveal>
      ) : null}
    </div>
  );
}
