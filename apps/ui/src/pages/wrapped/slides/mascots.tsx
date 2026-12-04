import type { CSSProperties } from "react";
import { cn } from "@/lib/utils";
import awardsIntro from "../mascots/intro/awards.webp";
import castIntro from "../mascots/intro/cast.webp";
import climbIntro from "../mascots/intro/climb.webp";
import dreamingIntro from "../mascots/intro/dreaming.webp";
import extrasIntro from "../mascots/intro/extras.webp";
import memoryIntro from "../mascots/intro/memory.webp";
import modelsIntro from "../mascots/intro/models.webp";
import nightIntro from "../mascots/intro/night.webp";
import numbersIntro from "../mascots/intro/numbers.webp";
import personaIntro from "../mascots/intro/persona.webp";
import recordsIntro from "../mascots/intro/records.webp";
import rhythmIntro from "../mascots/intro/rhythm.webp";
import savingsIntro from "../mascots/intro/savings.webp";
import shipLogIntro from "../mascots/intro/ship-log.webp";
import togetherIntro from "../mascots/intro/together.webp";
import tokensIntro from "../mascots/intro/tokens.webp";
import typeIntro from "../mascots/intro/type.webp";
import wordsIntro from "../mascots/intro/words.webp";
import yearIntro from "../mascots/intro/year.webp";
import bugHunter from "../mascots/persona/bug-hunter.webp";
import coach from "../mascots/persona/coach.webp";
import conductor from "../mascots/persona/conductor.webp";
import dashboardPilot from "../mascots/persona/dashboard-pilot.webp";
import delegator from "../mascots/persona/delegator.webp";
import earlyBird from "../mascots/persona/early-bird.webp";
import inboxHero from "../mascots/persona/inbox-hero.webp";
import marathoner from "../mascots/persona/marathoner.webp";
import nightOwl from "../mascots/persona/night-owl.webp";
import prMachine from "../mascots/persona/pr-machine.webp";
import researcher from "../mascots/persona/researcher.webp";
import slackWhisperer from "../mascots/persona/slack-whisperer.webp";
import sprinter from "../mascots/persona/sprinter.webp";
import steadyHand from "../mascots/persona/steady-hand.webp";
import strategist from "../mascots/persona/strategist.webp";
import terminalDweller from "../mascots/persona/terminal-dweller.webp";
import ticketMaster from "../mascots/persona/ticket-master.webp";
import weekendWarrior from "../mascots/persona/weekend-warrior.webp";
import type { PersonaId } from "../types";
import "./slides.css";

/** One 3D mascot render: a transparent WebP. */
export interface MascotArt {
  src: string;
  /** Pixel size of the file. */
  w: number;
  h: number;
  /** Where the render touches the floor, as fractions of its width: the contact shadow goes there. */
  foot: [number, number];
  /** Where the body's middle is, as a fraction of the width, when a prop pulls it off center. */
  body?: number;
}

/** How the mascot of a setup beat comes on. */
type Enter = "drop" | "pop" | "spin" | "float" | "peek" | "from-left" | "from-right";
/** What it does once it stands. */
type Idle = "bob" | "tilt" | "breathe" | "hop";
/** A small coded touch that finishes the joke. */
type Accent = "z" | "confetti" | "counter";

interface IntroArt extends MascotArt {
  enter: Enter;
  idle: Idle;
  accent?: Accent;
}

