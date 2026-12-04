import {
  Bot,
  CalendarCheck,
  GitMerge,
  Keyboard,
  Link2,
  type LucideIcon,
  Moon,
  Navigation,
  Network,
  ShieldCheck,
  Sunrise,
  Ticket,
  Zap,
} from "lucide-react";
import { motion, useReducedMotion } from "motion/react";
import { useEffect, useRef } from "react";
import { UserAvatar } from "@/components/shared/user-avatar";
import { cn } from "@/lib/utils";
import { fmtAwardValue } from "../format";
import { Caption, Kicker, Reveal, SNAPPY, SWIFT } from "../parts";
import {
  awardReason,
  PERSON_AWARD_LABELS,
  PERSON_PROMOTIONS,
  promotionTitle,
} from "../ship-labels";
import type { PersonAward, PersonAwardId, PersonWrapped } from "../types";
import { useEnter } from "./slide-parts";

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

/** The awards a person can show: known ids, at most three, best first. */
export function personAwards(person: PersonWrapped): PersonAward[] {
  const list = Array.isArray(person.awards) ? person.awards : [];
  return list.filter((a) => a.id in PERSON_AWARD_LABELS).slice(0, 3);
}

/** A soft spring: the steps rise past their height a little and settle. */
const RISE = { type: "spring", stiffness: 150, damping: 15, mass: 0.9 } as const;
/** A heavier spring: a medal lands with one small bounce. */
const DROP = { type: "spring", stiffness: 260, damping: 16, mass: 0.8 } as const;

/** The person on the top step, px. */
const AVATAR = 76;
/** Step heights in px by place (1st, 2nd, 3rd). */
const STEP_H = [196, 158, 126] as const;
/** When each step starts to rise, and when its medal drops, in ms by place: 3, 2, 1. */
const RISE_AT = [940, 820, 700] as const;
const DROP_AT = [1960, 1700, 1460] as const;

/** A postage-stamp edge: a zigzag around a `w` x `h` box, teeth `t` px deep. */
function zigzag(w: number, h: number, t: number): string {
  const points: string[] = [];
  const along = (from: number, to: number, fixed: number, horizontal: boolean, out: number) => {
    const n = Math.max(2, Math.round(Math.abs(to - from) / (t * 2)));
    for (let i = 0; i < n; i++) {
      const a = from + ((to - from) * i) / n;
      const b = from + ((to - from) * (i + 0.5)) / n;
      points.push(horizontal ? `${a},${fixed}` : `${fixed},${a}`);
      points.push(horizontal ? `${b},${fixed + out}` : `${fixed + out},${b}`);
    }
  };
  along(t, w - t, t, true, -t);
  along(t, h - t, w - t, false, t);
  along(w - t, t, h - t, true, t);
  along(h - t, t, t, false, -t);
  return points.join(" ");
}

const STAMP_W = 208;
const STAMP_H = 36;

/** "Unofficial promotion", stamped on at a tilt. Decorative: the title says it. */
function PromotionStamp() {
  const enter = useEnter();
  return (
    <motion.div
      aria-hidden="true"
      className="relative shrink-0 origin-center"
      style={{ width: STAMP_W, height: STAMP_H }}
      initial={enter({ opacity: 0, scale: 1.9, rotate: -14 })}
      animate={{ opacity: 1, scale: 1, rotate: -5 }}
      transition={{
        opacity: { duration: 0.2, delay: 0.26, ease: SNAPPY },
        scale: { duration: 0.42, delay: 0.26, ease: SWIFT },
        rotate: { duration: 0.6, delay: 0.26, ease: SWIFT },
      }}
    >
      <svg
        viewBox={`0 0 ${STAMP_W} ${STAMP_H}`}
        className="absolute inset-0 size-full overflow-visible"
        aria-hidden="true"
      >
        <polygon
          points={zigzag(STAMP_W, STAMP_H, 3)}
          className="fill-primary/15 stroke-primary"
          strokeWidth={1.25}
          strokeLinejoin="round"
        />
      </svg>
      <span className="absolute inset-0 grid place-items-center font-mono text-[11px] font-bold uppercase tracking-[0.18em] text-primary">
        Unofficial promotion
      </span>
    </motion.div>
  );
}

interface Place {
  award: PersonAward;
  /** 0 = 1st, 1 = 2nd, 2 = 3rd. */
  place: number;
}

