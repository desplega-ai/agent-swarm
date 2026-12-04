import { type CSSProperties, type ReactNode, useId } from "react";
import { cn } from "@/lib/utils";
import type { GagId } from "./intros";
import "./slides.css";

/*
 * One animated gag per slide for the setup beat. Line drawings in brand amber
 * on the dark stage. Every move is a CSS keyframe from slides.css (transform
 * and opacity only), so the setup pauses with the story. All drawings share a
 * 340 x 300 box and may spill past it: the card clips them.
 */

const W = 340;
const H = 300;

/** Custom properties for one animated part. */
function v(vars: Record<string, string | number>): CSSProperties {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(vars)) {
    out[`--${key}`] = typeof value === "number" ? `${value}ms` : value;
  }
  return out as CSSProperties;
}

/** A stable pseudo-random number in [0, 1) for `i`. */
function rand(i: number): number {
  const x = Math.sin(i * 12.9898 + 78.233) * 43758.5453;
  return x - Math.floor(x);
}

/** A pointy-top hexagon around the origin. */
function hexPath(r: number): string {
  const pts = Array.from({ length: 6 }, (_, k) => {
    const a = ((60 * k - 90) * Math.PI) / 180;
    return `${(r * Math.cos(a)).toFixed(2)} ${(r * Math.sin(a)).toFixed(2)}`;
  });
  return `M${pts.join("L")}Z`;
}

