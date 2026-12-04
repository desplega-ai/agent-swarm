import { motion, useReducedMotion } from "motion/react";
import type { CSSProperties, ReactNode } from "react";
import { SNAPPY, SWIFT } from "../parts";
import type { PersonaId, PersonWrapped } from "../types";
import { SvgPop, SvgWipe, useEnter } from "./slide-parts";

/*
 * One drawing per persona, two-tone on the amber slide: ink is
 * `primary-foreground`, the paper is the amber stage. All drawings share a
 * 364 x 200 box. Motion is transform and opacity only.
 */

const W = 364;
const H = 200;
const s = (ms: number) => ms / 1000;

/** A stable pseudo-random number in [0, 1) for index `i`. */
function rand(i: number): number {
  const x = Math.sin(i * 12.9898 + 78.233) * 43758.5453;
  return x - Math.floor(x);
}

function Frame({ label, children }: { label: string; children: ReactNode }) {
  return (
    <svg
      viewBox={`0 0 ${W} ${H}`}
      className="block h-full max-h-[220px] w-full overflow-visible"
      role="img"
      aria-label={label}
    >
      {children}
    </svg>
  );
}

/** Rises from below its final place. */
function Rise({ delay, by = 40, children }: { delay: number; by?: number; children: ReactNode }) {
  const enter = useEnter();
  return (
    <motion.g
      initial={enter({ opacity: 0, y: by })}
      animate={{ opacity: 1, y: 0 }}
      transition={{
        opacity: { duration: 0.4, delay: s(delay), ease: SNAPPY },
        y: { duration: 1.1, delay: s(delay), ease: SWIFT },
      }}
    >
      {children}
    </motion.g>
  );
}

/** A rect that grows up from its bottom edge. */
function GrowRect({
  x,
  y,
  width,
  height,
  rx = 0,
  delay,
  duration = 0.8,
  className,
}: {
  x: number;
  y: number;
  width: number;
  height: number;
  rx?: number;
  delay: number;
  duration?: number;
  className: string;
}) {
  const enter = useEnter();
  return (
    <motion.rect
      x={x}
      y={y}
      width={width}
      height={height}
      rx={rx}
      className={className}
      initial={enter({ scaleY: 0 })}
      animate={{ scaleY: 1, opacity: 1 }}
      transition={{ duration, delay: s(delay), ease: SWIFT }}
      style={{ transformBox: "fill-box", originY: 1 }}
    />
  );
}

/** A four-point star at the origin. */
function starPath(r: number): string {
  const k = r * 0.28;
  return `M0 ${-r}L${k} ${-k}L${r} 0L${k} ${k}L0 ${r}L${-k} ${k}L${-r} 0L${-k} ${-k}Z`;
}

// Night owl: a city asleep, a moon, stars, and a few windows still lit.
const BUILDINGS: Array<[number, number, number]> = [
  [0, 42, 74],
  [46, 30, 104],
  [80, 52, 62],
  [136, 36, 124],
  [176, 48, 84],
  [228, 30, 98],
  [262, 46, 66],
  [312, 52, 88],
];

function NightOwl() {
  const stars = Array.from({ length: 15 }, (_, i) => ({
    x: 12 + rand(i) * 250,
    y: 8 + rand(i + 40) * 64,
    r: 2.5 + rand(i + 80) * 4,
  }));
  const windows: Array<{ x: number; y: number; d: number }> = [];
  BUILDINGS.forEach(([x, w, h], b) => {
    for (let wy = H - h + 12; wy < H - 8; wy += 14) {
      for (let wx = x + 8; wx < x + w - 8; wx += 11) {
        const i = b * 97 + wx * 3 + wy;
        if (rand(i) > 0.72) windows.push({ x: wx, y: wy, d: 1300 + rand(i + 5) * 1200 });
      }
    }
  });
  return (
    <Frame label="A moon over a sleeping city, with a few windows still lit.">
      <Rise delay={300} by={50}>
        <circle cx={306} cy={40} r={30} className="fill-primary-foreground" />
        <circle cx={320} cy={30} r={27} className="fill-primary" />
      </Rise>
      {stars.map((star, i) => (
        <g key={i} transform={`translate(${star.x.toFixed(1)} ${star.y.toFixed(1)})`}>
          <SvgPop delay={500 + i * 70}>
            <path
              d={starPath(star.r)}
              className="wrapped-twinkle fill-primary-foreground"
              style={{ "--d": `${1500 + i * 130}ms` } as CSSProperties}
            />
          </SvgPop>
        </g>
      ))}
      {BUILDINGS.map(([x, w, h], i) => (
        <GrowRect
          key={x}
          x={x}
          y={H - h}
          width={w}
          height={h}
          rx={2}
          delay={250 + i * 70}
          className="fill-primary-foreground"
        />
      ))}
      {windows.map((win) => (
        <motion.rect
          key={`${win.x}-${win.y}`}
          x={win.x}
          y={win.y}
          width={5}
          height={7}
          rx={1}
          className="fill-primary"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ duration: 0.25, delay: s(win.d), ease: SNAPPY }}
        />
      ))}
    </Frame>
  );
}