/** The setup beat renders, one per slide key. The motion fits each picture. */
export const INTRO_MASCOTS = {
  // A sticky note: the one small task. Pops up from tiny.
  climb: { src: climbIntro, w: 608, h: 623, foot: [0.24, 0.83], enter: "pop", idle: "tilt" },
  // Shushing with the receipt trailing behind.
  savings: {
    src: savingsIntro,
    w: 518,
    h: 640,
    foot: [0.12, 0.9],
    enter: "from-right",
    idle: "breathe",
  },
  // The barbell lands heavy, then it strains.
  cast: { src: castIntro, w: 640, h: 560, foot: [0.27, 0.82], enter: "drop", idle: "breathe" },
  // Balloons: it floats down.
  models: { src: modelsIntro, w: 517, h: 640, foot: [0.4, 0.9], enter: "float", idle: "tilt" },
  // Climbs out of its paper tape, the counter still ticking.
  tokens: {
    src: tokensIntro,
    w: 640,
    h: 474,
    foot: [0.05, 0.95],
    enter: "peek",
    idle: "breathe",
    accent: "counter",
  },
  // Pushes the boxes in along the belt.
  "ship-log": {
    src: shipLogIntro,
    w: 501,
    h: 640,
    foot: [0.08, 0.85],
    enter: "from-left",
    idle: "tilt",
  },
  records: {
    src: recordsIntro,
    w: 572,
    h: 640,
    foot: [0.28, 0.84],
    enter: "from-right",
    idle: "breathe",
  },
  together: {
    src: togetherIntro,
    w: 557,
    h: 640,
    foot: [0.25, 0.78],
    enter: "pop",
    idle: "hop",
    accent: "confetti",
  },
  // The megaphone points right: it comes from the left.
  words: { src: wordsIntro, w: 640, h: 605, foot: [0.15, 0.58], enter: "from-left", idle: "bob" },
  // The stack of notes lands with a thud. The elephant sweats.
  memory: {
    src: memoryIntro,
    w: 635,
    h: 640,
    foot: [0.12, 0.97],
    enter: "drop",
    idle: "breathe",
  },
  dreaming: {
    src: dreamingIntro,
    w: 587,
    h: 640,
    foot: [0.2, 0.67],
    enter: "float",
    idle: "breathe",
    accent: "z",
  },
  // The detective leans in with the magnifier first.
  rhythm: {
    src: rhythmIntro,
    w: 546,
    h: 640,
    foot: [0.03, 0.9],
    enter: "from-right",
    idle: "tilt",
  },
  // Plops into the deck chair.
  year: { src: yearIntro, w: 640, h: 584, foot: [0.05, 0.95], enter: "drop", idle: "breathe" },
  // Sneaks up at night.
  night: { src: nightIntro, w: 640, h: 552, foot: [0.26, 0.74], enter: "peek", idle: "bob" },
  type: { src: typeIntro, w: 529, h: 640, foot: [0.22, 0.8], enter: "spin", idle: "tilt" },
  // Sits down for the talk.
  numbers: {
    src: numbersIntro,
    w: 396,
    h: 640,
    foot: [0.1, 0.93],
    enter: "drop",
    idle: "breathe",
  },
  // Spies over the edge with the binoculars.
  extras: { src: extrasIntro, w: 514, h: 640, foot: [0.12, 0.76], enter: "peek", idle: "tilt" },
  // The trophy goes up and down.
  awards: { src: awardsIntro, w: 311, h: 640, foot: [0.15, 0.9], enter: "pop", idle: "bob" },
  persona: {
    src: personaIntro,
    w: 575,
    h: 640,
    foot: [0.1, 0.68],
    enter: "from-left",
    idle: "tilt",
  },
} satisfies Record<string, IntroArt>;

export type IntroMascotId = keyof typeof INTRO_MASCOTS;

/** The persona renders, one per persona. */
export const PERSONA_MASCOTS: Record<PersonaId, MascotArt> = {
  delegator: { src: delegator, w: 640, h: 539, foot: [0.02, 0.95] },
  conductor: { src: conductor, w: 623, h: 640, foot: [0.2, 0.73] },
  "night-owl": { src: nightOwl, w: 640, h: 604, foot: [0.37, 0.95], body: 0.6 },
  "early-bird": { src: earlyBird, w: 640, h: 561, foot: [0.02, 0.74] },
  "weekend-warrior": { src: weekendWarrior, w: 640, h: 628, foot: [0.25, 0.66] },
  marathoner: { src: marathoner, w: 602, h: 640, foot: [0.18, 0.82] },
  sprinter: { src: sprinter, w: 640, h: 497, foot: [0.1, 0.77], body: 0.62 },
  "pr-machine": { src: prMachine, w: 635, h: 640, foot: [0.02, 0.98] },
  "slack-whisperer": { src: slackWhisperer, w: 640, h: 483, foot: [0.09, 0.47], body: 0.3 },
  "steady-hand": { src: steadyHand, w: 640, h: 560, foot: [0.36, 0.86], body: 0.6 },
  "ticket-master": { src: ticketMaster, w: 382, h: 640, foot: [0.2, 0.87] },
  "inbox-hero": { src: inboxHero, w: 640, h: 438, foot: [0.29, 0.72] },
  "dashboard-pilot": { src: dashboardPilot, w: 445, h: 640, foot: [0.2, 0.83] },
  "terminal-dweller": { src: terminalDweller, w: 591, h: 640, foot: [0.03, 0.98] },
  strategist: { src: strategist, w: 576, h: 580, foot: [0.35, 0.89], body: 0.6 },
  researcher: { src: researcher, w: 640, h: 575, foot: [0.17, 0.98], body: 0.4 },
  "bug-hunter": { src: bugHunter, w: 640, h: 593, foot: [0.39, 0.81], body: 0.6 },
  coach: { src: coach, w: 640, h: 570, foot: [0.33, 0.77] },
};

