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
];