// Early bird: the sun comes up over the fields, birds fly in.
function EarlyBird() {
  const horizon = 140;
  const enter = useEnter();
  return (
    <Frame label="The sun rises over the horizon while birds fly in.">
      <defs>
        <clipPath id="wrapped-early-sky">
          <rect x={0} y={-40} width={W} height={horizon + 40} />
        </clipPath>
      </defs>
      <g clipPath="url(#wrapped-early-sky)">
        <Rise delay={250} by={90}>
          <circle cx={182} cy={horizon} r={52} className="fill-primary-foreground" />
          {Array.from({ length: 9 }, (_, i) => {
            const a = Math.PI + ((i + 1) / 10) * Math.PI;
            const x1 = 182 + Math.cos(a) * 66;
            const y1 = horizon + Math.sin(a) * 66;
            const x2 = 182 + Math.cos(a) * 88;
            const y2 = horizon + Math.sin(a) * 88;
            return (
              <SvgPop key={i} delay={1150 + i * 60}>
                <line
                  x1={x1}
                  y1={y1}
                  x2={x2}
                  y2={y2}
                  strokeWidth={6}
                  strokeLinecap="round"
                  className="stroke-primary-foreground"
                />
              </SvgPop>
            );
          })}
        </Rise>
      </g>
      <rect x={0} y={horizon} width={W} height={4} rx={2} className="fill-primary-foreground" />
      {[
        { y: 158, w: 300, c: "fill-primary-foreground/45" },
        { y: 174, w: 220, c: "fill-primary-foreground/30" },
        { y: 188, w: 130, c: "fill-primary-foreground/20" },
      ].map((row, i) => (
        <motion.rect
          key={row.y}
          x={182 - row.w / 2}
          y={row.y}
          width={row.w}
          height={4}
          rx={2}
          className={row.c}
          initial={enter({ scaleX: 0 })}
          animate={{ scaleX: 1, opacity: 1 }}
          transition={{ duration: 0.9, delay: s(400 + i * 120), ease: SWIFT }}
          style={{ transformBox: "fill-box", originX: 0.5 }}
        />
      ))}
      {[
        { x: 52, y: 54, k: 1 },
        { x: 84, y: 34, k: 0.8 },
        { x: 92, y: 70, k: 0.65 },
        { x: 300, y: 64, k: 0.7 },
      ].map((bird, i) => (
        <g key={bird.x} transform={`translate(${bird.x} ${bird.y}) scale(${bird.k})`}>
          <motion.path
            d="M-12 -4Q-6 -9 0 0Q6 -9 12 -4"
            fill="none"
            strokeWidth={3}
            strokeLinecap="round"
            strokeLinejoin="round"
            className="stroke-primary-foreground"
            initial={enter({ opacity: 0, x: -50, y: 16 })}
            animate={{ opacity: 1, x: 0, y: 0 }}
            transition={{ duration: 1.2, delay: s(900 + i * 160), ease: SWIFT }}
          />
        </g>
      ))}
    </Frame>
  );
}

// Weekend warrior: five quiet weekdays, two tall weekend days.
const WEEKDAY_H = [42, 58, 36, 50, 64];
const WEEKEND_H = [158, 136];

function WeekendWarrior() {
  const days = ["M", "T", "W", "T", "F", "S", "S"];
  const colW = 36;
  const gap = (W - 28 - colW * 7) / 6;
  const base = 176;
  return (
    <Frame label="Five short weekday bars and two tall weekend bars.">
      {days.map((day, i) => {
        const weekend = i >= 5;
        const x = 14 + i * (colW + gap);
        const h = (weekend ? WEEKEND_H[i - 5] : WEEKDAY_H[i]) ?? 40;
        return (
          <g key={`${day}-${i}`}>
            <GrowRect
              x={x}
              y={base - h}
              width={colW}
              height={h}
              rx={7}
              delay={weekend ? 950 + (i - 5) * 160 : 300 + i * 70}
              duration={weekend ? 1 : 0.6}
              className={weekend ? "fill-primary-foreground" : "fill-primary-foreground/25"}
            />
            <text
              x={x + colW / 2}
              y={196}
              textAnchor="middle"
              className={
                weekend
                  ? "fill-primary-foreground font-mono text-[12px] font-bold"
                  : "fill-primary-foreground/60 font-mono text-[12px]"
              }
            >
              {day}
            </text>
          </g>
        );
      })}
    </Frame>
  );
}

// Marathoner: a long road of days, every one of them lit, to a flag.
function Marathoner() {
  const rows = [36, 100, 164];
  const x0 = 44;
  const x1 = 314;
  const perRow = 20;
  const dots: Array<{ x: number; y: number }> = [];
  rows.forEach((y, r) => {
    for (let i = 0; i < perRow; i++) {
      const t = i / (perRow - 1);
      dots.push({ x: r % 2 === 0 ? x0 + t * (x1 - x0) : x1 - t * (x1 - x0), y });
    }
  });
  const track = `M${x0} ${rows[0]}H${x1}A32 32 0 0 1 ${x1} ${rows[1]}H${x0}A32 32 0 0 0 ${x0} ${rows[2]}H${x1}`;
  const end = dots[dots.length - 1] ?? { x: x1, y: rows[2] ?? 164 };
  const enter = useEnter();
  return (
    <Frame label="A long winding road of days, every day lit, ending at a flag.">
      <motion.path
        d={track}
        fill="none"
        strokeWidth={18}
        strokeLinecap="round"
        className="stroke-primary-foreground/15"
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        transition={{ duration: 0.5, delay: s(200), ease: SNAPPY }}
      />
      {dots.map((dot, i) => (
        <motion.circle
          key={i}
          cx={dot.x}
          cy={dot.y}
          r={4.5}
          className="fill-primary-foreground"
          initial={enter({ opacity: 0, scale: 0 })}
          animate={{ opacity: 1, scale: 1 }}
          transition={{ duration: 0.3, delay: s(400 + i * 30), ease: SWIFT }}
          style={{ transformBox: "fill-box", originX: 0.5, originY: 0.5 }}
        />
      ))}
      <g transform={`translate(${end.x + 14} ${end.y})`}>
        <SvgPop delay={400 + dots.length * 30 + 100}>
          <rect
            x={-1.5}
            y={-34}
            width={3}
            height={36}
            rx={1.5}
            className="fill-primary-foreground"
          />
          <path d="M1.5 -34L24 -26L1.5 -18Z" className="fill-primary-foreground" />
        </SvgPop>
      </g>
    </Frame>
  );
}