/** The size a render is drawn at: as tall as `maxH`, never wider than `maxW`. */
export function fitMascot(art: MascotArt, maxH: number, maxW: number) {
  const scale = Math.min(maxH / art.h, maxW / art.w);
  return { width: Math.round(art.w * scale), height: Math.round(art.h * scale) };
}

const preloaded = new Set<string>();

/** Fetch and decode a render ahead of its slide, so the beat never starts empty. */
export function preloadMascot(src: string) {
  if (preloaded.has(src) || typeof Image === "undefined") return;
  preloaded.add(src);
  const img = new Image();
  img.decoding = "async";
  img.src = src;
}

export function MascotImage({
  art,
  width,
  height,
}: {
  art: MascotArt;
  width: number;
  height: number;
}) {
  return (
    <img
      src={art.src}
      width={width}
      height={height}
      alt=""
      draggable={false}
      decoding="async"
      className="block size-full select-none object-contain"
    />
  );
}

/** A soft ellipse under the feet, so the mascot stands on something. */
export function ShadowBlob({ className }: { className?: string }) {
  return <div className={cn("size-full rounded-full bg-black/55 blur-[7px]", className)} />;
}

/** Where the contact shadow sits under a render drawn `width` wide. */
export function shadowBox(art: MascotArt, width: number): CSSProperties {
  const [from, to] = art.foot;
  return { left: from * width, width: (to - from) * width, bottom: -10, height: 20 };
}

/* ---------- the setup beat ---------- */

/** The mascot comes on once the first words of the line are up. */
const ENTER_AT = 260;
const ENTER_MS: Record<Enter, number> = {
  drop: 820,
  pop: 640,
  spin: 900,
  float: 1100,
  peek: 1300,
  "from-left": 900,
  "from-right": 900,
};
const IDLE_MS: Record<Idle, number> = { bob: 760, tilt: 1300, breathe: 1100, hop: 700 };
/** The shadow mirrors the entrance: it grows as a falling mascot nears the floor. */
const SHADOW_ENTER: Record<Enter, string> = {
  drop: "wm-drop-shadow",
  pop: "wm-pop",
  spin: "wm-pop",
  float: "wm-float-shadow",
  peek: "wm-peek-shadow",
  "from-left": "wm-from-left-shadow",
  "from-right": "wm-from-right-shadow",
};
/** Only a mascot that leaves the floor moves its shadow while it idles. */
const SHADOW_IDLE: Partial<Record<Idle, string>> = { bob: "wm-bob-shadow", hop: "wm-hop-shadow" };

/** One keyframe run from slides.css. Paused with the rest of the setup. */
function run(name: string, ms: number, delay: number, origin?: string): CSSProperties {
  return {
    animationName: name,
    transformOrigin: origin,
    "--t": `${ms}ms`,
    "--d": `${delay}ms`,
  } as CSSProperties;
}

/** The box a setup mascot is drawn in. */
const BEAT_H = 300;
const BEAT_W = 340;

/**
 * The star of a setup beat: the render for the slide, with an entrance that
 * fits the picture, a small idle loop and a contact shadow. CSS keyframes
 * only, so the beat pauses with the story.
 */
