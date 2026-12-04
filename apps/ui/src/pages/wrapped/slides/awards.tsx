import {
  Archive,
  ArrowLeftRight,
  Bot,
  Brain,
  CalendarCheck,
  Clock,
  Flame,
  GitMerge,
  Heart,
  Keyboard,
  Link2,
  type LucideIcon,
  MessagesSquare,
  Moon,
  MoonStar,
  Navigation,
  Network,
  Plane,
  ShieldCheck,
  Sunrise,
  Ticket,
  Users,
  Wine,
  Zap,
} from "lucide-react";
import { motion } from "motion/react";
import { cn } from "@/lib/utils";
import { type AwardUnit, compactParts } from "../format";
import { BigNumber, Caption, CountUp, Kicker, Reveal, SNAPPY, SWIFT } from "../parts";
import {
  type AwardLabel,
  awardReason,
  PERSON_AWARD_LABELS,
  SWARM_AWARD_LABELS,
} from "../ship-labels";
import type { PersonAwardId, PersonWrapped, SwarmAward, SwarmAwardId } from "../types";
import { useEnter } from "./slide-parts";

const SWARM_AWARD_ICON: Record<SwarmAwardId, LucideIcon> = {
  "cache-hoarder": Archive,
  "model-sommelier": Wine,
  "ride-or-die": Heart,
  "night-shift": Moon,
  "no-days-off": CalendarCheck,
  "hive-mind": Network,
  "unbroken-chain": Link2,
  autopilot: Plane,
  "backseat-drivers": Navigation,
  gatekeepers: ShieldCheck,
  "elephant-memory": Brain,
  "relay-team": ArrowLeftRight,
  "token-furnace": Flame,
  chatterbox: MessagesSquare,
  "group-chat": Users,
  "lucid-dreamer": MoonStar,
  clockwork: Clock,
};

const PERSON_AWARD_ICON: Record<PersonAwardId, LucideIcon> = {
  "night-shift": Moon,
  "dawn-patrol": Sunrise,
  "no-days-off": CalendarCheck,
  "crew-boss": Network,
  "agent-collector": Bot,
  "merge-magnet": GitMerge,
  "unbroken-chain": Link2,
  "backseat-driver": Navigation,
  gatekeeper: ShieldCheck,
  "rush-hour": Zap,
  wordsmith: Keyboard,
  "big-ticket": Ticket,
};

/** A hexagon at (cx, cy) with corner radius `r`, a point at the top. */
function hexagon(cx: number, cy: number, r: number): string {
  return Array.from({ length: 6 }, (_, k) => {
    const a = ((-90 + k * 60) * Math.PI) / 180;
    return `${(cx + r * Math.cos(a)).toFixed(2)},${(cy + r * Math.sin(a)).toFixed(2)}`;
  }).join(" ");
}

/**
 * A medal: a hexagon badge on two ribbon tails, line style like the persona
 * drawings. `lit` is the top award: a solid amber face. Decorative.
 */