// Sprinter: a quiet line of days, and one day that shoots up.
function Sprinter() {
  const n = 32;
  const step = (W - 8) / n;
  const spike = 22;
  const base = 192;
  const enter = useEnter();
  const spikeX = 4 + spike * step;
  return (
    <Frame label="A row of short bars with one bar that shoots far above the rest.">
      {Array.from({ length: n }, (_, i) => {
        const h = i === spike ? 176 : 8 + rand(i) * 24;
        return (
          <GrowRect
            key={i}
            x={4 + i * step}
            y={base - h}
            width={step - 4}
            height={h}
            rx={2.5}
            delay={i === spike ? 1050 : 250 + i * 22}
            duration={i === spike ? 0.75 : 0.5}
            className={i === spike ? "fill-primary-foreground" : "fill-primary-foreground/25"}
          />
        );
      })}
      {[0, 1, 2].map((k) => (
        <motion.rect
          key={k}
          x={spikeX - 64 + k * 10}
          y={26 + k * 14}
          width={48 - k * 10}
          height={4}
          rx={2}
          className="fill-primary-foreground/55"
          initial={enter({ opacity: 0, scaleX: 0 })}
          animate={{ opacity: 1, scaleX: 1 }}
          transition={{ duration: 0.5, delay: s(1600 + k * 80), ease: SWIFT }}
          style={{ transformBox: "fill-box", originX: 1 }}
        />
      ))}
    </Frame>
  );
}

// PR machine: a main line with branch after branch merging back in.
function PrMachine() {
  const main = 168;
  const lanes = [104, 44];
  const branches = Array.from({ length: 5 }, (_, k) => ({
    x: 6 + k * 64,
    lane: lanes[k % 2] ?? 104,
  }));
  const branchPath = (x: number, y: number) =>
    `M${x} ${main}L${x + 22} ${y}H${x + 70}L${x + 92} ${main}`;
  const at = (x: number) => 350 + (x / W) * 1500;
  return (
    <Frame label="A main line with branches that split off and merge back in.">
      <SvgWipe width={W} height={H} delay={300} duration={1.6}>
        <rect
          x={0}
          y={main - 2.5}
          width={W}
          height={5}
          rx={2.5}
          className="fill-primary-foreground"
        />
        {branches.map((b) => (
          <path
            key={b.x}
            d={branchPath(b.x, b.lane)}
            fill="none"
            strokeWidth={3.5}
            strokeLinecap="round"
            strokeLinejoin="round"
            className="stroke-primary-foreground/55"
          />
        ))}
      </SvgWipe>
      {branches.map((b) => (
        <g key={b.x}>
          {[b.x + 34, b.x + 58].map((cx) => (
            <g key={cx} transform={`translate(${cx} ${b.lane})`}>
              <SvgPop delay={at(cx)}>
                <circle r={6} className="fill-primary-foreground" />
              </SvgPop>
            </g>
          ))}
          <g transform={`translate(${b.x + 92} ${main})`}>
            <SvgPop delay={at(b.x + 92) + 120}>
              <circle r={11} className="fill-primary-foreground" />
              <path
                d="M-4.5 0L-1.2 3.4L4.5 -3.4"
                fill="none"
                strokeWidth={2.6}
                strokeLinecap="round"
                strokeLinejoin="round"
                className="stroke-primary"
              />
            </SvgPop>
          </g>
        </g>
      ))}
    </Frame>
  );
}

// Slack whisperer: a thread of bubbles and the swarm typing back.
function SlackWhisperer() {
  const bubbles = [
    { x: 150, y: 4, w: 210, mine: true },
    { x: 4, y: 56, w: 190, mine: false },
    { x: 120, y: 108, w: 240, mine: true },
  ];
  const enter = useEnter();
  const reduced = useReducedMotion();
  return (
    <Frame label="A chat thread: messages and a reply being typed.">
      {bubbles.map((b, i) => (
        <motion.g
          key={b.y}
          initial={enter({ opacity: 0, y: 18, scale: 0.92 })}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          transition={{ duration: 0.55, delay: s(300 + i * 380), ease: SWIFT }}
          style={{ transformBox: "fill-box", originX: b.mine ? 1 : 0, originY: 1 }}
        >
          <rect
            x={b.x}
            y={b.y}
            width={b.w}
            height={44}
            rx={16}
            className={b.mine ? "fill-primary-foreground" : "fill-primary-foreground/15"}
          />
          <rect
            x={b.x + 16}
            y={b.y + 13}
            width={b.w * 0.62}
            height={6}
            rx={3}
            className={b.mine ? "fill-primary/80" : "fill-primary-foreground/45"}
          />
          <rect
            x={b.x + 16}
            y={b.y + 25}
            width={b.w * 0.36}
            height={6}
            rx={3}
            className={b.mine ? "fill-primary/80" : "fill-primary-foreground/45"}
          />
        </motion.g>
      ))}
      <motion.g
        initial={enter({ opacity: 0, y: 18 })}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.5, delay: s(1450), ease: SWIFT }}
      >
        <rect x={4} y={160} width={78} height={38} rx={16} className="fill-primary-foreground/15" />
        {[0, 1, 2].map((k) => (
          <motion.circle
            key={k}
            cx={26 + k * 17}
            cy={179}
            r={5}
            className="fill-primary-foreground"
            animate={reduced ? undefined : { y: [0, -5, 0] }}
            transition={{
              duration: 0.6,
              delay: s(1800 + k * 140),
              repeat: 4,
              repeatDelay: 0.3,
              ease: "easeInOut",
            }}
          />
        ))}
      </motion.g>
    </Frame>
  );
}