export function IntroMascot({ id, text }: { id: IntroMascotId; text?: string }) {
  const art: IntroArt = INTRO_MASCOTS[id];
  const { width, height } = fitMascot(art, BEAT_H, BEAT_W);
  const enterMs = ENTER_MS[art.enter];
  const idleAt = ENTER_AT + enterMs;
  const shadowIdle = SHADOW_IDLE[art.idle];
  return (
    <div className="relative" style={{ width, height }}>
      <div className="absolute" style={shadowBox(art, width)}>
        <div
          className="wm-run size-full"
          style={run(SHADOW_ENTER[art.enter], enterMs, ENTER_AT, "center")}
        >
          <div
            className="wm-loop size-full"
            style={shadowIdle ? run(shadowIdle, IDLE_MS[art.idle], idleAt, "center") : undefined}
          >
            <ShadowBlob />
          </div>
        </div>
      </div>
      {/* A peeking mascot comes up through the floor: clip everything below it. */}
      <div
        className={cn(
          "absolute inset-0",
          art.enter === "peek" && "[clip-path:inset(-100%_-100%_0_-100%)]",
        )}
      >
        <div
          className="wm-run size-full"
          style={run(
            `wm-${art.enter}`,
            enterMs,
            ENTER_AT,
            // A spin turns around the body, not the feet.
            art.enter === "spin" ? "50% 60%" : undefined,
          )}
        >
          <div
            className="wm-loop size-full"
            style={run(`wm-${art.idle}`, IDLE_MS[art.idle], idleAt)}
          >
            <MascotImage art={art} width={width} height={height} />
          </div>
        </div>
      </div>
      {art.accent === "z" ? <Zzz /> : null}
      {art.accent === "confetti" ? <Confetti width={width} /> : null}
      {art.accent === "counter" && text ? <TickCounter text={text} at={ENTER_AT + 420} /> : null}
    </div>
  );
}

/** A stable pseudo-random number in [0, 1) for `i`. */
function rand(i: number): number {
  const x = Math.sin(i * 12.9898 + 78.233) * 43758.5453;
  return x - Math.floor(x);
}

/** Dreaming: three z's drift up from under the nightcap. */
function Zzz() {
  return (
    <div className="pointer-events-none absolute top-[14%] left-[66%]">
      {[22, 28, 34].map((size, i) => (
        <span
          key={size}
          className="wm-z absolute font-mono font-bold leading-none text-primary"
          style={{ fontSize: size, "--d": `${900 + i * 520}ms` } as CSSProperties}
        >
          z
        </span>
      ))}
    </div>
  );
}

/** Together: a few pieces of confetti fall over the party of one. */
function Confetti({ width }: { width: number }) {
  return (
    <div className="pointer-events-none absolute inset-x-0 -top-16">
      {Array.from({ length: 12 }, (_, k) => (
        <span
          key={k}
          className={cn(
            "wm-confetti absolute h-3 w-[7px] rounded-[2px]",
            k % 3 === 0 ? "bg-foreground/70" : "bg-primary",
          )}
          style={
            {
              left: Math.round(width * (0.08 + rand(k) * 0.84)),
              "--d": `${560 + k * 90}ms`,
              "--t": `${1300 + rand(k + 7) * 700}ms`,
              "--x": `${Math.round((rand(k + 3) - 0.5) * 60)}px`,
              "--r": `${Math.round(200 + rand(k + 5) * 400)}deg`,
            } as CSSProperties
          }
        />
      ))}
    </div>
  );
}

const REEL = 34;

/** Tokens: the total ticks up on small reels while the mascot peeks. All land before the reveal. */
function TickCounter({ text, at }: { text: string; at: number }) {
  const chars = [...text.slice(0, 6)];
  return (
    <div
      className="wm-run absolute -top-3 right-0 flex gap-0.5 rounded-xl border border-primary/50 bg-card/90 px-2 py-1"
      style={run("wm-pop", 520, at)}
    >
      {chars.map((final, i) => {
        const digit = /\d/.test(final);
        const reel = digit
          ? [
              ...Array.from({ length: 8 + i * 3 }, (_, k) =>
                String(Math.floor(rand(i * 31 + k) * 10)),
              ),
              final,
            ]
          : [final];
        return (
          <div key={i} className="relative overflow-hidden" style={{ height: REEL }}>
            <div
              className="wm-reel"
              style={
                {
                  "--to": `${-(reel.length - 1) * REEL}px`,
                  "--t": `${800 + i * 150}ms`,
                  "--d": `${at + 120}ms`,
                } as CSSProperties
              }
            >
              {reel.map((glyph, k) => (
                <div
                  key={k}
                  className={cn(
                    "flex items-center justify-center font-mono text-[26px] font-bold leading-none tabular-nums",
                    k === reel.length - 1 ? "text-primary" : "text-foreground/70",
                  )}
                  style={{ height: REEL }}
                >
                  {glyph}
                </div>
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}
