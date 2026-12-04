import { CheckCheck, Eraser, type LucideIcon, PenLine, Sparkles, Wrench } from "lucide-react";
import { type CSSProperties, useId } from "react";
import { BigNumber, Caption, CountUp, Kicker, Reveal } from "../parts";
import type { DreamingFacts } from "../types";
import { FactChips, SvgPop } from "./slide-parts";
import "./slides.css";

/** A four-point star at the origin. */
function starPath(r: number): string {
  const k = r * 0.28;
  return `M0 ${-r}L${k} ${-k}L${r} 0L${k} ${k}L0 ${r}L${-k} ${k}L${-r} 0L${-k} ${-k}Z`;
}

const STARS = [
  { x: 18, y: 30, r: 5 },
  { x: 54, y: 12, r: 3.5 },
  { x: 64, y: 58, r: 3 },
  { x: 8, y: 74, r: 2.5 },
];

/** A crescent and a few stars: the night the swarm tidies its memory. Decorative. */
export function NightSky() {
  const id = useId().replace(/:/g, "");
  return (
    <svg viewBox="0 0 150 96" className="block h-[96px] w-[150px]" aria-hidden="true">
      <defs>
        <mask id={`crescent-${id}`}>
          <rect width={150} height={96} fill="white" />
          <circle cx={124} cy={30} r={26} fill="black" />
        </mask>
      </defs>
      <SvgPop delay={300} from={0.6}>
        <circle cx={110} cy={44} r={30} className="fill-primary" mask={`url(#crescent-${id})`} />
      </SvgPop>
      {STARS.map((star, i) => (
        <g key={star.x} transform={`translate(${star.x} ${star.y})`}>
          <SvgPop delay={520 + i * 90}>
            <path
              d={starPath(star.r)}
              className="wrapped-twinkle fill-foreground/70"
              style={{ "--d": `${1300 + i * 260}ms` } as CSSProperties}
            />
          </SvgPop>
        </g>
      ))}
    </svg>
  );
}

interface DreamStat {
  key: string;
  Icon: LucideIcon;
  value: number;
  label: string;
}

/** The dreaming chapter: the nights the swarm sorted its own memory. */
export function DreamingSlide({
  dreaming,
  index,
  onTick,
}: {
  dreaming: DreamingFacts;
  index: string;
  onTick: () => void;
}) {
  const stats: DreamStat[] = [
    { key: "created", Icon: PenLine, value: dreaming.memoriesCreated, label: "memories written" },
    { key: "edited", Icon: Wrench, value: dreaming.memoriesEdited, label: "memories fixed" },
    { key: "forgotten", Icon: Eraser, value: dreaming.memoriesForgotten, label: "memories let go" },
    { key: "skills", Icon: Sparkles, value: dreaming.skillChanges, label: "skills improved" },
  ];
  return (
    <>
      <div className="wrapped-glow pointer-events-none absolute -top-20 -right-32 size-[360px]" />
      <Kicker index={index} title="Dreaming" />
      <div className="mt-[22px] flex items-start justify-between gap-3">
        <div>
          <Reveal delay={160}>
            <BigNumber size={124}>
              <CountUp value={dreaming.nights} onStart={onTick} />
            </BigNumber>
          </Reveal>
          <Reveal delay={320}>
            <Caption className="mt-3">nights of dreaming.</Caption>
          </Reveal>
        </div>
        <NightSky />
      </div>
      <div className="mt-6 grid min-h-0 flex-1 grid-cols-2 content-center gap-2.5">
        {stats.map((stat, i) => (
          <Reveal
            key={stat.key}
            delay={520 + i * 110}
            className="flex min-w-0 flex-col justify-between rounded-2xl border bg-surface px-4 pt-3.5 pb-4"
          >
            <stat.Icon className="size-[18px] text-primary" aria-hidden="true" />
            <div className="mt-7 font-mono text-[34px] font-bold leading-none tracking-[-0.05em] tabular-nums">
              <CountUp value={stat.value} delay={580 + i * 110} />
            </div>
            <div className="mt-1.5 truncate text-xs leading-none text-muted-foreground">
              {stat.label}
            </div>
          </Reveal>
        ))}
      </div>
      <FactChips
        delay={1100}
        items={[
          {
            key: "changes",
            icon: <CheckCheck className="size-4" />,
            value: dreaming.changes.toLocaleString("en-US"),
            label: "changes checked and kept",
          },
        ]}
      />
    </>
  );
}