// Delegator: one ask branches into a tree of tasks.
function Delegator({ fanOut }: { fanOut: number | null }) {
  const leavesPer = fanOut != null && fanOut >= 3 ? 3 : 2;
  const root = { x: 16, y: 100 };
  const l1 = [36, 100, 164].map((y) => ({ x: 122, y }));
  const l2 = l1.flatMap((p) => [-24, 0, 24].map((dy) => ({ x: 232, y: p.y + dy, parent: p })));
  const l3 = l2.flatMap((p) =>
    Array.from({ length: leavesPer }, (_, k) => ({
      x: 340,
      y: p.y + (k - (leavesPer - 1) / 2) * (leavesPer === 3 ? 7 : 9),
      parent: p,
    })),
  );
  const curve = (a: { x: number; y: number }, b: { x: number; y: number }) => {
    const mx = (a.x + b.x) / 2;
    return `M${a.x} ${a.y}C${mx} ${a.y} ${mx} ${b.y} ${b.x} ${b.y}`;
  };
  const at = (x: number) => 350 + (x / W) * 1400;
  return (
    <Frame label="One node branching into a tree of many tasks.">
      <SvgWipe width={W} height={H} delay={300} duration={1.5}>
        {l1.map((p) => (
          <path
            key={`a${p.y}`}
            d={curve(root, p)}
            fill="none"
            strokeWidth={2.5}
            className="stroke-primary-foreground/70"
          />
        ))}
        {l2.map((p) => (
          <path
            key={`b${p.y}`}
            d={curve(p.parent, p)}
            fill="none"
            strokeWidth={1.75}
            className="stroke-primary-foreground/55"
          />
        ))}
        {l3.map((p) => (
          <path
            key={`c${p.y}`}
            d={curve(p.parent, p)}
            fill="none"
            strokeWidth={1.25}
            className="stroke-primary-foreground/45"
          />
        ))}
      </SvgWipe>
      <circle cx={root.x} cy={root.y} r={10} className="fill-primary-foreground" />
      <circle
        cx={root.x}
        cy={root.y}
        r={15}
        fill="none"
        strokeWidth={1.5}
        className="stroke-primary-foreground/40"
      />
      {l1.map((p) => (
        <g key={`n1${p.y}`} transform={`translate(${p.x} ${p.y})`}>
          <SvgPop delay={at(p.x)}>
            <circle r={7} className="fill-primary-foreground" />
          </SvgPop>
        </g>
      ))}
      {l2.map((p) => (
        <g key={`n2${p.y}`} transform={`translate(${p.x} ${p.y})`}>
          <SvgPop delay={at(p.x)}>
            <circle r={4.5} className="fill-primary-foreground" />
          </SvgPop>
        </g>
      ))}
      {l3.map((p, i) => (
        <g key={`n3${p.y}`} transform={`translate(${p.x} ${p.y})`}>
          <SvgPop delay={at(p.x) + i * 12}>
            <rect x={-3} y={-3} width={6} height={6} rx={1.5} className="fill-primary-foreground" />
          </SvgPop>
        </g>
      ))}
    </Frame>
  );
}

