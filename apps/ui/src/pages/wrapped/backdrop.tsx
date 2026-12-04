import { motion, useAnimationControls } from "motion/react";
import { type CSSProperties, useEffect, useMemo } from "react";
import { cn } from "@/lib/utils";
import { HiveCells } from "./hive-cells";
import { SWIFT } from "./parts";
import { grainTexture } from "./texture";

/** A slide's mood: which of the four drifting fields glow, and how much. */
export type BackdropMood =
  | "cover"
  | "climb"
  | "savings"
  | "cast"
  | "ship"
  | "rhythm"
  | "bridge"
  | "person"
  | "amber"
  | "share";

const c = (token: string) => `var(--color-${token})`;

/**
 * The strength of each field on a slide, 0 to 1. The hue never changes: brand
 * amber on the dark stage. A slide differs from the next one by where the
 * light sits, not by its color.
 */
const MOODS: Record<BackdropMood, readonly [number, number, number, number]> = {
  cover: [1, 0.3, 0.45, 0.9],
  climb: [0.9, 0.15, 0.3, 0.7],
  savings: [0.25, 0.9, 0.2, 0.6],
  cast: [0.7, 0.25, 0.85, 0.15],
  ship: [0.2, 0.8, 0.35, 0.85],
  rhythm: [0.6, 0.15, 0.9, 0.3],
  bridge: [0.9, 0.5, 0.15, 0.55],
  person: [0.35, 0.9, 0.6, 0.2],
  amber: [0, 0, 0, 0],
  share: [0.8, 0.3, 0.5, 0.9],
};

/** On the amber slide the fields shade the amber stage light and dark. */
const AMBER_SHADES = [
  c("foreground"),
  c("primary-foreground"),
  c("primary-foreground"),
  c("foreground"),
] as const;

/** The mood for a slide key from `page.tsx`. */
export function moodFor(key: string, amber: boolean): BackdropMood {
  if (amber) return "amber";
  const base = key.split(":")[0];
  switch (base) {
    case "cover":
    case "climb":
    case "savings":
    case "cast":
    case "rhythm":
    case "bridge":
    case "share":
      return base;
    case "ship-log":
      return "ship";
    // The new chapters reuse the moods; each differs from its neighbors in the story.
    case "models":
      return "rhythm";
    case "tokens":
      return "savings";
    case "eras":
      return "cast";
    case "records":
    case "year":
      return "climb";
    case "together":
      return "bridge";
    case "words":
      return "person";
    case "memory":
    case "extras":
    case "type":
      return "cast";
    case "dreaming":
    case "night":
      return "savings";
    case "awards":
      return "share";
    default:
      return "person";
  }
}

/**
 * Where each field sits (in stage px), its size, its strength, and its drift
 * animation. Odd periods, so the four never line up into a loop you notice.
 */
const FIELDS = [
  { left: -150, top: -170, size: 470, mix: 38, drift: "wrapped-drift-a", period: 23 },
  { left: 170, top: 110, size: 420, mix: 28, drift: "wrapped-drift-b", period: 29 },
  { left: -120, top: 420, size: 440, mix: 26, drift: "wrapped-drift-c", period: 31 },
  { left: 190, top: 520, size: 400, mix: 32, drift: "wrapped-drift-d", period: 37 },
] as const;

/**
 * The living background behind the slides: four large soft amber fields that
 * drift slowly (transform only) and cross-fade to the next slide's strengths
 * (opacity only). Over them sits the honeycomb of the landing page. On a slide change the fields swell a little. A fine grain
 * sits on top. Decorative, under the Wrapped motion exception; reduced motion
 * keeps the colors and the cross-fade and drops the drift and the swell.
 */
export function Backdrop({
  mood,
  pulse,
  reduced,
}: {
  mood: BackdropMood;
  /** Changes on every slide change: the fields swell once. */
  pulse: number;
  reduced: boolean;
}) {
  const grain = useMemo(() => grainTexture(), []);
  const swell = useAnimationControls();
  useEffect(() => {
    if (reduced || pulse === 0) return;
    void swell.start({
      scale: [1.12, 1],
      opacity: [0.55, 1],
      transition: { duration: 1.6, ease: SWIFT },
    });
  }, [pulse, reduced, swell]);
  return (
    <div aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden">
      <motion.div className="absolute inset-0" animate={swell}>
        {FIELDS.map((field, i) => (
          <div
            key={field.drift}
            className={cn("absolute", !reduced && field.drift)}
            style={
              {
                left: field.left,
                top: field.top,
                width: field.size,
                height: field.size,
                "--wrapped-drift-s": `${field.period}s`,
              } as CSSProperties
            }
          >
            <div
              className="absolute inset-0 transition-opacity duration-[1400ms] ease-swift"
              style={{
                opacity: MOODS[mood][i],
                background: `radial-gradient(closest-side, color-mix(in oklch, ${c("primary")} ${field.mix}%, transparent), transparent)`,
              }}
            />
            <div
              className="absolute inset-0 transition-opacity duration-[1400ms] ease-swift"
              style={{
                opacity: mood === "amber" ? 1 : 0,
                background: `radial-gradient(closest-side, color-mix(in oklch, ${AMBER_SHADES[i]} ${field.mix + 10}%, transparent), transparent)`,
              }}
            />
          </div>
        ))}
      </motion.div>
      <HiveCells ink={mood === "amber"} hidden={mood === "cover"} reduced={reduced} />
      {grain ? (
        <div
          className="absolute inset-0 opacity-30 mix-blend-overlay"
          style={{ backgroundImage: `url(${grain})`, backgroundSize: "160px 160px" }}
        />
      ) : null}
    </div>
  );
}