export function Medal({
  Icon,
  lit = false,
  size,
  delay,
}: {
  Icon: LucideIcon;
  lit?: boolean;
  /** Width in px. The height follows. */
  size: number;
  /** Milliseconds. */
  delay: number;
}) {
  const enter = useEnter();
  return (
    <motion.div
      aria-hidden="true"
      className="relative shrink-0"
      style={{ width: size, height: (size * 76) / 64 }}
      initial={enter({ opacity: 0, scale: 0.6, rotate: -8 })}
      animate={{ opacity: 1, scale: 1, rotate: 0 }}
      transition={{
        opacity: { duration: 0.3, delay: delay / 1000, ease: SNAPPY },
        scale: { duration: 0.7, delay: delay / 1000, ease: SWIFT },
        rotate: { duration: 0.9, delay: delay / 1000, ease: SWIFT },
      }}
    >
      <svg viewBox="0 0 64 76" className="block size-full overflow-visible" aria-hidden="true">
        {/* The ribbon tails, behind the badge. */}
        <path
          d="M22 48 L15 74 L21.5 70 L26.5 75.5 L31 52 Z"
          className={cn(lit ? "fill-primary/45" : "fill-primary/15", "stroke-primary/70")}
          strokeWidth={1.25}
          strokeLinejoin="round"
        />
        <path
          d="M42 48 L49 74 L42.5 70 L37.5 75.5 L33 52 Z"
          className={cn(lit ? "fill-primary/45" : "fill-primary/15", "stroke-primary/70")}
          strokeWidth={1.25}
          strokeLinejoin="round"
        />
        <polygon
          points={hexagon(32, 30, 27)}
          className={cn(lit ? "fill-primary" : "fill-card", "stroke-primary")}
          strokeWidth={2}
          strokeLinejoin="round"
        />
        <polygon
          points={hexagon(32, 30, 21)}
          className={cn("fill-none", lit ? "stroke-primary-foreground/35" : "stroke-primary/35")}
          strokeWidth={1}
          strokeDasharray="2.5 2.5"
          strokeLinejoin="round"
        />
      </svg>
      <span
        className={cn(
          "absolute left-1/2 -translate-x-1/2 -translate-y-1/2",
          lit ? "text-primary-foreground" : "text-primary",
        )}
        style={{ top: `${(30 / 76) * 100}%` }}
      >
        <Icon style={{ width: size * 0.3, height: size * 0.3 }} strokeWidth={2.2} />
      </span>
    </motion.div>
  );
}

/** An award number for a count-up: `323`, `81%`, `186B`, `$12.5K`, `3.4`. */
function countParts(unit: AwardUnit, value: number) {
  switch (unit) {
    case "pct":
      return { value: Math.round(value), decimals: 0, prefix: "", suffix: "%" };
    case "tokens": {
      const c = compactParts(value);
      return { value: c.value, decimals: c.decimals, prefix: "", suffix: c.unit };
    }
    case "usd": {
      if (value < 10_000) return { value: Math.round(value), decimals: 0, prefix: "$", suffix: "" };
      const c = compactParts(value);
      return { value: c.value, decimals: c.decimals, prefix: "$", suffix: c.unit };
    }
    case "ratio":
      return value < 10
        ? { value: Number(value.toFixed(1)), decimals: 1, prefix: "", suffix: "" }
        : { value: Math.round(value), decimals: 0, prefix: "", suffix: "" };
    default:
      return { value: Math.round(value), decimals: 0, prefix: "", suffix: "" };
  }
}

interface ShownAward {
  key: string;
  label: AwardLabel;
  value: number;
  /** The day of a one-day number, local `YYYY-MM-DD`. */
  date: string | null;
  Icon: LucideIcon;
}

const LEAD_MEDAL = 84;
/**
 * How far to move the lead medal down so its hexagon centre meets the digits'
 * centre. The hexagon sits 8 of 76 units above the medal box centre (the
 * ribbons hang below), and the digits sit about 3% of the font size below
 * their line box centre.
 */
const leadMedalDrop = (fontSize: number) => (8 / 64) * LEAD_MEDAL + 0.03 * fontSize;