// Conductor: one center that keeps many agents in time.
function Conductor() {
  const c = { x: 182, y: 100 };
  const ring = (n: number, rx: number, ry: number, turn: number) =>
    Array.from({ length: n }, (_, i) => {
      const a = (i / n) * Math.PI * 2 + turn;
      return { x: c.x + Math.cos(a) * rx, y: c.y + Math.sin(a) * ry, a };
    });
  const inner = ring(7, 72, 50, -Math.PI / 2);
  const outer = ring(14, 160, 90, -Math.PI / 2 + Math.PI / 14);
  const sweep = (a: number) => {
    const t = (((a + Math.PI / 2) % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
    return t / (Math.PI * 2);
  };
  return (
    <Frame label="A center node keeping a wide ring of many nodes in time.">
      <motion.g
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        transition={{ duration: 0.8, delay: s(500), ease: SNAPPY }}
      >
        {inner.map((p) => (
          <line
            key={`i${p.a}`}
            x1={c.x}
            y1={c.y}
            x2={p.x}
            y2={p.y}
            strokeWidth={2}
            className="stroke-primary-foreground/45"
          />
        ))}
        {outer.map((p, i) => {
          const q = inner[Math.floor(i / 2)] ?? inner[0];
          return q ? (
            <line
              key={`o${p.a}`}
              x1={q.x}
              y1={q.y}
              x2={p.x}
              y2={p.y}
              strokeWidth={1.25}
              className="stroke-primary-foreground/30"
            />
          ) : null;
        })}
      </motion.g>
      {[0, 1, 2].map((k) => (
        <circle
          key={k}
          cx={c.x}
          cy={c.y}
          r={14}
          fill="none"
          strokeWidth={2}
          className="wrapped-ping stroke-primary-foreground"
          style={
            {
              "--d": `${900 + k * 460}ms`,
              transformBox: "fill-box",
              transformOrigin: "center",
            } as CSSProperties
          }
        />
      ))}
      {inner.map((p) => (
        <g key={`ni${p.a}`} transform={`translate(${p.x} ${p.y})`}>
          <SvgPop delay={600 + sweep(p.a) * 700}>
            <circle r={7.5} className="fill-primary-foreground" />
          </SvgPop>
        </g>
      ))}
      {outer.map((p, i) => (
        <g key={`no${p.a}`} transform={`translate(${p.x} ${p.y})`}>
          <SvgPop delay={900 + sweep(p.a) * 900}>
            <circle
              r={5}
              className={i % 3 === 0 ? "fill-primary-foreground/45" : "fill-primary-foreground"}
            />
          </SvgPop>
        </g>
      ))}
      <circle cx={c.x} cy={c.y} r={14} className="fill-primary-foreground" />
    </Frame>
  );
}

// Steady hand: a spirit level that settles dead center, over an even beat.
function SteadyHand() {
  const enter = useEnter();
  const bars = 21;
  const step = 300 / (bars - 1);
  return (
    <Frame label="A spirit level whose bubble settles in the middle, over a row of even bars.">
      <motion.g
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        transition={{ duration: 0.5, delay: s(200), ease: SNAPPY }}
      >
        <rect
          x={32}
          y={22}
          width={300}
          height={50}
          rx={25}
          strokeWidth={3}
          className="fill-primary-foreground/10 stroke-primary-foreground"
        />
        <rect x={156} y={28} width={3} height={38} rx={1.5} className="fill-primary-foreground" />
        <rect x={205} y={28} width={3} height={38} rx={1.5} className="fill-primary-foreground" />
      </motion.g>
      <motion.ellipse
        cx={182}
        cy={47}
        rx={18}
        ry={13}
        className="fill-primary-foreground"
        initial={enter({ opacity: 0, x: -118 })}
        animate={{ opacity: 1, x: 0 }}
        transition={{
          opacity: { duration: 0.3, delay: s(500) },
          x: { type: "spring", stiffness: 70, damping: 7, delay: s(500) },
        }}
      />
      {Array.from({ length: bars }, (_, i) => (
        <GrowRect
          key={i}
          x={32 + i * step - 3}
          y={120}
          width={6}
          height={64}
          rx={3}
          delay={900 + i * 35}
          duration={0.6}
          className={i === 10 ? "fill-primary-foreground" : "fill-primary-foreground/35"}
        />
      ))}
    </Frame>
  );
}

/** Falls into its final place from above. */
function Drop({ delay, by = 60, children }: { delay: number; by?: number; children: ReactNode }) {
  const enter = useEnter();
  return (
    <motion.g
      initial={enter({ opacity: 0, y: -by })}
      animate={{ opacity: 1, y: 0 }}
      transition={{
        opacity: { duration: 0.3, delay: s(delay), ease: SNAPPY },
        y: { duration: 0.8, delay: s(delay), ease: SWIFT },
      }}
    >
      {children}
    </motion.g>
  );
}

/** A filled disc with a check mark: the done stamp the new drawings share. */
function CheckBadge({ x, y, r, delay }: { x: number; y: number; r: number; delay: number }) {
  const k = r / 11;
  return (
    <g transform={`translate(${x} ${y})`}>
      <SvgPop delay={delay}>
        <circle r={r} className="fill-primary-foreground" />
        <path
          d={`M${-4.5 * k} 0L${-1.2 * k} ${3.4 * k}L${4.5 * k} ${-3.4 * k}`}
          fill="none"
          strokeWidth={2.6 * k}
          strokeLinecap="round"
          strokeLinejoin="round"
          className="stroke-primary"
        />
      </SvgPop>
    </g>
  );
}

// Ticket master: a board of three columns, the last one filling up with done tickets.
function TicketMaster() {
  const colW = 108;
  const gap = (W - colW * 3) / 2;
  const cols = [0, 1, 2].map((i) => i * (colW + gap));
  const card = 30;
  const todo = [0, 1, 2];
  const done = [0, 1, 2, 3];
  return (
    <Frame label="A ticket board: a few tickets to do, one in progress, and a full done column.">
      {cols.map((x, i) => (
        <motion.rect
          key={x}
          x={x}
          y={2}
          width={colW}
          height={196}
          rx={14}
          className="fill-primary-foreground/10"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ duration: 0.5, delay: s(200 + i * 90), ease: SNAPPY }}
        />
      ))}
      {cols.map((x, i) => (
        <rect
          key={`h${x}`}
          x={x + 12}
          y={14}
          width={i === 2 ? 40 : 30}
          height={6}
          rx={3}
          className="fill-primary-foreground/45"
        />
      ))}
      {todo.map((k) => (
        <Rise key={`t${k}`} delay={400 + k * 90} by={20}>
          <rect
            x={(cols[0] ?? 0) + 8}
            y={32 + k * (card + 8)}
            width={colW - 16}
            height={card}
            rx={8}
            className="fill-primary-foreground/25"
          />
        </Rise>
      ))}
      <Rise delay={700} by={20}>
        <rect
          x={(cols[1] ?? 0) + 8}
          y={32}
          width={colW - 16}
          height={card}
          rx={8}
          className="fill-primary-foreground/55"
        />
        <rect
          x={(cols[1] ?? 0) + 18}
          y={45}
          width={44}
          height={4}
          rx={2}
          className="fill-primary/80"
        />
      </Rise>
      {done.map((k) => {
        const x = (cols[2] ?? 0) + 8;
        const y = 32 + k * (card + 8);
        return (
          <Drop key={`d${k}`} delay={950 + k * 160} by={40}>
            <rect
              x={x}
              y={y}
              width={colW - 16}
              height={card}
              rx={8}
              className="fill-primary-foreground"
            />
            <rect x={x + 10} y={y + 13} width={40} height={4} rx={2} className="fill-primary/80" />
            <path
              d={`M${x + 70} ${y + 15}l4 4l8 -8`}
              fill="none"
              strokeWidth={3}
              strokeLinecap="round"
              strokeLinejoin="round"
              className="stroke-primary"
            />
          </Drop>
        );
      })}
    </Frame>
  );
}

// Inbox hero: letters drop into a tray, and the tray reads done.
function InboxHero() {
  const letters = [
    { x: 92, y: 74, turn: -8 },
    { x: 152, y: 66, turn: 4 },
    { x: 210, y: 76, turn: 10 },
  ];
  return (
    <Frame label="Envelopes dropping into an inbox tray, with a done mark.">
      {letters.map((l, i) => (
        <Drop key={l.x} delay={300 + i * 220} by={90}>
          <g transform={`rotate(${l.turn} ${l.x + 32} ${l.y + 22})`}>
            <rect
              x={l.x}
              y={l.y}
              width={64}
              height={44}
              rx={6}
              strokeWidth={3}
              className="fill-primary stroke-primary-foreground"
            />
            <path
              d={`M${l.x + 4} ${l.y + 5}L${l.x + 32} ${l.y + 25}L${l.x + 60} ${l.y + 5}`}
              fill="none"
              strokeWidth={3}
              strokeLinecap="round"
              strokeLinejoin="round"
              className="stroke-primary-foreground"
            />
          </g>
        </Drop>
      ))}
      <Rise delay={150} by={24}>
        <path
          d="M52 118H128L142 142H222L236 118H312V196H52Z"
          strokeLinejoin="round"
          className="fill-primary-foreground"
        />
        <rect x={150} y={160} width={64} height={6} rx={3} className="fill-primary/70" />
      </Rise>
      <CheckBadge x={312} y={42} r={20} delay={1200} />
    </Frame>
  );
}

