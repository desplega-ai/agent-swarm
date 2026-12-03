import type { CSSProperties } from "react";
import { cn } from "@/lib/utils";
import danceUrl from "./hexy-dance.webp";
import stillUrl from "./hexy-still.webp";

/** Drawn width of one Hexy. The asset is 336 x 300. */
const DANCER_W = 200;
const DANCER_H = Math.round((DANCER_W * 300) / 336);
/** Space between the card and a dancer. */
const GAP = 56;
const GLOW =
  "radial-gradient(closest-side, color-mix(in oklch, var(--color-primary) 16%, transparent), transparent)";

/**
 * Two Hexies that dance beside the story card. They are decoration: they sit
 * outside the stage, take no pointer events, and show only when the window
 * has room for them on both sides. Reduced motion gets a still frame.
 */
export function SideDancers({ stageWidth, reduced }: { stageWidth: number; reduced: boolean }) {
  const offset = `calc(50% + ${stageWidth / 2 + GAP}px)`;
  return (
    <div aria-hidden="true" className="pointer-events-none absolute inset-0 hidden lg:block">
      <Dancer reduced={reduced} style={{ right: offset }} />
      <Dancer reduced={reduced} style={{ left: offset }} mirrored />
    </div>
  );
}

function Dancer({
  reduced,
  style,
  mirrored = false,
}: {
  reduced: boolean;
  style: CSSProperties;
  mirrored?: boolean;
}) {
  return (
    <div
      className={cn("absolute top-1/2", mirrored && "-scale-x-100")}
      style={{ ...style, width: DANCER_W, height: DANCER_H, marginTop: -DANCER_H / 2 }}
    >
      {/* The limbs are black: a faint amber glow keeps them readable on the dark page. */}
      <div className="absolute -inset-10" style={{ background: GLOW }} />
      <img
        src={reduced ? stillUrl : danceUrl}
        alt=""
        width={DANCER_W}
        height={DANCER_H}
        draggable={false}
        className="relative select-none"
      />
    </div>
  );
}