/** The top award leads with its number and a big medal; the rest stand on a shelf. */
function AwardsBody({
  awards,
  index,
  title,
  onTick,
}: {
  awards: ShownAward[];
  index: string;
  title: string;
  onTick: () => void;
}) {
  const [top, ...rest] = awards;
  if (!top) return null;
  const n = countParts(top.label.unit, top.value);
  const digits = `${n.prefix}${n.value.toLocaleString("en-US")}${n.suffix}`.length;
  const fontSize =
    digits <= 3 ? 124 : digits === 4 ? 104 : digits === 5 ? 88 : digits === 6 ? 76 : 64;
  return (
    <>
      <div className="wrapped-glow pointer-events-none absolute -top-12 -right-36 size-[400px]" />
      <Kicker index={index} title={title} />
      <div className="mt-[22px] flex items-center justify-between gap-3">
        <Reveal delay={160} className="min-w-0">
          {/* Sized so the number and the medal share the row. */}
          <BigNumber size={fontSize}>
            <CountUp
              value={n.value}
              decimals={n.decimals}
              prefix={n.prefix}
              suffix={n.suffix}
              onStart={onTick}
            />
          </BigNumber>
        </Reveal>
        <div style={{ transform: `translateY(${leadMedalDrop(fontSize)}px)` }}>
          <Medal Icon={top.Icon} lit size={LEAD_MEDAL} delay={300} />
        </div>
      </div>
      <Reveal delay={320}>
        <Caption className="mt-3">
          {top.label.label}
          <span className="text-muted-foreground">
            . {awardReason(top.label, top.value, top.date)}.
          </span>
        </Caption>
      </Reveal>
      {rest.length > 0 ? (
        <div className="mt-6 flex min-h-0 flex-1 flex-col justify-center">
          <div
            className="grid gap-3"
            style={{ gridTemplateColumns: `repeat(${rest.length}, minmax(0, 1fr))` }}
          >
            {rest.map((award, i) => (
              <div key={award.key} className="flex justify-center">
                <Medal Icon={award.Icon} size={70} delay={620 + i * 140} />
              </div>
            ))}
          </div>
          {/* The shelf the medals stand on. */}
          <Reveal delay={560}>
            <div className="mt-2 h-[3px] rounded-full bg-foreground/10" />
          </Reveal>
          <div
            className="mt-4 grid gap-3"
            style={{ gridTemplateColumns: `repeat(${rest.length}, minmax(0, 1fr))` }}
          >
            {rest.map((award, i) => (
              <Reveal key={award.key} delay={760 + i * 140} className="min-w-0 text-center">
                <div className="text-[15px] font-semibold leading-tight tracking-[-0.01em]">
                  {award.label.label}
                </div>
                <div className="mt-1.5 line-clamp-3 text-xs leading-snug text-muted-foreground">
                  {awardReason(award.label, award.value, award.date)}
                </div>
              </Reveal>
            ))}
          </div>
        </div>
      ) : (
        <div className="flex-1" />
      )}
    </>
  );
}

/** The awards a swarm can show: known ids, at most four. */
export function swarmAwards(awards: SwarmAward[] | null): SwarmAward[] {
  return (awards ?? []).filter((a) => a.id in SWARM_AWARD_LABELS).slice(0, 4);
}

/**
 * The swarm's awards: the top one leads, up to three more on the shelf. An
 * award whose number another slide already leads with (`headlined`) does
 * not lead here: it moves to the shelf.
 */
export function SwarmAwardsSlide({
  awards,
  headlined,
  index,
  onTick,
}: {
  awards: SwarmAward[];
  headlined: ReadonlySet<SwarmAwardId>;
  index: string;
  onTick: () => void;
}) {
  const list = swarmAwards(awards);
  const lead = list.find((a) => !headlined.has(a.id)) ?? list[0];
  const ordered = lead ? [lead, ...list.filter((a) => a !== lead)] : [];
  const shown = ordered.map((a) => ({
    key: a.id,
    label: SWARM_AWARD_LABELS[a.id],
    value: a.value,
    date: a.date ?? null,
    Icon: SWARM_AWARD_ICON[a.id],
  }));
  return <AwardsBody awards={shown} index={index} title="Awards" onTick={onTick} />;
}

/** The awards a person can show: known ids, at most three. */
export function personAwards(person: PersonWrapped) {
  const list = Array.isArray(person.awards) ? person.awards : [];
  return list.filter((a) => a.id in PERSON_AWARD_LABELS).slice(0, 3);
}

/** A person's awards, after their extras. */
export function PersonAwardsSlide({
  person,
  onTick,
}: {
  person: PersonWrapped;
  onTick: () => void;
}) {
  const shown = personAwards(person).map((a) => ({
    key: a.id,
    label: PERSON_AWARD_LABELS[a.id],
    value: a.value,
    date: a.date ?? null,
    Icon: PERSON_AWARD_ICON[a.id],
  }));
  return <AwardsBody awards={shown} index={person.name} title="Awards" onTick={onTick} />;
}