// Dashboard pilot: a dashboard with its numbers, a chart that grows and a gauge that swings.
function DashboardPilot() {
  const enter = useEnter();
  const bars = [34, 52, 40, 66, 58, 84];
  return (
    <Frame label="A dashboard with tiles, a growing bar chart, and a gauge.">
      <motion.g
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        transition={{ duration: 0.5, delay: s(200), ease: SNAPPY }}
      >
        <rect
          x={2}
          y={2}
          width={W - 4}
          height={H - 4}
          rx={16}
          strokeWidth={3}
          className="fill-primary-foreground/10 stroke-primary-foreground"
        />
        <rect
          x={2}
          y={2}
          width={70}
          height={H - 4}
          rx={16}
          className="fill-primary-foreground/15"
        />
        {[0, 1, 2, 3].map((k) => (
          <rect
            key={k}
            x={16}
            y={22 + k * 22}
            width={k === 1 ? 42 : 34}
            height={8}
            rx={4}
            className={k === 1 ? "fill-primary-foreground" : "fill-primary-foreground/40"}
          />
        ))}
      </motion.g>
      {[0, 1, 2].map((k) => (
        <Rise key={k} delay={350 + k * 90} by={14}>
          <rect
            x={86 + k * 90}
            y={16}
            width={80}
            height={44}
            rx={10}
            className="fill-primary-foreground/20"
          />
          <rect
            x={96 + k * 90}
            y={27}
            width={k === 0 ? 40 : 28}
            height={10}
            rx={3}
            className="fill-primary-foreground"
          />
          <rect
            x={96 + k * 90}
            y={43}
            width={52}
            height={5}
            rx={2.5}
            className="fill-primary-foreground/45"
          />
        </Rise>
      ))}
      {bars.map((h, i) => (
        <GrowRect
          key={i}
          x={90 + i * 26}
          y={182 - h}
          width={16}
          height={h}
          rx={4}
          delay={700 + i * 90}
          className={
            i === bars.length - 1 ? "fill-primary-foreground" : "fill-primary-foreground/40"
          }
        />
      ))}
      <g transform="translate(304 170)">
        <motion.g
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ duration: 0.4, delay: s(800), ease: SNAPPY }}
        >
          <path
            d="M-40 0A40 40 0 0 1 40 0"
            fill="none"
            strokeWidth={9}
            strokeLinecap="round"
            className="stroke-primary-foreground/25"
          />
          <path
            d="M-40 0A40 40 0 0 1 28.3 -28.3"
            fill="none"
            strokeWidth={9}
            strokeLinecap="round"
            className="stroke-primary-foreground"
          />
        </motion.g>
        <motion.g
          initial={enter({ opacity: 0, rotate: -90 })}
          animate={{ opacity: 1, rotate: 45 }}
          transition={{
            opacity: { duration: 0.3, delay: s(900) },
            rotate: { type: "spring", stiffness: 60, damping: 9, delay: s(900) },
          }}
          // The pivot is the needle's foot, the gauge center.
          style={{ transformBox: "fill-box", originX: 0.5, originY: 1 }}
        >
          <rect
            x={-2.5}
            y={-34}
            width={5}
            height={34}
            rx={2.5}
            className="fill-primary-foreground"
          />
        </motion.g>
        <circle r={7} className="fill-primary-foreground" />
      </g>
    </Frame>
  );
}

// Terminal dweller: a dark terminal, commands typed line by line, a blinking cursor.
function TerminalDweller() {
  const enter = useEnter();
  const lines = [
    { w: 150, prompt: true },
    { w: 220, prompt: false },
    { w: 120, prompt: false },
    { w: 186, prompt: true },
    { w: 96, prompt: false },
  ];
  const y0 = 48;
  const step = 26;
  return (
    <Frame label="A terminal window with lines of commands and a blinking cursor.">
      <Rise delay={150} by={20}>
        <rect
          x={2}
          y={2}
          width={W - 4}
          height={H - 4}
          rx={16}
          className="fill-primary-foreground"
        />
        {[0, 1, 2].map((k) => (
          <circle key={k} cx={22 + k * 16} cy={20} r={5} className="fill-primary/45" />
        ))}
      </Rise>
      {lines.map((line, i) => {
        const y = y0 + i * step;
        const x = line.prompt ? 44 : 24;
        return (
          <g key={y}>
            {line.prompt ? (
              <SvgPop delay={500 + i * 260}>
                <path
                  d={`M22 ${y - 6}l8 6l-8 6`}
                  fill="none"
                  strokeWidth={3}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  className="stroke-primary"
                />
              </SvgPop>
            ) : null}
            <motion.rect
              x={x}
              y={y - 4}
              width={line.w}
              height={8}
              rx={4}
              className={line.prompt ? "fill-primary" : "fill-primary/45"}
              initial={enter({ scaleX: 0 })}
              animate={{ scaleX: 1, opacity: 1 }}
              transition={{ duration: 0.45, delay: s(560 + i * 260), ease: SWIFT }}
              style={{ transformBox: "fill-box", originX: 0 }}
            />
          </g>
        );
      })}
      <motion.g
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        transition={{ duration: 0.2, delay: s(560 + lines.length * 260) }}
      >
        <path
          d={`M22 ${y0 + lines.length * step - 6}l8 6l-8 6`}
          fill="none"
          strokeWidth={3}
          strokeLinecap="round"
          strokeLinejoin="round"
          className="stroke-primary"
        />
        <rect
          x={44}
          y={y0 + lines.length * step - 9}
          width={12}
          height={18}
          rx={2}
          className="wrapped-twinkle fill-primary"
          style={{ "--d": `${900 + lines.length * 260}ms` } as CSSProperties}
        />
      </motion.g>
    </Frame>
  );
}