function Frame({ children }: { children: ReactNode }) {
  return (
    <svg
      viewBox={`0 0 ${W} ${H}`}
      className="block h-auto w-full max-w-[364px] overflow-visible"
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}

/* ---------- climb: one small cell splits into a swarm ---------- */

function HiveSplit() {
  const size = 29;
  const cells: { q: number; r: number; ring: number }[] = [];
  for (let q = -2; q <= 2; q++) {
    for (let r = -2; r <= 2; r++) {
      const ring = Math.max(Math.abs(q), Math.abs(r), Math.abs(q + r));
      if (ring >= 1 && ring <= 2) cells.push({ q, r, ring });
    }
  }
  // Ring by ring, clockwise from the top, so the swarm unfolds in order.
  cells.sort((a, b) => a.ring - b.ring || angle(a) - angle(b));
  return (
    <Frame>
      <g transform="translate(170 150)">
        {cells.map((c, i) => {
          const x = size * Math.sqrt(3) * (c.q + c.r / 2);
          const y = size * 1.5 * c.r;
          const ringStart = c.ring === 1 ? 1150 : 1420;
          const inRing = cells.filter((o) => o.ring === c.ring).indexOf(c);
          return (
            <g
              key={`${c.q}:${c.r}`}
              className="wi-fly"
              style={v({
                x: `${x}px`,
                y: `${y}px`,
                d: ringStart + inRing * (c.ring === 1 ? 40 : 24),
              })}
            >
              <path
                d={hexPath(size - 3)}
                className={
                  c.ring === 1
                    ? "fill-primary/70"
                    : cn("stroke-primary", i % 3 === 0 ? "fill-primary/40" : "fill-primary/10")
                }
                strokeWidth={2}
              />
            </g>
          );
        })}
        <g className="wi-pop wi-c" style={v({ d: 120 })}>
          <g className="wi-pulse wi-c" style={v({ d: 620 })}>
            <path d={hexPath(size - 3)} className="fill-primary" />
            <path
              d="M-8 0l5 5 10-10"
              className="stroke-primary-foreground"
              strokeWidth={3.5}
              fill="none"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </g>
        </g>
      </g>
    </Frame>
  );
}

function angle(c: { q: number; r: number }): number {
  const x = Math.sqrt(3) * (c.q + c.r / 2);
  const y = 1.5 * c.r;
  return (Math.atan2(y, x) + Math.PI * 2.5) % (Math.PI * 2);
}

/* ---------- savings: a receipt that will not stop printing ---------- */

function Receipt() {
  const id = useId().replace(/:/g, "");
  const rows = Array.from({ length: 13 }, (_, k) => k);
  return (
    <Frame>
      <defs>
        <clipPath id={`slot-${id}`}>
          <rect x={-40} y={58} width={W + 80} height={900} />
        </clipPath>
      </defs>
      <g clipPath={`url(#slot-${id})`}>
        <g className="wi-print" style={v({ from: "-420px", to: "330px", d: 260 })}>
          <rect x={98} y={0} width={144} height={420} className="fill-foreground" />
          {rows.map((k) => (
            <g key={k}>
              <rect
                x={112}
                y={26 + k * 26}
                width={34 + rand(k) * 40}
                height={6}
                rx={3}
                className="fill-background/40"
              />
              <rect
                x={198 - rand(k + 9) * 14}
                y={26 + k * 26}
                width={30 + rand(k + 9) * 14}
                height={6}
                rx={3}
                className="fill-primary"
              />
            </g>
          ))}
          <g transform="translate(170 376) rotate(-10)">
            <rect
              x={-52}
              y={-17}
              width={104}
              height={34}
              rx={6}
              className="fill-none stroke-primary"
              strokeWidth={3}
            />
            <text
              textAnchor="middle"
              dominantBaseline="central"
              className="fill-primary font-mono text-[18px] font-bold tracking-[0.12em]"
            >
              SAVED
            </text>
          </g>
        </g>
      </g>
      <g className="wi-shake" style={v({ d: 260 })}>
        <rect
          x={70}
          y={26}
          width={200}
          height={38}
          rx={12}
          className="fill-card stroke-foreground/50"
          strokeWidth={2.5}
        />
        <rect x={92} y={52} width={156} height={6} rx={3} className="fill-background" />
        <circle cx={250} cy={40} r={4} className="wi-flicker fill-primary" />
      </g>
    </Frame>
  );
}

/* ---------- cast: one heavy hitter, a few light ones ---------- */

function Seesaw() {
  const small = [232, 252, 272];
  return (
    <Frame>
      <path
        d="M170 214L146 254H194Z"
        className="fill-foreground/15 stroke-foreground/50"
        strokeWidth={2.5}
        strokeLinejoin="round"
      />
      <g
        className="wi-tilt"
        style={{
          ...v({ deg: "-13deg", d: 680 }),
          transformBox: "view-box",
          transformOrigin: "170px 210px",
        }}
      >
        <rect x={34} y={204} width={272} height={10} rx={5} className="fill-foreground/70" />
        <g className="wi-drop" style={v({ h: "-300px", d: 220 })}>
          <path d={hexPath(36)} transform="translate(76 166)" className="fill-primary" />
          <circle cx={66} cy={160} r={3.5} className="fill-primary-foreground" />
          <circle cx={86} cy={160} r={3.5} className="fill-primary-foreground" />
        </g>
        {small.map((x, i) => (
          <g
            key={x}
            className="wi-drop"
            style={v({ h: "-280px", d: 1000 + i * 220, bounce: "-8px" })}
          >
            <circle cx={x} cy={196} r={7} className="fill-foreground/80" />
          </g>
        ))}
        <g className="wi-bounce-off" style={v({ d: 1700 })}>
          <circle cx={292} cy={196} r={7} className="fill-foreground/80" />
        </g>
      </g>
    </Frame>
  );
}

/* ---------- models: the heart hops from model to model ---------- */

const CHIP_GLYPHS = [
  <circle key="c" r={7} />,
  <rect key="s" x={-6.5} y={-6.5} width={13} height={13} rx={2} />,
  <path key="t" d="M0 -8L8 6H-8Z" />,
  <path key="h" d={hexPath(8)} />,
  <path key="d" d="M0 -8L8 0L0 8L-8 0Z" />,
];

function HeartHop() {
  const start = 300;
  const lands = [0.06, 0.24, 0.42, 0.6, 0.78].map((p) => start + p * 2200);
  return (
    <Frame>
      {CHIP_GLYPHS.map((glyph, k) => (
        <g key={glyph.key} transform={`translate(${50 + k * 60} 210)`}>
          <g className="wi-pop wi-c" style={v({ d: 80 + k * 70 })}>
            <circle r={25} className="fill-foreground/5 stroke-foreground/35" strokeWidth={2} />
            <circle r={25} className="wi-glow wi-c fill-primary/35" style={v({ d: lands[k] })} />
            <g className="fill-foreground/70">{glyph}</g>
          </g>
        </g>
      ))}
      <g transform="translate(50 160)">
        <g className="wi-hop" style={v({ d: start })}>
          <path
            d="M0 12C-17 0 -19 -14 -10 -17C-4 -19 0 -14 0 -10C0 -14 4 -19 10 -17C19 -14 17 0 0 12Z"
            transform="scale(1.5)"
            className="fill-primary"
          />
        </g>
      </g>
    </Frame>
  );
}

/* ---------- tokens: a slot machine of digits ---------- */

const REEL_CELL = 84;

function SlotDigits({ text }: { text: string }) {
  const chars = [...text.slice(0, 6)];
  const cell = chars.length > 4 ? 52 : 62;
  return (
    <div className="flex items-center gap-3">
      <div className="flex gap-1.5 rounded-2xl border-2 border-primary/60 bg-foreground/5 p-2.5">
        {chars.map((final, i) => {
          const spins = 12 + i * 3;
          const reel = Array.from({ length: spins }, (_, k) =>
            String(Math.floor(rand(i * 31 + k) * 10)),
          );
          reel.push(final);
          return (
            <div
              key={i}
              className="relative overflow-hidden rounded-lg bg-background/70"
              style={{ width: cell, height: REEL_CELL }}
            >
              <div
                className="wi-reel"
                style={v({
                  to: `${-(reel.length - 1) * REEL_CELL}px`,
                  t: 1200 + i * 260,
                  d: 380,
                })}
              >
                {reel.map((glyph, k) => (
                  <div
                    key={k}
                    className={cn(
                      "flex items-center justify-center font-mono text-[52px] font-bold leading-none",
                      k === reel.length - 1 ? "text-primary" : "text-foreground/80",
                    )}
                    style={{ height: REEL_CELL }}
                  >
                    {glyph}
                  </div>
                ))}
              </div>
              <div className="pointer-events-none absolute inset-x-0 top-0 h-5 bg-linear-to-b from-background/80 to-transparent" />
              <div className="pointer-events-none absolute inset-x-0 bottom-0 h-5 bg-linear-to-t from-background/80 to-transparent" />
            </div>
          );
        })}
      </div>
      <svg viewBox="0 0 30 120" className="h-[120px] w-[30px] overflow-visible" aria-hidden="true">
        <rect x={11} y={70} width={8} height={50} rx={4} className="fill-foreground/40" />
        <g className="wi-lever" style={v({ d: 120 })}>
          <rect x={13} y={14} width={4} height={60} rx={2} className="fill-foreground/70" />
          <circle cx={15} cy={12} r={11} className="fill-primary" />
        </g>
      </svg>
    </div>
  );
}

/* ---------- ship log: boxes on a belt, falling off the end ---------- */

function Conveyor() {
  const rollers = [44, 96, 148, 200, 252, 300];
  return (
    <Frame>
      {[0, 1, 2, 3, 4, 5].map((k) => {
        const s = 26 + rand(k) * 16;
        return (
          <g key={k} transform={`translate(30 ${196 - s})`}>
            <g className="wi-belt" style={v({ d: 150 + k * 300 })}>
              <rect width={s} height={s} rx={3} className="fill-primary" />
              <rect x={s / 2 - 3} width={6} height={s} className="fill-primary-foreground/30" />
            </g>
          </g>
        );
      })}
      <rect
        x={22}
        y={198}
        width={296}
        height={18}
        rx={9}
        className="fill-foreground/10 stroke-foreground/50"
        strokeWidth={2.5}
      />
      {rollers.map((x) => (
        <g key={x} transform={`translate(${x} 207)`}>
          <g className="wi-spin wi-c" style={v({ t: 600 })}>
            <circle r={6} className="fill-card stroke-foreground/60" strokeWidth={2} />
            <path d="M-6 0H6" className="stroke-foreground/60" strokeWidth={2} />
          </g>
        </g>
      ))}
      <path d="M60 216L48 262M280 216L292 262" className="stroke-foreground/30" strokeWidth={3} />
    </Frame>
  );
}

/* ---------- records: the needle goes past the end ---------- */

function Gauge() {
  const cx = 170;
  const cy = 220;
  const r = 128;
  const point = (deg: number, rad: number) => {
    const a = (deg * Math.PI) / 180;
    return `${cx + rad * Math.cos(a)} ${cy + rad * Math.sin(a)}`;
  };
  return (
    <Frame>
      <path
        d={`M${point(180, r)}A${r} ${r} 0 0 1 ${point(315, r)}`}
        className="fill-none stroke-foreground/25"
        strokeWidth={16}
        strokeLinecap="round"
      />
      <path
        d={`M${point(318, r)}A${r} ${r} 0 0 1 ${point(360, r)}`}
        className="fill-none stroke-primary"
        strokeWidth={16}
        strokeLinecap="round"
      />
      {Array.from({ length: 11 }, (_, k) => 180 + k * 18).map((deg) => (
        <path
          key={deg}
          d={`M${point(deg, r - 22)}L${point(deg, r - 34)}`}
          className="stroke-foreground/40"
          strokeWidth={3}
          strokeLinecap="round"
        />
      ))}
      <text
        x={cx + r - 4}
        y={cy + 30}
        textAnchor="middle"
        className="fill-primary font-mono text-[14px] font-bold tracking-[0.12em]"
      >
        MAX
      </text>
      <g className="wi-needle" style={v({ d: 260 })}>
        <g className="wi-jitter" style={v({ d: 1560 })}>
          <rect x={cx} y={cy - 4} width={118} height={8} rx={4} className="fill-foreground" />
        </g>
      </g>
      <circle cx={cx} cy={cy} r={14} className="fill-foreground" />
      <circle cx={cx} cy={cy} r={5} className="fill-primary" />
      <g transform="translate(300 74)">
        <g className="wi-pop wi-c" style={v({ d: 1500 })}>
          <circle r={22} className="fill-primary" />
          <text
            textAnchor="middle"
            dominantBaseline="central"
            className="fill-primary-foreground font-mono text-[28px] font-bold"
          >
            !
          </text>
        </g>
      </g>
    </Frame>
  );
}

/* ---------- together: a party of one ---------- */

function PartyOfOne() {
  const id = useId().replace(/:/g, "");
  return (
    <Frame>
      <defs>
        <clipPath id={`room-${id}`}>
          <rect x={-30} y={-80} width={W + 30} height={H + 120} />
        </clipPath>
      </defs>
      {Array.from({ length: 20 }, (_, k) => k).map((k) => (
        <g key={k} transform={`translate(${20 + rand(k) * 300} ${-10 + rand(k + 40) * 30})`}>
          <rect
            width={7}
            height={12}
            rx={1.5}
            className={cn("wi-confetti wi-c", k % 3 === 0 ? "fill-foreground/60" : "fill-primary")}
            style={v({
              d: 400 + k * 70,
              t: 1300 + rand(k + 7) * 800,
              x: `${(rand(k + 3) - 0.5) * 70}px`,
              r: `${200 + rand(k + 5) * 400}deg`,
            })}
          />
        </g>
      ))}
      <g clipPath={`url(#room-${id})`}>
        <g transform="translate(372 206)">
          <g className="wi-peek" style={v({ d: 1150 })}>
            <circle r={28} className="fill-foreground/25" />
            <circle cx={-12} cy={-6} r={3.5} className="fill-foreground" />
            <circle cx={2} cy={-6} r={3.5} className="fill-foreground" />
          </g>
        </g>
      </g>
      <g className="wi-pop wi-c" style={v({ d: 140 })}>
        <circle cx={170} cy={210} r={36} className="fill-primary" />
        <circle cx={158} cy={202} r={4} className="fill-primary-foreground" />
        <circle cx={182} cy={202} r={4} className="fill-primary-foreground" />
        <path
          d="M156 220q14 12 28 0"
          className="fill-none stroke-primary-foreground"
          strokeWidth={3.5}
          strokeLinecap="round"
        />
      </g>
      <g className="wi-drop" style={v({ h: "-220px", d: 420 })}>
        <path d="M150 180L190 180L172 118Z" className="fill-foreground/85" />
        <path d="M157 163L184 159M163 144L180 141" className="stroke-primary" strokeWidth={4} />
        <circle cx={172} cy={116} r={7} className="fill-primary" />
      </g>
    </Frame>
  );
}

/* ---------- words: a tiny bubble, a huge bubble ---------- */

function Speech() {
  const id = useId().replace(/:/g, "");
  const lines = Array.from({ length: 16 }, (_, k) => k);
  return (
    <Frame>
      <defs>
        <clipPath id={`bubble-${id}`}>
          <rect x={86} y={114} width={218} height={142} rx={14} />
        </clipPath>
      </defs>
      <g className="wi-grow" style={v({ d: 140, o: "0% 100%" })}>
        <rect
          x={16}
          y={30}
          width={72}
          height={46}
          rx={18}
          className="fill-foreground/5 stroke-foreground/60"
          strokeWidth={2.5}
        />
        <path d="M30 74L22 92L46 76" className="fill-card stroke-foreground/60" strokeWidth={2.5} />
        <text
          x={52}
          y={54}
          textAnchor="middle"
          dominantBaseline="central"
          className="fill-foreground font-mono text-[20px] font-bold"
        >
          hi
        </text>
      </g>
      <g className="wi-grow" style={v({ d: 620, o: "100% 100%" })}>
        <rect
          x={70}
          y={98}
          width={250}
          height={174}
          rx={24}
          className="fill-primary/10 stroke-primary"
          strokeWidth={3}
        />
        <path
          d="M286 270L310 296L298 268"
          className="fill-card stroke-primary"
          strokeWidth={3}
          strokeLinejoin="round"
        />
        <g clipPath={`url(#bubble-${id})`}>
          <g className="wi-scroll" style={v({ to: "-200px", t: 1500, d: 1150 })}>
            {lines.map((k) => (
              <rect
                key={k}
                x={92}
                y={124 + k * 20}
                width={k % 5 === 4 ? 110 : 160 + rand(k) * 48}
                height={8}
                rx={4}
                className="wi-line fill-primary/75"
                style={v({ d: 820 + k * 95 })}
              />
            ))}
          </g>
        </g>
      </g>
    </Frame>
  );
}

/* ---------- memory: a nervous elephant next to a growing pile ---------- */

function Elephant() {
  const ink = "fill-card stroke-foreground/80";
  return (
    <Frame>
      {Array.from({ length: 10 }, (_, k) => k).map((k) => (
        <g key={k} className="wi-drop" style={v({ h: "-110px", d: 260 + k * 150, bounce: "-6px" })}>
          <rect
            x={262}
            y={250 - k * 17}
            width={60}
            height={14}
            rx={3}
            className={k % 3 === 2 ? "fill-foreground/70" : "fill-primary"}
          />
        </g>
      ))}
      <g className="wi-shake" style={v({ d: 600 })}>
        {[118, 148, 192, 220].map((x) => (
          <rect
            key={x}
            x={x}
            y={200}
            width={24}
            height={60}
            rx={9}
            className={ink}
            strokeWidth={3}
          />
        ))}
        <path
          d="M246 168q22 -4 20 20"
          className="fill-none stroke-foreground/80"
          strokeWidth={3}
          strokeLinecap="round"
        />
        <ellipse cx={180} cy={176} rx={80} ry={54} className={ink} strokeWidth={3} />
        <path
          d="M74 156C54 186 52 228 70 246C78 254 90 248 84 238"
          className="fill-none stroke-foreground/80"
          strokeWidth={16}
          strokeLinecap="round"
        />
        <path
          d="M74 156C54 186 52 228 70 246C78 254 90 248 84 238"
          className="fill-none stroke-card"
          strokeWidth={10}
          strokeLinecap="round"
        />
        <circle cx={100} cy={146} r={44} className={ink} strokeWidth={3} />
        <ellipse
          cx={126}
          cy={146}
          rx={24}
          ry={34}
          className="fill-primary/30 stroke-primary"
          strokeWidth={3}
        />
        <circle cx={86} cy={136} r={4.5} className="fill-foreground" />
        <path
          d="M76 122L94 128"
          className="stroke-foreground"
          strokeWidth={3}
          strokeLinecap="round"
        />
        <path
          d="M84 168q8 -6 16 0"
          className="fill-none stroke-foreground/80"
          strokeWidth={3}
          strokeLinecap="round"
        />
      </g>
      {[
        { x: 58, y: 104, d: 700 },
        { x: 132, y: 92, d: 1150 },
        { x: 70, y: 92, d: 1650 },
      ].map((drop) => (
        <path
          key={drop.d}
          d={`M${drop.x} ${drop.y}q-7 11 0 15q7 -4 0 -15Z`}
          className="wi-sweat fill-primary"
          style={v({ d: drop.d })}
        />
      ))}
    </Frame>
  );
}

/* ---------- dreaming: the moon rises, the bot sleeps ---------- */

function MoonZzz() {
  const id = useId().replace(/:/g, "");
  return (
    <Frame>
      <defs>
        <mask id={`moon-${id}`}>
          <rect x={0} y={0} width={W} height={H} fill="white" />
          <circle cx={282} cy={62} r={38} fill="black" />
        </mask>
      </defs>
      <g className="wi-rise" style={v({ from: "180px", d: 80 })}>
        <circle cx={262} cy={78} r={40} className="fill-primary" mask={`url(#moon-${id})`} />
      </g>
      {[
        { x: 40, y: 50, d: 500 },
        { x: 110, y: 26, d: 700 },
        { x: 196, y: 40, d: 900 },
        { x: 316, y: 150, d: 1100 },
        { x: 30, y: 140, d: 1300 },
      ].map((star) => (
        <g key={star.x} transform={`translate(${star.x} ${star.y})`}>
          <circle r={3} className="wi-pop wi-c fill-foreground/70" style={v({ d: star.d })} />
        </g>
      ))}
      <g transform="translate(132 206)">
        <g className="wi-breathe wi-c" style={v({ d: 300 })}>
          <path
            d={hexPath(62)}
            className="fill-foreground/10 stroke-foreground/60"
            strokeWidth={3}
          />
          <path
            d="M-30 -4q9 9 18 0M12 -4q9 9 18 0"
            className="fill-none stroke-foreground"
            strokeWidth={3.5}
            strokeLinecap="round"
          />
          <path
            d="M-8 22q8 5 16 0"
            className="fill-none stroke-foreground/60"
            strokeWidth={3}
            strokeLinecap="round"
          />
          <path d="M-46 -40L-6 -58L40 -44L-2 -88Z" className="fill-primary/80" />
          <circle cx={-2} cy={-90} r={7} className="fill-foreground/80" />
        </g>
      </g>
      {[
        { d: 400, size: 24 },
        { d: 1000, size: 30 },
        { d: 1600, size: 36 },
      ].map((z) => (
        <text
          key={z.d}
          x={190}
          y={150}
          className="wi-z fill-primary font-mono font-bold"
          style={{ ...v({ d: z.d }), fontSize: z.size }}
        >
          z
        </text>
      ))}
    </Frame>
  );
}

/* ---------- rhythm: the hands spin and stop on the busy hour ---------- */

function ClockSpin({ hour }: { hour: number }) {
  const cx = 170;
  const cy = 166;
  const hourTo = `${360 + (hour % 12) * 30}deg`;
  return (
    <Frame>
      <g
        className="wi-ring"
        style={{
          ...v({ d: 1950 }),
          transformBox: "view-box",
          transformOrigin: `${cx}px ${cy + 100}px`,
        }}
      >
        {[-1, 1].map((side) => (
          <g key={side}>
            <path
              d={`M${cx + side * 58} ${cy - 92}L${cx + side * 72} ${cy - 74}`}
              className="stroke-foreground/60"
              strokeWidth={5}
            />
            <circle cx={cx + side * 70} cy={cy - 104} r={22} className="fill-primary" />
          </g>
        ))}
        <circle
          cx={cx}
          cy={cy}
          r={104}
          className="fill-card stroke-foreground/60"
          strokeWidth={5}
        />
        {Array.from({ length: 12 }, (_, k) => k * 30).map((deg) => {
          const a = (deg * Math.PI) / 180;
          const long = deg % 90 === 0;
          return (
            <path
              key={deg}
              d={`M${cx + 88 * Math.sin(a)} ${cy - 88 * Math.cos(a)}L${cx + (long ? 72 : 80) * Math.sin(a)} ${cy - (long ? 72 : 80) * Math.cos(a)}`}
              className={long ? "stroke-foreground/70" : "stroke-foreground/35"}
              strokeWidth={long ? 5 : 3}
              strokeLinecap="round"
            />
          );
        })}
        <rect
          x={cx - 5}
          y={cy - 54}
          width={10}
          height={54}
          rx={5}
          className="wi-hand fill-foreground"
          style={v({ to: hourTo, d: 260 })}
        />
        <rect
          x={cx - 2.5}
          y={cy - 82}
          width={5}
          height={82}
          rx={2.5}
          className="wi-hand fill-primary"
          style={v({ to: "1440deg", d: 260 })}
        />
        <circle cx={cx} cy={cy} r={8} className="fill-primary" />
      </g>
    </Frame>
  );
}

/* ---------- year: the calendar loses every day, weekends too ---------- */

const DAYS = ["MON", "TUE", "WED", "THU", "FRI", "SAT", "SUN"];

function CalendarTear() {
  const sheet = (label: string, weekend: boolean) => (
    <>
      <rect
        x={103}
        y={96}
        width={134}
        height={132}
        rx={8}
        className="fill-card stroke-foreground/35"
        strokeWidth={2}
      />
      <text
        x={170}
        y={164}
        textAnchor="middle"
        dominantBaseline="central"
        className={cn(
          "font-mono text-[40px] font-bold",
          weekend ? "fill-primary" : "fill-foreground",
        )}
      >
        {label}
      </text>
      {weekend ? (
        <path
          d="M120 168L220 156"
          className="stroke-primary"
          strokeWidth={5}
          strokeLinecap="round"
        />
      ) : null}
    </>
  );
  return (
    <Frame>
      <rect
        x={92}
        y={66}
        width={156}
        height={172}
        rx={14}
        className="fill-foreground/10 stroke-foreground/40"
        strokeWidth={2.5}
      />
      {sheet("MON", false)}
      {[...DAYS].reverse().map((day, rev) => {
        const k = DAYS.length - 1 - rev;
        const side = k % 2 === 0 ? 1 : -1;
        return (
          <g
            key={day}
            className="wi-tear"
            style={v({
              d: 260 + k * 250,
              x: `${side * (70 + rand(k) * 60)}px`,
              r: `${side * (25 + rand(k + 3) * 35)}deg`,
            })}
          >
            {sheet(day, k >= 5)}
          </g>
        );
      })}
      <rect x={92} y={66} width={156} height={30} rx={14} className="fill-primary" />
      <rect x={92} y={82} width={156} height={14} className="fill-primary" />
      {[130, 210].map((x) => (
        <rect
          key={x}
          x={x - 5}
          y={54}
          width={10}
          height={26}
          rx={5}
          className="fill-foreground/80"
        />
      ))}
    </Frame>
  );
}

/* ---------- night: the human sleeps, the bot does not ---------- */

function NightShift() {
  return (
    <Frame>
      <g className="wi-fade" style={v({ d: 100 })}>
        <circle cx={40} cy={40} r={18} className="fill-primary/80" />
        <circle cx={50} cy={34} r={16} className="fill-card" />
      </g>
      <rect x={14} y={206} width={146} height={22} rx={6} className="fill-foreground/20" />
      <rect x={14} y={166} width={12} height={74} rx={4} className="fill-foreground/35" />
      <path d="M60 206q40 -26 100 0Z" className="fill-foreground/30" />
      <circle cx={46} cy={194} r={15} className="fill-foreground/55" />
      {[300, 950, 1600].map((d, i) => (
        <text
          key={d}
          x={62}
          y={172}
          className="wi-z fill-foreground/60 font-mono font-bold"
          style={{ ...v({ d }), fontSize: 18 + i * 4 }}
        >
          z
        </text>
      ))}
      {[0, 1, 2, 3, 4, 5].map((k) => (
        <g key={k} transform={`translate(${246 + (k % 3) * 6} 196)`}>
          <rect
            width={14}
            height={10}
            rx={2}
            className="wi-task fill-primary"
            style={v({ d: 500 + k * 260, x: `${40 + rand(k) * 70}px` })}
          />
        </g>
      ))}
      <g transform="translate(252 150)">
        <g className="wi-pop wi-c" style={v({ d: 200 })}>
          <path d={hexPath(48)} className="fill-card" />
          <path d={hexPath(48)} className="fill-primary/15 stroke-primary" strokeWidth={3} />
          <g className="wi-blink wi-c" style={v({ d: 900 })}>
            <circle cx={-15} cy={-6} r={7} className="fill-primary" />
            <circle cx={15} cy={-6} r={7} className="fill-primary" />
          </g>
          <path
            d="M-10 16q10 7 20 0"
            className="fill-none stroke-primary"
            strokeWidth={3}
            strokeLinecap="round"
          />
        </g>
      </g>
      <rect x={210} y={238} width={88} height={8} rx={4} className="fill-foreground/50" />
      <rect x={218} y={198} width={72} height={42} rx={4} className="fill-foreground/20" />
      <rect x={224} y={204} width={60} height={30} rx={2} className="wi-flicker fill-primary/80" />
    </Frame>
  );
}

/* ---------- awards: a drum roll, then the envelope ---------- */

function Envelope() {
  return (
    <Frame>
      <g className="wi-roll-out" style={v({ d: 1500 })}>
        {[0, 1, 2, 3, 4, 5].map((k) => (
          <g key={k} transform={`translate(${100 + k * 28} 276)`}>
            <circle r={7} className="wi-roll fill-foreground/60" style={v({ d: k * 40 })} />
          </g>
        ))}
      </g>
      <rect x={80} y={118} width={180} height={116} rx={10} className="fill-foreground/15" />
      <g className="wi-flap" style={v({ d: 1250 })}>
        <path
          d="M80 120L170 184L260 120Z"
          className="fill-foreground/25 stroke-foreground/40"
          strokeWidth={2}
          strokeLinejoin="round"
        />
      </g>
      <g className="wi-fade" style={v({ d: 1500 })}>
        <g className="wi-lift" style={v({ to: "-96px", d: 1560 })}>
          <rect x={98} y={132} width={144} height={92} rx={6} className="fill-foreground" />
          <path
            d="M170 150l7 14 15 2 -11 11 3 15 -14 -7 -14 7 3 -15 -11 -11 15 -2z"
            className="fill-primary"
          />
        </g>
      </g>
      <path
        d="M80 150L170 200L260 150V224Q260 234 250 234H90Q80 234 80 224Z"
        className="fill-card"
      />
      <path
        d="M80 150L170 200L260 150V224Q260 234 250 234H90Q80 234 80 224Z"
        className="fill-foreground/15 stroke-foreground/40"
        strokeWidth={2}
        strokeLinejoin="round"
      />
      <g className="wi-roll-out" style={v({ d: 1250 })}>
        <circle cx={170} cy={184} r={13} className="fill-primary" />
      </g>
    </Frame>
  );
}

/* ---------- type: four split-flap tiles ---------- */

const FLAP_H = 96;

function SplitFlap({ code }: { code: string }) {
  const letters = [...code.slice(0, 4)];
  return (
    <div className="flex gap-2">
      {letters.map((final, i) => {
        const reel = Array.from({ length: 9 + i * 2 }, (_, k) =>
          String.fromCharCode(65 + Math.floor(rand(i * 17 + k) * 26)),
        );
        reel.push(final);
        return (
          <div
            key={i}
            className="relative overflow-hidden rounded-xl border-2 border-foreground/20 bg-foreground/10"
            style={{ width: 62, height: FLAP_H }}
          >
            <div
              className="wi-flaps"
              style={v({
                to: `${-(reel.length - 1) * FLAP_H}px`,
                n: String(reel.length - 1),
                t: 1000 + i * 300,
                d: 360,
              })}
            >
              {reel.map((glyph, k) => (
                <div
                  key={k}
                  className={cn(
                    "flex items-center justify-center font-mono text-[60px] font-bold leading-none",
                    k === reel.length - 1 ? "text-primary" : "text-foreground",
                  )}
                  style={{ height: FLAP_H }}
                >
                  {glyph}
                </div>
              ))}
            </div>
            <div className="pointer-events-none absolute inset-x-0 top-1/2 h-[3px] -translate-y-1/2 bg-background/90" />
          </div>
        );
      })}
    </div>
  );
}

/* ---------- person numbers: "typing..." and a badge that will not stop ---------- */

function Typing() {
  const id = useId().replace(/:/g, "");
  const counts = ["1", "2", "3", "5", "8", "13", "21", "42", "99+"];
  return (
    <Frame>
      <defs>
        <clipPath id={`badge-${id}`}>
          <circle cx={268} cy={92} r={26} />
        </clipPath>
      </defs>
      <g className="wi-grow" style={v({ d: 140, o: "0% 100%" })}>
        <rect
          x={36}
          y={92}
          width={248}
          height={118}
          rx={44}
          className="fill-foreground/10 stroke-foreground/40"
          strokeWidth={2.5}
        />
        <path
          d="M66 206L46 246L104 210"
          className="fill-card stroke-foreground/40"
          strokeWidth={2.5}
        />
        <rect x={60} y={204} width={60} height={6} className="fill-card" />
      </g>
      {[0, 1, 2].map((k) => (
        <g key={k} transform={`translate(${120 + k * 40} 152)`}>
          <circle r={11} className="wi-typing fill-foreground" style={v({ d: 600 + k * 150 })} />
        </g>
      ))}
      <g className="wi-pop wi-c" style={v({ d: 900 })}>
        <circle cx={268} cy={92} r={28} className="fill-primary" />
      </g>
      <g clipPath={`url(#badge-${id})`}>
        <g
          className="wi-flaps"
          style={v({
            to: `${-(counts.length - 1) * 40}px`,
            n: String(counts.length - 1),
            t: 1300,
            d: 1000,
          })}
        >
          {counts.map((count, k) => (
            <text
              key={count}
              x={268}
              y={92 + k * 40}
              textAnchor="middle"
              dominantBaseline="central"
              className="fill-primary-foreground font-mono font-bold"
              style={{ fontSize: count.length > 2 ? 17 : 22 }}
            >
              {count}
            </text>
          ))}
        </g>
      </g>
    </Frame>
  );
}

/* ---------- person extras: a magnifier finds things ---------- */

/** Where the lens center is at `p` (0 to 1) of its walk, matching `wi-lens`. */
function lensAt(p: number): [number, number] {
  const keys: [number, number, number][] = [
    [0.1, 0, 0],
    [0.4, 120, 70],
    [0.7, 200, -10],
    [1, 250, 60],
  ];
  if (p <= keys[0][0]) return [keys[0][1], keys[0][2]];
  for (let k = 1; k < keys.length; k++) {
    const [p0, x0, y0] = keys[k - 1];
    const [p1, x1, y1] = keys[k];
    if (p <= p1) {
      const t = (p - p0) / (p1 - p0);
      const e = t * t * (3 - 2 * t);
      return [x0 + (x1 - x0) * e, y0 + (y1 - y0) * e];
    }
  }
  return [keys[3][1], keys[3][2]];
}

const LENS_X = 60;
const LENS_Y = 110;
const LENS_START = 200;
const LENS_MS = 2200;

function Magnifier() {
  const dots = Array.from({ length: 30 }, (_, k) => ({
    k,
    x: 24 + rand(k + 100) * 292,
    y: 46 + rand(k + 200) * 220,
  }));
  return (
    <Frame>
      {dots.map((dot) => {
        let lit: number | null = null;
        for (let p = 0.1; p <= 1; p += 0.01) {
          const [lx, ly] = lensAt(p);
          if (Math.hypot(LENS_X + lx - dot.x, LENS_Y + ly - dot.y) < 40) {
            lit = LENS_START + p * LENS_MS;
            break;
          }
        }
        return (
          <g key={dot.k} transform={`translate(${dot.x.toFixed(1)} ${dot.y.toFixed(1)})`}>
            <circle r={5} className="fill-foreground/25" />
            {lit !== null ? (
              <circle
                r={7}
                className="wi-light wi-c fill-primary"
                style={v({ d: Math.round(lit) })}
              />
            ) : null}
          </g>
        );
      })}
      <g transform={`translate(${LENS_X} ${LENS_Y})`}>
        <g className="wi-lens" style={v({ d: LENS_START })}>
          <path
            d="M30 30L64 64"
            className="stroke-foreground"
            strokeWidth={14}
            strokeLinecap="round"
          />
          <circle r={44} className="fill-primary/10 stroke-foreground" strokeWidth={6} />
          <path
            d="M-26 -12a28 28 0 0 1 14 -16"
            className="fill-none stroke-foreground/60"
            strokeWidth={4}
            strokeLinecap="round"
          />
        </g>
      </g>
    </Frame>
  );
}

/* ---------- person awards: medals drop on the shelf ---------- */

function Medals() {
  const id = useId().replace(/:/g, "");
  const medals = [
    { x: 84, r: 30, d: 200 },
    { x: 170, r: 38, d: 560 },
    { x: 256, r: 30, d: 920 },
  ];
  return (
    <Frame>
      <defs>
        <clipPath id={`medals-${id}`}>
          {medals.map((m) => (
            <circle key={m.x} cx={m.x} cy={232 - m.r - 4} r={m.r} />
          ))}
        </clipPath>
      </defs>
      <rect x={24} y={232} width={292} height={8} rx={4} className="fill-foreground/45" />
      <path d="M52 240V264M288 240V264" className="stroke-foreground/30" strokeWidth={6} />
      {medals.map((m) => {
        const cy = 232 - m.r - 4;
        return (
          <g key={m.x} className="wi-drop" style={v({ h: "-340px", d: m.d, bounce: "-20px" })}>
            <path
              d={`M${m.x - 16} ${cy - m.r - 70}L${m.x - 4} ${cy - m.r + 6}L${m.x + 6} ${cy - m.r + 6}L${m.x - 2} ${cy - m.r - 70}Z`}
              className="fill-foreground/35"
            />
            <path
              d={`M${m.x + 16} ${cy - m.r - 70}L${m.x + 4} ${cy - m.r + 6}L${m.x - 6} ${cy - m.r + 6}L${m.x + 2} ${cy - m.r - 70}Z`}
              className="fill-primary/60"
            />
            <circle cx={m.x} cy={cy} r={m.r} className="fill-primary" />
            <path
              d={hexPath(m.r * 0.55)}
              transform={`translate(${m.x} ${cy})`}
              className="fill-primary-foreground/25"
            />
          </g>
        );
      })}
      <g clipPath={`url(#medals-${id})`}>
        <rect
          x={20}
          y={120}
          width={26}
          height={140}
          className="wi-glint fill-foreground/80"
          style={v({ d: 1850 })}
        />
      </g>
    </Frame>
  );
}

/* ---------- persona: the typewriter cannot pick one word ---------- */

interface TypedWord {
  word: string;
  /** When each letter appears. */
  ins: number[];
  /** When each letter goes, or null when it stays. */
  outs: (number | null)[];
}

/** The typing plan: type, wait, delete, next word. The last word stays. */
export function typePlan(
  words: string[],
  start = 180,
  typeMs = 70,
  deleteMs = 38,
  holdMs = 360,
): { words: TypedWord[]; carets: { at: number; until: number | null; col: number }[] } {
  let t = start;
  const out: TypedWord[] = [];
  const carets: { at: number; until: number | null; col: number }[] = [
    { at: 0, until: start, col: 0 },
  ];
  words.forEach((word, w) => {
    const ins: number[] = [];
    for (let i = 0; i < word.length; i++) {
      ins.push(t);
      carets.push({ at: t, until: t + typeMs, col: i + 1 });
      t += typeMs;
    }
    const last = w === words.length - 1;
    const outs: (number | null)[] = word.split("").map(() => null);
    if (!last) {
      carets[carets.length - 1].until = t + holdMs;
      t += holdMs;
      for (let i = word.length - 1; i >= 0; i--) {
        outs[i] = t;
        carets.push({ at: t, until: t + deleteMs, col: i });
        t += deleteMs;
      }
      carets[carets.length - 1].until = t + 120;
      t += 120;
    } else {
      carets[carets.length - 1].until = null;
    }
    out.push({ word, ins, outs });
  });
  return { words: out, carets };
}

function Typewriter() {
  const plan = typePlan(["Chaotic", "Legend", "Hmm..."]);
  return (
    <div
      className="relative font-mono text-[54px] font-bold leading-none"
      style={{ width: "8ch", height: 64 }}
    >
      {plan.words.map((typed, w) => (
        <div
          key={typed.word}
          className={cn("absolute top-0 left-0 flex", w === 1 ? "text-primary" : "text-foreground")}
        >
          {typed.word.split("").map((letter, i) => (
            <span
              key={i}
              className="wi-span"
              style={v({ in: typed.ins[i], out: typed.outs[i] ?? "99s" })}
            >
              {letter}
            </span>
          ))}
        </div>
      ))}
      <div className="wi-caret absolute inset-0">
        {plan.carets.map((caret) => (
          <span
            key={`${caret.at}:${caret.col}`}
            className="wi-span absolute top-[2px] h-[54px] w-[5px] bg-primary"
            style={{
              ...v({ in: caret.at, out: caret.until ?? "99s" }),
              left: `${caret.col}ch`,
            }}
          />
        ))}
      </div>
      <div className="absolute -bottom-6 left-0 h-[3px] w-full rounded-full bg-foreground/20" />
    </div>
  );
}

/** The gag for one setup. `text` carries what the gag shows: digits, letters, the hour. */
export function IntroGag({ gag, text }: { gag: GagId; text?: string }) {
  switch (gag) {
    case "hive-split":
      return <HiveSplit />;
    case "receipt":
      return <Receipt />;
    case "seesaw":
      return <Seesaw />;
    case "heart-hop":
      return <HeartHop />;
    case "slot-digits":
      return <SlotDigits text={text ?? "000"} />;
    case "conveyor":
      return <Conveyor />;
    case "gauge":
      return <Gauge />;
    case "party-of-one":
      return <PartyOfOne />;
    case "speech":
      return <Speech />;
    case "elephant":
      return <Elephant />;
    case "moon-zzz":
      return <MoonZzz />;
    case "clock-spin":
      return <ClockSpin hour={Number(text ?? 12)} />;
    case "calendar-tear":
      return <CalendarTear />;
    case "night-shift":
      return <NightShift />;
    case "envelope":
      return <Envelope />;
    case "split-flap":
      return <SplitFlap code={text ?? "????"} />;
    case "typing":
      return <Typing />;
    case "magnifier":
      return <Magnifier />;
    case "medals":
      return <Medals />;
    case "typewriter":
      return <Typewriter />;
  }
}
