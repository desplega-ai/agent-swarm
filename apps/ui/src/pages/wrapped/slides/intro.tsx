import { motion, type TargetAndTransition } from "motion/react";
import type { CSSProperties, ReactNode } from "react";
import { cn } from "@/lib/utils";
import { SNAPPY, SWIFT } from "../parts";
import type { RevealKind, SlideIntro } from "./intros";
import { IntroMascot } from "./mascots";
import "./slides.css";

/** How long the setup holds before the data. The story timer adds it to the slide. */
export const INTRO_MS = 2600;

/** Each reveal kind: how the setup leaves. */
const LEAVE: Record<RevealKind, TargetAndTransition> = {
  zoom: { scale: 2.4, opacity: 0, transition: { duration: 0.42, ease: SNAPPY } },
  flip: { rotateY: 90, opacity: 0.3, transition: { duration: 0.32, ease: [0.4, 0, 1, 1] } },
  drop: { y: 560, rotate: 10, transition: { duration: 0.46, ease: [0.5, 0, 0.75, 0] } },
  wipe: { x: -460, transition: { duration: 0.36, ease: SNAPPY } },
  iris: { scale: 0.86, opacity: 0, transition: { duration: 0.3, ease: SNAPPY } },
  shatter: { opacity: 0, transition: { duration: 0.16, delay: 0.2 } },
  rise: { y: -260, opacity: 0, transition: { duration: 0.4, ease: SNAPPY } },
};

/** Each reveal kind: where the data starts from. */
const ARRIVE: Record<RevealKind, TargetAndTransition> = {
  zoom: { scale: 0.7, opacity: 0 },
  flip: { rotateY: -90, opacity: 0.3 },
  drop: { y: -90, opacity: 0 },
  wipe: { x: 120, opacity: 0 },
  iris: { scale: 1.08, opacity: 0 },
  shatter: { scale: 0.94, opacity: 0 },
  rise: { y: 160, opacity: 0 },
};

const SETTLE: Record<RevealKind, TargetAndTransition["transition"]> = {
  zoom: { type: "spring", stiffness: 260, damping: 22 },
  flip: { duration: 0.5, ease: SWIFT },
  drop: { type: "spring", stiffness: 320, damping: 18 },
  wipe: { duration: 0.6, ease: SWIFT },
  iris: { duration: 0.5, ease: SWIFT },
  shatter: { duration: 0.5, ease: SWIFT },
  rise: { duration: 0.7, ease: SWIFT },
};

/** The slide body box: the same padding as a slide without a setup. */
const BODY = "absolute inset-0 flex flex-col px-7 pt-[84px] pb-[30px]";

/**
 * The setup beat: the joke and its mascot, nothing else. Decorative, so screen
 * readers skip it (the slide label is announced as before). `paused` stops
 * every keyframe with the story.
 */
export function IntroBeat({ intro, paused }: { intro: SlideIntro; paused: boolean }) {
  // One box per sentence: the line breaks between sentences before it breaks inside one.
  let count = 0;
  const sentences = intro.line
    .split(/(?<=[.?!])\s+/)
    .map((sentence) => sentence.split(" ").map((word) => ({ word, i: count++ })));
  return (
    <motion.div
      aria-hidden="true"
      data-paused={paused ? "" : undefined}
      className={cn(BODY, "wrapped-intro pt-[104px]")}
      exit={LEAVE[intro.reveal]}
      style={{ transformPerspective: 1000 }}
    >
      <p className="text-balance text-[34px] font-semibold leading-[1.12] tracking-[-0.025em] text-foreground">
        {sentences.map((words, s) => (
          <span key={words[0]?.i} className="inline-block">
            {words.map(({ word, i }, w) => (
              <span
                key={i}
                className="wi-word"
                style={{ "--d": `${120 + i * 80}ms` } as CSSProperties}
              >
                {word}
                {w < words.length - 1 ? " " : null}
              </span>
            ))}
            {s < sentences.length - 1 ? " " : null}
          </span>
        ))}
      </p>
      <div className="relative flex min-h-0 flex-1 items-center justify-center pb-4">
        <IntroMascot id={intro.mascot} text={intro.text} />
      </div>
    </motion.div>
  );
}

/**
 * The slide body. After a setup it arrives with the reveal (`kind`); without
 * one it is just the body box.
 */
export function SlideBody({ kind, children }: { kind?: RevealKind; children: ReactNode }) {
  if (!kind) return <div className={BODY}>{children}</div>;
  return (
    <motion.div
      className={BODY}
      initial={ARRIVE[kind]}
      animate={{ scale: 1, opacity: 1, x: 0, y: 0, rotateY: 0 }}
      transition={SETTLE[kind]}
      style={{ transformPerspective: 1000 }}
    >
      {children}
    </motion.div>
  );
}

/** Hexagons that cover the card on the shatter reveal, by distance from the middle. */
const SHARDS = (() => {
  const r = 40;
  const w = Math.sqrt(3) * r;
  const out: { x: number; y: number; d: number }[] = [];
  for (let row = 0; row < 14; row++) {
    for (let col = 0; col < 7; col++) {
      const x = col * w + (row % 2 ? w / 2 : 0) - 10;
      const y = row * r * 1.5 - 10;
      out.push({ x, y, d: Math.round(Math.hypot(x - 210, y - 420) * 0.55) });
    }
  }
  return out;
})();

function hexPoints(r: number): string {
  return Array.from({ length: 6 }, (_, k) => {
    const a = ((60 * k - 90) * Math.PI) / 180;
    return `${(r * Math.cos(a)).toFixed(1)},${(r * Math.sin(a)).toFixed(1)}`;
  }).join(" ");
}

/**
 * The flourish that plays over the card as the setup gives way. It ends
 * invisible, and it is gone from the saved image.
 */
export function RevealCurtain({ kind }: { kind: RevealKind }) {
  const box = "pointer-events-none absolute inset-0 z-20 overflow-hidden";
  if (kind === "iris") {
    return (
      <div aria-hidden="true" data-export-hide className={box}>
        <div className="wi-iris absolute top-[58%] left-1/2 -mt-[560px] -ml-[560px] size-[1120px] rounded-full bg-primary" />
      </div>
    );
  }
  if (kind === "wipe") {
    return (
      <div aria-hidden="true" data-export-hide className={box}>
        <div className="wi-wipe absolute -inset-y-10 -left-[20%] w-[140%] bg-primary" />
      </div>
    );
  }
  if (kind === "shatter") {
    return (
      <div aria-hidden="true" data-export-hide className={box}>
        <svg viewBox="0 0 420 746" className="absolute inset-0 size-full" aria-hidden="true">
          {SHARDS.map((shard) => (
            <g key={`${shard.x}:${shard.y}`} transform={`translate(${shard.x} ${shard.y})`}>
              <polygon
                points={hexPoints(41)}
                className="wi-shard wi-c fill-primary"
                style={{ "--d": `${shard.d}ms` } as CSSProperties}
              />
            </g>
          ))}
        </svg>
      </div>
    );
  }
  if (kind === "zoom") {
    return (
      <div aria-hidden="true" data-export-hide className={box}>
        <div className="wi-burst absolute top-[58%] left-1/2 -mt-[60px] -ml-[60px] size-[120px] rounded-full border-[6px] border-primary" />
      </div>
    );
  }
  return null;
}