/** One podium step: its medal on top (the person and the medal on the 1st), the award on its face. */
function Step({ entry, person }: { entry: Place; person: PersonWrapped }) {
  const enter = useEnter();
  const { award, place } = entry;
  const first = place === 0;
  const label = PERSON_AWARD_LABELS[award.id];
  const Icon = PERSON_AWARD_ICON[award.id];
  const height = STEP_H[place] ?? STEP_H[2];
  const rise = (RISE_AT[place] ?? 700) / 1000;
  const drop = (DROP_AT[place] ?? 1460) / 1000;
  return (
    <div className="flex w-[112px] min-w-0 flex-col items-center">
      {first ? (
        // The person stands on the top step, the gold medal around the neck.
        <div className="relative mb-1 flex flex-col items-center">
          <motion.div
            initial={enter({ opacity: 0, scale: 0.4, y: 24 })}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            transition={{
              opacity: { duration: 0.3, delay: 1.24, ease: SNAPPY },
              ...springFrom(1.24),
            }}
          >
            <div style={{ width: AVATAR, height: AVATAR }}>
              <UserAvatar
                id={person.userId}
                name={person.name}
                size="default"
                className="size-full ring-2 ring-primary ring-offset-2 ring-offset-card [&_[data-slot=avatar-fallback]]:text-xl"
              />
            </div>
          </motion.div>
          <motion.div
            className="-mt-4"
            initial={enter({ opacity: 0, y: -110 })}
            animate={{ opacity: 1, y: 0 }}
            transition={{ opacity: { duration: 0.2, delay: drop }, y: { ...DROP, delay: drop } }}
          >
            <Medal Icon={Icon} lit size={50} delay={DROP_AT[0]} />
          </motion.div>
        </div>
      ) : (
        <motion.div
          className="mb-1"
          initial={enter({ opacity: 0, y: -150 })}
          animate={{ opacity: 1, y: 0 }}
          transition={{ opacity: { duration: 0.2, delay: drop }, y: { ...DROP, delay: drop } }}
        >
          <Medal Icon={Icon} size={60} delay={DROP_AT[place] ?? 1460} />
        </motion.div>
      )}
      {/* The clip is the floor: a step rises out of it. */}
      <div className="w-full overflow-hidden" style={{ height }}>
        <motion.div
          className={cn(
            "relative flex h-full flex-col items-center overflow-hidden rounded-t-xl px-2 pt-3 text-center",
            first
              ? "bg-primary text-primary-foreground"
              : "border-x border-t border-foreground/10 bg-foreground/[0.07] text-foreground",
          )}
          initial={enter({ y: "100%" })}
          animate={{ y: 0, opacity: 1 }}
          transition={{ y: { ...RISE, delay: rise }, opacity: { duration: 0.3, delay: rise } }}
        >
          {/* The place, cut into the step. */}
          <span
            aria-hidden="true"
            className={cn(
              "pointer-events-none absolute -bottom-3 left-1/2 -translate-x-1/2 font-mono text-[64px] font-bold leading-none",
              first ? "text-primary-foreground/15" : "text-foreground/[0.07]",
            )}
          >
            {place + 1}
          </span>
          <span className="line-clamp-2 text-sm font-semibold leading-tight tracking-[-0.01em]">
            {label.label}
          </span>
          <span className="mt-2 font-mono text-[22px] font-bold leading-none tabular-nums">
            {fmtAwardValue(label.unit, award.value)}
          </span>
          <span
            className={cn(
              "mt-1 line-clamp-2 font-mono text-[10px] uppercase leading-tight tracking-[0.06em]",
              first ? "text-primary-foreground/75" : "text-muted-foreground",
            )}
          >
            {PERSON_PROMOTIONS[award.id].unit}
          </span>
        </motion.div>
      </div>
    </div>
  );
}

/** `RISE` with a start delay, for the transform keys of a pop. */
function springFrom(delay: number) {
  return {
    scale: { ...RISE, delay },
    y: { ...RISE, delay },
  };
}

/**
 * A person's awards on a podium, under an unofficial promotion named after
 * the top award: 1st in the middle and tallest, 2nd left, 3rd right. Steps
 * rise with a spring, then the medals drop in, 3, 2, 1.
 */
export function PersonAwardsSlide({
  person,
  onTick,
}: {
  person: PersonWrapped;
  onTick: () => void;
}) {
  const reduced = useReducedMotion();
  const tickRef = useRef(onTick);
  tickRef.current = onTick;
  // The tick sounds as the gold medal lands.
  useEffect(() => {
    if (reduced) return;
    const t = window.setTimeout(() => tickRef.current(), DROP_AT[0] + 120);
    return () => window.clearTimeout(t);
  }, [reduced]);

  const awards = personAwards(person);
  const [top] = awards;
  if (!top) return null;
  const label = PERSON_AWARD_LABELS[top.id];
  const places: Place[] = awards.map((award, place) => ({ award, place }));
  // 2nd on the left, 1st in the middle, 3rd on the right; fewer steps close up.
  const order = [places[1], places[0], places[2]].filter((p): p is Place => p !== undefined);

  return (
    <>
      <div className="wrapped-glow pointer-events-none absolute -top-12 -right-36 size-[400px]" />
      <Kicker index={person.name} title="Awards" />
      <div className="mt-6">
        <PromotionStamp />
      </div>
      <Reveal delay={420} className="mt-4">
        <h2 className="text-balance text-[32px] font-semibold leading-[1.08] tracking-[-0.025em] text-foreground">
          {promotionTitle(top.id, top.date)}
        </h2>
      </Reveal>
      <Reveal delay={560}>
        <Caption className="mt-3 text-[17px]">
          <span className="text-primary">{label.label}.</span>{" "}
          <span className="text-muted-foreground">{awardReason(label, top.value, top.date)}.</span>
        </Caption>
      </Reveal>
      <div className="flex min-h-0 flex-1 flex-col justify-end">
        <div className="flex items-end justify-center gap-2">
          {order.map((entry) => (
            <Step key={entry.award.id} entry={entry} person={person} />
          ))}
        </div>
        {/* The floor the podium stands on. */}
        <Reveal delay={640}>
          <div className="h-[3px] rounded-full bg-foreground/15" />
        </Reveal>
      </div>
    </>
  );
}