// Strategist: a map with a route planned point by point to the target.
function Strategist() {
  const route = [
    { x: 26, y: 166 },
    { x: 98, y: 120 },
    { x: 150, y: 150 },
    { x: 222, y: 72 },
    { x: 290, y: 104 },
    { x: 330, y: 40 },
  ];
  const d = route.map((p, i) => `${i ? "L" : "M"}${p.x} ${p.y}`).join("");
  const at = (x: number) => 350 + (x / W) * 1300;
  const dots = Array.from({ length: 8 * 4 }, (_, i) => ({
    x: 24 + (i % 8) * 45,
    y: 22 + Math.floor(i / 8) * 52,
  }));
  return (
    <Frame label="A route planned across a grid, from a start point to a target.">
      {dots.map((p, i) => (
        <circle key={i} cx={p.x} cy={p.y} r={2.5} className="fill-primary-foreground/25" />
      ))}
      <SvgWipe width={W} height={H} delay={300} duration={1.4}>
        <path
          d={d}
          fill="none"
          strokeWidth={3.5}
          strokeDasharray="2 9"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="stroke-primary-foreground"
        />
      </SvgWipe>
      {route.slice(0, -1).map((p, i) => (
        <g key={p.x} transform={`translate(${p.x} ${p.y})`}>
          <SvgPop delay={at(p.x)}>
            {i === 0 ? (
              <circle r={10} className="fill-primary-foreground" />
            ) : (
              <rect
                x={-7}
                y={-7}
                width={14}
                height={14}
                rx={3}
                transform="rotate(45)"
                className="fill-primary-foreground"
              />
            )}
          </SvgPop>
        </g>
      ))}
      <g transform={`translate(${route[5]?.x ?? 330} ${route[5]?.y ?? 40})`}>
        <SvgPop delay={at(330) + 150} from={0.4}>
          <circle r={24} fill="none" strokeWidth={3} className="stroke-primary-foreground/45" />
          <circle r={15} fill="none" strokeWidth={3} className="stroke-primary-foreground" />
          <circle r={6} className="fill-primary-foreground" />
        </SvgPop>
      </g>
    </Frame>
  );
}

// Researcher: a page of notes and a lens that brings it into focus.
function Researcher() {
  const enter = useEnter();
  const id = "wrapped-researcher-lens";
  const lens = { x: 226, y: 92, r: 50 };
  const rows = [40, 62, 84, 106, 128, 150, 172];
  return (
    <Frame label="A magnifying glass moving over a page of notes.">
      <Rise delay={200} by={20}>
        <rect
          x={44}
          y={14}
          width={200}
          height={182}
          rx={12}
          className="fill-primary-foreground/15"
        />
        {rows.map((y, i) => (
          <rect
            key={y}
            x={64}
            y={y}
            width={i % 3 === 2 ? 96 : 150}
            height={6}
            rx={3}
            className="fill-primary-foreground/40"
          />
        ))}
      </Rise>
      <motion.g
        initial={enter({ opacity: 0, x: 90, y: 40 })}
        animate={{ opacity: 1, x: 0, y: 0 }}
        transition={{
          opacity: { duration: 0.3, delay: s(600) },
          x: { duration: 1.3, delay: s(600), ease: SWIFT },
          y: { duration: 1.3, delay: s(600), ease: SWIFT },
        }}
      >
        <defs>
          <clipPath id={id}>
            <circle cx={lens.x} cy={lens.y} r={lens.r} />
          </clipPath>
        </defs>
        <line
          x1={lens.x + lens.r * 0.7}
          y1={lens.y + lens.r * 0.7}
          x2={lens.x + lens.r * 1.55}
          y2={lens.y + lens.r * 1.55}
          strokeWidth={16}
          strokeLinecap="round"
          className="stroke-primary-foreground"
        />
        <circle cx={lens.x} cy={lens.y} r={lens.r} className="fill-primary" />
        {/* Three rows of the page, larger under the glass. */}
        <g clipPath={`url(#${id})`}>
          {[110, 64, 110].map((w, k) => (
            <rect
              key={k}
              x={lens.x - 36}
              y={lens.y - 30 + k * 24}
              width={w}
              height={11}
              rx={5.5}
              className="fill-primary-foreground"
            />
          ))}
        </g>
        <circle
          cx={lens.x}
          cy={lens.y}
          r={lens.r}
          fill="none"
          strokeWidth={9}
          className="stroke-primary-foreground"
        />
      </motion.g>
    </Frame>
  );
}

// Bug hunter: a bug, its trail, and the crosshair that closes in on it.
function BugHunter() {
  const bug = { x: 214, y: 108 };
  const trail = [
    { x: 34, y: 170 },
    { x: 66, y: 150 },
    { x: 100, y: 156 },
    { x: 132, y: 134 },
    { x: 164, y: 128 },
  ];
  const legs = [-14, 0, 14];
  return (
    <Frame label="A bug with its trail of steps, caught in a crosshair.">
      {trail.map((p, i) => (
        <g key={p.x} transform={`translate(${p.x} ${p.y})`}>
          <SvgPop delay={300 + i * 110}>
            <circle cx={-4} r={3.5} className="fill-primary-foreground/35" />
            <circle cx={5} cy={6} r={3.5} className="fill-primary-foreground/35" />
          </SvgPop>
        </g>
      ))}
      <Rise delay={700} by={20}>
        <g transform={`translate(${bug.x} ${bug.y}) rotate(-20)`}>
          {legs.map((dy) => (
            <g key={dy}>
              <path
                d={`M-12 ${dy}L-30 ${dy - 8}`}
                strokeWidth={4}
                strokeLinecap="round"
                className="stroke-primary-foreground"
              />
              <path
                d={`M12 ${dy}L30 ${dy - 8}`}
                strokeWidth={4}
                strokeLinecap="round"
                className="stroke-primary-foreground"
              />
            </g>
          ))}
          <path
            d="M-6 -34Q-10 -46 -18 -48M6 -34Q10 -46 18 -48"
            fill="none"
            strokeWidth={3.5}
            strokeLinecap="round"
            className="stroke-primary-foreground"
          />
          <circle cy={-28} r={10} className="fill-primary-foreground" />
          <ellipse rx={18} ry={25} className="fill-primary-foreground" />
          <line y1={-18} y2={24} strokeWidth={2.5} className="stroke-primary" />
        </g>
      </Rise>
      <g transform={`translate(${bug.x} ${bug.y})`}>
        <SvgPop delay={1100} from={2.2}>
          <circle r={58} fill="none" strokeWidth={4} className="stroke-primary-foreground" />
          {[0, 90, 180, 270].map((a) => (
            <rect
              key={a}
              x={-2}
              y={-74}
              width={4}
              height={24}
              rx={2}
              transform={`rotate(${a})`}
              className="fill-primary-foreground"
            />
          ))}
        </SvgPop>
      </g>
      <CheckBadge x={bug.x + 60} y={bug.y - 62} r={17} delay={1600} />
    </Frame>
  );
}

// Coach: a play drawn on the board, every runner told where to go.
function Coach() {
  const plays = [
    { from: { x: 70, y: 46 }, to: { x: 170, y: 30 }, bend: -40 },
    { from: { x: 70, y: 100 }, to: { x: 196, y: 108 }, bend: 36 },
    { from: { x: 70, y: 154 }, to: { x: 176, y: 176 }, bend: 30 },
  ];
  const marks = [
    { x: 262, y: 44 },
    { x: 298, y: 104 },
    { x: 262, y: 160 },
  ];
  const curve = (p: (typeof plays)[number]) => {
    const mx = (p.from.x + p.to.x) / 2;
    const my = (p.from.y + p.to.y) / 2 + p.bend;
    return `M${p.from.x + 14} ${p.from.y}Q${mx} ${my} ${p.to.x} ${p.to.y}`;
  };
  return (
    <Frame label="A coach's play board: circles with arrows to their spots, facing crosses.">
      <motion.g
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        transition={{ duration: 0.5, delay: s(200), ease: SNAPPY }}
      >
        <rect
          x={2}
          y={2}
          width={W - 4}
          height={H - 4}
          rx={16}
          strokeWidth={3}
          className="fill-primary-foreground/10 stroke-primary-foreground/45"
        />
        <line
          x1={232}
          y1={4}
          x2={232}
          y2={H - 4}
          strokeWidth={3}
          strokeDasharray="6 8"
          className="stroke-primary-foreground/45"
        />
      </motion.g>
      {plays.map((p, i) => (
        <g key={p.from.y} transform={`translate(${p.from.x} ${p.from.y})`}>
          <SvgPop delay={350 + i * 100}>
            <circle r={13} fill="none" strokeWidth={4.5} className="stroke-primary-foreground" />
          </SvgPop>
        </g>
      ))}
      <SvgWipe width={W} height={H} delay={750} duration={1.1}>
        {plays.map((p) => (
          <path
            key={p.from.y}
            d={curve(p)}
            fill="none"
            strokeWidth={3.5}
            strokeLinecap="round"
            className="stroke-primary-foreground"
          />
        ))}
      </SvgWipe>
      {plays.map((p, i) => {
        // The arrow head points along the end of the curve.
        const mx = (p.from.x + p.to.x) / 2;
        const my = (p.from.y + p.to.y) / 2 + p.bend;
        const a = (Math.atan2(p.to.y - my, p.to.x - mx) * 180) / Math.PI;
        return (
          <g key={p.to.y} transform={`translate(${p.to.x} ${p.to.y}) rotate(${a.toFixed(1)})`}>
            <SvgPop delay={1500 + i * 90}>
              <path d="M-12 -8L2 0L-12 8Z" className="fill-primary-foreground" />
            </SvgPop>
          </g>
        );
      })}
      {marks.map((m, i) => (
        <g key={m.y} transform={`translate(${m.x} ${m.y})`}>
          <SvgPop delay={450 + i * 100}>
            <path
              d="M-10 -10L10 10M10 -10L-10 10"
              strokeWidth={4.5}
              strokeLinecap="round"
              className="stroke-primary-foreground/55"
            />
          </SvgPop>
        </g>
      ))}
    </Frame>
  );
}

/** The drawing for one persona. */
export function PersonaVisual({ id, person }: { id: PersonaId; person: PersonWrapped }) {
  switch (id) {
    case "night-owl":
      return <NightOwl />;
    case "early-bird":
      return <EarlyBird />;
    case "weekend-warrior":
      return <WeekendWarrior />;
    case "marathoner":
      return <Marathoner />;
    case "sprinter":
      return <Sprinter />;
    case "pr-machine":
      return <PrMachine />;
    case "slack-whisperer":
      return <SlackWhisperer />;
    case "delegator":
      return <Delegator fanOut={person.fanOut} />;
    case "conductor":
      return <Conductor />;
    case "ticket-master":
      return <TicketMaster />;
    case "inbox-hero":
      return <InboxHero />;
    case "dashboard-pilot":
      return <DashboardPilot />;
    case "terminal-dweller":
      return <TerminalDweller />;
    case "strategist":
      return <Strategist />;
    case "researcher":
      return <Researcher />;
    case "bug-hunter":
      return <BugHunter />;
    case "coach":
      return <Coach />;
    default:
      return <SteadyHand />;
  }
}

export const PERSONA_IDS: PersonaId[] = [
  "delegator",
  "conductor",
  "night-owl",
  "early-bird",
  "weekend-warrior",
  "marathoner",
  "sprinter",
  "pr-machine",
  "slack-whisperer",
  "steady-hand",
  "ticket-master",
  "inbox-hero",
  "dashboard-pilot",
  "terminal-dweller",
  "strategist",
  "researcher",
  "bug-hunter",
  "coach",
];
